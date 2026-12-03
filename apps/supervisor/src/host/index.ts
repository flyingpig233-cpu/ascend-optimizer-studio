import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { StudioConfig } from "../../../../packages/shared/src/config";
import { acquireLock } from "./linux";
import { captureAscendEnv } from "./sandbox";

export { isHostAlive, readExit, readHost, signalHost } from "./state";
export type { HostExit, HostIdentity } from "./state";

export interface HostSpec {
  projectRoot: string;
  attemptDir: string;
  workspace: string;
  dataRoot: string;
  deviceLockPath: string;
  runId: string;
  config: StudioConfig;
  mode: "fake" | "ascend";
  python: string;
  telemetryUrl: string;
  telemetryToken: string;
  purpose: "run" | "relay";
  terminal?: { type: "run.failed" | "run.stopped"; reason: string };
  fakeStepSeconds?: string;
}

export interface HostLaunch {
  spec: HostSpec;
  integration: NodeJS.ProcessEnv;
}

export async function launchHost(spec: HostSpec): Promise<void> {
  spec = {
    ...spec,
    projectRoot: resolve(spec.projectRoot),
    attemptDir: resolve(spec.attemptDir),
    workspace: resolve(spec.workspace),
    dataRoot: resolve(spec.dataRoot),
    deviceLockPath: resolve(spec.deviceLockPath),
  };
  mkdirSync(spec.attemptDir, { recursive: true, mode: 0o700 });
  // Never remove this inode: separate open file descriptions must contend for the same lock.
  const lock = openSync(
    join(spec.attemptDir, ".host.lock"),
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!(await acquireLock(lock, ["--timeout", "5"])))
      throw new Error("Run attempt is still starting");
    if (
      existsSync(join(spec.attemptDir, "host.json")) ||
      existsSync(join(spec.attemptDir, "exit.json"))
    )
      return;

    const temporary = join(spec.attemptDir, `.launch.${randomUUID()}`);
    const payload = openSync(temporary, "wx+", 0o600);
    try {
      // Unlink before adding credentials. Only the inherited descriptor carries the launch payload.
      unlinkSync(temporary);
      const launch: HostLaunch = { spec, integration: captureAscendEnv(spec) };
      writeFileSync(payload, JSON.stringify(launch));
      const executable = fileURLToPath(new URL("./runner.ts", import.meta.url));
      const child = spawn(process.execPath, ["--import", "tsx", executable], {
        cwd: spec.projectRoot,
        env: { STUDIO_BWRAP: process.env.STUDIO_BWRAP },
        detached: true,
        stdio: ["ignore", "ignore", "ignore", lock, payload, "pipe"],
      });
      await once(child, "spawn");
      child.unref();
      // The arm's-length host releases its copy of the lock only after publishing host.json.
      const acknowledgement = child.stdio.at(5);
      if (!(acknowledgement instanceof Readable))
        throw new Error("Missing detached host acknowledgement pipe");
      for await (const chunk of acknowledgement) if (chunk.length) return;
      throw new Error("Detached host exited before publishing its identity");
    } finally {
      closeSync(payload);
    }
  } finally {
    closeSync(lock);
  }
}
