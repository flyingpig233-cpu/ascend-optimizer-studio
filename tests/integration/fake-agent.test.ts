import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app";
import { defaultConfig, settings } from "../../packages/shared/src/config";
import { workerTelemetryToken } from "../../packages/shared/src/credentials";

it("persists a live Python workload, all outcome branches, real protocol evidence, and downloadable simulation reports", async () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-fake-api-"));
  const workspace = mkdtempSync(join(directory, "work-"));
  const options = settings({ STUDIO_DATA: directory });
  const { app, repo } = createApp(options, { serveWeb: false });
  const run = repo.createRun(
    "fake_integration",
    { ...defaultConfig, max_iterations: 2 },
    "fake",
  );
  const python =
    process.env.STUDIO_PYTHON ??
    (existsSync(".venv/bin/python") ? resolve(".venv/bin/python") : "python3");
  const page = { limit: 100, offset: 0 };
  const headers = { authorization: "Bearer " + options.operatorToken };
  try {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    await promisify(execFile)(python, ["-m", "agent.fake_agent"], {
      cwd: workspace,
      timeout: 8000,
      env: {
        ...process.env,
        PYTHONPATH: resolve("python"),
        STUDIO_RUN_ID: run.id,
        STUDIO_RUN_CONFIG: JSON.stringify(run.config),
        STUDIO_WORK_DIR: workspace,
        STUDIO_HEARTBEAT_FILE: join(workspace, "heartbeat.json"),
        STUDIO_FAKE_STEP_SECONDS: "0.004",
        STUDIO_TELEMETRY_URL: address,
        STUDIO_TELEMETRY_TOKEN: workerTelemetryToken(
          options.telemetryToken,
          run.id,
        ),
      },
    });
    const ended = repo.getRun(run.id);
    expect(ended).toMatchObject({
      status: "COMPLETED",
      completed_iterations: 2,
      mode: "fake",
    });
    expect(ended?.best_speedup).toBeGreaterThan(1);
    const experiments = await repo.listExperiments(run.id, page);
    expect(
      experiments.filter(
        (experiment) =>
          experiment.iteration_id === experiments.at(-1)?.iteration_id,
      ),
    ).toHaveLength(5);
    expect(
      experiments.find((experiment) => experiment.strategy === "staged"),
    ).toMatchObject({ status: "REJECTED", build_passed: true });
    expect(
      experiments.find((experiment) => experiment.strategy === "invalid"),
    ).toMatchObject({ status: "REJECTED", build_passed: false });
    expect(
      experiments.find((experiment) => experiment.strategy === "inaccurate"),
    ).toMatchObject({ status: "REJECTED", correctness: { passed: false } });
    const best = await repo.findExperiment(ended!.best_experiment_id!);
    expect(best?.profile).toBeTruthy();
    expect(best?.benchmarks).toHaveLength(2);
    expect(best?.benchmarks.every((result) => result.source === "fake")).toBe(
      true,
    );
    const diff = await app.inject({
      url: `/api/v1/experiments/${best?.id}/diff`,
      headers,
    });
    expect(diff.json()).toMatchObject({
      language: "cpp",
      original_id: best?.parent_experiment_id,
    });
    const metrics = await app.inject({
      url: "/api/v1/metrics/query?device_id=fake-0&name=npu.utilization",
      headers,
    });
    expect(metrics.json().items).toEqual([
      expect.objectContaining({ source: "fake" }),
      expect.objectContaining({ source: "fake" }),
    ]);
    const overview = await app.inject({
      url: `/api/v1/dashboard/overview?run_id=${run.id}`,
      headers,
    });
    expect(overview.json()).toMatchObject({
      error_count: 2,
      accepted_experiments: 3,
      total_experiments: 9,
    });
  } finally {
    await app.close();
    rmSync(directory, { recursive: true });
  }
}, 10000);
