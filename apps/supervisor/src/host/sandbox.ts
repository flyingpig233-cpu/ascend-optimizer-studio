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
import type { HostSpec } from "./index";
import { findExecutable, systemPath } from "./linux";

const systemMounts = ["/usr", "/bin", "/lib", "/lib64", "/lib32"];
const resolverMounts = [
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/ssl/certs",
  "/etc/pki/tls/certs/ca-bundle.crt",
];
const cannRoots = [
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

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function overlaps(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

function interpreter(
  spec: HostSpec,
  mountPrefix: (path: string) => void,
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
    mountPrefix(prefix);
    const home = /^home\s*=\s*(.+)$/m
      .exec(readFileSync(pyvenv, "utf8"))?.[1]
      ?.trim();
    if (!home || !isAbsolute(home))
      throw new Error("Python environment has no absolute base interpreter");
    mountPrefix(dirname(home));
    mountPrefix(dirname(dirname(resolved)));
    return executable;
  }
  mountPrefix(dirname(dirname(resolved)));
  return resolved;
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
  const blockedRoots = [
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
  const restrictedTrees = ["/etc", "/dev", "/proc", "/sys", "/run"];
  const checkSource = (source: string) => {
    if (
      within(project, source) ||
      protectedPaths.some((path) => overlaps(source, path))
    ) {
      throw new Error("Sandbox mount overlaps trusted project or data paths");
    }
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

  const system = systemMounts.filter((path) => existsSync(path));
  for (const path of [...system, ...resolverMounts]) {
    if (!existsSync(path)) continue;
    checkSource(realpathSync(path));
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

  const mounted = new Set<string>();
  const mountPrefix = (path: string) => {
    const source = realpathSync(path);
    if (!statSync(source).isDirectory())
      throw new Error("Sandbox dependency must be a directory");
    for (const target of new Set([source, path])) {
      if (mounted.has(target) || system.some((dir) => within(target, dir)))
        continue;
      checkSource(source);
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
  const python = interpreter(spec, mountPrefix);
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
  if (spec.purpose === "run" && spec.mode === "ascend") {
    module = integration.STUDIO_ASCEND_WORKER_MODULE ?? "agent.ascend_worker";
    if (!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*$/i.test(module))
      throw new Error("Invalid Ascend worker module name");
    const integrationPath = integration.STUDIO_ASCEND_WORKER_PATH;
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
      fixedMount(source, "/studio/integration");
      pythonPaths.add("/studio/integration");
    }
    pythonPaths.add("/studio/python");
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
  return { options: options.join("\0") + "\0", python, module };
}
