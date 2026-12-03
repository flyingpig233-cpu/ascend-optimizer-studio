import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  EventContexts,
  EventPayloads,
  EventType,
  TelemetryEvent,
} from "../../../../packages/contracts/src/generated";
import { defaultConfig } from "../../../../packages/shared/src/config";
import {
  cdistGradCompileOperator,
  cdistGradCompilerSlot,
} from "../../../../packages/shared/src/workloads";
import { openDatabase } from "./database";
import type { StudioDatabase } from "./database";
import { Repository } from "./repository";

const time = "2026-03-01T10:00:00Z";
const page = { limit: 20, offset: 0 };
const run = { run_id: "run" };
const iteration = { ...run, iteration_id: "iteration" };
const config = {
  ...defaultConfig,
  max_iterations: 2,
  benchmark: { ...defaultConfig.benchmark, shapes: [[8], [32]] },
};
const correctness = {
  passed: true,
  max_abs_error: 0,
  max_rel_error: 0,
  summary: "reference matched",
};

function publisher() {
  let sequence = 0;
  return <T extends EventType>(
    event_type: T,
    context: EventContexts[T],
    payload: EventPayloads[T],
    timestamp = time,
  ): TelemetryEvent<T> => {
    sequence += 1;
    return {
      schema_version: 1,
      event_id: `event-${sequence}`,
      sequence,
      timestamp,
      level: "info",
      event_type,
      ...context,
      payload,
    } as unknown as TelemetryEvent<T>;
  };
}

function benchmark(latency: number) {
  return {
    source: "fake" as const,
    results: config.benchmark.shapes.map((shape) => ({
      shape,
      dtype: config.benchmark.dtype,
      latency_us: latency,
      throughput: 1000 / latency,
      warmup_count: config.benchmark.warmup_count,
      repeat_count: config.benchmark.repeat_count,
      device_model: "simulated",
      cann_version: null,
    })),
  };
}

describe("SQLite telemetry repository", () => {
  let database: StudioDatabase;
  let repo: Repository;
  let event: ReturnType<typeof publisher>;

  beforeEach(() => {
    database = openDatabase(":memory:");
    repo = new Repository(database);
    event = publisher();
    repo.createRun(run.run_id, config, "fake");
  });
  afterEach(() => database.close());

  it("preserves saved and interrupted Go receipts while admitting compile-only round one", () => {
    database.sqlite.exec(`
      DROP TABLE opencode_go_plans;
      CREATE TABLE opencode_go_plans (
        run_id TEXT NOT NULL REFERENCES runs(id),
        iteration INTEGER NOT NULL CHECK (iteration >= 2),
        response TEXT CHECK (response IS NULL OR json_valid(response)),
        PRIMARY KEY (run_id, iteration)
      ) STRICT;
      PRAGMA user_version = 3;
    `);
    const receipt = JSON.stringify({
      plan: { strategy: "existing-recipe" },
      usage: { tokens: 192, llm_calls: 1, retries: 0 },
    });
    const insert = database.sqlite.prepare(
      "INSERT INTO opencode_go_plans VALUES (?, ?, ?)",
    );
    insert.run(run.run_id, 2, receipt);
    insert.run(run.run_id, 3, null);

    new Repository(database);
    database.sqlite
      .prepare("INSERT INTO opencode_go_plans VALUES (?, ?, ?)")
      .run(run.run_id, 1, null);
    expect(
      database.sqlite
        .prepare(
          "SELECT iteration, response FROM opencode_go_plans ORDER BY iteration",
        )
        .all(),
    ).toEqual([
      { iteration: 1, response: null },
      { iteration: 2, response: receipt },
      { iteration: 3, response: null },
    ]);
  });

  function startIteration() {
    repo.ingest(event("run.started", run, { mode: "fake" }));
    repo.ingest(event("iteration.started", iteration, { number: 1 }));
  }

  function openCandidate(id: string, parent: string | null = null) {
    const candidate = { ...iteration, experiment_id: id };
    repo.ingest(
      event("experiment.started", candidate, {
        parent_experiment_id: parent,
        strategy: id,
        description: `Try ${id}`,
      }),
    );
    return candidate;
  }

  function prepareBenchmark(
    candidate: typeof iteration & { experiment_id: string },
    recordSource = true,
  ) {
    if (recordSource)
      repo.ingest(
        event("code.changed", candidate, {
          snapshot: "void kernel() {}",
          language: "cpp",
        }),
      );
    repo.ingest(event("build.started", candidate, {}));
    repo.ingest(
      event("build.completed", candidate, {
        passed: true,
        summary: "kernel compiled",
      }),
    );
    repo.ingest(event("correctness.completed", candidate, correctness));
    repo.ingest(event("benchmark.started", candidate, {}));
  }

  it.each([true, false])(
    "finishes compile-only work without accepting it as hardware evidence (build passed: %s)",
    async (passed) => {
      const compileRun = { run_id: "compile-only" };
      const compileIteration = {
        ...compileRun,
        iteration_id: "compile-iteration",
      };
      const candidate = { ...compileIteration, experiment_id: "generated" };
      repo.createRun(
        compileRun.run_id,
        {
          ...defaultConfig,
          operator: cdistGradCompileOperator,
          device_id: cdistGradCompilerSlot,
          agent_model: "opencode-go/fixture",
          auto_promote: false,
          benchmark: {
            ...defaultConfig.benchmark,
            dtype: "float32",
            shapes: [[1, 3, 17, 8]],
          },
        },
        "ascend",
      );
      repo.ingest(event("run.started", compileRun, { mode: "ascend" }));
      repo.ingest(event("iteration.started", compileIteration, { number: 1 }));
      repo.ingest(
        event("experiment.started", candidate, {
          parent_experiment_id: null,
          strategy: "generated-1",
          description: "Generated compiler candidate",
        }),
      );
      repo.ingest(
        event("code.changed", candidate, {
          snapshot: "void kernel() {}",
          language: "cpp",
        }),
      );
      repo.ingest(event("build.started", candidate, {}));
      repo.ingest(
        event("build.completed", candidate, {
          passed,
          summary: "isolated compiler result",
        }),
      );
      expect(() =>
        repo.ingest(event("correctness.completed", candidate, correctness)),
      ).toThrow(/Compile-only/);
      repo.ingest(event("iteration.completed", compileIteration, {}));
      repo.ingest(event("run.completed", compileRun, {}));
      expect(repo.getRun(compileRun.run_id)).toMatchObject({
        status: "COMPLETED",
        baseline_experiment_id: null,
        best_experiment_id: null,
      });
      expect(await repo.findExperiment(candidate.experiment_id)).toMatchObject({
        status: passed ? "BUILT" : "BUILD_FAILED",
        build_passed: passed,
        accepted: null,
        correctness: null,
        benchmarks: [],
      });
    },
  );

  it("deduplicates logical event IDs before lifecycle checks and leaves rejected changes invisible", async () => {
    expect(repo.getRun(run.run_id)).toMatchObject({
      status: "QUEUED",
      started_at: null,
    });
    expect(() =>
      repo.ingest(event("run.started", run, { mode: "ascend" })),
    ).toThrow(/mode/);
    expect(repo.latestCursor()).toBe(0);
    const started = event("run.started", run, { mode: "fake" });
    expect(repo.ingest(started)).toEqual({ cursor: 1, duplicate: false });
    expect(repo.ingest(event("run.paused", run, {}))).toEqual({
      cursor: 2,
      duplicate: false,
    });
    expect(
      repo.ingest({ ...started, payload: { mode: "fake" as const } }),
    ).toEqual({ cursor: 1, duplicate: true });
    expect(() =>
      repo.ingest({ ...started, payload: { mode: "ascend" as const } }),
    ).toThrow(/different content/);
    expect(() => repo.ingest(event("run.completed", run, {}))).toThrow(
      /PAUSED/,
    );
    expect(() =>
      repo.ingest(event("iteration.started", iteration, { number: 1 })),
    ).toThrow(/running run/);
    expect(repo.latestCursor()).toBe(2);
    expect(await repo.listIterations(run.run_id, page)).toEqual([]);
    expect(repo.ingest(event("run.resumed", run, {})).cursor).toBe(3);
    expect(() =>
      repo.ingest(event("run.started", run, { mode: "fake" })),
    ).toThrow(/RUNNING/);
    repo.ingest(
      event("run.stopped", run, { reason: "operator requested stop" }),
    );
    expect(repo.getRun(run.run_id)).toMatchObject({
      status: "STOPPED",
      reason: "operator requested stop",
    });
    expect(
      repo.eventsAfter(0, 10, run.run_id).map(({ cursor }) => cursor),
    ).toEqual([1, 2, 3, 4]);
  });

  it("requires comparable passing evidence, separates candidates and audits best-version rollback", async () => {
    startIteration();
    const baseline = openCandidate("baseline");
    const failed = openCandidate("compile-failed", baseline.experiment_id);
    repo.ingest(event("build.started", failed, {}));
    repo.ingest(
      event("build.completed", failed, {
        passed: false,
        summary: "compile error",
      }),
    );
    expect(() =>
      repo.ingest(event("correctness.completed", failed, correctness)),
    ).toThrow(/BUILT/);
    repo.ingest(
      event("experiment.rejected", failed, { reason: "compile failure" }),
    );
    expect(repo.getRun(run.run_id)?.current_experiment_id).toBe(
      baseline.experiment_id,
    );
    expect(() =>
      repo.ingest(event("iteration.completed", iteration, {})),
    ).toThrow(/Decide all experiments/);
    expect(() => repo.ingest(event("run.completed", run, {}))).toThrow(
      /active iteration/,
    );
    expect(() =>
      repo.ingest(
        event("experiment.accepted", baseline, { reason: "no evidence" }),
      ),
    ).toThrow(/BENCHMARKED/);
    prepareBenchmark(baseline);
    const cursor = repo.latestCursor();
    expect(() =>
      repo.ingest(
        event("benchmark.completed", baseline, {
          ...benchmark(10),
          source: "ascend",
        }),
      ),
    ).toThrow(/source/);
    expect(() =>
      repo.ingest(
        event("benchmark.completed", baseline, {
          ...benchmark(10),
          results: [
            { ...benchmark(10).results[0]!, dtype: "float32" },
            benchmark(10).results[1]!,
          ],
        }),
      ),
    ).toThrow(/shape or dtype/);
    expect(() =>
      repo.ingest(
        event("benchmark.completed", baseline, {
          ...benchmark(10),
          results: [benchmark(10).results[0]!, benchmark(10).results[0]!],
        }),
      ),
    ).toThrow(/shape or dtype/);
    expect(() =>
      repo.ingest(
        event("benchmark.completed", baseline, {
          ...benchmark(10),
          results: [
            { ...benchmark(10).results[0]!, repeat_count: 1 },
            benchmark(10).results[1]!,
          ],
        }),
      ),
    ).toThrow(/warmup and repeat counts/);
    expect(repo.latestCursor()).toBe(cursor);
    expect(await repo.listBenchmarks(run.run_id, page)).toEqual([]);
    repo.ingest(event("benchmark.completed", baseline, benchmark(10)));
    repo.ingest(
      event("experiment.accepted", baseline, { reason: "reference evidence" }),
    );
    repo.ingest(
      event("best_version.updated", baseline, { reason: "initialize best" }),
    );

    const candidate = openCandidate("improved", baseline.experiment_id);
    prepareBenchmark(candidate);
    repo.ingest(
      event("benchmark.completed", candidate, {
        ...benchmark(4),
        results: benchmark(4).results.reverse(),
      }),
    );
    expect(() =>
      repo.ingest(
        event("best_version.updated", candidate, {
          reason: "not yet accepted",
        }),
      ),
    ).toThrow(/accepted/);
    repo.ingest(
      event("experiment.accepted", candidate, { reason: "correct and faster" }),
    );
    expect(repo.getRun(run.run_id)).toMatchObject({
      baseline_experiment_id: "baseline",
      best_experiment_id: "baseline",
      best_speedup: 1,
    });
    repo.ingest(
      event("best_version.updated", candidate, { reason: "lower latency" }),
    );

    const branch = openCandidate("branch", baseline.experiment_id);
    prepareBenchmark(branch);
    repo.ingest(event("benchmark.completed", branch, benchmark(5)));
    repo.ingest(
      event("experiment.accepted", branch, { reason: "valid but not best" }),
    );
    expect(() =>
      repo.ingest(
        event("best_version.updated", branch, { reason: "slower than best" }),
      ),
    ).toThrow(/improve/);
    expect(() =>
      repo.ingest(
        event("best_version.rolled_back", branch, {
          reason: "not an ancestor",
        }),
      ),
    ).toThrow(/ancestor/);
    repo.ingest(event("iteration.completed", iteration, {}));
    repo.ingest(event("run.completed", run, {}));
    const rollback = event("best_version.rolled_back", baseline, {
      reason: "return to reference",
    });
    const rollbackCursor = repo.ingest(rollback).cursor;
    expect(repo.ingest(rollback)).toEqual({
      cursor: rollbackCursor,
      duplicate: true,
    });
    expect(await repo.findExperiment(candidate.experiment_id)).toMatchObject({
      accepted: true,
      speedup: 2.5,
      benchmarks: [
        { source: "fake", shape: [32], latency_us: 4 },
        { source: "fake", shape: [8], latency_us: 4 },
      ],
    });
    const summaries = await repo.listExperiments(run.run_id, page);
    expect(
      summaries.find(({ id }) => id === candidate.experiment_id),
    ).toMatchObject({ speedup: 2.5, build_passed: true });
    expect(
      summaries.find(({ id }) => id === candidate.experiment_id),
    ).not.toHaveProperty("source_snapshot");
    expect(
      await repo.listBenchmarks(run.run_id, page, {
        experimentId: candidate.experiment_id,
        shape: "[ 8 ]",
      }),
    ).toMatchObject([{ experiment_id: "improved", shape: [8], latency_us: 4 }]);
    expect(await repo.getEvolution(run.run_id, page)).toMatchObject({
      baseline_experiment_id: "baseline",
      best_experiment_id: "baseline",
      best_history: [
        {
          cursor: rollbackCursor,
          action: "ROLLED_BACK",
          experiment_id: "baseline",
          previous_experiment_id: "improved",
          speedup: 1,
        },
        { action: "PROMOTED", experiment_id: "improved", speedup: 2.5 },
        { action: "PROMOTED", experiment_id: "baseline", speedup: 1 },
      ],
    });
    expect(await repo.getOverview(run.run_id)).toMatchObject({
      total_experiments: 4,
      accepted_experiments: 3,
      success_rate: 0.75,
      current_iteration: null,
    });
    expect(
      await repo.listEvents(run.run_id, page, {
        q: "LOWER LATENCY",
        type: "best_version.updated",
      }),
    ).toMatchObject([{ event: { payload: { reason: "lower latency" } } }]);
  });

  it("gates acceptance on reproducible code and matching Ascend hardware evidence", async () => {
    const ascend = { run_id: "ascend" };
    const generation = { ...ascend, iteration_id: "ascend-iteration" };
    repo.createRun(
      ascend.run_id,
      { ...config, device_id: "npu-0", auto_promote: false },
      "ascend",
    );
    repo.ingest(event("run.started", ascend, { mode: "ascend" }));
    repo.ingest(event("iteration.started", generation, { number: 1 }));
    const incomplete = { ...generation, experiment_id: "no-source" };
    const baseline = { ...generation, experiment_id: "npu-baseline" };
    const candidate = { ...generation, experiment_id: "npu-candidate" };
    for (const experiment of [incomplete, baseline, candidate]) {
      repo.ingest(
        event("experiment.started", experiment, {
          parent_experiment_id: null,
          strategy: "tiling",
          description: "Ascend experiment",
        }),
      );
      prepareBenchmark(experiment, experiment !== incomplete);
    }
    const hardware = {
      source: "ascend" as const,
      results: benchmark(10).results.map((result) => ({
        ...result,
        device_model: "Ascend 910B",
        cann_version: "8.0.0",
      })),
    };
    expect(() =>
      repo.ingest(
        event("benchmark.completed", incomplete, {
          ...hardware,
          results: hardware.results.map((result) => ({
            ...result,
            cann_version: null,
          })),
        }),
      ),
    ).toThrow(/CANN version/);
    repo.ingest(event("benchmark.completed", incomplete, hardware));
    expect(() =>
      repo.ingest(
        event("experiment.accepted", incomplete, { reason: "missing code" }),
      ),
    ).toThrow(/source snapshot/);
    repo.ingest(
      event("experiment.rejected", incomplete, { reason: "missing code" }),
    );
    repo.ingest(
      event("benchmark.completed", candidate, {
        ...hardware,
        results: hardware.results.map((result) => ({
          ...result,
          device_model: "Ascend 310P",
        })),
      }),
    );
    repo.ingest(event("benchmark.completed", baseline, hardware));
    repo.ingest(
      event("experiment.accepted", baseline, { reason: "reference" }),
    );
    expect(() =>
      repo.ingest(
        event("best_version.updated", baseline, {
          reason: "attempt automatic promotion",
        }),
      ),
    ).toThrow(/disabled/);
    expect(() =>
      repo.ingest(
        event("experiment.accepted", candidate, {
          reason: "incomparable hardware",
        }),
      ),
    ).toThrow(/match the baseline/);
    expect(
      await repo.getExperiment(ascend.run_id, candidate.experiment_id),
    ).toMatchObject({ status: "BENCHMARKED", speedup: null });
    expect(
      await repo.getExperiment(ascend.run_id, incomplete.experiment_id),
    ).toMatchObject({ status: "REJECTED", speedup: 1 });
  });

  it("stores verified immutable artifact bytes without adding them to the journal", async () => {
    startIteration();
    const candidate = openCandidate("profiled");
    prepareBenchmark(candidate);
    repo.ingest(event("benchmark.completed", candidate, benchmark(10)));
    const bytes = Buffer.from([0, 255, 22, 49]);
    const registered = event("artifact.registered", candidate, {
      artifact_id: "profile-blob",
      name: "profile.bin",
      kind: "profile",
      media_type: "application/octet-stream",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
    const profile = event("profile.completed", candidate, {
      summary: "parsed trace",
      artifact_id: "profile-blob",
    });
    expect(() => repo.ingest(profile)).toThrow(/registered profile/);
    expect(() =>
      repo.ingest(registered, Buffer.from([1, 255, 22, 49])),
    ).toThrow(/SHA-256/);
    expect(() => repo.ingest(registered, bytes.subarray(1))).toThrow(/size/);
    const cursor = repo.ingest(registered, bytes).cursor;
    expect(repo.ingest(registered, bytes)).toEqual({ cursor, duplicate: true });
    expect(() =>
      repo.ingest(
        event("artifact.registered", candidate, registered.payload),
        bytes,
      ),
    ).toThrow(/already registered/);
    repo.ingest(profile);
    expect(repo.eventsAfter(cursor - 1, 1)).toEqual([
      { cursor, event: registered },
    ]);
    const downloaded = repo.getArtifact(run.run_id, "profile-blob");
    expect(downloaded?.content).toEqual(bytes);
    downloaded?.content.fill(77);
    expect(repo.getArtifact(run.run_id, "profile-blob")?.content).toEqual(
      bytes,
    );
    expect(repo.getArtifact("another-run", "profile-blob")).toBeUndefined();
    expect(
      await repo.listArtifacts(run.run_id, page, candidate.experiment_id),
    ).toMatchObject([{ artifact_id: "profile-blob", source: "fake" }]);
    expect(
      await repo.getExperiment(run.run_id, candidate.experiment_id),
    ).toMatchObject({ profile: profile.payload });
  });

  it("orders asynchronous hardware and heartbeat samples by UTC time without mixing run projections", async () => {
    startIteration();
    const other = { run_id: "other" };
    repo.createRun(
      other.run_id,
      { ...config, device_id: "other-device" },
      "ascend",
    );
    repo.ingest(event("run.started", other, { mode: "ascend" }));
    repo.ingest(
      event("agent.phase.changed", iteration, { phase: "ANALYZING" }),
    );
    repo.ingest(
      event("agent.hypothesis.created", iteration, {
        hypothesis: "reduce accesses",
      }),
    );
    repo.ingest(
      event("agent.plan.created", iteration, { steps: ["test tiling"] }),
    );
    repo.ingest(
      event(
        "agent.heartbeat",
        run,
        { pid: 211 },
        "2026-03-01T10:00:00.000001Z",
      ),
    );
    repo.ingest(event("agent.heartbeat", run, { pid: 199 }, time));
    const device = {
      device_id: config.device_id,
      model: "simulated",
      source: "fake" as const,
      cann_version: null,
      online: true,
      health: "healthy" as const,
    };
    repo.ingest(event("device.updated", {}, device, "2026-03-01T10:00:02Z"));
    repo.ingest(
      event(
        "device.updated",
        {},
        { ...device, online: false, health: "offline" },
        "2026-03-01T10:00:01.900Z",
      ),
    );
    const metric = {
      device_id: config.device_id,
      name: "npu.utilization" as const,
      unit: "%" as const,
      source: "fake" as const,
    };
    repo.ingest(
      event(
        "metric.updated",
        {},
        { ...metric, value: null, availability: "unsupported" },
        "2026-03-01T10:00:02Z",
      ),
    );
    repo.ingest(
      event(
        "metric.updated",
        {},
        { ...metric, value: 71, availability: "available" },
        "2026-03-01T10:00:01.900Z",
      ),
    );
    repo.ingest(
      event(
        "metric.updated",
        {},
        { ...metric, source: "ascend", value: 10, availability: "available" },
        "2026-03-01T10:00:03Z",
      ),
    );
    expect(repo.getRun(run.run_id)).toMatchObject({
      worker_pid: 211,
      phase: "ANALYZING",
    });
    expect(repo.getRun(other.run_id)).toMatchObject({
      worker_pid: null,
      phase: "IDLE",
      current_iteration_id: null,
    });
    expect(await repo.getDevice(config.device_id)).toMatchObject({
      online: true,
      active_run_id: "run",
    });
    expect(await repo.listLatestMetrics(config.device_id)).toMatchObject([
      { source: "ascend", value: 10 },
      { source: "fake", value: null, availability: "unsupported" },
    ]);
    expect(
      await repo.listMetricSamples(config.device_id, page, metric.name, {
        from: "2026-03-01T10:00:01Z",
        to: "2026-03-01T10:00:01.9Z",
      }),
    ).toMatchObject([{ value: 71 }]);
    expect(await repo.getOverview(run.run_id)).toMatchObject({
      current_iteration: {
        hypothesis: "reduce accesses",
        plan: ["test tiling"],
      },
      latest_metrics: [{ source: "fake", value: null }],
    });
  });
});

it("persists the generation checkpoint, config and event cursor across reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-projection-"));
  const path = join(dir, "state.sqlite");
  const event = publisher();
  let database = openDatabase(path);
  try {
    let repo = new Repository(database);
    repo.putConfig(config);
    repo.createRun(run.run_id, repo.getConfig(), "fake");
    const started = event("run.started", run, { mode: "fake" });
    repo.ingest(started);
    repo.ingest(event("iteration.started", iteration, { number: 1 }));
    expect(() =>
      repo.ingest(
        event(
          "iteration.started",
          { ...run, iteration_id: "overlap" },
          { number: 2 },
        ),
      ),
    ).toThrow(/already active/);
    repo.ingest(event("iteration.completed", iteration, {}));
    database.close();
    database = openDatabase(path);
    repo = new Repository(database);
    expect(repo.getConfig()).toEqual(config);
    expect(repo.getRun(run.run_id)).toMatchObject({
      status: "RUNNING",
      completed_iterations: 1,
      current_iteration_id: null,
    });
    expect(repo.latestCursor()).toBe(3);
    expect(repo.ingest(started)).toEqual({ cursor: 1, duplicate: true });
    const next = { ...run, iteration_id: "generation-2" };
    expect(() =>
      repo.ingest(event("iteration.started", next, { number: 3 })),
    ).toThrow(/next number/);
    repo.ingest(event("iteration.started", next, { number: 2 }));
    const pending = { ...next, experiment_id: "interrupted" };
    repo.ingest(
      event("experiment.started", pending, {
        parent_experiment_id: null,
        strategy: "tile",
        description: "unfinished",
      }),
    );
    repo.ingest(
      event("run.failed", run, { reason: "worker exited mid-generation" }),
    );
    expect(repo.getRun(run.run_id)).toMatchObject({
      status: "FAILED",
      completed_iterations: 1,
      current_iteration_id: null,
    });
    expect(await repo.listIterations(run.run_id, page)).toMatchObject([
      { status: "FAILED" },
      { status: "COMPLETED" },
    ]);
    expect(await repo.findExperiment(pending.experiment_id)).toMatchObject({
      status: "FAILED",
      reason: "worker exited mid-generation",
    });
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
