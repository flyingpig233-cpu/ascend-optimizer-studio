import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { serveCompileBroker } from "./compiler";
import type { HostLaunch, HostSpec } from "./index";
import { acquireLock, bubblewrapPath, lockConflict } from "./linux";
import { RotatingLog } from "./log";
import { sandbox } from "./sandbox";
import { identifyProcess, isHostAlive, signalHost, writeMarker } from "./state";
import type { HostExit, HostIdentity } from "./state";

type Outcome = Omit<HostExit, "endedAt">;
const graceMs = 2000;

async function runSandbox(
  spec: HostSpec,
  integration: NodeJS.ProcessEnv,
  stop: AbortSignal,
): Promise<Outcome> {
  const cancelled = () =>
    stop.aborted || existsSync(join(spec.attemptDir, "cancelled"));
  const beforeStart: Outcome = {
    code: null,
    signal: "SIGTERM",
    reason: "Cancelled before starting the worker",
  };
  if (cancelled()) return beforeStart;
  const command = bubblewrapPath();

  const logs: RotatingLog[] = [];
  let device: number | undefined;
  let failure: string | undefined;
  try {
    const secret = Buffer.from(spec.telemetryToken);
    const stdout = new RotatingLog(join(spec.attemptDir, "stdout.log"), secret);
    logs.push(stdout);
    const stderr = new RotatingLog(join(spec.attemptDir, "stderr.log"), secret);
    logs.push(stderr);
    if (spec.purpose === "run") {
      mkdirSync(dirname(spec.deviceLockPath), { recursive: true, mode: 0o700 });
      device = openSync(
        spec.deviceLockPath,
        constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
        0o600,
      );
      if (!(await acquireLock(device, "--nonblock")))
        return {
          code: lockConflict,
          signal: null,
          reason: "Device is already in use",
        };
    }
    const box = sandbox(spec, integration, device !== undefined);
    if (cancelled()) return beforeStart;
    const child = spawn(
      command,
      ["--args", "3", "--", box.python, "-m", box.module],
      {
        env: {},
        detached: true,
        stdio: [
          box.compileBundle ? "pipe" : "ignore",
          "pipe",
          "pipe",
          "pipe",
          "pipe",
          device ?? "ignore",
        ],
      },
    );
    // Bubblewrap keeps the lease through coordinator shutdown. Auto also holds
    // the host copy until its independent native stage has been reaped.
    if (device !== undefined && !box.auto) {
      closeSync(device);
      device = undefined;
    }
    const monitor =
      child.pid === undefined ? undefined : identifyProcess(child.pid);
    const brokerStop = box.compileBundle ? new AbortController() : undefined;
    let worker: HostIdentity | undefined;
    let terminating = false;
    let timer: NodeJS.Timeout | undefined;
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      brokerStop?.abort();
      if (worker) signalHost(worker, "SIGTERM");
      timer = setTimeout(() => {
        if (worker && signalHost(worker, "SIGKILL")) return;
        if (!monitor || !isHostAlive(monitor)) return;
        try {
          process.kill(-monitor.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }, graceMs);
    };
    stop.addEventListener("abort", terminate, { once: true });
    if (stop.aborted) terminate();

    const args = child.stdio[3] as Writable;
    args.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") {
        failure ??= "Could not configure worker sandbox";
        terminate();
      }
    });
    args.end(box.options);
    const info = child.stdio[4] as Readable;
    let status = "";
    info.setEncoding("utf8");
    info.on("data", (chunk: string) => {
      status += chunk;
    });
    info.once("end", () => {
      if (!status) return;
      let pid: unknown;
      try {
        pid = JSON.parse(status)?.["child-pid"];
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (typeof pid === "number" && child.pid !== undefined)
        worker = identifyProcess(pid, child.pid);
      if (terminating && worker) signalHost(worker, "SIGTERM");
    });
    info.on("error", () => {
      failure ??= "Could not identify sandbox process";
      terminate();
    });
    let broker: Promise<void> | undefined;
    if (box.compileBundle && brokerStop) {
      const requests = child.stdout!;
      const replies = child.stdin!;
      const brokerFailed = (error: NodeJS.ErrnoException) => {
        if (
          brokerStop.signal.aborted ||
          error.code === "EPIPE" ||
          error.code === "ECONNRESET" ||
          error.code === "ERR_STREAM_DESTROYED"
        )
          return;
        failure ??= "CdistGrad native broker failed";
        terminate();
      };
      replies.on("error", brokerFailed);
      child.once("exit", () => brokerStop.abort());
      broker = serveCompileBroker(
        command,
        spec,
        integration,
        box.compileBundle,
        requests,
        replies,
        brokerStop.signal,
        device,
      ).catch(brokerFailed);
    }
    const workerLogs: [Readable, RotatingLog][] = [[child.stderr!, stderr]];
    if (!broker) workerLogs.push([child.stdout!, stdout]);
    for (const [stream, log] of workerLogs) {
      stream.on("data", (chunk: Buffer) => {
        if (failure) return;
        try {
          log.write(chunk);
        } catch {
          failure = "Could not write worker logs";
          terminate();
        }
      });
      stream.on("error", () => {
        failure ??= "Could not read worker logs";
        terminate();
      });
    }
    try {
      const [code, signal] = (await once(child, "close")) as [
        number | null,
        NodeJS.Signals | null,
      ];
      if (failure) return { code: 1, signal, reason: failure };
      // Status 73 is reserved for our lock acquisition, not a worker's exit status.
      if (code === lockConflict)
        return { code: 1, signal, reason: `Worker exited with status ${code}` };
      return { code, signal };
    } finally {
      clearTimeout(timer);
      stop.removeEventListener("abort", terminate);
      brokerStop?.abort();
      await broker;
    }
  } finally {
    if (device !== undefined) closeSync(device);
    for (const log of logs) log.close();
  }
}

// Inherited descriptors: 3 holds the attempt reservation; 4 is the anonymous spec; 5 acknowledges publication.
const { spec, integration } = JSON.parse(
  readFileSync("/proc/self/fd/4", "utf8"),
) as HostLaunch;
closeSync(4);
const stop = new AbortController();
process.on("SIGTERM", () => stop.abort());
const identity = identifyProcess(process.pid);
if (!identity) throw new Error("Could not identify detached host");
writeMarker(spec.attemptDir, "host.json", identity);
closeSync(3);
try {
  writeSync(5, "1");
} catch (error) {
  // The supervisor is allowed to die between fork and acknowledgement.
  const { code } = error as NodeJS.ErrnoException;
  if (code !== "EPIPE" && code !== "ECONNRESET") throw error;
} finally {
  closeSync(5);
}

let outcome: Outcome;
try {
  outcome = await runSandbox(spec, integration, stop.signal);
} catch (error) {
  const message =
    error instanceof Error ? error.message : "Could not run worker sandbox";
  outcome = {
    code: 1,
    signal: null,
    reason: spec.telemetryToken
      ? message.replaceAll(spec.telemetryToken, "[redacted]")
      : message,
  };
}
writeMarker(spec.attemptDir, "exit.json", { ...outcome, endedAt: Date.now() });
