import { spawnSync } from "node:child_process";
import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { isHostAlive, signalHost } from "../../apps/supervisor/src/host/index";
import { defaultConfig } from "../../packages/shared/src/config";
import { cdistGradAutoOperator } from "../../packages/shared/src/workloads";
import { eventually, startStudio } from "../support/studio";

it("keeps automatic CdistGrad off unreserved hardware at HTTP and Supervisor admission", async () => {
  const fx = await startStudio({ mode: "ascend" });
  const config = {
    ...defaultConfig,
    operator: cdistGradAutoOperator,
    device_id: "ascend-3",
    agent_model: "opencode-go/test",
    benchmark: {
      ...defaultConfig.benchmark,
      dtype: "float32" as const,
      shapes: [[1, 3, 17, 8]],
    },
  };
  try {
    for (const shapes of [
      [[3, 17, 7]],
      [[1, 1, 1, 4097]],
      [[2, 32, 1024, 128]],
    ]) {
      const response = await fx.post("/runs", {
        config: { ...config, benchmark: { ...config.benchmark, shapes } },
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        issues: [
          expect.objectContaining({ path: ["config", "benchmark", "shapes"] }),
        ],
      });
    }
    const response = await fx.post("/runs", { config });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("Studio-reserved");
    expect(fx.repo().listRuns({ limit: 20, offset: 0 })).toEqual([]);
    expect(
      await fx.ipc({
        action: "start",
        run_id: "unreserved-auto",
        mode: "ascend",
        config,
      }),
    ).toMatchObject({ ok: false, statusCode: 409 });
  } finally {
    await fx.close();
  }
});

it("guards one device, controls a running worker, then reattaches after supervisor and backend restart", async () => {
  const fx = await startStudio({ fakeStep: "0.08" });
  try {
    expect(statSync(join(fx.root, "supervisor.sock")).mode & 0o777).toBe(0o600);
    const run = await fx.run({ max_iterations: 2 });
    const state = (expected: string) =>
      eventually(
        () => {
          const current = fx.repo().getRun(run.id);
          return current?.status === expected ? current : undefined;
        },
        expected,
        8500,
      );
    await state("RUNNING");
    const original = await eventually(
      () => fx.runHost(run.id),
      "detached host identity",
    );
    const probeLock = () =>
      spawnSync("flock", [
        "-n",
        "-E",
        "73",
        join(fx.root, "locks", "fake-0.lock"),
        "true",
      ]).status;
    expect(probeLock()).toBe(73);
    const collision = await fx.post("/runs", { config: defaultConfig });
    expect(collision.status).toBe(409);
    expect((await collision.json()).error).toMatch(/leased/);
    const cmd = (command: string) =>
      fx.post(`/runs/${run.id}/commands`, { command });
    expect((await cmd("pause")).status).toBe(202);
    const paused = await state("PAUSED");
    await sleep(220);
    expect(fx.repo().getRun(run.id)?.phase).toBe(paused.phase);

    await fx.stopSupervisor("SIGKILL");
    expect(isHostAlive(original)).toBe(true);
    await fx.startSupervisor();
    expect(fx.runHost(run.id)).toEqual(original);
    expect((await cmd("resume")).status).toBe(202);
    await state("RUNNING");
    await fx.stopBackend();
    const heartbeat = join(fx.root, "runs", run.id, "heartbeat.json");
    const initialPulse = statSync(heartbeat).mtimeMs;
    await eventually(
      () => (statSync(heartbeat).mtimeMs > initialPulse ? true : undefined),
      "worker heartbeat during API downtime",
    );
    expect(isHostAlive(original)).toBe(true);
    await fx.startBackend();
    const completed = await state("COMPLETED");
    expect(completed.completed_iterations).toBe(2);
    const rows = fx.repo().eventsAfter(0, 2000, run.id);
    const relevant = rows
      .map(({ event }) => event.event_type)
      .filter((type) =>
        ["run.started", "run.paused", "run.resumed", "run.completed"].includes(
          type,
        ),
      );
    expect(relevant).toEqual([
      "run.started",
      "run.paused",
      "run.resumed",
      "run.completed",
    ]);
    await eventually(
      () => (probeLock() === 0 ? true : undefined),
      "operating system lease released",
    );
  } finally {
    await fx.close();
  }
}, 18000);

it("restarts an abruptly killed worker without duplicating a partial iteration, and stops on command", async () => {
  const fx = await startStudio({ fakeStep: "0.055" });
  try {
    const run = await fx.run({ max_iterations: 2 });
    const original = await eventually(
      () => fx.runHost(run.id),
      "first worker host",
    );
    await eventually(
      () => fx.repo().getRun(run.id)?.current_experiment_id ?? undefined,
      "partially executed experiment",
    );
    expect(signalHost(original, "SIGKILL")).toBe(true);
    const replacement = await eventually(
      () => fx.runHost(run.id, 2),
      "second worker host",
    );
    expect(replacement.pid).not.toBe(original.pid);
    await eventually(
      () => (isHostAlive(replacement) ? true : undefined),
      "restored worker active",
    );
    const stopped = await fx.post(`/runs/${run.id}/commands`, {
      command: "stop",
    });
    expect(stopped.status).toBe(202);
    const terminal = await eventually(
      () => {
        const row = fx.repo().getRun(run.id);
        return row?.status === "STOPPED" ? row : undefined;
      },
      "terminal state drained",
      7000,
    );
    expect(terminal.reason).toBe("Stopped by operator");
    const starts = fx
      .repo()
      .eventsAfter(0, 1000, run.id)
      .filter(
        ({ event }) =>
          event.event_type === "iteration.started" &&
          event.payload.number === 1,
      );
    expect(starts).toHaveLength(1);
    expect(isHostAlive(replacement)).toBe(false);
  } finally {
    await fx.close();
  }
}, 15000);

it("terminates a workload whose elapsed wall time reaches the configured deadline", async () => {
  const fx = await startStudio({ fakeStep: "0.19" });
  try {
    const run = await fx.run({ max_runtime_seconds: 2, max_iterations: 3 });
    const terminal = await eventually(
      () => {
        const row = fx.repo().getRun(run.id);
        return row?.status === "FAILED" ? row : undefined;
      },
      "maximum runtime enforced",
      9000,
    );
    expect(terminal.reason).toBe("Maximum runtime reached");
    const lease = await eventually(() => {
      const state = JSON.parse(
        readFileSync(join(fx.runPath(run.id), "state.json"), "utf8"),
      ) as { stage: string };
      return state.stage === "done" ? state : undefined;
    }, "reaped timed-out worker");
    expect(lease.stage).toBe("done");
  } finally {
    await fx.close();
  }
}, 14000);

function workerPidUnder(parent: number): number | undefined {
  try {
    const args = readFileSync(`/proc/${parent}/cmdline`, "utf8").split("\0");
    if (
      /\/python(?:[\d.]*)$/.test(args[0] ?? "") &&
      args[1] === "-m" &&
      args[2] === "agent.fake_agent"
    )
      return parent;
    const children = readFileSync(
      `/proc/${parent}/task/${parent}/children`,
      "utf8",
    ).trim();
    for (const child of children ? children.split(/\s+/) : []) {
      const found = workerPidUnder(Number(child));
      if (found) return found;
    }
  } catch {
    /* Children can exit between procfs reads. */
  }
}

it("detects an unresponsive worker from its heartbeat and restarts it", async () => {
  const fx = await startStudio({ fakeStep: "0.14", heartbeatTimeout: 1500 });
  try {
    const run = await fx.run({ max_iterations: 2 });
    const host = await eventually(
      () => fx.runHost(run.id),
      "running host marker",
    );
    await eventually(
      () => fx.repo().getRun(run.id)?.heartbeat_at ?? undefined,
      "initial heartbeat",
    );
    const pid = await eventually(
      () => workerPidUnder(host.pid),
      "isolated Python worker",
    );
    process.kill(pid, "SIGSTOP");
    const replacement = await eventually(
      () => fx.runHost(run.id, 2),
      "worker restarted by watchdog",
      8500,
    );
    expect(replacement.pid).not.toBe(host.pid);
    expect(fx.logs.join("")).toContain("Worker heartbeat expired");
  } finally {
    await fx.close();
  }
}, 14000);

it("recovers a queued launch after the API and Supervisor were unavailable", async () => {
  const fx = await startStudio({ fakeStep: "0.01" });
  try {
    await fx.stopSupervisor();
    const run = await fx.run({ max_iterations: 1 });
    expect(run.status).toBe("QUEUED");
    expect(fx.runHost(run.id)).toBeUndefined();
    await fx.stopBackend();
    await fx.startBackend();
    await fx.startSupervisor();
    await eventually(
      () =>
        fx.repo().getRun(run.id)?.status === "COMPLETED" ? true : undefined,
      "queued intent recovered",
      8500,
    );
    const starts = fx
      .repo()
      .eventsAfter(0, 1000, run.id)
      .filter(({ event }) => event.event_type === "run.started");
    expect(starts).toHaveLength(1);
    expect(fx.runHost(run.id, 2)).toBeUndefined();
  } finally {
    await fx.close();
  }
}, 13000);
