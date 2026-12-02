import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { identifier, studioConfig } from "../../../packages/shared/src/config";

export const control = z.strictObject({
  mode: z.enum(["running", "paused"]),
  revision: z.number().int().nonnegative(),
});
export const pulse = z.object({
  pid: z.number().int().positive(),
  timestamp: z.number().positive(),
});
const terminal = z.object({
  type: z.enum(["run.stopped", "run.failed"]),
  reason: z.string().min(1).max(500),
});
const state = z.strictObject({
  id: identifier,
  config: studioConfig,
  mode: z.enum(["fake", "ascend"]),
  created: z.number().nonnegative(),
  stage: z.enum(["worker", "relay", "done"]),
  attempt: z.number().int().positive(),
  launchAt: z.number().nonnegative(),
  retryAfter: z.number().nonnegative(),
  control,
  stopping: terminal.optional(),
  restartFor: z.string().optional(),
  signalAt: z.number().nonnegative(),
  deliveryError: z.string().optional(),
});
export type RunLease = z.infer<typeof state>;
export type Terminal = z.infer<typeof terminal>;

export function readJson(path: string): unknown {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 65536)
      throw new Error("Unexpected state file type or size: " + path);
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}
export function atomicJson(path: string, value: unknown) {
  const temp = join(dirname(path), "." + randomUUID());
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(temp, path);
    const directory = openSync(
      dirname(path),
      constants.O_RDONLY | constants.O_DIRECTORY,
    );
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
export class LeaseStore {
  private readonly root: string;
  readonly locks: string;
  constructor(
    base: string,
    locks: string,
    private readonly workRoot: string,
  ) {
    this.root = join(base, "runs");
    this.locks = locks;
    for (const dir of [this.root, this.locks, this.workRoot])
      mkdirSync(dir, { mode: 0o700, recursive: true });
  }
  private dir(id: string) {
    return join(this.root, id);
  }
  workspace(id: string) {
    return join(this.workRoot, id);
  }
  attempt(run: RunLease) {
    return join(this.dir(run.id), run.stage, String(run.attempt));
  }
  pruneRelays(run: RunLease) {
    if (run.stage === "relay" && run.attempt > 4)
      rmSync(join(this.dir(run.id), "relay", String(run.attempt - 4)), {
        recursive: true,
        force: true,
      });
  }
  save(run: RunLease) {
    atomicJson(join(this.dir(run.id), "state.json"), run);
  }
  load(id: string): RunLease | undefined {
    const content = readJson(join(this.dir(id), "state.json"));
    if (content === undefined) return undefined;
    const run = state.parse(content);
    if (run.id !== id)
      throw new Error("Run lease ID does not match state directory");
    return run;
  }
  create(run: RunLease) {
    mkdirSync(this.dir(run.id), { mode: 0o700, recursive: true });
    mkdirSync(this.workspace(run.id), { mode: 0o700, recursive: true });
    this.save(run);
  }
  restore() {
    const runs = new Map<string, RunLease>();
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !identifier.safeParse(entry.name).success)
        continue;
      const run = this.load(entry.name);
      if (run && run.stage !== "done") runs.set(run.id, run);
    }
    return runs;
  }
}
