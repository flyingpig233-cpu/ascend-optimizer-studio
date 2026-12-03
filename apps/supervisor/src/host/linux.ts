import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants } from "node:fs";
import { isAbsolute, join } from "node:path";

export const systemPath = ["/usr/bin", "/bin", "/usr/local/bin"];
export const lockConflict = 73;

export function findExecutable(name: string): string {
  for (const dir of systemPath) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "EACCES" && code !== "ENOTDIR")
        throw error;
    }
  }
  throw new Error(`Required executable ${name} was not found`);
}

export function bubblewrapPath(): string {
  const configured = process.env.STUDIO_BWRAP;
  if (configured === undefined) return findExecutable("bwrap");
  if (!isAbsolute(configured))
    throw new Error("STUDIO_BWRAP must be an absolute path");
  return configured;
}

// flock(2) locks the open file description inherited here, not the utility's PID.
export async function acquireLock(
  fd: number,
  options: "--nonblock" | ["--timeout", string],
): Promise<boolean> {
  const command = findExecutable("flock");
  const args = [
    "--exclusive",
    "--conflict-exit-code",
    String(lockConflict),
    ...(typeof options === "string" ? [options] : options),
    "3",
  ];
  const child = spawn(command, args, {
    env: {},
    stdio: ["ignore", "ignore", "ignore", fd],
  });
  const [code] = await once(child, "exit");
  if (code === 0) return true;
  if (code === lockConflict) return false;
  throw new Error("Could not acquire filesystem lock");
}
