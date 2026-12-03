import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createApp } from "../../apps/api/src/app";
import type { RunRow } from "../../apps/api/src/domain/model";
import {
  isHostAlive,
  readHost,
  signalHost,
} from "../../apps/supervisor/src/host/index";
import { defaultConfig, settings } from "../../packages/shared/src/config";
import type { StudioConfig } from "../../packages/shared/src/config";
import { connectSupervisor } from "../../packages/shared/src/ipc";

export async function eventually<T>(
  query: () => Promise<T | undefined> | T | undefined,
  label: string,
  timeout = 5000,
): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await query();
    if (value !== undefined) return value;
    if (Date.now() >= end) throw new Error("Timed out: " + label);
    await sleep(45);
  }
}

export async function startStudio(
  options: {
    fakeStep?: string;
    serveWeb?: boolean;
    heartbeatTimeout?: number;
    mode?: "fake" | "ascend";
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "studio-process-"));
  const config = settings({
    STUDIO_DATA: root,
    STUDIO_MODE: options.mode,
    STUDIO_OPERATOR_TOKEN: randomUUID(),
    STUDIO_TELEMETRY_TOKEN: randomUUID(),
  });
  let backend = createApp(config, { serveWeb: options.serveWeb ?? false });
  const base = await backend.app.listen({ host: "127.0.0.1", port: 0 });
  let listening = true;
  const port = new URL(base).port;
  const ipc = connectSupervisor(config.socket);
  const logs: string[] = [];
  let supervisor: ChildProcess | undefined;
  let ended: Promise<unknown> | undefined;
  const env = {
    ...process.env,
    STUDIO_DATA: root,
    STUDIO_HOST: "127.0.0.1",
    STUDIO_PORT: port,
    STUDIO_MODE: config.mode,
    STUDIO_SOCKET: config.socket,
    STUDIO_ASCEND_WORKER_MODULE: undefined,
    STUDIO_ASCEND_WORKER_PATH: undefined,
    STUDIO_CDISTGRAD_AUTO_DEVICES: undefined,
    STUDIO_TELEMETRY_URL: base,
    STUDIO_TELEMETRY_TOKEN: config.telemetryToken,
    STUDIO_OPERATOR_TOKEN: config.operatorToken,
    STUDIO_FAKE_STEP_SECONDS: options.fakeStep ?? "0.04",
    STUDIO_HEARTBEAT_TIMEOUT_MS: options.heartbeatTimeout?.toString(),
    STUDIO_DEVICE_LOCK_DIR: join(root, "locks"),
  };
  async function startSupervisor() {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "apps/supervisor/src/main.ts"],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    supervisor = child;
    ended = new Promise((resolve) => child.once("close", resolve));
    const collect = (chunk: Buffer) => {
      logs.push(chunk.toString("utf8"));
      if (logs.length > 40) logs.shift();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    await eventually(
      async () => {
        if (child.exitCode !== null || child.signalCode)
          throw new Error("Supervisor exited: " + logs.join(""));
        return (await ipc({ action: "health" })).ok ? true : undefined;
      },
      "Supervisor Unix socket ready",
      6500,
    );
  }
  async function stopSupervisor(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
    supervisor?.kill(signal);
    await ended;
    supervisor = undefined;
  }
  async function stopBackend() {
    if (listening) {
      await backend.app.close();
      listening = false;
    }
  }
  async function startBackend() {
    if (listening) return;
    backend = createApp(config, { serveWeb: options.serveWeb ?? false });
    await backend.app.listen({ host: "127.0.0.1", port: Number(port) });
    listening = true;
  }
  const headers = { authorization: "Bearer " + config.operatorToken };
  const post = (path: string, body: unknown) =>
    fetch(base + "/api/v1" + path, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  async function run(patch: Partial<StudioConfig> = {}) {
    const response = await post("/runs", {
      config: { ...defaultConfig, ...patch },
    });
    if (!response.ok)
      throw new Error("Run start failed: " + (await response.text()));
    return (await response.json()) as RunRow;
  }
  const runPath = (id: string) => join(root, "supervisor", "runs", id);
  const runHost = (id: string, attempt = 1) =>
    readHost(join(runPath(id), "worker", String(attempt)));
  async function close() {
    try {
      await startBackend();
      const runs = backend.repo.listRuns({ limit: 100, offset: 0 });
      for (const row of runs)
        if (["QUEUED", "PAUSED", "RUNNING"].includes(row.status))
          await ipc({ action: "stop", run_id: row.id });
      for (const row of runs) {
        for (const type of ["worker", "relay"]) {
          const dir = join(runPath(row.id), type);
          let attempts: string[];
          try {
            attempts = readdirSync(dir);
          } catch {
            continue;
          }
          for (const attempt of attempts) {
            const host = readHost(join(dir, attempt));
            if (host && isHostAlive(host) && type === "worker") {
              await eventually(
                () => (isHostAlive(host) ? undefined : true),
                "worker process exits on cleanup",
                1500,
              ).catch(() => {
                signalHost(host, "SIGKILL");
              });
            }
          }
        }
      }
      await stopSupervisor();
      // Any in-flight relay child is independent of the Supervisor. Finish it before removing its files.
      for (const row of runs) {
        const dir = join(runPath(row.id), "relay");
        let attempts: string[];
        try {
          attempts = readdirSync(dir);
        } catch {
          continue;
        }
        for (const attempt of attempts) {
          const host = readHost(join(dir, attempt));
          if (host && isHostAlive(host)) {
            await eventually(
              () => (isHostAlive(host) ? undefined : true),
              "relay process exits on cleanup",
              2300,
            ).catch(() => signalHost(host, "SIGKILL"));
          }
        }
      }
    } finally {
      await stopBackend();
      rmSync(root, { recursive: true, force: true });
    }
  }
  try {
    await startSupervisor();
  } catch (error) {
    await stopSupervisor();
    await stopBackend();
    rmSync(root, { recursive: true });
    throw error;
  }
  return {
    base,
    root,
    logs,
    ipc,
    headers,
    operatorToken: config.operatorToken,
    run,
    runHost,
    runPath,
    post,
    close,
    stopBackend,
    startBackend,
    stopSupervisor,
    startSupervisor,
    repo: () => backend.repo,
  };
}
