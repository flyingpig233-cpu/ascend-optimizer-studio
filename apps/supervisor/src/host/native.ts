import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { identifier } from "../../../../packages/shared/src/config";
import type { HostSpec } from "./index";
import {
  compilerToolkit,
  dependencyMounter,
  nativeMountGuard,
  nativeSandboxOptions,
  overlaps,
  within,
} from "./sandbox";

export const maxExecutableBytes = 64 * 1024 * 1024;
export const maxReportBytes = 4096;
export const sourceDigestPattern = /^[a-f0-9]{64}$/;
const driverRoot = "/usr/local/Ascend/driver";
const executable = "/native/cdistgrad_bench";
const report = "/tmp/report.json";
const caseCommands = `
  ulimit -c 0
  "$@" >&2
  if [ -f ${report} ] && [ ! -L ${report} ]; then
    exec /bin/cat -- ${report}
  fi
`;

export type NativeCase = { digest: string; index: number } & (
  | { stage: "check"; seed: 731 | 732 }
  | { stage: "bench" }
);

export type NativeReport =
  | { passed: boolean; max_abs_error: number; max_rel_error: number }
  | { latency_us: number };

export function nativeArtifactPath(
  spec: HostSpec,
  digest: string,
  createDirectory = false,
): string {
  const runRoot = join(
    realpathSync(spec.dataRoot),
    "supervisor",
    "runs",
    spec.runId,
  );
  const attempt = basename(spec.attemptDir);
  const expected = join(runRoot, "worker", attempt);
  const store = join(runRoot, "cdistgrad-native");
  if (
    !identifier.safeParse(spec.runId).success ||
    !/^[1-9][0-9]*$/.test(attempt) ||
    !sourceDigestPattern.test(digest) ||
    realpathSync(spec.attemptDir) !== expected ||
    overlaps(store, realpathSync(spec.workspace))
  )
    throw new Error("Expected supervisor-private storage for the native build");
  const root = lstatSync(runRoot);
  const uid = process.getuid!();
  if (!root.isDirectory() || root.uid !== uid || (root.mode & 0o077) !== 0)
    throw new Error("Native build requires a private Supervisor Run directory");
  let dir = lstatSync(store, { throwIfNoEntry: false });
  if (!dir && createDirectory) {
    mkdirSync(store, { mode: 0o700 });
    dir = lstatSync(store);
  }
  if (
    dir &&
    (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0)
  )
    throw new Error("Native build storage is not a private directory");
  return join(store, digest);
}

export function validateExecutable(fd: number): void {
  const stat = fstatSync(fd);
  const header = Buffer.allocUnsafe(64);
  const machine =
    process.arch === "x64" ? 62 : process.arch === "arm64" ? 183 : 0;
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid!() ||
    (stat.mode & 0o7777) !== 0o500 ||
    stat.size < header.length ||
    stat.size > maxExecutableBytes ||
    readSync(fd, header, 0, header.length, 0) !== header.length ||
    header.readUInt32BE(0) !== 0x7f454c46 ||
    header[4] !== 2 || // ELF64, little endian.
    header[5] !== 1 ||
    header[6] !== 1 ||
    (header.readUInt16LE(16) !== 2 && header.readUInt16LE(16) !== 3) ||
    !machine ||
    header.readUInt16LE(18) !== machine ||
    header.readUInt32LE(20) !== 1 ||
    header.readUInt16LE(52) !== 64 ||
    header.readUInt16LE(54) !== 56
  )
    throw new Error(
      "Native build did not produce a bounded host ELF executable",
    );
  const table = header.readBigUInt64LE(32);
  const count = header.readUInt16LE(56);
  const entry = header.readBigUInt64LE(24);
  if (
    !entry ||
    table < 64n ||
    !count ||
    table + BigInt(count * 56) > BigInt(stat.size)
  )
    throw new Error(
      "Native build has an invalid ELF entry or program header table",
    );
  for (let index = 0; index < count; index++) {
    const position = Number(table) + index * 56;
    if (readSync(fd, header, 0, 56, position) !== 56) break;
    if (header.readUInt32LE(0) !== 1 || !(header.readUInt32LE(4) & 1)) continue;
    const offset = header.readBigUInt64LE(8);
    const address = header.readBigUInt64LE(16);
    const length = header.readBigUInt64LE(32);
    if (
      entry >= address &&
      entry < address + length &&
      offset + length <= BigInt(stat.size)
    )
      return;
  }
  throw new Error("Native build has no file-backed executable ELF entry");
}

export function hasNativeArtifact(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isFile()) throw new Error("Native build is not a regular file");
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    validateExecutable(fd);
    return true;
  } finally {
    closeSync(fd);
  }
}

function deviceNodes(device: string): string[] {
  const nodes = [
    `/dev/davinci${device}`,
    "/dev/davinci_manager",
    "/dev/devmm_svm",
    "/dev/hisi_hdc",
  ];
  for (const path of nodes) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isCharacterDevice())
      throw new Error(`Missing required Ascend character device ${path}`);
    try {
      accessSync(path, constants.R_OK | constants.W_OK);
    } catch (error) {
      throw new Error(`Ascend character device is not accessible: ${path}`, {
        cause: error,
      });
    }
  }
  return nodes;
}

export function nativeCaseBox(
  spec: HostSpec,
  integration: NodeJS.ProcessEnv,
  bundle: string,
  artifact: string,
  request: NativeCase,
): string[] {
  // Deployment opts in only IDs for which the physical node suffix equals ACL's
  // logical ID. Keep that ID in argv, without any visibility/remapping env.
  const device = /^ascend-(0|[1-9][0-9]{0,9})$/.exec(
    spec.config.device_id,
  )?.[1];
  if (!device || Number(device) > 2147483647)
    throw new Error("Expected a configured Ascend logical device ID");
  const shape = spec.config.benchmark.shapes[request.index];
  if (!shape) throw new Error("CdistGrad shape index is not configured");
  const nodes = deviceNodes(device);

  const options = nativeSandboxOptions(
    "studio-cdistgrad-case",
    64 * 1024 * 1024,
  );
  const checkMount = nativeMountGuard(spec, bundle);
  const system = ["/bin", "/lib", "/lib64", "/usr/lib", "/usr/lib64"].filter(
    (path) => existsSync(path),
  );
  for (const target of system) {
    const source = realpathSync(target);
    checkMount(source, target);
    options.push("--ro-bind", source, target);
  }
  const mountPrefix = dependencyMounter(
    options,
    system,
    realpathSync(spec.projectRoot),
    checkMount,
  );
  const toolkit = compilerToolkit(integration);
  const toolkitHost = realpathSync(toolkit);
  const driver = realpathSync(driverRoot);
  if (overlaps(toolkitHost, driver))
    throw new Error(
      "CANN toolkit and Ascend driver must be separate dependencies",
    );
  const driverLib = join(driverRoot, "lib64");
  const driverLibHost = realpathSync(driverLib);
  if (!within(driverLibHost, driver) || driverLibHost === driver)
    throw new Error(
      "Expected driver libraries within the installed Ascend driver",
    );
  checkMount(toolkitHost, toolkit);
  checkMount(driverLibHost, driverLib);
  mountPrefix(toolkit);
  mountPrefix(driverLib);
  const installInfo = "/etc/ascend_install.info";
  const info = lstatSync(installInfo, { throwIfNoEntry: false });
  if (info) {
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0)
      throw new Error("Expected trusted Ascend installation metadata");
    checkMount(installInfo, installInfo);
    options.push("--ro-bind", installInfo, installInfo);
  }

  const sdk = join(
    toolkit,
    process.arch === "arm64" ? "aarch64-linux" : "x86_64-linux",
  );
  const toolkitPaths = [
    join(sdk, "lib64"),
    join(toolkit, "lib64"),
    join(toolkit, "runtime/lib64"),
    join(toolkit, "lib"),
  ];
  const driverPaths = ["driver", "common", "inner", ""].map((dir) =>
    join(driverLib, dir),
  );
  const isMountedDirectory = (path: string, roots: string[]) => {
    if (
      !isAbsolute(path) ||
      path.includes(":") ||
      !statSync(path, { throwIfNoEntry: false })?.isDirectory()
    )
      return false;
    const source = realpathSync(path);
    return roots.some((root) => {
      if (!existsSync(root)) return false;
      const host = realpathSync(root);
      return within(path, root) && within(source, host);
    });
  };
  const sdkLibraries = toolkitPaths.filter((path) =>
    isMountedDirectory(path, [toolkit]),
  );
  if (
    !sdkLibraries.some((path) => {
      const library = join(path, "libascendcl.so");
      return (
        statSync(library, { throwIfNoEntry: false })?.isFile() &&
        within(realpathSync(library), toolkitHost)
      );
    })
  )
    throw new Error(
      "Could not locate CANN's runtime libascendcl.so inside the installed toolkit",
    );
  const libraries = new Set([
    ...sdkLibraries,
    ...driverPaths.filter((path) => isMountedDirectory(path, [driverLib])),
  ]);
  const mountedLibs = [...libraries];
  for (const path of integration.LD_LIBRARY_PATH?.split(":") ?? []) {
    if (!isAbsolute(path)) continue;
    const normalized = resolve(path);
    if (
      isMountedDirectory(normalized, mountedLibs) &&
      !/(?:^|\/)(?:devlib|stub|stubs)(?:\/|$)/.test(realpathSync(normalized))
    )
      libraries.add(normalized);
  }
  const env: Record<string, string> = {
    HOME: "/tmp",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    PATH: "/bin",
    ASCEND_HOME_PATH: toolkit,
    ASCEND_TOOLKIT_HOME: toolkit,
    ASCEND_SLOG_PRINT_TO_STDOUT: "1",
    LD_LIBRARY_PATH: [...libraries].join(":"),
  };
  for (const key of [
    "ASCEND_OPP_PATH",
    "ASCEND_AICPU_PATH",
    "ASCEND_RUNTIME_PATH",
  ] as const) {
    const value = integration[key];
    if (
      value &&
      isAbsolute(value) &&
      isMountedDirectory(resolve(value), [toolkit, toolkitHost])
    )
      env[key] = resolve(value);
  }
  for (const [key, value] of Object.entries(env))
    options.push("--setenv", key, value);
  for (const path of nodes) options.push("--dev-bind", path, path);
  const params =
    request.stage === "check"
      ? [request.seed, spec.config.tolerance.atol, spec.config.tolerance.rtol]
      : [
          spec.config.benchmark.warmup_count,
          spec.config.benchmark.repeat_count,
        ];
  options.push(
    "--size",
    String(32 * 1024 * 1024),
    "--tmpfs",
    "/dev/shm",
    "--remount-ro",
    "/dev",
    "--ro-bind",
    artifact,
    executable,
    "--chdir",
    "/tmp",
    "--remount-ro",
    "/",
    "--",
    "/bin/sh",
    "-eu",
    "-c",
    caseCommands,
    "studio-cdistgrad-case",
    executable,
    request.stage,
    device,
    ...shape.map(String),
    ...params.map(String),
    report,
  );
  return options;
}

export function decodeNativeReport(
  stage: NativeCase["stage"],
  raw: Buffer,
): NativeReport | undefined {
  let report: Record<string, unknown> | null;
  try {
    report = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError))
      throw error;
    return undefined;
  }
  if (!report || typeof report !== "object") return undefined;
  const nonnegative = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (stage === "check") {
    const { passed, max_abs_error, max_rel_error } = report;
    if (
      Object.keys(report).length === 3 &&
      typeof passed === "boolean" &&
      nonnegative(max_abs_error) &&
      nonnegative(max_rel_error)
    )
      return { passed, max_abs_error, max_rel_error };
  } else {
    const { latency_us } = report;
    if (
      Object.keys(report).length === 1 &&
      nonnegative(latency_us) &&
      latency_us > 0
    )
      return { latency_us };
  }
  return undefined;
}
