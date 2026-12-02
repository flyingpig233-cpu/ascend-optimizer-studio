from __future__ import annotations

import inspect
import json
import math
import re
import statistics
import sys
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING

from ascend_adapter.benchmark import measure
from ascend_adapter.device import discover_cann_version
from telemetry.runtime import stable_id

from .worker import ManagedWorker, WorkerError

if TYPE_CHECKING:
    from torch import Tensor

class VectorAddEvidence:
    def __init__(self, worker: ManagedWorker):
        self.worker = worker
        if worker.config["operator"] != "vector-add":
            raise WorkerError("The built-in Ascend worker supports vector-add; deploy a managed module for other operators")
        match = re.fullmatch(r"ascend-([0-9]+)", worker.config["device_id"])
        if not match:
            raise WorkerError("Select a discovered Ascend device (ascend-<logical index>)")
        if any(math.prod(shape) > 4_194_304 for shape in worker.config["benchmark"]["shapes"]):
            raise WorkerError("The built-in vector-add worker caps each shape at 4,194,304 elements")
        try:
            import torch
            import torch_npu
            from . import vector_add
        except (ImportError, OSError, RuntimeError) as error:
            raise WorkerError("Compatible torch and torch_npu are not importable in the worker environment") from error
        self.torch = torch
        self.kernels = vector_add
        self.npu = torch_npu.npu
        index = int(match[1])
        if not self.npu.is_available() or index >= self.npu.device_count():
            raise WorkerError("No corresponding Ascend device is visible to torch_npu")
        version = discover_cann_version()
        if version is None:
            raise WorkerError("CANN toolkit version could not be verified from installed metadata")
        self.cann_version = version
        self.device = torch.device(f"npu:{index}")
        self.npu.set_device(self.device)
        self.device_model = self.npu.get_device_name(self.device)
        if not self.device_model:
            raise WorkerError("Ascend device model could not be detected")
        self.config = worker.config["benchmark"]
        self.dtype = getattr(torch, self.config["dtype"])

    def tensors(self, shape: Sequence[int], ordinal: int, reuse: bool, *, reference: bool) -> tuple[Tensor, Tensor, Tensor | None, Tensor | None]:
        torch = self.torch
        generator = torch.Generator(device="cpu").manual_seed(82891 + ordinal)
        left = torch.randn(tuple(shape), generator=generator, dtype=torch.float32).to(self.dtype)
        right = torch.randn(tuple(shape), generator=generator, dtype=torch.float32).to(self.dtype)
        expected = left + right if reference else None
        left, right = left.to(self.device), right.to(self.device)
        out = torch.empty_like(left) if reuse else None
        return left, right, out, expected

    def correctness(self, function: Callable[[Tensor, Tensor, Tensor | None], Tensor], reuse: bool) -> dict:
        torch = self.torch
        tolerance = self.worker.config["tolerance"]
        absolute = relative = 0.0
        passed = True
        summary = "Matched the seeded CPU reference for every configured shape and dtype"
        for ordinal, shape in enumerate(self.config["shapes"]):
            self.worker.checkpoint(False)
            left, right, out, expected = self.tensors(shape, ordinal, reuse, reference=True)
            assert expected is not None
            actual = function(left, right, out).detach().cpu()
            if actual.shape != expected.shape or actual.dtype != expected.dtype:
                return {"passed": False, "max_abs_error": sys.float_info.max, "max_rel_error": sys.float_info.max,
                        "summary": f"Output shape or dtype differs for workload {shape}"}
            values = actual.to(torch.float64)
            reference = expected.to(torch.float64)
            if not bool(torch.isfinite(values).all()):
                return {"passed": False, "max_abs_error": sys.float_info.max, "max_rel_error": sys.float_info.max,
                        "summary": f"Non-finite output for workload {shape}; error exceeds finite range"}
            error = (values - reference).abs()
            absolute = max(absolute, float(error.max()))
            relative = max(relative, float((error / reference.abs().clamp_min(1e-12)).max()))
            if not torch.allclose(values, reference, atol=tolerance["atol"], rtol=tolerance["rtol"]):
                passed, summary = False, f"Tolerance exceeded for workload {shape}"
        return {"passed": passed, "max_abs_error": absolute, "max_rel_error": relative, "summary": summary}

    def benchmark(self, function: Callable[[Tensor, Tensor, Tensor | None], Tensor], reuse: bool) -> list[dict]:
        results = []
        with self.torch.inference_mode():
            for ordinal, shape in enumerate(self.config["shapes"]):
                self.worker.checkpoint(False)
                left, right, out, _ = self.tensors(shape, ordinal, reuse, reference=False)
                results.append(measure(lambda: function(left, right, out), lambda: self.npu.synchronize(self.device),
                                       shape=shape, dtype=self.config["dtype"], warmup_count=self.config["warmup_count"],
                                       repeat_count=self.config["repeat_count"], device_model=self.device_model,
                                       cann_version=self.cann_version, checkpoint=lambda: self.worker.checkpoint(False)))
        return results


class Journal:
    def __init__(self, worker: ManagedWorker):
        self.worker = worker
        self.iteration = stable_id(worker.run_id, "ascend-iteration-1")

    def key(self, event_type: str, experiment: str | None = None, label: str = "") -> str:
        return stable_id(self.worker.run_id, f"{self.iteration}/{experiment or 'iteration'}/{event_type}/{label}")

    def event(self, event_type: str, payload: dict, experiment: str | None = None, *, label: str = "") -> dict:
        self.worker.checkpoint(False)
        return self.worker.publisher.publish(event_type, payload, iteration_id=self.iteration, experiment_id=experiment,
                                             event_id=self.key(event_type, experiment, label))

    def phase(self, phase: str, label: str = "") -> None:
        self.event("agent.phase.changed", {"phase": phase}, label=phase + label)

    def artifact(self, experiment: str, name: str, kind: str, data: bytes) -> None:
        self.worker.checkpoint(False)
        key = self.key("artifact.registered", experiment, name)
        self.worker.publisher.artifact(stable_id(self.worker.run_id, "artifact/" + key), name, kind,
                                       "text/plain" if kind == "source" else "application/json", data,
                                       event_id=key, iteration_id=self.iteration, experiment_id=experiment)

    def candidate(self, evidence: VectorAddEvidence, *, reuse: bool, parent: str | None, reference: float | None) -> tuple[str, float | None]:
        strategy = "preallocated-output" if reuse else "baseline"
        experiment = stable_id(self.worker.run_id, "ascend-candidate/" + strategy)
        function = evidence.kernels.preallocated if reuse else evidence.kernels.baseline
        source = "import torch\nfrom torch import Tensor\n\n" + inspect.getsource(function)
        self.event("experiment.started", {"parent_experiment_id": parent, "strategy": strategy,
                   "description": "Reuse the output buffer" if reuse else "TorchNPU vector-add reference"}, experiment)
        self.phase("DEVELOPING", strategy)
        self.event("code.changed", {"snapshot": source, "language": "python"}, experiment)
        self.artifact(experiment, "candidate.py", "source", source.encode("utf-8"))
        self.phase("COMPILING", strategy)
        self.event("build.started", {}, experiment)
        compile(source, "candidate.py", "exec")
        build = {"passed": True, "summary": "Python source validated; TorchNPU dispatch is exercised on device during correctness"}
        self.artifact(experiment, "build.json", "build", json.dumps(build).encode())
        self.event("build.completed", build, experiment)
        self.phase("CORRECTNESS", strategy)
        prior = self.worker.publisher.get_event(self.key("correctness.completed", experiment))
        correctness = prior["payload"] if prior else evidence.correctness(function, reuse)
        self.event("correctness.completed", correctness, experiment)
        self.artifact(experiment, "correctness.json", "correctness", json.dumps(correctness).encode())
        if not correctness["passed"]:
            self.event("experiment.rejected", {"reason": "Correctness gate failed"}, experiment)
            return experiment, None

        self.phase("BENCHMARKING", strategy)
        self.event("benchmark.started", {}, experiment)
        previous = self.worker.publisher.get_event(self.key("benchmark.completed", experiment))
        results = previous["payload"]["results"] if previous else evidence.benchmark(function, reuse)
        if any((row["device_model"], row["cann_version"]) != (evidence.device_model, evidence.cann_version) for row in results):
            raise WorkerError("Device model or CANN version changed since benchmarking began")
        report = {"source": "ascend", "results": results}
        self.event("benchmark.completed", report, experiment)
        self.artifact(experiment, "benchmark.json", "benchmark", json.dumps(report).encode())
        self.phase("EVALUATING", strategy)
        latency = statistics.fmean(row["latency_us"] for row in results)
        if reference is not None and latency >= reference * 0.995:
            self.event("experiment.rejected", {"reason": "Did not beat the measured baseline by at least 0.5%"}, experiment)
            return experiment, latency
        self.event("experiment.accepted", {"reason": "Matched CPU reference and completed real device measurements"}, experiment)
        if self.worker.config["auto_promote"]:
            self.phase("COMMITTING", strategy)
            self.event("best_version.updated", {"reason": "Baseline established" if reference is None else "Verified improvement on the same Ascend device"}, experiment)
        return experiment, latency


def optimize(worker: ManagedWorker) -> None:
    journal = Journal(worker)
    if worker.publisher.has_event(journal.key("iteration.completed")):
        return
    evidence = VectorAddEvidence(worker)
    journal.event("iteration.started", {"number": 1})
    journal.phase("ANALYZING")
    journal.event("agent.task.updated", {"role": "benchmark-driver", "task": "Evaluate vector-add on the selected Ascend device"})
    journal.event("agent.hypothesis.created", {"hypothesis": "Reusing the destination may reduce allocation and dispatch overhead for vector-add."})
    journal.phase("PLANNING")
    journal.event("agent.plan.created", {"steps": ["Validate the baseline and output-buffer variant against the seeded CPU reference", "Measure both on the same NPU and workloads", "Promote only a verified measured improvement"]})
    parent, baseline_latency = journal.candidate(evidence, reuse=False, parent=None, reference=None)
    if baseline_latency is None:
        raise WorkerError("Ascend baseline did not pass correctness validation")
    journal.candidate(evidence, reuse=True, parent=parent, reference=baseline_latency)
    journal.event("iteration.completed", {})


def main() -> int:
    return ManagedWorker.from_environment().run("ascend", optimize)


if __name__ == "__main__":
    raise SystemExit(main())
