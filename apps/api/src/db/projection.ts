import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { TelemetryEvent } from "../../../../packages/contracts/src/generated";
import { cdistGradCompileOperator } from "../../../../packages/shared/src/workloads";
import {
  requireState,
  checkedMeasurement,
  speedupFor,
  transitionRun,
} from "../domain/workflow";
import type { ExperimentStatus, RunRow } from "../domain/model";

type RunEvent = Extract<TelemetryEvent, { event_type: `run.${string}` }>;
type DeviceEvent = TelemetryEvent<"device.updated" | "metric.updated">;
type RunContext = Exclude<TelemetryEvent, DeviceEvent>;
type BestVersionEvent = TelemetryEvent<
  "best_version.updated" | "best_version.rolled_back"
>;
type ExperimentEvent = Exclude<
  Extract<RunContext, { experiment_id: string }>,
  BestVersionEvent
>;
type ExperimentState = {
  status: ExperimentStatus;
  speedup: number | null;
  has_source: number;
  has_profile: number;
};
type BenchmarkMeasurement = {
  latency_us: number;
  device_model: string;
  cann_version: string | null;
};
const unfinished =
  "status NOT IN ('ACCEPTED', 'REJECTED', 'FAILED', 'STOPPED')";
const terminalExperiments: readonly ExperimentStatus[] = [
  "ACCEPTED",
  "REJECTED",
  "FAILED",
  "STOPPED",
];

export function ensureDevice(sqlite: DatabaseSync, deviceId: string): void {
  sqlite
    .prepare(
      "INSERT INTO devices (device_id) VALUES (?) ON CONFLICT (device_id) DO NOTHING",
    )
    .run(deviceId);
}

export function projectDevice(
  sqlite: DatabaseSync,
  event: DeviceEvent,
  cursor: number,
  timestamp: string,
): void {
  if (event.event_type === "device.updated") {
    const { device_id, model, source, cann_version, online, health } =
      event.payload;
    sqlite
      .prepare(
        `INSERT INTO devices (device_id, model, source, cann_version, online, health, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET model = excluded.model, source = excluded.source, cann_version = excluded.cann_version,
        online = excluded.online, health = excluded.health, updated_at = excluded.updated_at
      WHERE devices.updated_at IS NULL OR excluded.updated_at >= devices.updated_at`,
      )
      .run(
        device_id,
        model,
        source,
        cann_version,
        Number(online),
        health,
        timestamp,
      );
  } else {
    const { device_id, name, value, unit, source, availability } =
      event.payload;
    ensureDevice(sqlite, device_id);
    sqlite
      .prepare(
        `INSERT INTO metric_samples (id, device_id, name, value, unit, source, availability, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cursor,
        device_id,
        name,
        value,
        unit,
        source,
        availability,
        timestamp,
      );
  }
}

function checkContext(sqlite: DatabaseSync, event: RunContext): void {
  if (
    event.experiment_id !== undefined &&
    event.event_type !== "experiment.started"
  ) {
    requireState(
      sqlite
        .prepare(
          "SELECT 1 FROM experiments WHERE run_id = ? AND iteration_id = ? AND id = ?",
        )
        .get(event.run_id, event.iteration_id ?? null, event.experiment_id),
      "Experiment is not in the given run and iteration",
    );
  } else if (
    event.iteration_id !== undefined &&
    event.event_type !== "iteration.started"
  ) {
    requireState(
      sqlite
        .prepare("SELECT 1 FROM iterations WHERE run_id = ? AND id = ?")
        .get(event.run_id, event.iteration_id),
      "Iteration is not in the given run",
    );
  }
}

function applyRunTransition(
  sqlite: DatabaseSync,
  run: RunRow,
  event: RunEvent,
  timestamp: string,
): void {
  const next = transitionRun(run.status, event.event_type);
  switch (event.event_type) {
    case "run.started":
      requireState(
        event.payload.mode === run.mode,
        "Started mode must match the queued run",
      );
      sqlite
        .prepare("UPDATE runs SET status = ?, started_at = ? WHERE id = ?")
        .run(next, timestamp, run.id);
      return;
    case "run.paused":
    case "run.resumed":
      sqlite
        .prepare("UPDATE runs SET status = ? WHERE id = ?")
        .run(next, run.id);
      return;
    case "run.completed":
      requireState(
        run.current_iteration_id === null,
        "Complete the active iteration before completing the run",
      );
      finishRun(sqlite, run.id, next, timestamp, null);
      return;
    case "run.failed":
    case "run.stopped":
      if (run.current_iteration_id !== null) {
        sqlite
          .prepare(
            `UPDATE experiments SET status = ?, reason = ?, finished_at = ? WHERE iteration_id = ? AND ${unfinished}`,
          )
          .run(next, event.payload.reason, timestamp, run.current_iteration_id);
        sqlite
          .prepare(
            "UPDATE iterations SET status = ?, finished_at = ? WHERE id = ?",
          )
          .run(next, timestamp, run.current_iteration_id);
      }
      finishRun(sqlite, run.id, next, timestamp, event.payload.reason);
  }
}

function finishRun(
  sqlite: DatabaseSync,
  id: string,
  status: RunRow["status"],
  timestamp: string,
  reason: string | null,
): void {
  sqlite
    .prepare(
      `UPDATE runs SET status = ?, finished_at = ?, reason = ?, phase = 'IDLE', current_iteration_id = NULL,
    current_experiment_id = NULL, role = NULL, task = NULL, tool = NULL, tool_summary = NULL WHERE id = ?`,
    )
    .run(status, timestamp, reason, id);
}

function saveArtifact(
  sqlite: DatabaseSync,
  run: RunRow,
  event: TelemetryEvent<"artifact.registered">,
  cursor: number,
  timestamp: string,
  content: Buffer,
): void {
  const { artifact_id, name, kind, media_type, sha256, size } = event.payload;
  requireState(
    !sqlite
      .prepare("SELECT 1 FROM artifacts WHERE artifact_id = ?")
      .get(artifact_id),
    "Artifact ID is already registered",
  );
  sqlite
    .prepare(
      `INSERT INTO artifacts (artifact_id, run_id, iteration_id, experiment_id, source, name, kind, media_type, sha256, size, content, timestamp, event_cursor)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      artifact_id,
      run.id,
      event.iteration_id ?? null,
      event.experiment_id ?? null,
      run.mode,
      name,
      kind,
      media_type,
      sha256,
      size,
      content,
      timestamp,
      cursor,
    );
}

function updateBest(
  sqlite: DatabaseSync,
  run: RunRow,
  event: BestVersionEvent,
  cursor: number,
  timestamp: string,
): void {
  const target = sqlite
    .prepare("SELECT status, speedup FROM experiments WHERE id = ?")
    .get(event.experiment_id) as
    | Pick<ExperimentState, "status" | "speedup">
    | undefined;
  requireState(
    target?.status === "ACCEPTED" && target.speedup !== null,
    "Best version must be a verified accepted experiment",
  );
  const previous = run.best_experiment_id;
  requireState(
    previous !== event.experiment_id,
    "Experiment is already the best version",
  );
  if (event.event_type === "best_version.updated") {
    requireState(
      run.config.auto_promote,
      "Automatic best-version promotion is disabled for this run",
    );
    const initializesBaseline =
      previous === null && event.experiment_id === run.baseline_experiment_id;
    requireState(
      initializesBaseline || target.speedup > (run.best_speedup ?? 1),
      "Best version must improve on the current best or baseline",
    );
  } else {
    requireState(previous !== null, "There is no best version to roll back");
    const ancestor = sqlite
      .prepare(
        `WITH RECURSIVE lineage(id) AS (
      SELECT parent_experiment_id FROM experiments WHERE id = ?
      UNION ALL SELECT experiments.parent_experiment_id FROM experiments JOIN lineage ON experiments.id = lineage.id
    ) SELECT 1 FROM lineage WHERE id = ?`,
      )
      .get(previous, event.experiment_id);
    requireState(
      ancestor,
      "Rollback target must be an accepted ancestor of the current best version",
    );
  }
  sqlite
    .prepare(
      "UPDATE runs SET best_experiment_id = ?, best_speedup = ? WHERE id = ?",
    )
    .run(event.experiment_id, target.speedup, run.id);
  sqlite
    .prepare(
      `INSERT INTO best_version_history (cursor, run_id, experiment_id, previous_experiment_id, action, reason, speedup, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      cursor,
      run.id,
      event.experiment_id,
      previous,
      event.event_type === "best_version.updated" ? "PROMOTED" : "ROLLED_BACK",
      event.payload.reason,
      target.speedup,
      timestamp,
    );
}

function finishExperiment(
  sqlite: DatabaseSync,
  run: RunRow,
  event: TelemetryEvent<"experiment.accepted" | "experiment.rejected">,
  timestamp: string,
  accepted: boolean,
  speedup: number | null,
): void {
  sqlite
    .prepare(
      "UPDATE experiments SET status = ?, accepted = ?, speedup = ?, reason = ?, finished_at = ? WHERE id = ?",
    )
    .run(
      accepted ? "ACCEPTED" : "REJECTED",
      Number(accepted),
      speedup,
      event.payload.reason,
      timestamp,
      event.experiment_id,
    );
  if (run.current_experiment_id === event.experiment_id) {
    sqlite
      .prepare(
        `UPDATE runs SET current_experiment_id = (SELECT id FROM experiments WHERE run_id = ? AND iteration_id = ?
      AND ${unfinished} ORDER BY created_cursor DESC LIMIT 1) WHERE id = ?`,
      )
      .run(run.id, event.iteration_id, run.id);
  }
}

function benchmarkMeasurement(
  sqlite: DatabaseSync,
  id: string,
): BenchmarkMeasurement {
  // A benchmarked experiment always has results, all from the same environment.
  const row = sqlite
    .prepare(
      `SELECT experiments.latency_us, benchmark_results.device_model, benchmark_results.cann_version
    FROM experiments JOIN benchmark_results ON benchmark_results.experiment_id = experiments.id
    WHERE experiments.id = ? ORDER BY benchmark_results.id LIMIT 1`,
    )
    .get(id);
  return row as BenchmarkMeasurement;
}

function applyExperiment(
  sqlite: DatabaseSync,
  run: RunRow,
  event: ExperimentEvent,
  cursor: number,
  timestamp: string,
): void {
  const id = event.experiment_id;
  if (event.event_type === "experiment.started") {
    const {
      parent_experiment_id: parent,
      strategy,
      description,
    } = event.payload;
    requireState(
      !sqlite.prepare("SELECT 1 FROM experiments WHERE id = ?").get(id),
      "Experiment ID is already in use",
    );
    requireState(
      parent === null ||
        sqlite
          .prepare("SELECT 1 FROM experiments WHERE id = ? AND run_id = ?")
          .get(parent, run.id),
      "Parent experiment must belong to the same run",
    );
    sqlite
      .prepare(
        `INSERT INTO experiments (id, run_id, iteration_id, parent_experiment_id, strategy, description, status, source, created_at, created_cursor)
      VALUES (?, ?, ?, ?, ?, ?, 'STARTED', ?, ?, ?)`,
      )
      .run(
        id,
        run.id,
        event.iteration_id,
        parent,
        strategy,
        description,
        run.mode,
        timestamp,
        cursor,
      );
    sqlite
      .prepare("UPDATE runs SET current_experiment_id = ? WHERE id = ?")
      .run(id, run.id);
    return;
  }
  const experiment = sqlite
    .prepare(
      `SELECT status, speedup, source_snapshot IS NOT NULL AS has_source,
    profile IS NOT NULL AS has_profile FROM experiments WHERE id = ?`,
    )
    .get(id) as ExperimentState;
  const expect = (status: ExperimentStatus) =>
    requireState(
      experiment.status === status,
      `${event.event_type} requires an experiment in ${status}, not ${experiment.status}`,
    );
  const update = (set: string, ...values: SQLInputValue[]) =>
    sqlite
      .prepare(`UPDATE experiments SET ${set} WHERE id = ?`)
      .run(...values, id);
  switch (event.event_type) {
    case "code.changed":
      expect("STARTED");
      update(
        "source_snapshot = ?, language = ?",
        event.payload.snapshot,
        event.payload.language,
      );
      return;
    case "build.started":
      expect("STARTED");
      update("status = 'BUILDING'");
      return;
    case "build.completed":
      expect("BUILDING");
      update(
        "status = ?, build_passed = ?, build_summary = ?",
        event.payload.passed ? "BUILT" : "BUILD_FAILED",
        Number(event.payload.passed),
        event.payload.summary,
      );
      return;
    case "correctness.completed":
      requireState(
        run.operator !== cdistGradCompileOperator,
        "Compile-only candidates cannot report correctness",
      );
      expect("BUILT");
      update(
        "status = ?, correctness = ?",
        event.payload.passed ? "CORRECT" : "INCORRECT",
        JSON.stringify(event.payload),
      );
      return;
    case "benchmark.started":
      expect("CORRECT");
      update("status = 'BENCHMARKING'");
      return;
    case "benchmark.completed": {
      expect("BENCHMARKING");
      const { source, results } = event.payload;
      const measurement = checkedMeasurement(
        run.config.benchmark,
        run.mode,
        source,
        results,
      );
      let speedup: number | null = null;
      if (run.baseline_experiment_id !== null) {
        const baseline = benchmarkMeasurement(
          sqlite,
          run.baseline_experiment_id,
        );
        requireState(
          baseline.device_model === measurement.device_model &&
            baseline.cann_version === measurement.cann_version,
          "Benchmark device model and CANN version must match the baseline",
        );
        speedup = speedupFor(baseline.latency_us, measurement.latency_us);
      }
      const insert =
        sqlite.prepare(`INSERT INTO benchmark_results (experiment_id, source, shape, dtype, latency_us, throughput, warmup_count, repeat_count,
        device_model, cann_version, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const result of results)
        insert.run(
          id,
          source,
          JSON.stringify(result.shape),
          result.dtype,
          result.latency_us,
          result.throughput,
          result.warmup_count,
          result.repeat_count,
          result.device_model,
          result.cann_version,
          timestamp,
        );
      update(
        "status = 'BENCHMARKED', latency_us = ?, speedup = ?",
        measurement.latency_us,
        speedup,
      );
      return;
    }
    case "profile.completed":
      expect("BENCHMARKED");
      requireState(
        sqlite
          .prepare(
            "SELECT 1 FROM artifacts WHERE artifact_id = ? AND experiment_id = ? AND kind = 'profile'",
          )
          .get(event.payload.artifact_id, id),
        "Profile must reference a registered profile artifact for this experiment",
      );
      requireState(!experiment.has_profile, "Profile already completed");
      update("profile = ?", JSON.stringify(event.payload));
      return;
    case "experiment.accepted": {
      expect("BENCHMARKED");
      requireState(
        experiment.has_source,
        "Acceptance requires a reproducible source snapshot",
      );
      let speedup = experiment.speedup;
      if (run.baseline_experiment_id === null) {
        const baseline = benchmarkMeasurement(sqlite, id);
        const measured = sqlite
          .prepare(
            `SELECT id, latency_us FROM experiments
          WHERE run_id = ? AND latency_us IS NOT NULL AND id <> ? AND EXISTS (
            SELECT 1 FROM benchmark_results WHERE experiment_id = experiments.id AND device_model = ? AND cann_version IS ?
          )`,
          )
          .all(run.id, id, baseline.device_model, baseline.cann_version) as {
          id: string;
          latency_us: number;
        }[];
        const setSpeedup = sqlite.prepare(
          "UPDATE experiments SET speedup = ? WHERE id = ?",
        );
        for (const earlier of measured)
          setSpeedup.run(
            speedupFor(baseline.latency_us, earlier.latency_us),
            earlier.id,
          );
        sqlite
          .prepare("UPDATE runs SET baseline_experiment_id = ? WHERE id = ?")
          .run(id, run.id);
        speedup = 1;
      }
      requireState(
        speedup !== null,
        "Benchmark device model and CANN version must match the baseline",
      );
      finishExperiment(sqlite, run, event, timestamp, true, speedup);
      return;
    }
    case "experiment.rejected":
      requireState(
        !terminalExperiments.includes(experiment.status),
        "Experiment has already finished",
      );
      finishExperiment(
        sqlite,
        run,
        event,
        timestamp,
        false,
        experiment.speedup,
      );
  }
}

export function projectRun(
  sqlite: DatabaseSync,
  run: RunRow,
  event: RunContext,
  cursor: number,
  timestamp: string,
  content: Buffer | undefined,
): void {
  checkContext(sqlite, event);
  sqlite
    .prepare("UPDATE runs SET updated_at = max(updated_at, ?) WHERE id = ?")
    .run(timestamp, run.id);
  switch (event.event_type) {
    case "run.started":
    case "run.paused":
    case "run.resumed":
    case "run.completed":
    case "run.failed":
    case "run.stopped":
      applyRunTransition(sqlite, run, event, timestamp);
      return;
    case "agent.heartbeat":
      requireState(
        run.status === "RUNNING" || run.status === "PAUSED",
        "Heartbeat requires an active run",
      );
      sqlite
        .prepare(
          "UPDATE runs SET heartbeat_at = ?, worker_pid = ? WHERE id = ? AND (heartbeat_at IS NULL OR heartbeat_at <= ?)",
        )
        .run(timestamp, event.payload.pid, run.id, timestamp);
      return;
    case "artifact.registered":
      requireState(
        run.status === "RUNNING" || run.status === "PAUSED",
        "Artifacts require an active run",
      );
      requireState(
        run.operator !== cdistGradCompileOperator ||
          !["correctness", "benchmark", "profile"].includes(event.payload.kind),
        "Compile-only runs cannot publish hardware verification artifacts",
      );
      saveArtifact(sqlite, run, event, cursor, timestamp, content!);
      return;
    case "best_version.rolled_back":
      updateBest(sqlite, run, event, cursor, timestamp);
      return;
    case "best_version.updated":
      requireState(
        run.status === "RUNNING",
        "Best-version promotion requires a running run",
      );
      updateBest(sqlite, run, event, cursor, timestamp);
      return;
  }

  requireState(
    run.status === "RUNNING",
    `${event.event_type} requires a running run`,
  );
  if (event.event_type === "iteration.started") {
    requireState(
      run.current_iteration_id === null,
      "An iteration is already active",
    );
    const { number } = event.payload;
    requireState(
      number === run.completed_iterations + 1 &&
        number <= run.config.max_iterations,
      "Iteration number must be the next number within the configured limit",
    );
    requireState(
      !sqlite
        .prepare("SELECT 1 FROM iterations WHERE id = ?")
        .get(event.iteration_id),
      "Iteration ID is already in use",
    );
    sqlite
      .prepare(
        "INSERT INTO iterations (id, run_id, iteration_number, status, started_at) VALUES (?, ?, ?, 'RUNNING', ?)",
      )
      .run(event.iteration_id, run.id, number, timestamp);
    sqlite
      .prepare(
        "UPDATE runs SET current_iteration_id = ?, phase = 'IDLE' WHERE id = ?",
      )
      .run(event.iteration_id, run.id);
    return;
  }
  if (event.iteration_id !== undefined) {
    requireState(
      event.iteration_id === run.current_iteration_id,
      "Event must target the active iteration",
    );
  }
  switch (event.event_type) {
    case "iteration.completed": {
      const unresolved =
        run.operator === cdistGradCompileOperator
          ? `${unfinished} AND status NOT IN ('BUILT', 'BUILD_FAILED')`
          : unfinished;
      requireState(
        !sqlite
          .prepare(
            `SELECT 1 FROM experiments WHERE iteration_id = ? AND ${unresolved} LIMIT 1`,
          )
          .get(event.iteration_id),
        "Decide all experiments before completing the iteration",
      );
      sqlite
        .prepare(
          "UPDATE iterations SET status = 'COMPLETED', finished_at = ? WHERE id = ?",
        )
        .run(timestamp, event.iteration_id);
      sqlite
        .prepare(
          `UPDATE runs SET current_iteration_id = NULL, current_experiment_id = NULL, phase = 'IDLE', completed_iterations = completed_iterations + 1,
        role = NULL, task = NULL, tool = NULL, tool_summary = NULL WHERE id = ?`,
        )
        .run(run.id);
      return;
    }
    case "agent.phase.changed":
      sqlite
        .prepare("UPDATE iterations SET current_phase = ? WHERE id = ?")
        .run(event.payload.phase, event.iteration_id);
      sqlite
        .prepare("UPDATE runs SET phase = ? WHERE id = ?")
        .run(event.payload.phase, run.id);
      return;
    case "agent.hypothesis.created":
      sqlite
        .prepare("UPDATE iterations SET hypothesis = ? WHERE id = ?")
        .run(event.payload.hypothesis, event.iteration_id);
      return;
    case "agent.plan.created":
      sqlite
        .prepare("UPDATE iterations SET plan = ? WHERE id = ?")
        .run(JSON.stringify(event.payload.steps), event.iteration_id);
      return;
    case "agent.task.updated":
      sqlite
        .prepare("UPDATE iterations SET current_task = ? WHERE id = ?")
        .run(JSON.stringify(event.payload), event.iteration_id);
      sqlite
        .prepare("UPDATE runs SET role = ?, task = ? WHERE id = ?")
        .run(event.payload.role, event.payload.task, run.id);
      return;
    case "agent.usage.updated":
      sqlite
        .prepare(
          "UPDATE runs SET tokens = ?, llm_calls = ?, retries = ? WHERE id = ?",
        )
        .run(
          event.payload.tokens,
          event.payload.llm_calls,
          event.payload.retries,
          run.id,
        );
      return;
    case "tool.started":
      sqlite
        .prepare("UPDATE runs SET tool = ?, tool_summary = ? WHERE id = ?")
        .run(event.payload.tool, event.payload.summary, run.id);
      return;
    case "tool.completed":
    case "tool.failed":
      sqlite
        .prepare(
          "UPDATE runs SET tool = NULL, tool_summary = NULL WHERE id = ? AND tool = ?",
        )
        .run(run.id, event.payload.tool);
      return;
    default:
      applyExperiment(sqlite, run, event, cursor, timestamp);
  }
}
