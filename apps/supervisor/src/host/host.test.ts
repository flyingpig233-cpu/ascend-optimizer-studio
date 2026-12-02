import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { defaultConfig } from "../../../../packages/shared/src/config";
import {
  isHostAlive,
  launchHost,
  readExit,
  readHost,
  signalHost,
} from "./index";
import { RotatingLog } from "./log";

const token = "test-worker-telemetry-token";

test.skipIf(process.platform !== "linux")(
  "gives the worker only its workspace and scoped credentials",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "studio-host-"));
    const dataRoot = join(root, "data");
    const workspace = join(dataRoot, "workspace");
    const attemptDir = join(dataRoot, "attempt");
    const integration = join(root, "integration");
    const secretFile = join(dataRoot, "supervisor-secret");
    try {
      mkdirSync(workspace, { recursive: true });
      mkdirSync(integration);
      writeFileSync(secretFile, "operator credential");
      writeFileSync(
        join(integration, "studio_probe.py"),
        `
import json, os
from pathlib import Path

workspace = Path(os.environ["STUDIO_WORK_DIR"])
outcome = {
    "readOnlySource": bool(os.statvfs("/studio/python").f_flag & os.ST_RDONLY),
    "readableSchema": Path("/studio/packages/contracts/telemetry-v1.schema.json").is_file(),
    "hostProjectVisible": Path(${JSON.stringify(join(process.cwd(), "package.json"))}).exists(),
    "hostDataVisible": Path(${JSON.stringify(secretFile)}).exists(),
    "attemptVisible": Path(${JSON.stringify(attemptDir)}).exists(),
    "operatorTokenVisible": "STUDIO_OPERATOR_TOKEN" in os.environ,
    "hasRunToken": os.environ.get("STUDIO_TELEMETRY_TOKEN") == ${JSON.stringify(token)},
}
(workspace / "probe.json").write_text(json.dumps(outcome))
print(os.environ["STUDIO_TELEMETRY_TOKEN"])
`,
      );
      vi.stubEnv("STUDIO_ASCEND_WORKER_MODULE", "studio_probe");
      vi.stubEnv("STUDIO_ASCEND_WORKER_PATH", integration);
      vi.stubEnv("STUDIO_OPERATOR_TOKEN", "test-operator-token");
      await launchHost({
        projectRoot: process.cwd(),
        dataRoot,
        workspace,
        attemptDir,
        deviceLockPath: join(dataRoot, "device.lock"),
        runId: "sandbox-probe",
        config: defaultConfig,
        mode: "ascend",
        python: "python3",
        telemetryUrl: "http://127.0.0.1:1",
        telemetryToken: token,
        purpose: "run",
      });
      const deadline = Date.now() + 3000;
      let exit = readExit(attemptDir);
      while (!exit && Date.now() < deadline) {
        await sleep(20);
        exit = readExit(attemptDir);
      }
      const stderr = join(attemptDir, "stderr.log");
      expect(
        exit?.code,
        exit?.reason ??
          (existsSync(stderr) ? readFileSync(stderr, "utf8") : undefined),
      ).toBe(0);
      expect(
        JSON.parse(readFileSync(join(workspace, "probe.json"), "utf8")),
      ).toEqual({
        readOnlySource: true,
        readableSchema: true,
        hostProjectVisible: false,
        hostDataVisible: false,
        attemptVisible: false,
        operatorTokenVisible: false,
        hasRunToken: true,
      });
      expect(readFileSync(join(attemptDir, "stdout.log"), "utf8")).toBe(
        "[redacted]\n",
      );
    } finally {
      vi.unstubAllEnvs();
      const identity = readHost(attemptDir);
      if (identity && isHostAlive(identity)) signalHost(identity, "SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("retains bounded recent logs without leaking a token split across chunks", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-log-"));
  try {
    const path = join(dir, "stdout.log");
    const log = new RotatingLog(path, Buffer.from(token));
    try {
      log.write(Buffer.from("discarded-early-output\n"));
      const block = Buffer.alloc(64 * 1024, 0x78);
      for (let chunk = 0; chunk < 80; chunk++) log.write(block);
      log.write(Buffer.from(`before ${token.slice(0, 8)}`));
      log.write(Buffer.from(`${token.slice(8)} after\n`));
    } finally {
      log.close();
    }
    const entries = readdirSync(dir).sort();
    expect(entries).toEqual(["stdout.log", "stdout.log.1"]);
    expect(
      entries.reduce((size, name) => size + statSync(join(dir, name)).size, 0),
    ).toBeLessThanOrEqual(2 * 1024 * 1024);
    const output =
      readFileSync(`${path}.1`, "utf8") + readFileSync(path, "utf8");
    expect(output).not.toContain("discarded-early-output");
    expect(output).not.toContain(token);
    expect(output.endsWith("before [redacted] after\n")).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
