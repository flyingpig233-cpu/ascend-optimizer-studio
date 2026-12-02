import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app";
import { settings } from "../../packages/shared/src/config";
import { pythonFor } from "../../packages/shared/src/python";
import { eventually, startStudio } from "../support/studio";

it("publishes the fake NPU and actual Linux host readings through the collector", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-collector-"));
  const config = settings({ STUDIO_DATA: root });
  const { app, repo } = createApp(config, { serveWeb: false });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    await promisify(execFile)(
      pythonFor(process.cwd()),
      ["-m", "ascend_adapter.collector", "--once"],
      {
        timeout: 6000,
        env: {
          ...process.env,
          PYTHONPATH: resolve("python"),
          STUDIO_DATA: root,
          STUDIO_MODE: "fake",
          STUDIO_TELEMETRY_URL: address,
          STUDIO_TELEMETRY_TOKEN: config.telemetryToken,
        },
      },
    );
    expect(await repo.getDevice("fake-0")).toMatchObject({
      source: "fake",
      online: true,
    });
    expect(await repo.getDevice("host")).toMatchObject({
      source: "host",
      online: true,
    });
    const samples = await repo.listLatestMetrics("fake-0");
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "npu.utilization",
        source: "fake",
        availability: "available",
        unit: "%",
      }),
    );
    const memory = (await repo.listLatestMetrics("host")).find(
      (sample) => sample.name === "host.memory",
    );
    expect(memory).toMatchObject({ source: "host", availability: "available" });
    expect(memory?.value).toBeGreaterThan(0);
  } finally {
    await app.close();
    rmSync(root, { recursive: true });
  }
});

it("reports an unsupported real workload without restarting or substituting synthetic evidence", async () => {
  const fx = await startStudio({ mode: "ascend" });
  try {
    const run = await fx.run({
      operator: "not-a-vector-add",
      device_id: "ascend-0",
    });
    const ended = await eventually(() => {
      const row = fx.repo().getRun(run.id);
      return row?.status === "FAILED" ? row : undefined;
    }, "real worker precondition failure");
    expect(ended.mode).toBe("ascend");
    expect(ended.reason).toContain("supports vector-add");
    expect(
      await fx.repo().listExperiments(run.id, { limit: 10, offset: 0 }),
    ).toEqual([]);
    expect(fx.runHost(run.id, 2)).toBeUndefined();
  } finally {
    await fx.close();
  }
}, 10000);
