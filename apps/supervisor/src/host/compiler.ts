import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { HostSpec } from "./index";
import { findExecutable } from "./linux";
import {
  decodeNativeReport,
  hasNativeArtifact,
  maxExecutableBytes,
  maxReportBytes,
  nativeArtifactPath,
  nativeCaseBox,
  sourceDigestPattern,
  validateExecutable,
} from "./native";
import type { NativeCase, NativeReport } from "./native";
import {
  cannRoots,
  cdistGradBaselineHeaders,
  compilerToolkit,
  dependencyMounter,
  interpreter,
  isAutoRun,
  linkSystemLinker,
  nativeMountGuard,
  nativeSandboxOptions,
  within,
} from "./sandbox";

const maxSourceBytes = 128 * 1024;
const maxRequestBytes = maxSourceBytes * 6 + 32; // JSON can escape each byte as six ASCII bytes.
const maxLogBytes = 16 * 1024;
const timeoutMs = 120_000;
const headers = cdistGradBaselineHeaders;
const pinnedInputs = [
  ["bench/CMakeLists.txt", "/bench/CMakeLists.txt"],
  ["bench/bench_common.h", "/bench/bench_common.h"],
  ["bench/bench_modes.h.in", "/bench/bench_modes.h.in"],
  ["bench/kernels.cpp", "/bench/kernels.cpp"],
  ["bench/managed_main.cpp", "/bench/managed_main.cpp"],
  [`${headers}/cdist_grad_tiling_data.h`, "/inputs/cdist_grad_tiling_data.h"],
  [`${headers}/cdist_grad_tiling_key.h`, "/inputs/cdist_grad_tiling_key.h"],
] as const;

const systemDirs = [
  "/bin",
  "/lib",
  "/lib32",
  "/lib64",
  "/usr/bin",
  "/usr/include",
  "/usr/lib",
  "/usr/lib32",
  "/usr/lib64",
  "/usr/libexec",
  "/usr/share",
];

const configure = `"$1" -S /bench -B /tmp/build "-DASCEND_CANN_PACKAGE_PATH=$2" \\
    -DCDISTGRAD_MANAGED_HEADERS=/inputs -DCDISTGRAD_MANAGED_DTYPE=float32`;
const compileCommands = `
  ulimit -c 0
  ${configure}
  exec "$1" --build /tmp/build --target cdistgrad_kernels --parallel 2
`;
const buildBenchCommands = `
  ulimit -c 0
  ${configure} >&2
  "$1" --build /tmp/build --target cdistgrad_bench --parallel 2 >&2
  artifact=/tmp/build/cdistgrad_bench
  if [ -f "$artifact" ] && [ ! -L "$artifact" ] && [ -x "$artifact" ]; then
    exec /bin/cat -- "$artifact"
  fi
  echo 'Expected cdistgrad_bench to be a regular executable' >&2
  exit 1
`;

interface Failure {
  passed: false;
  summary: string;
  log: string;
}

type BrokerReply =
  | Failure
  | {
      passed: true;
      summary: string;
      log: string;
      result?: NativeReport;
    };

type BrokerRequest = { source: Buffer } | { case: NativeCase };

interface StageBox {
  options: string[];
  staged: [string, Buffer][];
  lock?: number;
}

function failed(summary: string, log = ""): Failure {
  return { passed: false, summary, log };
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) throw error;
  return (error as NodeJS.ErrnoException).code ?? error.message;
}

function readPinnedInput(bundle: string, file: string): Buffer {
  const source = join(bundle, file);
  if (realpathSync(source) !== source)
    throw new Error("Pinned CdistGrad inputs must not be symlinks");
  const fd = openSync(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error("Pinned CdistGrad input is not a small regular file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function compilerBox(
  spec: HostSpec,
  integration: NodeJS.ProcessEnv,
  bundle: string,
  source: Buffer,
  auto: boolean,
): StageBox {
  const project = realpathSync(spec.projectRoot);
  const checkMount = nativeMountGuard(spec, bundle);
  const options = nativeSandboxOptions("studio-compiler", 512 * 1024 * 1024);
  if (auto) options.push("--remount-ro", "/dev");
  const system = systemDirs.filter((path) => existsSync(path));
  for (const target of system) {
    const host = realpathSync(target);
    checkMount(host, target);
    options.push("--ro-bind", host, target);
  }
  linkSystemLinker(options, system);
  const mountPrefix = dependencyMounter(options, system, project, checkMount);
  const python = interpreter(
    spec,
    (prefix) => {
      // The system base is mounted piecemeal; /usr/local is not a system mount.
      if (prefix !== "/usr") mountPrefix(prefix);
    },
    true,
  );

  const cmake = findExecutable("cmake");
  const cmakeHost = realpathSync(cmake);
  if (
    !system.some((dir) => within(cmake, dir)) ||
    !system.some((dir) => within(cmakeHost, dir))
  )
    throw new Error("Install the system CMake package for offline compilation");

  const toolkit = compilerToolkit(integration);
  const toolkitHost = realpathSync(toolkit);
  checkMount(toolkitHost, toolkit);
  mountPrefix(toolkit);
  const toolkitPath = (path: string) => {
    if (!isAbsolute(path)) return false;
    const normalized = resolve(path);
    return (
      (within(normalized, toolkit) || within(normalized, toolkitHost)) &&
      existsSync(normalized) &&
      within(realpathSync(normalized), toolkitHost)
    );
  };
  const paths = new Set([dirname(python), "/usr/bin", "/bin"]);
  const libraries = new Set<string>();
  const pythonPaths = new Set<string>();
  for (const [key, pathsForKey] of [
    ["PATH", paths],
    ["LD_LIBRARY_PATH", libraries],
    ["PYTHONPATH", pythonPaths],
  ] as const) {
    for (const path of integration[key]?.split(":") ?? []) {
      if (toolkitPath(path)) pathsForKey.add(resolve(path));
    }
  }
  for (const [names, pathsForKey] of [
    [["bin", "compiler/bin", "tools/ccec_compiler/bin"], paths],
    [["lib64", "lib", "runtime/lib64", "devlib"], libraries],
    [["python/site-packages"], pythonPaths],
  ] as const) {
    for (const name of names) {
      const path = join(toolkit, name);
      if (toolkitPath(path)) pathsForKey.add(path);
    }
  }
  const env: Record<string, string> = {
    HOME: "/tmp",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    PATH: [...paths].join(":"),
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    ASCEND_HOME_PATH: toolkit,
    ASCEND_TOOLKIT_HOME: toolkit,
  };
  if (libraries.size) env.LD_LIBRARY_PATH = [...libraries].join(":");
  if (pythonPaths.size) env.PYTHONPATH = [...pythonPaths].join(":");
  for (const key of cannRoots) {
    const value = integration[key];
    if (!(key in env) && value && toolkitPath(value)) env[key] = resolve(value);
  }
  for (const [key, value] of Object.entries(env))
    options.push("--setenv", key, value);

  // Bubblewrap copies each setup pipe into its private tmpfs and closes the fd.
  // No input directory, build file or artifact is shared with the coordinator.
  const staged: [string, Buffer][] = pinnedInputs.map(([file, target]) => [
    target,
    readPinnedInput(bundle, file),
  ]);
  staged.push(["/inputs/cdist_grad_p2.h", source]);
  for (const [index, [target]] of staged.entries())
    options.push("--perms", "0444", "--file", String(index + 3), target);
  options.push(
    "--chdir",
    "/tmp",
    "--remount-ro",
    "/",
    "--",
    "/bin/sh",
    "-eu",
    "-c",
    auto ? buildBenchCommands : compileCommands,
    "studio-compiler",
    cmake,
    toolkit,
  );
  return { options, staged };
}

function tailLog() {
  const buffer = Buffer.allocUnsafe(maxLogBytes);
  let offset = 0;
  let length = 0;
  return {
    append(chunk: Buffer) {
      const bytes = chunk.subarray(Math.max(0, chunk.length - buffer.length));
      const first = bytes.copy(buffer, offset);
      if (first < bytes.length) bytes.copy(buffer, 0, first);
      offset = (offset + bytes.length) % buffer.length;
      length = Math.min(buffer.length, length + bytes.length);
    },
    text(token: string) {
      const start = (buffer.length + offset - length) % buffer.length;
      let text =
        start + length <= buffer.length
          ? buffer.toString("utf8", start, start + length)
          : Buffer.concat(
              [buffer.subarray(start), buffer.subarray(0, offset)],
              length,
            ).toString("utf8");
      if (token) text = text.replaceAll(token, "[redacted]");
      if (Buffer.byteLength(text) <= maxLogBytes) return text;
      const utf8 = Buffer.from(text);
      let from = utf8.length - maxLogBytes;
      while ((utf8[from]! & 0xc0) === 0x80) from++;
      return utf8.toString("utf8", from);
    },
  };
}

async function runStage(
  command: string,
  spec: HostSpec,
  box: StageBox,
  stop: AbortSignal,
  stage: string,
  output?: (chunk: Buffer) => void,
): Promise<Failure | { passed: true; log: string }> {
  if (stop.aborted) return failed(`${stage} cancelled`);
  const child = spawn(command, box.options, {
    detached: true,
    env: {},
    stdio: [
      "ignore",
      "pipe",
      "pipe",
      ...box.staged.map(() => "pipe" as const),
      ...(box.lock === undefined ? [] : [box.lock]),
    ],
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const kill = () => {
    if (exited || child.pid === undefined) return;
    try {
      // The PID namespace also tears down descendants that enter a different process group.
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  stop.addEventListener("abort", kill, { once: true });
  const log = tailLog();
  let ioFailed = false;
  let invalidOutput: string | undefined;
  const close = once(child, "close").catch(() => {
    ioFailed = true; // A spawn error has no live process to reap.
    return [null];
  });
  child.stderr!.on("data", log.append);
  child.stdout!.on("data", (chunk: Buffer) => {
    if (!output) log.append(chunk);
    else if (!invalidOutput) {
      try {
        output(chunk);
      } catch (error) {
        invalidOutput = describe(error);
        kill();
      }
    }
  });
  for (const stream of [child.stdout!, child.stderr!])
    stream.on("error", () => {
      ioFailed = true;
      kill();
    });
  for (const [index, [, bytes]] of box.staged.entries()) {
    const data = child.stdio[index + 3] as Writable;
    data.on("error", () => {
      ioFailed = true;
    });
    data.end(bytes);
  }
  try {
    const [code] = await close;
    if (stop.aborted) return failed(`${stage} cancelled`);
    const diagnostics = log.text(spec.telemetryToken);
    if (timedOut) return failed(`${stage} timed out`, diagnostics);
    if (invalidOutput) return failed(`${stage}: ${invalidOutput}`, diagnostics);
    if (ioFailed) return failed(`Could not run ${stage}`, diagnostics);
    if (code !== 0)
      return failed(
        code === null
          ? `${stage} was interrupted`
          : `${stage} failed (sandbox exit ${code})`,
        diagnostics,
      );
    return { passed: true, log: diagnostics };
  } finally {
    clearTimeout(timeout);
    stop.removeEventListener("abort", kill);
  }
}

async function compileArtifact(
  command: string,
  spec: HostSpec,
  box: StageBox,
  path: string,
  stop: AbortSignal,
): Promise<BrokerReply> {
  // Bubblewrap streams out of its private tmpfs. The sandbox never receives a
  // writable bind to the host or the path/descriptor of this staging file.
  const staging = mkdtempSync(join(dirname(path), ".build-"));
  const temporary = join(staging, "cdistgrad_bench");
  try {
    const fd = openSync(temporary, "wx+", 0o600);
    try {
      let written = 0;
      const outcome = await runStage(
        command,
        spec,
        box,
        stop,
        "CANN benchmark build",
        (chunk) => {
          if (written + chunk.length > maxExecutableBytes)
            throw new Error("Native executable exceeds the size limit");
          for (let offset = 0; offset < chunk.length; )
            offset += writeSync(fd, chunk, offset, chunk.length - offset);
          written += chunk.length;
        },
      );
      if (!outcome.passed) return outcome;
      try {
        fchmodSync(fd, 0o500);
        validateExecutable(fd);
        fsyncSync(fd);
        renameSync(temporary, path);
      } catch (error) {
        return failed(
          `Could not retain the CANN benchmark: ${describe(error)}`.slice(
            0,
            500,
          ),
          outcome.log,
        );
      }
      return {
        ...outcome,
        summary: "CANN built the isolated FP32 cdistgrad_bench",
      };
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function compile(
  command: string,
  spec: HostSpec,
  integration: NodeJS.ProcessEnv,
  bundle: string,
  source: Buffer,
  stop: AbortSignal,
): Promise<BrokerReply> {
  const auto = isAutoRun(spec);
  let box: StageBox;
  let artifact: string | undefined;
  try {
    if (auto) {
      const digest = createHash("sha256").update(source).digest("hex");
      artifact = nativeArtifactPath(spec, digest, true);
      if (hasNativeArtifact(artifact))
        return {
          passed: true,
          summary: "Reused the isolated FP32 cdistgrad_bench",
          log: "",
        };
    }
    box = compilerBox(spec, integration, bundle, source, auto);
  } catch (error) {
    return failed(
      `Could not prepare the CANN compiler: ${describe(error)}`.slice(0, 500),
    );
  }
  if (artifact) {
    try {
      return await compileArtifact(command, spec, box, artifact, stop);
    } catch (error) {
      return failed(
        `Could not stage the CANN benchmark: ${describe(error)}`.slice(0, 500),
      );
    }
  }
  const outcome = await runStage(
    command,
    spec,
    box,
    stop,
    "Offline CANN compilation",
  );
  return outcome.passed
    ? {
        ...outcome,
        summary:
          "CANN built cdistgrad_kernels for FP32 offline; no candidate was executed",
      }
    : outcome;
}

async function runCase(
  command: string,
  spec: HostSpec,
  integration: NodeJS.ProcessEnv,
  bundle: string,
  request: NativeCase,
  stop: AbortSignal,
  deviceLock: number | undefined,
): Promise<BrokerReply> {
  let options: string[];
  try {
    const artifact = nativeArtifactPath(spec, request.digest);
    if (!hasNativeArtifact(artifact))
      return failed("No native build for the requested CdistGrad source");
    if (deviceLock === undefined)
      return failed("CdistGrad case requires the assigned device lease");
    options = [
      "--sync-fd",
      "3",
      ...nativeCaseBox(spec, integration, bundle, artifact, request),
    ];
  } catch (error) {
    return failed(
      `Could not prepare the CdistGrad case: ${describe(error)}`.slice(0, 500),
    );
  }
  const bytes = Buffer.allocUnsafe(maxReportBytes);
  let used = 0;
  const outcome = await runStage(
    command,
    spec,
    { options, staged: [], lock: deviceLock },
    stop,
    `CdistGrad ${request.stage}`,
    (chunk) => {
      if (used + chunk.length > bytes.length)
        throw new Error("Native report exceeds the size limit");
      used += chunk.copy(bytes, used);
    },
  );
  if (!outcome.passed) return outcome;
  const result = decodeNativeReport(request.stage, bytes.subarray(0, used));
  if (!result)
    return failed("CdistGrad produced no valid native report", outcome.log);
  return {
    ...outcome,
    summary: `CdistGrad ${request.stage} reported successfully`,
    result,
  };
}

function decodeRequest(line: Buffer, auto: boolean): BrokerRequest | undefined {
  try {
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(line),
    );
    if (!value || typeof value !== "object" || Object.keys(value).length !== 1)
      return undefined;
    if (
      typeof value.source === "string" &&
      !/[\uD800-\uDFFF]/u.test(value.source)
    ) {
      const source = Buffer.from(value.source, "utf8");
      if (
        source.length > 0 &&
        source.length <= maxSourceBytes &&
        !source.includes(0)
      )
        return { source };
    }
    const item = value.case;
    if (
      auto &&
      item &&
      typeof item === "object" &&
      typeof item.digest === "string" &&
      sourceDigestPattern.test(item.digest) &&
      Number.isInteger(item.index) &&
      item.index >= 0
    ) {
      const { digest, index, stage, seed } = item;
      const keys = Object.keys(item).length;
      if (stage === "check" && keys === 4 && (seed === 731 || seed === 732))
        return { case: { digest, index, stage, seed } };
      if (stage === "bench" && keys === 3)
        return { case: { digest, index, stage } };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError))
      throw error;
  }
  return undefined;
}

export async function serveCompileBroker(
  command: string,
  spec: HostSpec,
  integration: NodeJS.ProcessEnv,
  bundle: string,
  requests: Readable,
  replies: Writable,
  stop: AbortSignal,
  deviceLock?: number,
) {
  const line = Buffer.allocUnsafe(maxRequestBytes);
  let used = 0;
  const auto = isAutoRun(spec);
  const cancel = () => {
    requests.destroy();
    replies.destroy();
  };
  stop.addEventListener("abort", cancel, { once: true });
  try {
    if (stop.aborted) return;
    // Read one request at a time; while compiling, pipe backpressure bounds pending input.
    for await (const chunk of requests as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length && !stop.aborted) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        if (used + end - offset <= line.length)
          chunk.copy(line, used, offset, end);
        used = Math.min(line.length + 1, used + end - offset);
        if (newline === -1) break;
        const request =
          used <= line.length
            ? decodeRequest(line.subarray(0, used), auto)
            : undefined;
        const reply = !request
          ? failed("Invalid or oversized CdistGrad broker request")
          : "source" in request
            ? await compile(
                command,
                spec,
                integration,
                bundle,
                request.source,
                stop,
              )
            : await runCase(
                command,
                spec,
                integration,
                bundle,
                request.case,
                stop,
                deviceLock,
              );
        if (stop.aborted) return;
        if (!replies.write(`${JSON.stringify(reply)}\n`))
          await once(replies, "drain", { signal: stop });
        used = 0;
        offset = newline + 1;
      }
    }
  } finally {
    stop.removeEventListener("abort", cancel);
  }
}
