"""Generate and run a bounded AscendC vector-add recipe, never model-supplied host code."""

from __future__ import annotations

import ctypes
import json
import os
import re
import shutil
import signal
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from string import Template
from typing import TYPE_CHECKING

from .evolution import CandidateError
from .worker import ManagedWorker, WorkerError

if TYPE_CHECKING:
    from torch import Tensor

_RESOURCES = Path(__file__).with_name("ascendc")
_TYPES = {"float16": "half", "float32": "float"}
_ENVIRONMENT = frozenset({"PATH", "LD_LIBRARY_PATH", "PYTHONPATH", "HOME", "TMPDIR", "LANG", "ASCEND_HOME_PATH",
                          "ASCEND_TOOLKIT_HOME", "ASCEND_OPP_PATH", "ASCEND_AICPU_PATH", "ASCEND_RUNTIME_PATH",
                          "TOOLCHAIN_HOME", "ASCEND_CANN_PACKAGE_PATH"})


@dataclass(frozen=True)
class Recipe:
    tile_elements: int
    max_blocks: int


@cache
def recipes() -> dict[str, Recipe]:
    values = json.loads((_RESOURCES / "vector_add_recipes.json").read_text(encoding="utf-8"))
    return {f"ascendc-t{tile}-b{blocks}": Recipe(tile, blocks)
            for tile in values["tile_elements"] for blocks in values["max_blocks"]}


def render_source(recipe: Recipe, dtype: str) -> str:
    template = Template((_RESOURCES / "vector_add.asc.in").read_text(encoding="utf-8"))
    return template.substitute(element=_TYPES[dtype], tile_elements=recipe.tile_elements, max_blocks=recipe.max_blocks,
                               kernel=f"studio_add_{dtype}_t{recipe.tile_elements}_b{recipe.max_blocks}")


class AscendCToolchain:
    def __init__(self, worker: ManagedWorker, device_model: str, cann_version: str):
        self.worker = worker
        self.dtype = worker.config["benchmark"]["dtype"]
        if self.dtype not in _TYPES:
            raise WorkerError("AscendC vector-add generation supports float16 and float32; choose one of these dtypes")
        if not device_model.lower().startswith(("ascend910b", "ascend910_93")):
            raise WorkerError("AscendC vector-add generation requires a supported Atlas A2/A3 (dav-2201) device")
        major = re.match(r"[0-9]+", cann_version)
        self.compiler = shutil.which("bisheng")
        if major is None or int(major[0]) < 9 or self.compiler is None:
            raise WorkerError("AscendC generation requires CANN 9.0 or newer and bisheng on the Worker PATH")

    def build(self, workspace: Path, source: str) -> str:
        candidate = workspace / "candidate.asc"
        candidate.write_text(source, encoding="utf-8")
        temporary = workspace / "kernel.building.so"
        temporary.unlink(missing_ok=True)
        command = [self.compiler, "-shared", "-fPIC", "--npu-arch=dav-2201", candidate.name, "-o", temporary.name]
        environment = {key: value for key, value in os.environ.items() if key in _ENVIRONMENT}
        with (workspace / "build.log").open("w+b") as log:
            self.worker.checkpoint(False)
            try:
                process = subprocess.Popen(command, cwd=workspace, env=environment, stdin=subprocess.DEVNULL,
                                           stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            except OSError as error:
                raise CandidateError(f"Could not start BiSheng: {error}") from error
            try:
                while True:
                    self.worker.checkpoint(False)
                    try:
                        status = process.wait(timeout=0.05)
                        break
                    except subprocess.TimeoutExpired:
                        continue
            finally:
                if process.poll() is None:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    process.wait()
            self.worker.checkpoint(False)
            if status != 0:
                end = log.seek(0, os.SEEK_END)
                log.seek(max(0, end - 1200))
                detail = log.read().decode("utf-8", errors="replace").strip()
                raise CandidateError(f"BiSheng failed (exit {status}): {detail}")
        if not temporary.is_file():
            raise CandidateError("BiSheng did not produce the AscendC shared library")
        temporary.replace(workspace / "kernel.so")
        self._load(workspace)
        return "BiSheng built an AscendC shared library for dav-2201 and resolved its launcher"

    def _load(self, workspace: Path):
        try:
            entry = ctypes.CDLL(str(workspace / "kernel.so")).studio_launch_vector_add
        except (OSError, AttributeError) as error:
            raise CandidateError(f"Could not load the compiled AscendC launcher: {error}") from error
        entry.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]
        entry.restype = ctypes.c_int
        return entry

    def bind(self, workspace: Path, stream: Callable[[], int]) -> Callable[[Tensor, Tensor, Tensor | None], Tensor]:
        entry = self._load(workspace)

        def launch(left: Tensor, right: Tensor, out: Tensor | None) -> Tensor:
            assert out is not None  # The evidence driver always allocates the destination for this recipe.
            status = entry(left.data_ptr(), right.data_ptr(), out.data_ptr(), left.numel(), stream())
            if status:
                raise CandidateError(f"AscendC launch failed with ACL status {status}")
            return out

        return launch
