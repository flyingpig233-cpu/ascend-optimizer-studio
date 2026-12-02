import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { settings } from "../packages/shared/src/config";
import { pythonFor } from "../packages/shared/src/python";

process.umask(0o077);
const config = settings();
const env = {
  ...process.env,
  STUDIO_DATA: config.root,
  STUDIO_OPERATOR_TOKEN: config.operatorToken,
  STUDIO_TELEMETRY_TOKEN: config.telemetryToken,
};
const services = new Map<string, ChildProcess>();
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of services.values()) child.kill("SIGTERM");
}
function start(
  name: string,
  args: string[],
  executable = process.execPath,
  overlaid?: NodeJS.ProcessEnv,
) {
  const child = spawn(executable, args, {
    env: overlaid ? { ...env, ...overlaid } : env,
    stdio: "inherit",
  });
  services.set(name, child);
  child.once("error", (error) => {
    console.error(name, error.message);
    stop(1);
  });
  child.once("exit", (code, signal) => {
    services.delete(name);
    if (!stopping) {
      console.error(`${name} exited (${code ?? signal})`);
      stop(1);
    }
  });
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => stop());
start("supervisor", ["--import", "tsx", "apps/supervisor/src/main.ts"]);
start("backend", ["--import", "tsx", "apps/api/src/main.ts"]);
start("dashboard", ["node_modules/vite/bin/vite.js", "apps/web"]);
if (process.env.STUDIO_COLLECTOR !== "0") {
  const python = resolve("python");
  start(
    "collector",
    ["-m", "ascend_adapter.collector"],
    pythonFor(process.cwd()),
    {
      PYTHONPATH: process.env.PYTHONPATH
        ? python + delimiter + process.env.PYTHONPATH
        : python,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONUNBUFFERED: "1",
      STUDIO_TELEMETRY_URL: config.telemetryUrl,
    },
  );
}

const browserUrl = "http://127.0.0.1:5173";
const apiUrl = `http://127.0.0.1:${config.port}/api/v1`;
const headers = { authorization: "Bearer " + config.operatorToken };
async function ready() {
  try {
    const response = await fetch(apiUrl + "/system/health", {
      headers,
      signal: AbortSignal.timeout(850),
    });
    const body: { supervisor?: string } = await response.json();
    return response.ok && body.supervisor === "ready";
  } catch {
    return false;
  }
}
try {
  const cutoff = Date.now() + 16000;
  while (!stopping && !(await ready())) {
    if (Date.now() >= cutoff) throw new Error("Studio did not become ready");
    await sleep(200);
  }
  if (
    !stopping &&
    config.mode === "fake" &&
    process.env.STUDIO_AUTODEMO !== "0"
  ) {
    const response = await fetch(apiUrl + "/runs?limit=1", {
      headers,
      signal: AbortSignal.timeout(2500),
    });
    const data: { items?: unknown[] } = await response.json();
    if (response.ok && data.items?.length === 0) {
      const demo = await fetch(apiUrl + "/runs", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(4500),
      });
      if (!demo.ok)
        throw new Error(
          "Initial demo run did not start: " + (await demo.text()),
        );
      await demo.body?.cancel();
    }
  }
  if (!stopping) {
    console.log("Studio dashboard: " + browserUrl);
    console.log(
      process.env.STUDIO_OPERATOR_TOKEN
        ? "Use the configured operator token to sign in."
        : `Operator token file: ${resolve(config.root, ".operator-token")}`,
    );
  }
} catch (error) {
  console.error(error);
  stop(1);
}
