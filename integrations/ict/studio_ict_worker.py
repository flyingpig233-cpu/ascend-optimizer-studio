"""Run packaged ICT CdistGrad recipes and generated FP32 programs."""

from __future__ import annotations

import json
import math
import os
import re
import signal
import subprocess
from collections.abc import Callable, Sequence
from contextlib import suppress
from functools import partial
from hashlib import sha256
from pathlib import Path

from agent.ascend_worker import optimize as optimize_builtin
from agent.cdistgrad_compile import build_source, run_native_case, split_compute_for_j
from agent.cdistgrad_program import render_body
from agent.evolution import Candidate, CandidateError, Proposal, Trial, evolve
from agent.opencode_go import MODEL_PREFIX, CodegenProposal, request_codegen, request_plan
from agent.worker import ManagedWorker, WorkerError
from ascend_adapter.device import discover_cann_version

_BUNDLE = Path(__file__).resolve().parent
_SOURCE_NAME = "cdist_grad_p2.h"


def _workloads(config: dict) -> tuple[int, dict]:
    device = re.fullmatch(r"ascend-(0|[1-9][0-9]{0,9})", config["device_id"])
    if not device or int(device[1]) > 2**31 - 1:
        raise WorkerError("Select a discovered Ascend logical device")
    bench = config["benchmark"]
    if bench["dtype"] not in {"float16", "float32"}:
        raise WorkerError("CdistGrad p=2 supports float16 and float32 in this integration")
    for shape in bench["shapes"]:
        if len(shape) != 4 or shape[-1] > 4096 or math.prod(shape) > 4_194_304:
            raise WorkerError("CdistGrad requires [B,P,R,M] with M <= 4096 and B*P*R*M <= 4194304")
    return int(device[1]), bench


def _result(report: Path) -> dict:
    try:
        result = json.loads(report.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        raise CandidateError(f"Could not read CdistGrad evidence from {report.name}") from error
    if not isinstance(result, dict):
        raise CandidateError(f"Invalid CdistGrad result in {report.name}")
    return result


def _value(result: dict, key: str) -> float:
    value = result.get(key)
    if type(value) not in (float, int) or not 0 <= value < math.inf:
        raise CandidateError(f"CdistGrad reported invalid {key}")
    return value


def _check_report(result: dict) -> tuple[bool, float, float]:
    passed = result.get("passed")
    if type(passed) is not bool:
        raise CandidateError("CdistGrad did not report a correctness verdict")
    return passed, _value(result, "max_abs_error"), _value(result, "max_rel_error")


def _case_log(stage: str, index: int, seed: int | None) -> str:
    return f"{stage}-{index}.log" if seed is None else f"{stage}-{index}-{seed}.log"


class _CdistGradEvidence:
    # The trusted harness checks the model reported by ACL for each logical device invocation.
    device_model = "Ascend910B3"

    def __init__(self, worker: ManagedWorker):
        self.worker = worker
        self.device, self.bench = _workloads(worker.config)

    def candidate_evidence(self, description: str, source: str, build: Callable[[Path], str],
                           run_case: Callable[[Path, str, int, int | None], dict]) -> Candidate:
        return Candidate(description, source, _SOURCE_NAME, "cpp", build,
                         lambda workspace: self.correctness(partial(run_case, workspace)),
                         lambda workspace: self.benchmark(partial(run_case, workspace)))

    def correctness(self, run_case: Callable[[str, int, int | None], dict]) -> dict:
        abs_max = rel_max = 0.0
        for index, shape in enumerate(self.bench["shapes"]):
            for seed in (731, 732):
                result = run_case("check", index, seed)
                passed, absolute, relative = _check_report(result)
                abs_max = max(abs_max, absolute)
                rel_max = max(rel_max, relative)
                if not passed:
                    return {"passed": False, "max_abs_error": abs_max, "max_rel_error": rel_max,
                            "summary": f"FP64 tolerance exceeded for [B,P,R,M]={shape}, seed {seed}"}
        return {"passed": True, "max_abs_error": abs_max, "max_rel_error": rel_max,
                "summary": "Matched two seeded FP64 references per shape, including zero and near-zero distances"}

    def benchmark(self, run_case: Callable[[str, int, int | None], dict]) -> list[dict]:
        rows = []
        warmup, repeats = self.bench["warmup_count"], self.bench["repeat_count"]
        for index, shape in enumerate(self.bench["shapes"]):
            result = run_case("bench", index, None)
            latency = _value(result, "latency_us")
            if latency == 0:
                raise CandidateError(f"CdistGrad stream event timing is zero for {shape}")
            b, p, _, m = shape
            rows.append({"shape": shape, "dtype": self.bench["dtype"], "warmup_count": warmup,
                         "repeat_count": repeats, "latency_us": latency, "throughput": b * p * m * 1e6 / latency,
                         "device_model": self.device_model, "cann_version": self.cann_version})
        return rows


class _CdistGradBackend(_CdistGradEvidence):

    def __init__(self, worker: ManagedWorker):
        super().__init__(worker)
        metadata = _BUNDLE / "cdistgrad.json"
        if not metadata.is_file():
            raise WorkerError("Install the CdistGrad benchmark and recipes with package_cdistgrad.py")
        manifest = json.loads(metadata.read_text(encoding="utf-8"))
        self.revision = manifest["revision"]
        self.recipes = {recipe["name"]: recipe for recipe in manifest["variants"][self.bench["dtype"]]}
        self.toolkit = os.environ.get("ASCEND_HOME_PATH") or os.environ.get("ASCEND_TOOLKIT_HOME")
        self.cann_version = discover_cann_version()
        if not self.toolkit or self.cann_version is None:
            raise WorkerError("Set the installed CANN Toolkit environment for the CdistGrad worker")

    def propose(self, incumbent: Trial | None, history: Sequence[Trial]) -> str | Proposal | None:
        if incumbent is None:
            return "baseline"
        attempted = {trial.strategy for trial in history}
        available = next((name for name in self.recipes if name not in attempted), None)
        if available is None or not self.worker.config["agent_model"].startswith(MODEL_PREFIX):
            return available
        plan = request_plan(self.worker, len(history) + 1)
        if plan and (plan.strategy not in self.recipes or plan.strategy in attempted):
            raise WorkerError("OpenCode Go proposed a CdistGrad recipe that is not available for this run")
        return plan

    def candidate(self, strategy: str) -> Candidate:
        recipe = self.recipes[strategy]
        headers = _BUNDLE / recipe["headers"]
        source = (headers / _SOURCE_NAME).read_text(encoding="utf-8")
        return self.candidate_evidence(recipe["description"], source,
                                       lambda workspace: self.build(workspace, headers, recipe["patches"]),
                                       self.run_case)

    def command(self, workspace: Path, log_name: str, args: list[str]) -> None:
        self.worker.checkpoint(False)
        log = workspace / log_name
        try:
            with log.open("wb") as out, subprocess.Popen(args, cwd=workspace, stdout=out, stderr=subprocess.STDOUT,
                                                        stdin=subprocess.DEVNULL, start_new_session=True) as child:
                try:
                    while True:
                        try:
                            status = child.wait(timeout=0.2)
                            break
                        except subprocess.TimeoutExpired:
                            self.worker.check_stopping()
                            self.worker.poll_control()
                finally:
                    if child.poll() is None:
                        with suppress(ProcessLookupError):
                            os.killpg(child.pid, signal.SIGKILL)
                        child.wait()
        except OSError as error:
            raise CandidateError(f"Could not run {Path(args[0]).name}: {error}") from error
        self.worker.checkpoint(False)
        if status:
            with log.open("rb") as out:
                out.seek(-min(log.stat().st_size, 360), os.SEEK_END)
                detail = out.read().decode(errors="replace").strip()
            raise CandidateError(f"{log_name}: exit {status}: {detail}")

    def build(self, workspace: Path, headers: Path, patches: list[str]) -> str:
        build = workspace / "build"
        self.command(workspace, "configure.log", [
            "cmake", "-S", str(_BUNDLE / "bench"), "-B", str(build),
            f"-DASCEND_CANN_PACKAGE_PATH={self.toolkit}", f"-DCDISTGRAD_MANAGED_HEADERS={headers}",
            f"-DCDISTGRAD_MANAGED_DTYPE={self.bench['dtype']}",
        ])
        self.command(workspace, "build.log", ["cmake", "--build", str(build), "--parallel", "2"])
        return f"Built pinned ops-math {self.revision}; patches: {', '.join(patches) or 'none'}"

    def run_case(self, workspace: Path, stage: str, index: int, seed: int | None) -> dict:
        log = _case_log(stage, index, seed)
        shape = self.bench["shapes"][index]
        if seed is None:
            params = self.bench["warmup_count"], self.bench["repeat_count"]
        else:
            tolerance = self.worker.config["tolerance"]
            params = seed, tolerance["atol"], tolerance["rtol"]
        executable = workspace / "build/cdistgrad_bench"
        report = (workspace / log).with_suffix(".json")
        report.unlink(missing_ok=True)
        self.command(workspace, log, [str(executable), stage, str(self.device),
                                      *map(str, shape), *map(str, params), str(report)])
        return _result(report)


class _AutoCdistGradBackend(_CdistGradEvidence):
    def __init__(self, worker: ManagedWorker):
        super().__init__(worker)
        if self.bench["dtype"] != "float32" or not worker.config["agent_model"].startswith(MODEL_PREFIX):
            raise WorkerError("Automatic CdistGrad requires FP32 and an OpenCode Go model")
        metadata = _BUNDLE / "cdistgrad.json"
        if not metadata.is_file():
            raise WorkerError("Install the pinned CdistGrad integration before optimizing")
        manifest = json.loads(metadata.read_text(encoding="utf-8"))
        self.baseline = next(recipe for recipe in manifest["variants"]["float32"] if recipe["name"] == "baseline")
        self.header = (_BUNDLE / self.baseline["headers"] / _SOURCE_NAME).read_text(encoding="utf-8")
        self.prefix, _, self.suffix = split_compute_for_j(self.header)
        self.cann_version = discover_cann_version()
        if self.cann_version is None:
            raise WorkerError("The installed CANN Toolkit version could not be verified for CdistGrad")
        self.plan: tuple[int, CodegenProposal] | None = None

    def propose(self, incumbent: Trial | None, history: Sequence[Trial]) -> str | Proposal | None:
        if incumbent is None:
            return "baseline"
        iteration = len(history) + 1
        plan = request_codegen(self.worker, iteration)
        if plan is None:
            return None
        self.plan = iteration, plan
        return Proposal(f"generated-{iteration}", plan.hypothesis, plan.steps)

    def candidate(self, strategy: str) -> Candidate:
        if strategy == "baseline":
            return self.native_candidate(self.baseline["description"], self.header)

        iteration = int(strategy.removeprefix("generated-"))
        if self.plan is not None and self.plan[0] == iteration:
            _, plan = self.plan
            self.plan = None
        else:
            # A started experiment can predate its source event. Replay the planner's
            # durable receipt, rather than assuming source already reached the outbox.
            plan = request_codegen(self.worker, iteration)
        if plan is None:
            raise WorkerError("A started CdistGrad experiment has no saved generation plan")
        try:
            source = self.prefix + render_body(plan.body) + self.suffix
        except CandidateError as error:
            reason = str(error)

            def reject(_workspace: Path):
                raise CandidateError(reason)

            return Candidate("Rejected restricted CdistGrad program", json.dumps(plan.body),
                             "rejected-program.txt", "text", reject, reject, reject)
        return self.native_candidate("Generated UB-only CdistGrad ComputeForJ program", source)

    def native_candidate(self, description: str, source: str) -> Candidate:
        digest = sha256(source.encode("utf-8")).hexdigest()

        def run_case(workspace: Path, stage: str, index: int, seed: int | None) -> dict:
            case = {"digest": digest, "index": index, "stage": stage}
            if seed is not None:
                case["seed"] = seed
            return run_native_case(self.worker, workspace / _case_log(stage, index, seed), case)

        return self.candidate_evidence(description, source,
                                       lambda workspace: build_source(self.worker, workspace, source), run_case)


def optimize(worker: ManagedWorker) -> None:
    if worker.config["operator"] == "cdistgrad":
        evolve(worker, lambda: _CdistGradBackend(worker))
    elif worker.config["operator"] == "cdistgrad-auto":
        evolve(worker, lambda: _AutoCdistGradBackend(worker))
    else:
        optimize_builtin(worker)


if __name__ == "__main__":
    raise SystemExit(ManagedWorker.from_environment().run("ascend", optimize))
