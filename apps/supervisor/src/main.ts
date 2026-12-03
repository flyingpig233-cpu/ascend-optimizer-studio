import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { settings } from "../../../packages/shared/src/config";
import { pythonFor } from "../../../packages/shared/src/python";
import { bubblewrapPath } from "./host/linux";
import { log } from "./log";
import { Manager } from "./manager";
import { acquireLeader, serve } from "./server";

function requireProgram(command: string, args: string[], hint: string) {
  const result = spawnSync(command, args, { stdio: "ignore", timeout: 4000 });
  if (result.status !== 0) throw new Error(hint);
}

async function main() {
  process.umask(0o077);
  const config = settings();
  const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const python = pythonFor(projectRoot);
  requireProgram(
    python,
    ["-c", "import jsonschema"],
    "Python with jsonschema is required. Install the Studio Python environment or set STUDIO_PYTHON.",
  );
  requireProgram(
    bubblewrapPath(),
    [
      "--unshare-user",
      "--disable-userns",
      "--ro-bind",
      "/",
      "/",
      "--",
      "/bin/true",
    ],
    "Bubblewrap with user namespaces must be available. The supervisor will not start unsandboxed workers.",
  );
  const heartbeatTimeoutMs = z.coerce
    .number()
    .int()
    .min(500)
    .max(120000)
    .optional()
    .parse(process.env.STUDIO_HEARTBEAT_TIMEOUT_MS);
  const release = await acquireLeader(
    join(config.root, "supervisor", "leader.lock"),
  );
  try {
    const manager = new Manager(config, projectRoot, {
      python,
      heartbeatTimeoutMs,
      deviceLocks: process.env.STUDIO_DEVICE_LOCK_DIR,
      fakeStepSeconds: process.env.STUDIO_FAKE_STEP_SECONDS,
    });
    const close = await serve(config.socket, manager);
    manager.watch();
    log("info", "supervisor ready", {
      mode: config.mode,
      socket: config.socket,
    });
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      try {
        await close();
        await manager.close();
      } finally {
        await release();
      }
    };
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(
        signal,
        () =>
          void shutdown().catch((error) => {
            log("error", "supervisor shutdown failed", {
              error: String(error),
            });
            process.exitCode = 1;
          }),
      );
  } catch (error) {
    await release();
    throw error;
  }
}

try {
  await main();
} catch (error) {
  log("error", "supervisor startup failed", { error: String(error) });
  process.exitCode = 1;
}
