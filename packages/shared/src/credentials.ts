import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  constants,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  closeSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const telemetryScopeHeader = "x-studio-run-id";
export function workerTelemetryToken(secret: string, runId: string) {
  return createHmac("sha256", secret)
    .update("studio.worker.v1\0")
    .update(runId)
    .digest("hex");
}

export function localCredential(
  root: string,
  kind: "operator" | "telemetry",
): string {
  const path = join(root, `.${kind}-token`);
  const read = () => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const value = readFileSync(fd, "utf8");
      if (!/^[a-f0-9]{64}$/.test(value))
        throw new Error(`Invalid local ${kind} credential file`);
      return value;
    } finally {
      closeSync(fd);
    }
  };
  try {
    return read();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  writeFileSync(temp, randomBytes(32).toString("hex"), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  try {
    linkSync(temp, path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
      throw error;
  } finally {
    unlinkSync(temp);
  }
  return read();
}
