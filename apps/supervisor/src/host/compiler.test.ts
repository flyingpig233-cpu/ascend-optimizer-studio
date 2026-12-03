import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { expect, test } from "vitest";
import { defaultConfig } from "../../../../packages/shared/src/config";
import {
  cdistGradAutoOperator,
  cdistGradCompileOperator,
  cdistGradCompilerSlot,
} from "../../../../packages/shared/src/workloads";
import { serveCompileBroker } from "./compiler";
import type { HostSpec } from "./index";
import { acquireLock, bubblewrapPath, findExecutable } from "./linux";
import { decodeNativeReport } from "./native";
import { sandbox } from "./sandbox";

test.skipIf(
  process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64") ||
    !existsSync("/usr/bin/cmake") ||
    !existsSync("/usr/bin/c++"),
)(
  "isolates real CMake targets and retains only valid auto executables (no NPU fixture)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "studio-compiler-"));
    const projectRoot = join(root, "project");
    const bundle = join(root, "bundle");
    const toolkit = join(root, "toolkit");
    const dataRoot = join(root, "data");
    const attemptDir = join(dataRoot, "attempt");
    const workspace = join(dataRoot, "workspace");
    const secret = join(workspace, "private.h");
    const headers = join(
      bundle,
      "recipes/float32/baseline/experimental/math/cdist_grad/op_kernel/common",
    );
    const token = "compiler-must-not-receive-run-token";
    const namespaces = Object.fromEntries(
      ["user", "pid", "net", "ipc"].map((name) => [
        name,
        readlinkSync(`/proc/self/ns/${name}`),
      ]),
    );
    const probe = `
import os
from pathlib import Path

for name, host in ${JSON.stringify(namespaces)}.items():
    assert os.readlink('/proc/self/ns/' + name) != host, name
for path in ${JSON.stringify([projectRoot, bundle, dataRoot, "/studio", "/workspace", "/run"])}:
    assert not Path(path).exists(), path
assert not any(name.startswith('STUDIO_') for name in os.environ)
assert not any(name.startswith(('davinci', 'devmm', 'ascend_', 'hisi_hdc')) for name in os.listdir('/dev'))
assert set(os.listdir('/inputs')) == {'cdist_grad_p2.h', 'cdist_grad_tiling_data.h', 'cdist_grad_tiling_key.h'}
for path in ['/bench', '/inputs']:
    assert os.statvfs(path).f_flag & os.ST_RDONLY, path
Path('/tmp/compiler-probe').write_text('private scratch')
`;
    const controller = new AbortController();
    try {
      for (const directory of [
        projectRoot,
        toolkit,
        attemptDir,
        workspace,
        headers,
        join(bundle, "bench"),
      ])
        mkdirSync(directory, { recursive: true });
      writeFileSync(secret, `#error ${token}\n`);
      writeFileSync(
        join(headers, "cdist_grad_tiling_data.h"),
        "constexpr int data = 1;\n",
      );
      writeFileSync(
        join(headers, "cdist_grad_tiling_key.h"),
        "constexpr int key = 2;\n",
      );
      writeFileSync(
        join(bundle, "bench/kernels.cpp"),
        `
#include "cdist_grad_tiling_data.h"
#include "cdist_grad_tiling_key.h"
#include "cdist_grad_p2.h"
static_assert(data + key + candidate == 6);
int fixtureKernel() { return candidate; }
`,
      );
      for (const name of ["bench_common.h", "bench_modes.h.in"])
        writeFileSync(join(bundle, "bench", name), "");
      const sentinel = join(workspace, "executed.txt");
      writeFileSync(
        join(bundle, "bench/managed_main.cpp"),
        `
#include <fstream>
int fixtureKernel();
int main() {
  std::ofstream(${JSON.stringify(sentinel)}) << "Unexpected execution";
  return fixtureKernel();
}
`,
      );
      writeFileSync(
        join(bundle, "bench/CMakeLists.txt"),
        `
cmake_minimum_required(VERSION 3.16)
project(compiler_probe LANGUAGES CXX)
execute_process(COMMAND python3 -c [=[${probe}]=] RESULT_VARIABLE probe_result)
if(NOT probe_result EQUAL 0)
  message(FATAL_ERROR "Compiler isolation probe failed")
endif()
add_library(cdistgrad_kernels OBJECT kernels.cpp)
target_compile_features(cdistgrad_kernels PRIVATE cxx_std_17)
target_include_directories(cdistgrad_kernels PRIVATE "\${CDISTGRAD_MANAGED_HEADERS}")
add_executable(cdistgrad_bench managed_main.cpp)
target_link_libraries(cdistgrad_bench PRIVATE cdistgrad_kernels)
add_custom_target(not_the_kernel ALL COMMAND "\${CMAKE_COMMAND}" -E false)
`,
      );
      const spec: HostSpec = {
        projectRoot,
        dataRoot,
        workspace,
        attemptDir,
        deviceLockPath: join(dataRoot, "device.lock"),
        runId: "offline-compiler",
        config: {
          ...defaultConfig,
          operator: cdistGradCompileOperator,
          device_id: cdistGradCompilerSlot,
          benchmark: {
            ...defaultConfig.benchmark,
            shapes: [[1, 2, 3, 4]],
            dtype: "float32",
          },
          agent_model: "opencode-go/compiler-test",
          auto_promote: false,
        },
        mode: "ascend",
        python: "python3",
        telemetryUrl: "http://127.0.0.1:1",
        telemetryToken: token,
        purpose: "run",
      };
      const source = `
#if __has_include(${JSON.stringify(secret)})
#error workspace leaked into compiler
#endif
constexpr int candidate = 3;
`;
      const good = JSON.stringify({ source });
      const bad = JSON.stringify({
        source: "#error expected-kernel-compile-error\n",
      });
      async function exchange(
        run: HostSpec,
        chunks: Buffer[],
        deviceLock?: number,
      ) {
        const received: { passed: boolean; summary: string; log: string }[] =
          [];
        await serveCompileBroker(
          bubblewrapPath(),
          run,
          { ASCEND_HOME_PATH: toolkit, STUDIO_TELEMETRY_TOKEN: token },
          bundle,
          Readable.from(chunks),
          new Writable({
            write(chunk: Buffer, _encoding, callback) {
              received.push(JSON.parse(chunk.toString("utf8")));
              callback();
            },
          }),
          controller.signal,
          deviceLock,
        );
        return received;
      }
      const digest = createHash("sha256").update(source).digest("hex");
      const bench = { digest, index: 0, stage: "bench" };
      const frame = (...requests: object[]) =>
        Buffer.from(
          requests.map((item) => `${JSON.stringify(item)}\n`).join(""),
        );
      const received = await exchange(spec, [
        Buffer.from(`{"source":"`),
        Buffer.alloc(1024 * 1024, 120),
        Buffer.from(`"}\n${good.slice(0, 19)}`),
        Buffer.from(`${good.slice(19)}\n${bad}\n`),
        frame({ case: bench }),
      ]);
      expect(
        received.map(({ passed }) => passed),
        JSON.stringify(received),
      ).toEqual([false, true, false, false]);
      expect(received[0]?.summary).toContain("oversized");
      expect(received[2]?.log).toContain("expected-kernel-compile-error");
      expect(received[3]?.summary).toContain("Invalid");
      expect(JSON.stringify(received)).not.toContain(token);
      expect(readdirSync(workspace)).toEqual(["private.h"]);
      expect(readdirSync(attemptDir)).toEqual([]);

      const runId = "auto-compiler";
      const runRoot = join(dataRoot, "supervisor", "runs", runId);
      const auto: HostSpec = {
        ...spec,
        runId,
        attemptDir: join(runRoot, "worker", "1"),
        config: {
          ...spec.config,
          operator: cdistGradAutoOperator,
          device_id: "ascend-2147483647",
        },
      };
      mkdirSync(auto.attemptDir, { recursive: true, mode: 0o700 });
      const results = await exchange(auto, [
        frame(
          { case: { ...bench, digest: "../cdistgrad_bench" } },
          { case: { ...bench, report: "/workspace/private.h" } },
          { case: { ...bench, stage: "check", seed: 733 } },
          { case: bench },
          { source },
          { case: bench },
        ),
      ]);
      expect(
        results.map(({ passed }) => passed),
        JSON.stringify(results),
      ).toEqual([false, false, false, false, true, false]);
      expect(results.slice(0, 3).map(({ summary }) => summary)).toEqual(
        Array(3).fill("Invalid or oversized CdistGrad broker request"),
      );
      expect(results[3]?.summary).toContain("No native build");
      expect(results[4]?.log).toContain(
        "Linking CXX executable cdistgrad_bench",
      );
      expect(results[5]?.summary).toContain("assigned device lease");
      expect(JSON.stringify(results)).not.toContain(token);

      const store = join(runRoot, "cdistgrad-native");
      const artifact = join(store, digest);
      expect(readFileSync(artifact).subarray(0, 4)).toEqual(
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      );
      expect(statSync(artifact).mode & 0o777).toBe(0o500);

      const deviceLock = openSync(auto.deviceLockPath, "wx", 0o600);
      try {
        expect(await acquireLock(deviceLock, "--nonblock")).toBe(true);
        const denied = await exchange(
          auto,
          [frame({ case: { ...bench, index: 1 } }, { case: bench })],
          deviceLock,
        );
        expect(denied.map(({ passed }) => passed)).toEqual([false, false]);
        expect(denied[0]?.summary).toContain("shape index is not configured");
        expect(denied[1]?.summary).toContain("/dev/davinci2147483647");
      } finally {
        closeSync(deviceLock);
      }

      const resume = { ...auto, attemptDir: join(runRoot, "worker", "2") };
      mkdirSync(resume.attemptDir, { mode: 0o700 });
      writeFileSync(
        join(bundle, "bench/CMakeLists.txt"),
        `
cmake_minimum_required(VERSION 3.16)
project(non_elf_fixture LANGUAGES NONE)
file(WRITE "\${CMAKE_BINARY_DIR}/cdistgrad_bench" "#!/bin/sh\\nexit 0\\n")
add_custom_target(cdistgrad_bench COMMAND /bin/chmod 500 "\${CMAKE_BINARY_DIR}/cdistgrad_bench")
`,
      );
      const carried = await exchange(resume, [
        frame({ source }, { source: `${source}\n// Different digest\n` }),
      ]);
      expect(carried.map(({ passed }) => passed)).toEqual([true, false]);
      expect(carried[0]?.summary).toContain("Reused");
      expect(carried[1]?.summary).toContain("ELF executable");
      expect(readdirSync(store)).toEqual([digest]);
      expect(readdirSync(workspace)).toEqual(["private.h"]);

      // Deliberately run a Python coordinator fixture, not the built executable.
      const agentDir = join(projectRoot, "python/agent");
      const contracts = join(projectRoot, "packages/contracts");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(contracts, { recursive: true });
      writeFileSync(join(contracts, "telemetry-v1.schema.json"), "{}");
      writeFileSync(join(bundle, "cdistgrad.json"), "{}");
      writeFileSync(join(headers, "cdist_grad_p2.h"), source);
      writeFileSync(
        join(toolkit, "ascend_toolkit_install.info"),
        "Fixture version",
      );
      const coordinatorProbe = `
import os
from pathlib import Path

mounts = {line.split()[4] for line in Path('/proc/self/mountinfo').read_text().splitlines()}
assert '/usr' not in mounts
assert not Path('/usr/local/Ascend').exists()
assert not Path(${JSON.stringify(toolkit)}).exists()
assert not Path(${JSON.stringify(store)}).exists()
assert not Path('/studio/integration/bench').exists()
assert not any(path.name.startswith(('davinci', 'devmm', 'hisi_hdc')) for path in Path('/dev').iterdir())
assert os.environ['STUDIO_TELEMETRY_TOKEN'] == ${JSON.stringify(token)}
assert (Path(os.environ['ASCEND_HOME_PATH']) / 'ascend_toolkit_install.info').read_text() == 'Fixture version'
print(Path(__file__).name)
`;
      writeFileSync(join(agentDir, "cdistgrad_compile.py"), coordinatorProbe);
      writeFileSync(join(bundle, "studio_ict_worker.py"), coordinatorProbe);
      const base = findExecutable("python3");
      const venv = join(root, "fixture-venv");
      const venvPython = join(venv, "bin/python3");
      mkdirSync(dirname(venvPython), { recursive: true });
      symlinkSync(base, venvPython);
      writeFileSync(join(venv, "pyvenv.cfg"), `home = ${dirname(base)}\n`);
      for (const [run, expected] of [
        [spec, "cdistgrad_compile.py"],
        [{ ...resume, python: venvPython }, "studio_ict_worker.py"],
      ] as const) {
        const coordinator = sandbox(
          run,
          {
            ASCEND_HOME_PATH: toolkit,
            STUDIO_ASCEND_WORKER_PATH: bundle,
            STUDIO_ASCEND_WORKER_MODULE: "override_must_not_run",
          },
          false,
        );
        const result = spawnSync(
          bubblewrapPath(),
          [
            ...coordinator.options.slice(0, -1).split("\0"),
            "--",
            coordinator.python,
            "-m",
            coordinator.module,
          ],
          {
            env: {},
            stdio: ["ignore", "pipe", "pipe", "ignore", "pipe"],
            encoding: "utf8",
            timeout: 2_000,
          },
        );
        expect(result.status, result.error?.message ?? result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe(expected);
      }
    } finally {
      controller.abort();
      rmSync(root, { recursive: true, force: true });
    }
  },
  10_000,
);

test("native report fixtures distinguish harness rejection from an invalid report", () => {
  expect(
    decodeNativeReport(
      "check",
      Buffer.from('{"passed":false,"max_abs_error":2,"max_rel_error":4}\n'),
    ),
  ).toEqual({ passed: false, max_abs_error: 2, max_rel_error: 4 });
  expect(
    decodeNativeReport("bench", Buffer.from('{"latency_us":2}\n')),
  ).toEqual({
    latency_us: 2,
  });
  for (const invalid of [
    "",
    'vendor output\n{"latency_us":2}',
    '{"latency_us":0}',
    '{"latency_us":1e999}',
    '{"latency_us":"2"}',
    '{"latency_us":2,"extra":true}',
  ])
    expect(decodeNativeReport("bench", Buffer.from(invalid))).toBeUndefined();
  expect(
    decodeNativeReport("check", Buffer.from('{"passed":true}')),
  ).toBeUndefined();
});
