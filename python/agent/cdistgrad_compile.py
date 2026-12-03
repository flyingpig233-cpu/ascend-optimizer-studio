"""Generate CdistGrad source and request an offline build from the detached host."""

from __future__ import annotations

import json
import select
import sys
from difflib import unified_diff
from pathlib import Path
from textwrap import dedent, indent

from ascend_adapter.device import discover_cann_version

from .evolution import BuildCandidate, CandidateError, Proposal, compile_candidates
from .opencode_go import request_codegen
from .worker import ManagedWorker, WorkerError

_BUNDLE = Path("/studio/integration")
_HEADER = "cdist_grad_p2.h"
_BEGIN = "\n__aicore__ inline void CdistGradP2<T>::ComputeForJ(int64_t j)\n{\n"
_END = "\n}\n\ntemplate <typename T>"
_REPLY_LIMIT = 128 * 1024
_SNAPSHOT_LIMIT = 48 * 1024


def split_compute_for_j(header: str) -> tuple[str, str, str]:
    prefix, begin, tail = header.partition(_BEGIN)
    body, end, suffix = tail.partition(_END)
    if not begin or not end or not body.strip():
        raise WorkerError("The pinned CdistGrad header has no supported ComputeForJ body")
    return prefix + begin, body, end + suffix


def _replace_body(prefix: str, original: str, suffix: str, replacement: str) -> str:
    body = dedent(replacement).strip()
    if body == dedent(original).strip():
        raise WorkerError("OpenCode Go returned the unchanged ComputeForJ body")
    source = prefix + indent(body, "    ") + suffix
    # Leave room for the telemetry envelope around the JSON-encoded source.
    if len(json.dumps(source, ensure_ascii=False).encode()) > _SNAPSHOT_LIMIT:
        raise WorkerError("Generated CdistGrad source exceeds the evidence size limit")
    return source


def _exchange(worker: ManagedWorker, log: Path, request: dict, service: str) -> dict:
    log.unlink(missing_ok=True)
    # Only the trusted coordinator uses stdout for requests. Native subprocesses
    # run under the detached host and return bounded diagnostics through the broker.
    try:
        print(json.dumps(request, ensure_ascii=False), flush=True)
        while not select.select([sys.stdin.buffer], [], [], 0.1)[0]:
            worker.checkpoint(False)
        reply = sys.stdin.buffer.readline(_REPLY_LIMIT + 1)
        if not reply.endswith(b"\n") or len(reply) > _REPLY_LIMIT:
            raise ValueError("missing broker response")
        result = json.loads(reply)
    except (OSError, ValueError) as error:
        raise CandidateError(f"Did not receive a valid isolated {service} response") from error
    worker.checkpoint(False)
    if (not isinstance(result, dict) or type(result.get("passed")) is not bool or
            not isinstance(result.get("summary"), str) or not 1 <= len(result["summary"]) <= 500 or
            not isinstance(result.get("log"), str)):
        raise CandidateError(f"The isolated {service} returned malformed evidence")
    log.write_text(result["log"], encoding="utf-8")
    if not result["passed"]:
        raise CandidateError(result["summary"])
    return result


def build_source(worker: ManagedWorker, workspace: Path, source: str) -> str:
    return _exchange(worker, workspace / "compile.log", {"source": source}, "compiler")["summary"]


def run_native_case(worker: ManagedWorker, log: Path, case: dict) -> dict:
    response = _exchange(worker, log, {"case": case}, "benchmark harness")
    result = response.get("result")
    if not isinstance(result, dict):
        raise CandidateError("The isolated benchmark harness did not return a case report")
    return result


def optimize(worker: ManagedWorker) -> None:
    manifest_path = _BUNDLE / "cdistgrad.json"
    if not manifest_path.is_file():
        raise WorkerError("Install the pinned CdistGrad integration before generating a candidate")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    baseline = next(recipe for recipe in manifest["variants"]["float32"] if recipe["name"] == "baseline")
    header = (_BUNDLE / baseline["headers"] / _HEADER).read_text(encoding="utf-8")
    prefix, original, suffix = split_compute_for_j(header)
    version = discover_cann_version()
    if version is None:
        raise WorkerError("The installed CANN Toolkit version could not be verified for compilation")

    def generate(number: int) -> tuple[BuildCandidate, Proposal] | None:
        generated = request_codegen(worker, number, original.strip())
        if generated is None:
            return None
        candidate_source = _replace_body(prefix, original, suffix, generated.body)
        proposal = Proposal(f"generated-{number}", generated.hypothesis, generated.steps)

        def build(workspace: Path) -> str:
            changes = unified_diff(header.splitlines(keepends=True), candidate_source.splitlines(keepends=True),
                                   f"pinned/{_HEADER}", f"generated/{_HEADER}")
            (workspace / "candidate.diff").write_text("".join(changes), encoding="utf-8")
            return build_source(worker, workspace, candidate_source)

        candidate = BuildCandidate("Generated CdistGrad ComputeForJ replacement (compile only)",
                                   candidate_source, _HEADER, "cpp", build)
        return candidate, proposal

    compile_candidates(worker, generate, [
        f"Offline Ascend910B3 FP32 compile target, pinned ops-math {manifest['revision']}",
        f"CANN toolkit: {version}",
    ])


if __name__ == "__main__":
    raise SystemExit(ManagedWorker.from_environment().run("ascend", optimize))
