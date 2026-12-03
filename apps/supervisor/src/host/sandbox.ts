import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  cdistGradAutoOperator,
  cdistGradCompileOperator,
} from "../../../../packages/shared/src/workloads";
import type { HostSpec } from "./index";
import { findExecutable, systemPath } from "./linux";

const systemMounts = ["/usr", "/bin", "/lib", "/lib64", "/lib32"];
const brokerSystemMounts = [
  "/bin",
  "/lib",
  "/lib64",
  "/lib32",
  "/usr/bin",
  "/usr/lib",
  "/usr/lib64",
  "/usr/lib32",
  "/usr/share",
];
const resolverMounts = [
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/ssl/certs",
  "/etc/pki/tls/certs/ca-bundle.crt",
];
export const cannRoots = [
  "ASCEND_HOME_PATH",
  "ASCEND_TOOLKIT_HOME",
  "ASCEND_OPP_PATH",
  "ASCEND_AICPU_PATH",
  "ASCEND_CUSTOM_OPP_PATH",
  "ASCEND_RUNTIME_PATH",
  "TOOLCHAIN_HOME",
];
const cannSettings = [
  "ASCEND_GLOBAL_LOG_LEVEL",
  "ASCEND_SLOG_PRINT_TO_STDOUT",
  "STUDIO_CANN_VERSION",
];

export function captureAscendEnv(spec: HostSpec): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (spec.mode === "ascend" && spec.purpose === "run") {
    for (const key of [
      "STUDIO_ASCEND_WORKER_MODULE",
      "STUDIO_ASCEND_WORKER_PATH",
      ...cannRoots,
      ...cannSettings,
      "LD_LIBRARY_PATH",
      "PATH",
      "PYTHONPATH",
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
  }
  return env;
}

export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function overlaps(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

export function interpreter(
  spec: HostSpec,
  mountPrefix: (path: string) => void,
  baseOnly = false,
): string {
  const configured = spec.python.includes(sep)
    ? resolve(spec.projectRoot, spec.python)
    : findExecutable(spec.python);
  accessSync(configured, constants.X_OK);
  const executable = join(
    realpathSync(dirname(configured)),
    basename(configured),
  );
  const resolved = realpathSync(executable);
  const bin = dirname(executable);
  const prefix = dirname(bin);
  const pyvenv = join(prefix, "pyvenv.cfg");
  if (basename(bin) === "bin" && existsSync(pyvenv)) {
    if (!baseOnly) mountPrefix(prefix);
    const home = /^home\s*=\s*(.+)$/m
      .exec(readFileSync(pyvenv, "utf8"))?.[1]
      ?.trim();
    if (!home || !isAbsolute(home))
      throw new Error("Python environment has no absolute base interpreter");
    if (baseOnly) {
      const base = realpathSync(join(home, "python3"));
      mountPrefix(dirname(dirname(base)));
      return base;
    }
    mountPrefix(dirname(home));
    mountPrefix(dirname(dirname(resolved)));
    return executable;
  }
  mountPrefix(dirname(dirname(resolved)));
  return resolved;
}

export function isAutoRun(spec: HostSpec): boolean {
  return (
    spec.purpose === "run" &&
    spec.mode === "ascend" &&
    spec.config.operator === cdistGradAutoOperator
  );
}

export const cdistGradBaselineHeaders =
  "recipes/float32/baseline/experimental/math/cdist_grad/op_kernel/common";

export function compilerToolkit(integration: NodeJS.ProcessEnv): string {
  const path = integration.ASCEND_HOME_PATH || integration.ASCEND_TOOLKIT_HOME;
  if (!path || !isAbsolute(path))
    throw new Error("Set the absolute path of the trusted CANN toolkit");
  return resolve(path);
}

export function nativeMountGuard(spec: HostSpec, bundle: string) {
  const protectedPaths = [
    spec.projectRoot,
    bundle,
    spec.attemptDir,
    spec.workspace,
    spec.dataRoot,
    spec.deviceLockPath,
  ].flatMap((path) => (existsSync(path) ? [path, realpathSync(path)] : [path]));
  return (source: string, target: string) => {
    if (
      source === "/usr/local" ||
      target === "/usr/local" ||
      protectedPaths.some(
        (path) => overlaps(source, path) || overlaps(target, path),
      ) ||
      ["/bench", "/inputs", "/native", "/studio", "/workspace"].some((path) =>
        overlaps(target, path),
      )
    )
      throw new Error(
        "Native dependency is not separate from Studio and host state",
      );
  };
}

export function nativeSandboxOptions(hostname: string, scratchBytes: number) {
  return [
    "--tmpfs",
    "/",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-net",
    "--unshare-uts",
    "--hostname",
    hostname,
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--proc",
    "/proc",
    "--remount-ro",
    "/proc",
    "--dev",
    "/dev",
    "--size",
    String(scratchBytes),
    "--tmpfs",
    "/tmp",
  ];
}

const restrictedTrees = ["/etc", "/dev", "/proc", "/sys", "/run"];

function dependencyBlocklist(project: string) {
  return [
    project,
    homedir(),
    "/etc",
    "/dev",
    "/proc",
    "/sys",
    "/run",
    "/tmp",
    "/var",
    "/opt",
    "/home",
    "/root",
    "/srv",
    "/mnt",
    "/media",
    ...systemMounts,
  ];
}

export function dependencyMounter(
  options: string[],
  system: string[],
  project: string,
  checkSource: (source: string, target: string) => void,
) {
  const blockedRoots = dependencyBlocklist(project);
  const mounted = new Set<string>();
  return (path: string) => {
    const source = realpathSync(path);
    if (!statSync(source).isDirectory())
      throw new Error("Sandbox dependency must be a directory");
    for (const target of new Set([source, path])) {
      if (mounted.has(target) || system.some((dir) => within(target, dir)))
        continue;
      checkSource(source, target);
      if (
        (blockedRoots.some((root) => within(root, source)) &&
          !system.some((dir) => within(source, dir))) ||
        restrictedTrees.some(
          (root) => within(source, root) || within(target, root),
        ) ||
        within(target, "/studio") ||
        within(target, "/workspace")
      )
        throw new Error(
          "Sandbox mount is not a dedicated dependency directory",
        );
      options.push("--ro-bind", source, target);
      mounted.add(target);
    }
  };
}

// Some distributions route /usr/bin/ld through /etc/alternatives.
export function linkSystemLinker(options: string[], system: string[]) {
  const linker = "/etc/alternatives/ld";
  if (existsSync(linker)) {
    const target = realpathSync(linker);
    if (system.some((dir) => within(target, dir)))
      options.push("--symlink", target, linker);
  }
}

export function sandbox(
  spec: HostSpec,
  integration: NodeJS.ProcessEnv,
  deviceLocked: boolean,
) {
  const project = realpathSync(spec.projectRoot);
  const workspace = realpathSync(spec.workspace);
  const attempt = realpathSync(spec.attemptDir);
  const data = existsSync(spec.dataRoot)
    ? realpathSync(spec.dataRoot)
    : spec.dataRoot;
  const device = existsSync(spec.deviceLockPath)
    ? realpathSync(spec.deviceLockPath)
    : spec.deviceLockPath;
  const protectedPaths = [workspace, attempt, data, device];
  if (
    overlaps(workspace, attempt) ||
    within(data, workspace) ||
    within(project, workspace) ||
    within(device, workspace) ||
    !statSync(workspace).isDirectory()
  ) {
    throw new Error("Workspace overlaps trusted host paths");
  }
  const blockedRoots = dependencyBlocklist(project);
  const checkSource = (source: string) => {
    if (
      within(project, source) ||
      protectedPaths.some((path) => overlaps(source, path))
    ) {
      throw new Error("Sandbox mount overlaps trusted project or data paths");
    }
  };
  const ascendRun = spec.purpose === "run" && spec.mode === "ascend";
  const auto = isAutoRun(spec);
  const compileOnly =
    ascendRun && spec.config.operator === cdistGradCompileOperator;
  const brokered = auto || compileOnly;
  const toolkit = brokered ? compilerToolkit(integration) : undefined;
  const toolkitHost = toolkit === undefined ? undefined : realpathSync(toolkit);
  const cannPaths =
    toolkit && toolkitHost
      ? [
          toolkit,
          toolkitHost,
          ...[
            "/usr/local/Ascend",
            "/usr/local/Ascend/driver",
            "/opt/Ascend",
            "/opt/ascend",
          ].flatMap((path) =>
            existsSync(path) ? [path, realpathSync(path)] : [path],
          ),
        ]
      : [];
  const checkCoordinatorDependency = (path: string) => {
    const source = realpathSync(path);
    checkSource(source);
    if (
      cannPaths.some((root) => overlaps(root, path) || overlaps(root, source))
    )
      throw new Error(
        "Coordinator system and Python mounts must exclude CANN and the Ascend driver",
      );
  };
  const options = [
    "--tmpfs",
    "/",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--hostname",
    "studio-worker",
    "--die-with-parent",
    "--as-pid-1",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--proc",
    "/proc",
    "--remount-ro",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--info-fd",
    "4",
  ];
  if (deviceLocked) options.push("--sync-fd", "5");

  // Binding all of /usr would expose /usr/local/Ascend to the coordinator.
  const system = (brokered ? brokerSystemMounts : systemMounts).filter((path) =>
    existsSync(path),
  );
  for (const path of [...system, ...resolverMounts]) {
    if (!existsSync(path)) continue;
    checkCoordinatorDependency(path);
    options.push("--ro-bind", path, path);
  }
  const fixedMount = (source: string, target: string) => {
    checkSource(realpathSync(source));
    options.push("--ro-bind", source, target);
  };
  const studioPython = realpathSync(join(project, "python"));
  const schema = realpathSync(
    join(project, "packages/contracts/telemetry-v1.schema.json"),
  );
  if (
    studioPython === project ||
    !within(studioPython, project) ||
    !within(schema, project)
  ) {
    throw new Error("Studio Python and contracts must belong to the project");
  }
  fixedMount(studioPython, "/studio/python");
  fixedMount(schema, "/studio/packages/contracts/telemetry-v1.schema.json");

  const mountPrefix = dependencyMounter(options, system, project, checkSource);
  let localPythonMounted = false;
  const python = interpreter(spec, (prefix) => {
    if (!brokered) {
      mountPrefix(prefix);
    } else if (prefix === "/usr/local") {
      if (localPythonMounted) return;
      localPythonMounted = true;
      // A system Python installed here needs its bin/lib, not sibling toolkits.
      for (const path of ["/usr/local/bin", "/usr/local/lib"]) {
        if (!existsSync(path)) continue;
        checkCoordinatorDependency(path);
        options.push("--ro-bind", path, path);
      }
    } else if (prefix !== "/usr") {
      checkCoordinatorDependency(prefix);
      mountPrefix(prefix);
    }
  });
  const paths = new Set([dirname(python), ...systemPath]);
  const pythonPaths = new Set<string>();
  const env: Record<string, string> = {
    HOME: "/tmp",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONUNBUFFERED: "1",
    STUDIO_WORK_DIR: "/workspace",
    STUDIO_HEARTBEAT_FILE: "heartbeat.json",
    STUDIO_RUN_ID: spec.runId,
    STUDIO_RUN_CONFIG: JSON.stringify(spec.config),
    STUDIO_TELEMETRY_URL: spec.telemetryUrl,
    STUDIO_TELEMETRY_TOKEN: spec.telemetryToken,
  };
  let module = spec.purpose === "relay" ? "telemetry" : "agent.fake_agent";
  let compileBundle: string | undefined;
  if (ascendRun) {
    module = auto
      ? "studio_ict_worker"
      : compileOnly
        ? "agent.cdistgrad_compile"
        : (integration.STUDIO_ASCEND_WORKER_MODULE ?? "agent.ascend_worker");
    if (!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*$/i.test(module))
      throw new Error("Invalid Ascend worker module name");
    const integrationPath = integration.STUDIO_ASCEND_WORKER_PATH;
    if (brokered && integrationPath === undefined)
      throw new Error("Install the pinned CdistGrad integration bundle first");
    if (integrationPath !== undefined) {
      const source = realpathSync(resolve(project, integrationPath));
      if (
        !statSync(source).isDirectory() ||
        blockedRoots.some((root) => within(root, source)) ||
        restrictedTrees.some((root) => within(source, root))
      ) {
        throw new Error(
          "Ascend worker path must be a dedicated module directory",
        );
      }
      if (brokered) {
        checkSource(source);
        compileBundle = source;
        for (const path of [
          "cdistgrad.json",
          `${cdistGradBaselineHeaders}/cdist_grad_p2.h`,
          ...(auto ? ["studio_ict_worker.py"] : []),
        ]) {
          const file = join(source, path);
          if (realpathSync(file) !== file || !statSync(file).isFile())
            throw new Error(
              "Pinned CdistGrad inputs must be regular files, not symlinks",
            );
          fixedMount(file, join("/studio/integration", path));
        }
        if (auto) pythonPaths.add("/studio/integration");
      } else {
        fixedMount(source, "/studio/integration");
        pythonPaths.add("/studio/integration");
      }
    }
  }
  if (toolkitHost) {
    // The coordinator needs release provenance, not the toolkit or its executables.
    const arch =
      process.arch === "arm64"
        ? "aarch64"
        : process.arch === "x64"
          ? "x86_64"
          : process.arch;
    const metadata = "ascend_toolkit_install.info";
    env.ASCEND_HOME_PATH = "/studio/cann";
    for (const path of [
      metadata,
      `${arch}-linux/${metadata}`,
      `latest/${arch}-linux/${metadata}`,
    ]) {
      const file = join(toolkitHost, path);
      if (!existsSync(file)) continue;
      const source = realpathSync(file);
      if (within(source, toolkitHost) && statSync(source).isFile())
        fixedMount(source, join(env.ASCEND_HOME_PATH, path));
    }
    if (integration.STUDIO_CANN_VERSION !== undefined)
      env.STUDIO_CANN_VERSION = integration.STUDIO_CANN_VERSION;
  } else if (ascendRun) {
    pythonPaths.add("/studio/python");
    linkSystemLinker(options, system);
    const roots = new Set(
      ["/usr/local/Ascend", "/opt/Ascend", "/opt/ascend"].filter((path) =>
        existsSync(path),
      ),
    );
    for (const key of cannRoots) {
      const path = integration[key];
      if (!path) continue;
      if (!isAbsolute(path))
        throw new Error(`Expected an absolute directory for ${key}`);
      const root = resolve(path);
      env[key] = root;
      roots.add(root);
    }
    const allowedRoots = [...roots];
    for (const path of allowedRoots) mountPrefix(path);
    const libraries = new Set<string>();
    for (const [key, list] of [
      ["LD_LIBRARY_PATH", libraries],
      ["PATH", paths],
      ["PYTHONPATH", pythonPaths],
    ] as const) {
      for (const value of integration[key]?.split(":") ?? []) {
        if (
          isAbsolute(value) &&
          allowedRoots.some((root) => within(value, root))
        )
          list.add(resolve(value));
      }
    }
    for (const root of roots) {
      for (const dir of ["bin", "compiler/bin"])
        if (existsSync(join(root, dir))) paths.add(join(root, dir));
      for (const dir of ["lib64", "lib", "runtime/lib64"])
        if (existsSync(join(root, dir))) libraries.add(join(root, dir));
    }
    if (libraries.size) env.LD_LIBRARY_PATH = [...libraries].join(":");
    for (const key of cannSettings) {
      const value = integration[key];
      if (value !== undefined) env[key] = value;
    }
    // Use the real accelerator nodes without importing unrelated host devices or /dev sockets.
    for (const name of readdirSync("/dev")) {
      if (
        !/^(?:davinci(?:\d+|_manager)?|devmm_svm|hisi_hdc|dvpp_cmdlist|svm\d+|ascend_\w+)$/.test(
          name,
        )
      )
        continue;
      const path = join("/dev", name);
      if (statSync(path).isCharacterDevice())
        options.push("--dev-bind", path, path);
    }
  } else if (spec.purpose === "run" && spec.fakeStepSeconds !== undefined) {
    env.STUDIO_FAKE_STEP_SECONDS = spec.fakeStepSeconds;
  }
  if (spec.purpose === "relay" && spec.terminal) {
    env.STUDIO_TERMINAL_TYPE = spec.terminal.type;
    env.STUDIO_TERMINAL_REASON = spec.terminal.reason;
  }
  env.PATH = [...paths].join(":");
  pythonPaths.add("/studio/python");
  env.PYTHONPATH = [...pythonPaths].join(":");
  for (const [key, value] of Object.entries(env))
    options.push("--setenv", key, value);
  // Keep -m from resolving Python modules out of an untrusted workspace.
  options.push(
    "--bind",
    workspace,
    "/workspace",
    "--chdir",
    "/studio",
    "--remount-ro",
    "/",
  );
  if (options.some((value) => value.includes("\0")))
    throw new Error("Sandbox option contains a NUL byte");
  return {
    options: options.join("\0") + "\0",
    python,
    module,
    compileBundle,
    auto,
  };
}
