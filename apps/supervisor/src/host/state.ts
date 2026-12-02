import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export interface HostIdentity {
  pid: number;
  startTicks: string;
  bootId: string;
  launchedAt: number;
}

export interface HostExit {
  code: number | null;
  signal: string | null;
  endedAt: number;
  reason?: string;
}

function marker(
  attemptDir: string,
  name: string,
): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(
      readFileSync(join(attemptDir, name), "utf8"),
    );
    if (value && typeof value === "object")
      return value as Record<string, unknown>;
  } catch (error) {
    if (
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    )
      throw error;
  }
  return undefined;
}

export function readHost(attemptDir: string): HostIdentity | undefined {
  const value = marker(attemptDir, "host.json");
  if (
    !value ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    typeof value.startTicks !== "string" ||
    !/^\d+$/.test(value.startTicks) ||
    typeof value.bootId !== "string" ||
    typeof value.launchedAt !== "number" ||
    !Number.isFinite(value.launchedAt)
  )
    return undefined;
  return {
    pid: value.pid,
    startTicks: value.startTicks,
    bootId: value.bootId,
    launchedAt: value.launchedAt,
  };
}

export function readExit(attemptDir: string): HostExit | undefined {
  const value = marker(attemptDir, "exit.json");
  if (
    !value ||
    (value.code !== null &&
      (typeof value.code !== "number" || !Number.isInteger(value.code))) ||
    (value.signal !== null && typeof value.signal !== "string") ||
    typeof value.endedAt !== "number" ||
    !Number.isFinite(value.endedAt) ||
    (value.reason !== undefined && typeof value.reason !== "string")
  )
    return undefined;
  return {
    code: value.code,
    signal: value.signal,
    endedAt: value.endedAt,
    ...(value.reason === undefined ? {} : { reason: value.reason }),
  };
}

export function writeMarker(
  attemptDir: string,
  name: "host.json" | "exit.json",
  value: HostIdentity | HostExit,
): void {
  const temp = join(attemptDir, `.${name}.${randomUUID()}`);
  const file = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(file, JSON.stringify(value) + "\n");
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temp, join(attemptDir, name));
    const dir = openSync(attemptDir, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

function processStart(pid: number, parent?: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The parenthesized executable name can itself contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (parent !== undefined && fields[1] !== String(parent)) return undefined;
    if (fields[0] !== "Z" && fields[0] !== "X") return fields[19]; // field 22: starttime
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES") throw error;
  }
  return undefined;
}

let bootId: string | undefined;
function currentBootId(): string {
  return (bootId ??= readFileSync(
    "/proc/sys/kernel/random/boot_id",
    "utf8",
  ).trim());
}

export function identifyProcess(
  pid: number,
  parent?: number,
): HostIdentity | undefined {
  const startTicks = processStart(pid, parent);
  if (startTicks)
    return { pid, startTicks, bootId: currentBootId(), launchedAt: Date.now() };
  return undefined;
}

export function isHostAlive(identity: HostIdentity): boolean {
  if (identity.bootId !== currentBootId()) return false;
  const startTicks = processStart(identity.pid);
  return startTicks !== undefined && startTicks === identity.startTicks;
}

export function signalHost(
  identity: HostIdentity,
  signal: "SIGTERM" | "SIGKILL",
): boolean {
  if (!isHostAlive(identity)) return false;
  try {
    return process.kill(identity.pid, signal);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw error;
  }
}
