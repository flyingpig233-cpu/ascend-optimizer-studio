import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  lte,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { studioConfig } from "../../../../packages/shared/src/config";
import { DomainError } from "../domain/errors";
import type {
  ArtifactRow,
  BenchmarkRow,
  BestVersionRow,
  DeviceRow,
  ExperimentDetail,
  ExperimentRow,
  IterationRow,
  JournalEntry,
  MetricRow,
  Page,
  RunRow,
} from "../domain/model";
import { timestampKey } from "../domain/workflow";
import type { StudioDatabase } from "./database";
import {
  artifacts,
  benchmarks,
  bestHistory,
  devices,
  events,
  experiments,
  iterations,
  metrics,
} from "./schema";

type StoredRun = Omit<RunRow, "config"> & { config: string };
type TimeRange = { from?: string; to?: string };
type MetricFilters = TimeRange & { source?: string };
type BenchmarkFilters = TimeRange & { experimentId?: string; shape?: string };
type EventFilters = { q?: string; level?: string; type?: string };
const recentPage = { limit: 10, offset: 0 };
const deviceSelection = {
  ...getTableColumns(devices),
  active_run_id: sql<string | null>`(SELECT id FROM runs
    WHERE runs.device_id = devices.device_id AND status IN ('RUNNING', 'PAUSED')
    AND (devices.source IS NULL OR runs.mode = devices.source)
    ORDER BY started_at DESC, id DESC LIMIT 1)`,
};
const experimentSummary = {
  id: experiments.id,
  run_id: experiments.run_id,
  iteration_id: experiments.iteration_id,
  parent_experiment_id: experiments.parent_experiment_id,
  strategy: experiments.strategy,
  description: experiments.description,
  status: experiments.status,
  language: experiments.language,
  source: experiments.source,
  build_passed: experiments.build_passed,
  build_summary: experiments.build_summary,
  correctness: experiments.correctness,
  profile: experiments.profile,
  latency_us: experiments.latency_us,
  speedup: experiments.speedup,
  accepted: experiments.accepted,
  reason: experiments.reason,
  created_at: experiments.created_at,
  finished_at: experiments.finished_at,
};

export class RepositoryQueries {
  constructor(protected readonly database: StudioDatabase) {}

  getRun(id: string): RunRow | undefined {
    const row = this.database.sqlite
      .prepare("SELECT * FROM runs WHERE id = ?")
      .get(id) as StoredRun | undefined;
    return (
      row && { ...row, config: studioConfig.parse(JSON.parse(row.config)) }
    );
  }

  listRuns({ limit, offset }: Page): RunRow[] {
    const rows = this.database.sqlite
      .prepare(
        "SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
      )
      .all(limit, offset) as StoredRun[];
    return rows.map((row) => ({
      ...row,
      config: studioConfig.parse(JSON.parse(row.config)),
    }));
  }

  queuedRuns(limit: number): RunRow[] {
    const rows = this.database.sqlite
      .prepare(
        "SELECT * FROM runs WHERE status = 'QUEUED' ORDER BY created_at, id LIMIT ?",
      )
      .all(limit) as StoredRun[];
    return rows.map((row) => ({
      ...row,
      config: studioConfig.parse(JSON.parse(row.config)),
    }));
  }

  listIterations(
    runId: string,
    { limit, offset }: Page,
  ): Promise<IterationRow[]> {
    return this.database.orm
      .select()
      .from(iterations)
      .where(eq(iterations.run_id, runId))
      .orderBy(desc(iterations.iteration_number))
      .limit(limit)
      .offset(offset)
      .all();
  }

  getIteration(
    runId: string,
    iterationId: string,
  ): Promise<IterationRow | undefined> {
    return this.database.orm
      .select()
      .from(iterations)
      .where(and(eq(iterations.run_id, runId), eq(iterations.id, iterationId)))
      .get();
  }

  listExperiments(
    runId: string,
    { limit, offset }: Page,
    iterationId?: string,
  ): Promise<Omit<ExperimentRow, "source_snapshot">[]> {
    return this.database.orm
      .select(experimentSummary)
      .from(experiments)
      .where(
        and(
          eq(experiments.run_id, runId),
          iterationId === undefined
            ? undefined
            : eq(experiments.iteration_id, iterationId),
        ),
      )
      .orderBy(desc(experiments.created_cursor))
      .limit(limit)
      .offset(offset)
      .all();
  }

  async getExperiment(
    runId: string,
    experimentId: string,
  ): Promise<ExperimentDetail | undefined> {
    const row = await this.database.orm
      .select()
      .from(experiments)
      .where(
        and(eq(experiments.run_id, runId), eq(experiments.id, experimentId)),
      )
      .get();
    return row && (await this.withExperimentEvidence([row]))[0];
  }

  async findExperiment(
    experimentId: string,
  ): Promise<ExperimentDetail | undefined> {
    const row = await this.database.orm
      .select()
      .from(experiments)
      .where(eq(experiments.id, experimentId))
      .get();
    return row && (await this.withExperimentEvidence([row]))[0];
  }

  private async withExperimentEvidence(
    rows: ExperimentRow[],
  ): Promise<ExperimentDetail[]> {
    if (!rows.length) return [];
    const details = rows.map(
      (row): ExperimentDetail => ({ ...row, benchmarks: [], artifacts: [] }),
    );
    const byId = new Map(details.map((row) => [row.id, row]));
    const ids = Array.from(byId.keys());
    const { orm } = this.database;
    const [results, registered] = await Promise.all([
      orm
        .select()
        .from(benchmarks)
        .where(inArray(benchmarks.experiment_id, ids))
        .orderBy(asc(benchmarks.id))
        .all(),
      orm
        .select()
        .from(artifacts)
        .where(inArray(artifacts.experiment_id, ids))
        .orderBy(desc(artifacts.event_cursor))
        .all(),
    ]);
    for (const result of results)
      byId.get(result.experiment_id)?.benchmarks.push(result);
    for (const artifact of registered) {
      if (artifact.experiment_id !== null)
        byId.get(artifact.experiment_id)?.artifacts.push(artifact);
    }
    return details;
  }

  listBenchmarks(
    runId: string,
    { limit, offset }: Page,
    filters: BenchmarkFilters = {},
  ): Promise<BenchmarkRow[]> {
    let shape: string | undefined;
    if (filters.shape !== undefined) {
      try {
        const parsed: unknown = JSON.parse(filters.shape);
        if (!Array.isArray(parsed)) throw new Error("Not an array");
        shape = JSON.stringify(parsed);
      } catch {
        throw new DomainError(400, "Benchmark shape must be a JSON array");
      }
    }
    return this.database.orm
      .select(getTableColumns(benchmarks))
      .from(benchmarks)
      .innerJoin(experiments, eq(benchmarks.experiment_id, experiments.id))
      .where(
        and(
          eq(experiments.run_id, runId),
          filters.experimentId === undefined
            ? undefined
            : eq(experiments.id, filters.experimentId),
          shape === undefined ? undefined : sql`${benchmarks.shape} = ${shape}`,
          filters.from === undefined
            ? undefined
            : gte(benchmarks.timestamp, timestampKey(filters.from)),
          filters.to === undefined
            ? undefined
            : lte(benchmarks.timestamp, timestampKey(filters.to)),
        ),
      )
      .orderBy(desc(benchmarks.timestamp), desc(benchmarks.id))
      .limit(limit)
      .offset(offset)
      .all();
  }

  listArtifacts(
    runId: string,
    { limit, offset }: Page,
    experimentId?: string,
  ): Promise<ArtifactRow[]> {
    return this.database.orm
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.run_id, runId),
          experimentId === undefined
            ? undefined
            : eq(artifacts.experiment_id, experimentId),
        ),
      )
      .orderBy(desc(artifacts.event_cursor))
      .limit(limit)
      .offset(offset)
      .all();
  }

  getArtifact(
    runId: string,
    artifactId: string,
  ): (ArtifactRow & { content: Buffer }) | undefined {
    const row = this.database.sqlite
      .prepare("SELECT * FROM artifacts WHERE run_id = ? AND artifact_id = ?")
      .get(runId, artifactId) as
      | (Omit<ArtifactRow, never> & { content: Uint8Array })
      | undefined;
    if (!row) return undefined;
    const { content } = row;
    return {
      ...row,
      content: Buffer.from(
        content.buffer,
        content.byteOffset,
        content.byteLength,
      ),
    };
  }

  listDevices({ limit, offset }: Page): Promise<DeviceRow[]> {
    return this.database.orm
      .select(deviceSelection)
      .from(devices)
      .orderBy(asc(devices.device_id))
      .limit(limit)
      .offset(offset)
      .all();
  }

  getDevice(deviceId: string): Promise<DeviceRow | undefined> {
    return this.database.orm
      .select(deviceSelection)
      .from(devices)
      .where(eq(devices.device_id, deviceId))
      .get();
  }

  listMetricSamples(
    deviceId: string | undefined,
    { limit, offset }: Page,
    name?: string,
    filters: MetricFilters = {},
  ): Promise<MetricRow[]> {
    return this.database.orm
      .select()
      .from(metrics)
      .where(
        and(
          deviceId === undefined ? undefined : eq(metrics.device_id, deviceId),
          name === undefined ? undefined : sql`${metrics.name} = ${name}`,
          filters.source === undefined
            ? undefined
            : sql`${metrics.source} = ${filters.source}`,
          filters.from === undefined
            ? undefined
            : gte(metrics.timestamp, timestampKey(filters.from)),
          filters.to === undefined
            ? undefined
            : lte(metrics.timestamp, timestampKey(filters.to)),
        ),
      )
      .orderBy(desc(metrics.timestamp), desc(metrics.id))
      .limit(limit)
      .offset(offset)
      .all();
  }

  listLatestMetrics(
    deviceId?: string,
    page?: Page,
    name?: string,
  ): Promise<MetricRow[]> {
    const { orm } = this.database;
    const newer = alias(metrics, "newer");
    const hasNewer = orm
      .select({ id: newer.id })
      .from(newer)
      .where(
        and(
          eq(newer.device_id, metrics.device_id),
          eq(newer.name, metrics.name),
          eq(newer.source, metrics.source),
          sql`(${newer.timestamp}, ${newer.id}) > (${metrics.timestamp}, ${metrics.id})`,
        ),
      );
    return orm
      .select()
      .from(metrics)
      .where(
        and(
          deviceId === undefined ? undefined : eq(metrics.device_id, deviceId),
          name === undefined ? undefined : sql`${metrics.name} = ${name}`,
          notExists(hasNewer),
        ),
      )
      .orderBy(desc(metrics.timestamp), desc(metrics.id))
      .limit(page?.limit ?? -1)
      .offset(page?.offset ?? 0)
      .all();
  }

  listEvents(
    runId: string,
    { limit, offset }: Page,
    filters: EventFilters = {},
  ): Promise<JournalEntry[]> {
    return this.database.orm
      .select({ cursor: events.cursor, event: events.event })
      .from(events)
      .where(
        and(
          eq(events.run_id, runId),
          filters.level === undefined
            ? undefined
            : eq(events.level, filters.level),
          filters.type === undefined
            ? undefined
            : eq(events.event_type, filters.type),
          filters.q === undefined
            ? undefined
            : sql`(
          instr(lower(${events.event_id}), lower(${filters.q})) > 0 OR
          instr(lower(${events.event_type}), lower(${filters.q})) > 0 OR
          instr(lower(json_extract(${events.event}, '$.payload')), lower(${filters.q})) > 0
        )`,
        ),
      )
      .orderBy(desc(events.cursor))
      .limit(limit)
      .offset(offset)
      .all();
  }

  listBestVersions(
    runId: string,
    { limit, offset }: Page,
  ): Promise<BestVersionRow[]> {
    return this.database.orm
      .select()
      .from(bestHistory)
      .where(eq(bestHistory.run_id, runId))
      .orderBy(desc(bestHistory.cursor))
      .limit(limit)
      .offset(offset)
      .all();
  }

  async getEvolution(runId: string, { limit, offset }: Page) {
    const run = this.getRun(runId);
    if (!run) return undefined;
    const [nodes, history] = await Promise.all([
      this.database.orm
        .select({
          id: experiments.id,
          iteration_id: experiments.iteration_id,
          parent_experiment_id: experiments.parent_experiment_id,
          strategy: experiments.strategy,
          status: experiments.status,
          source: experiments.source,
          accepted: experiments.accepted,
          latency_us: experiments.latency_us,
          speedup: experiments.speedup,
          created_at: experiments.created_at,
        })
        .from(experiments)
        .where(eq(experiments.run_id, runId))
        .orderBy(asc(experiments.created_cursor))
        .limit(limit)
        .offset(offset)
        .all(),
      this.listBestVersions(runId, { limit, offset }),
    ]);
    return {
      baseline_experiment_id: run.baseline_experiment_id,
      best_experiment_id: run.best_experiment_id,
      experiments: nodes,
      best_history: history,
    };
  }

  async getOverview(runId?: string) {
    const { sqlite } = this.database;
    const selected =
      runId ??
      sqlite
        .prepare(
          `SELECT id FROM runs ORDER BY
      CASE status WHEN 'RUNNING' THEN 0 WHEN 'PAUSED' THEN 1 WHEN 'QUEUED' THEN 2 ELSE 3 END,
      created_at DESC, id DESC LIMIT 1`,
        )
        .get()?.id;
    const run =
      typeof selected === "string" ? this.getRun(selected) : undefined;
    if (!run)
      return {
        run: null,
        current_iteration: null,
        current_experiment: null,
        total_experiments: 0,
        accepted_experiments: 0,
        error_count: 0,
        success_rate: 0,
        runtime_seconds: 0,
        device: null,
        latest_metrics: [],
        recent_events: [],
        latest_experiments: [],
        best_history: [],
      };
    const counts = await this.database.orm
      .select({
        total_experiments: sql<number>`count(*)`,
        accepted_experiments: sql<number>`count(*) FILTER (WHERE ${experiments.accepted} = 1)`,
      })
      .from(experiments)
      .where(eq(experiments.run_id, run.id))
      .get();
    const { total_experiments, accepted_experiments } = counts!;
    const error_count = Number(
      sqlite
        .prepare(
          "SELECT count(*) AS n FROM events WHERE run_id = ? AND (level = 'error' OR event_type = 'tool.failed')",
        )
        .get(run.id)?.n ?? 0,
    );
    const [
      currentIteration,
      currentExperiment,
      device,
      metrics,
      events,
      experimentsList,
      bestHistory,
    ] = await Promise.all([
      run.current_iteration_id === null
        ? undefined
        : this.getIteration(run.id, run.current_iteration_id),
      run.current_experiment_id === null
        ? undefined
        : this.getExperiment(run.id, run.current_experiment_id),
      this.getDevice(run.device_id),
      this.listLatestMetrics(run.device_id),
      this.listEvents(run.id, recentPage),
      this.listExperiments(run.id, recentPage),
      this.listBestVersions(run.id, recentPage),
    ]);
    const runtimeSeconds =
      run.started_at === null
        ? 0
        : Math.max(
            0,
            ((run.finished_at === null
              ? Date.now()
              : Date.parse(run.finished_at)) -
              Date.parse(run.started_at)) /
              1000,
          );
    return {
      run,
      current_iteration: currentIteration ?? null,
      current_experiment: currentExperiment ?? null,
      total_experiments,
      accepted_experiments,
      error_count,
      success_rate:
        total_experiments === 0 ? 0 : accepted_experiments / total_experiments,
      runtime_seconds: runtimeSeconds,
      device:
        device?.source === run.mode || device?.source === null ? device : null,
      latest_metrics: metrics.filter(
        ({ source }) => source === run.mode || source === "host",
      ),
      recent_events: events,
      latest_experiments: experimentsList,
      best_history: bestHistory,
    };
  }
}
