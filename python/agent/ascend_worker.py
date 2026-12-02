from __future__ import annotations

import inspect
import math
import re
from collections.abc import Callable, Sequence
from functools import cached_property
from pathlib import Path
from typing import TYPE_CHECKING

from ascend_adapter.benchmark import measure
from ascend_adapter.device import discover_cann_version

from .ascendc_vector_add import AscendCToolchain, Recipe, recipes, render_source
from .evolution import Candidate, CandidateError, Proposal, Trial, evolve
from .opencode_go import MODEL_PREFIX, request_plan
from .worker import ManagedWorker, WorkerError

if TYPE_CHECKING:
    from torch import Tensor


class _VectorAddEvidence:
    def __init__(self, worker: ManagedWorker):
        self.worker = worker
        if worker.config["operator"] != "vector-add":
            raise WorkerError("The built-in Ascend worker supports vector-add; deploy a managed module for other operators")
        match = re.fullmatch(r"ascend-(0|[1-9][0-9]{0,9})", worker.config["device_id"])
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

    def tensors(self, shape: Sequence[int], seed: int, reuse: bool, *, reference: bool) -> tuple[Tensor, Tensor, Tensor | None, Tensor | None]:
        torch = self.torch
        generator = torch.Generator(device="cpu").manual_seed(seed)
        left = torch.randn(tuple(shape), generator=generator, dtype=torch.float32).to(self.dtype)
        right = torch.randn(tuple(shape), generator=generator, dtype=torch.float32).to(self.dtype)
        expected = left + right if reference else None
        left, right = left.to(self.device), right.to(self.device)
        out = torch.empty_like(left) if reuse else None
        return left, right, out, expected

    def dispatch(self, function: Callable[[Tensor, Tensor, Tensor | None], Tensor], left: Tensor, right: Tensor, out: Tensor | None) -> Tensor:
        try:
            return function(left, right, out)
        except RuntimeError as error:
            raise CandidateError(f"TorchNPU dispatch failed: {error}") from error

    def synchronize(self) -> None:
        try:
            self.npu.synchronize(self.device)
        except RuntimeError as error:
            raise CandidateError(f"TorchNPU synchronization failed: {error}") from error

    def correctness(self, function: Callable[[Tensor, Tensor, Tensor | None], Tensor], reuse: bool) -> dict:
        torch = self.torch
        tolerance = self.worker.config["tolerance"]
        absolute = relative = 0.0
        # Start with the smallest configured workload, then verify every shape with two fixed seeds.
        workloads = sorted(enumerate(self.config["shapes"]), key=lambda entry: math.prod(entry[1]))
        with torch.inference_mode():
            for ordinal, shape in workloads:
                for seed in (82891 + 2 * ordinal, 82892 + 2 * ordinal):
                    self.worker.checkpoint(False)
                    left, right, out, expected = self.tensors(shape, seed, reuse, reference=True)
                    assert expected is not None
                    if out is not None:
                        # A no-op or partial write must not pass on a recycled output buffer.
                        out.fill_(float("nan"))
                        self.synchronize()
                    actual = self.dispatch(function, left, right, out)
                    if actual.shape != expected.shape or actual.dtype != expected.dtype or actual.device != self.device:
                        raise CandidateError(f"Output shape, dtype or device differs for workload {shape}")
                    try:
                        actual = actual.cpu()
                    except RuntimeError as error:
                        raise CandidateError(f"TorchNPU result readback failed: {error}") from error
                    values = actual.to(torch.float64)
                    if not bool(torch.isfinite(values).all()):
                        raise CandidateError(f"Non-finite output for workload {shape}")
                    reference = expected.to(torch.float64)
                    error = (values - reference).abs()
                    absolute = max(absolute, float(error.max()))
                    relative = max(relative, float((error / reference.abs().clamp_min(1e-12)).max()))
                    if not torch.allclose(values, reference, atol=tolerance["atol"], rtol=tolerance["rtol"]):
                        return {"passed": False, "max_abs_error": absolute, "max_rel_error": relative,
                                "summary": f"Tolerance exceeded for workload {shape} (seed {seed})"}
        return {"passed": True, "max_abs_error": absolute, "max_rel_error": relative,
                "summary": "Matched two seeded CPU references for every configured shape and dtype"}

    def benchmark(self, function: Callable[[Tensor, Tensor, Tensor | None], Tensor], reuse: bool) -> list[dict]:
        results = []
        with self.torch.inference_mode():
            for ordinal, shape in enumerate(self.config["shapes"]):
                self.worker.checkpoint(False)
                left, right, out, _ = self.tensors(shape, 82891 + 2 * ordinal, reuse, reference=False)
                results.append(measure(lambda: self.dispatch(function, left, right, out),
                                       self.synchronize,
                                       shape=shape, dtype=self.config["dtype"], warmup_count=self.config["warmup_count"],
                                       repeat_count=self.config["repeat_count"], device_model=self.device_model,
                                       cann_version=self.cann_version, checkpoint=lambda: self.worker.checkpoint(False)))
        return results


_VARIANTS = {
    "baseline": ("baseline", "Establish the eager TorchNPU vector-add reference", False, None),
    "preallocated-output": ("preallocated", "Reuse the output buffer to avoid per-dispatch allocation", True, None),
    "aten-add": ("aten_add", "Try the explicit ATen Tensor overload without changing allocation", False, "Tensor"),
    "aten-preallocated-output": ("aten_preallocated", "Try the explicit ATen out overload with the incumbent's output buffer", True, "out"),
}


class _VectorAddBackend:
    def __init__(self, worker: ManagedWorker):
        self.worker = worker

    @cached_property
    def evidence(self) -> _VectorAddEvidence:
        return _VectorAddEvidence(self.worker)

    @property
    def device_model(self) -> str:
        return self.evidence.device_model

    @property
    def cann_version(self) -> str:
        return self.evidence.cann_version

    @cached_property
    def native_toolchain(self) -> AscendCToolchain:
        return AscendCToolchain(self.worker, self.device_model, self.cann_version)

    def propose(self, incumbent: Trial | None, history: Sequence[Trial]) -> str | Proposal | None:
        if incumbent is None:
            return "baseline"
        if self.worker.config["agent_model"].startswith(MODEL_PREFIX):
            _ = self.native_toolchain  # Check compiler and target before spending the Run's model budget.
            proposal = request_plan(self.worker, len(history) + 1)
            if proposal and proposal.strategy not in recipes():
                raise WorkerError("OpenCode Go proposed an unsupported AscendC recipe")
            return proposal
        if len(history) == 1:
            return "preallocated-output"
        if len(history) == 2:
            return "aten-preallocated-output" if incumbent.strategy == "preallocated-output" else "aten-add"
        return None

    def candidate(self, strategy: str) -> Candidate:
        evidence = self.evidence
        recipe = recipes().get(strategy)
        if recipe is not None:
            return self._native_candidate(evidence, recipe)
        name, description, reuse, overload = _VARIANTS[strategy]
        function = getattr(evidence.kernels, name)
        source = "import torch\nfrom torch import Tensor\n\n" + inspect.getsource(function)

        def build(_workspace: Path) -> str:
            try:
                compile(source, "candidate.py", "exec")
                if overload is not None:
                    getattr(evidence.torch.ops.aten.add, overload)
            except (SyntaxError, AttributeError) as error:
                raise CandidateError(f"Candidate could not be loaded: {error}") from error
            return "Validated Python source and operator entry point; NPU dispatch is checked during correctness"

        return Candidate(description, source, "candidate.py", "python", build,
                         lambda _workspace: evidence.correctness(function, reuse),
                         lambda _workspace: evidence.benchmark(function, reuse))

    def _native_candidate(self, evidence: _VectorAddEvidence, recipe: Recipe) -> Candidate:
        toolchain = self.native_toolchain
        source = render_source(recipe, toolchain.dtype)
        description = f"AscendC vector-add: {recipe.tile_elements} elements per tile, at most {recipe.max_blocks} blocks"

        def bind(workspace: Path):
            return toolchain.bind(workspace, lambda: evidence.npu.current_stream(evidence.device).npu_stream)

        return Candidate(description, source, "candidate.asc", "cpp",
                         lambda workspace: toolchain.build(workspace, source),
                         lambda workspace: evidence.correctness(bind(workspace), reuse=True),
                         lambda workspace: evidence.benchmark(bind(workspace), reuse=True))


def optimize(worker: ManagedWorker) -> None:
    evolve(worker, lambda: _VectorAddBackend(worker))


def main() -> int:
    return ManagedWorker.from_environment().run("ascend", optimize)


if __name__ == "__main__":
    raise SystemExit(main())
