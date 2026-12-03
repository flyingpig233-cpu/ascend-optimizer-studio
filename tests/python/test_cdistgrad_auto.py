import hashlib
import json
import os
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from agent import cdistgrad_compile, opencode_go
from agent.cdistgrad_program import render_body
from agent.evolution import CandidateError
from agent.worker import ManagedWorker
from telemetry.runtime import stable_id
from test_ascend_agent import _events, _report
from test_cdistgrad_compile import _BODY, _PREFIX, _SUFFIX
from test_ict_cdistgrad import integration_path, plugin
from test_telemetry import telemetry_sink


_PROGRAM = (
    "Sub(diff, x1Row, x2Row, count); "
    "Duplicate(distBroad, distVal, count); "
    "Div(localGrad, diff, distBroad, count); "
    "Axpy(accum, localGrad, gradVal, count);"
)
_PINNED_HEADER = _PREFIX + _BODY + _SUFFIX


@pytest.mark.parametrize(("program", "reason"), [
    ("", "1–12"),
    (_PROGRAM[:-1], "terminated"),
    (_PROGRAM + ";", "allowed vector call"),
    (_PROGRAM + "// comment", "terminated"),
    ("/* comment */ " + _PROGRAM, "allowed vector call"),
    ("#define count 999\n" + _PROGRAM, "allowed vector call"),
    ("{" + _PROGRAM + "}", "terminated"),
    (_PROGRAM.replace("x2Row", "x2Row[j]"), "allowed vector call"),
    (_PROGRAM.replace("x2Row", "x2Row + 1"), "allowed vector call"),
    (_PROGRAM.replace("x2Row", "x2Row\0"), "allowed vector call"),
    (_PROGRAM.replace("Sub(", "AscendC::Sub("), "allowed vector call"),
    (_PROGRAM.replace("gradVal", "gradVal / distVal"), "allowed vector call"),
    (_PROGRAM.replace("gradVal", "2.0f"), "invalid scalar"),
    (_PROGRAM.replace("gradVal", "- 1.0f"), "invalid scalar"),
    (_PROGRAM.replace("count", "1024"), "invalid arguments or count"),
    (_PROGRAM.replace("diff, x1Row", "x1Row, x1Row"), "invalid destination"),
    (_PROGRAM.replace("x2Row", "tmp"), "undefined vector"),
    (_PROGRAM.replace("Axpy(accum", "Axpy(tmp"), "invalid destination"),
    (_PROGRAM.replace("accum, localGrad", "accum, accum"), "must be disjoint"),
    ("Axpy(accum, diff, gradVal, count);", "undefined vector"),
    (_PROGRAM + "Duplicate(tmp, 0.0f, count);", "end by writing accum"),
    ("Duplicate(tmp, 0.0f, count);" * 9 + _PROGRAM, "1–12"),
])
def test_rejects_non_grammar_and_unsafe_dataflow(program, reason):
    with pytest.raises(CandidateError, match=reason):
        render_body(program)


def test_rendered_body_uses_the_current_row_and_leaves_zero_distance_unchanged(tmp_path):
    compiler = shutil.which("c++")
    if compiler is None:
        pytest.skip("requires a host C++ compiler (no CANN or NPU)")
    body = render_body("\t\r\n" + _PROGRAM.replace(", ", ",\t\n") + "\t\n")
    fixture = r"""
#include <cassert>
#include <cstdint>
using std::int64_t;
using std::uint32_t;
#define __aicore__

template <class T> struct LocalTensor {
    T *data;
    LocalTensor operator[](int64_t i) const { return {data + i}; }
    T GetValue(int64_t i) const { return data[i]; }
};
struct Buffer {
    float *data;
    template <class T> LocalTensor<T> Get() { return {data}; }
};
void Sub(LocalTensor<float> dst, LocalTensor<float> a, LocalTensor<float> b, uint32_t n) {
    for (uint32_t i = 0; i < n; ++i) dst.data[i] = a.data[i] - b.data[i];
}
void Duplicate(LocalTensor<float> dst, float v, uint32_t n) {
    for (uint32_t i = 0; i < n; ++i) dst.data[i] = v;
}
void Div(LocalTensor<float> dst, LocalTensor<float> a, LocalTensor<float> b, uint32_t n) {
    for (uint32_t i = 0; i < n; ++i) dst.data[i] = a.data[i] / b.data[i];
}
void Axpy(LocalTensor<float> dst, LocalTensor<float> src, float v, uint32_t n) {
    for (uint32_t i = 0; i < n; ++i) dst.data[i] += src.data[i] * v;
}

template <class T> struct CdistGradP2 {
    Buffer x1RowBuf, x2ChunkBuf, gradChunkBuf, distChunkBuf;
    Buffer diffBuf, localGradBuf, tmpBuf, distBroadcastBuf, accumBuf;
    int64_t mAligned_ = 3;
    void ComputeForJ(int64_t j);
};
""" + _PREFIX + body + r"""
}

int main() {
    float x1[] = {5, 2, 7}, x2[] = {8, 9, 7, 1, 8, 3};
    float grad[] = {99, 2}, dist[] = {0, 4};
    float diff[3], localGrad[3], tmp[3], distBroad[3], accum[] = {1, 1, 1};
    CdistGradP2<float> kernel{{x1}, {x2}, {grad}, {dist}, {diff}, {localGrad}, {tmp}, {distBroad}, {accum}};
    kernel.ComputeForJ(0);
    assert(accum[0] == 1 && accum[1] == 1 && accum[2] == 1);
    kernel.ComputeForJ(1);
    assert(accum[0] == 3 && accum[1] == -2 && accum[2] == 3);
}
"""
    source = tmp_path / "fixture.cpp"
    source.write_text(fixture, encoding="utf-8")
    executable = tmp_path / "fixture"
    subprocess.run([compiler, "-std=c++17", str(source), "-o", str(executable)], check=True, timeout=5)
    subprocess.run([str(executable)], check=True, timeout=2)


@pytest.fixture
def start_auto_worker(tmp_path, monkeypatch, telemetry_sink, plugin):
    bundle = tmp_path / "integration"
    headers = bundle / "baseline"
    headers.mkdir(parents=True)
    (headers / "cdist_grad_p2.h").write_text(_PINNED_HEADER, encoding="utf-8")
    (bundle / "cdistgrad.json").write_text(json.dumps({
        "variants": {"float32": [{"name": "baseline", "description": "Pinned baseline", "headers": "baseline"}]},
    }), encoding="utf-8")
    monkeypatch.setattr(plugin, "_BUNDLE", bundle)
    monkeypatch.delenv("ASCEND_HOME_PATH", raising=False)
    monkeypatch.delenv("ASCEND_TOOLKIT_HOME", raising=False)
    monkeypatch.setenv("STUDIO_CANN_VERSION", "8.0.0")
    run_id = "auto-cdistgrad-fixture"
    monkeypatch.setenv("STUDIO_RUN_ID", run_id)
    monkeypatch.setenv("STUDIO_TELEMETRY_URL", telemetry_sink.url)
    monkeypatch.setenv("STUDIO_TELEMETRY_TOKEN", "test-token")
    workspace = tmp_path / "run"
    workspace.mkdir()

    def start(**options):
        return ManagedWorker(workspace, run_id, {
            "operator": "cdistgrad-auto", "agent_model": "opencode-go/test-model", "device_id": "ascend-1",
            "auto_promote": True, "max_iterations": 7, "tolerance": {"atol": 1e-5, "rtol": 1e-5},
            "benchmark": {"shapes": [[1, 2, 3, 7], [2, 1, 4, 31]], "dtype": "float32",
                          "warmup_count": 1, "repeat_count": 2},
            **options,
        }, workspace / "heartbeat.json", 0)

    return start


class _NativeStages:
    def __init__(self):
        self.requests = []
        self.builds = {}
        self.fail_compile = set()
        self.fail_check = set()

    def reply(self, request):
        self.requests.append(request)
        if "source" in request:
            assert request.keys() == {"source"}
            source = request["source"]
            digest = hashlib.sha256(source.encode()).hexdigest()
            assert digest not in self.builds, "unexpected repeat native build"
            build = len(self.builds)
            self.builds[digest] = build
            if build in self.fail_compile:
                return {"passed": False, "summary": "Compiler rejected the candidate", "log": "compile diagnostics"}
            return {"passed": True, "summary": "Fixture build completed", "log": "fixture compiler"}

        assert request.keys() == {"case"}
        case = request["case"]
        build = self.builds[case["digest"]]
        assert build not in self.fail_compile
        assert case["index"] in (0, 1)
        if case["stage"] == "check":
            assert case.keys() == {"digest", "index", "stage", "seed"} and case["seed"] in (731, 732)
            incorrect = build in self.fail_check and case["index"] == 1 and case["seed"] == 732
            result = {"passed": not incorrect, "max_abs_error": int(incorrect), "max_rel_error": int(incorrect)}
        else:
            assert case["stage"] == "bench" and case.keys() == {"digest", "index", "stage"}
            assert build not in self.fail_check
            result = {"latency_us": (10 if build == 0 else 4) + case["index"]}
        return {"passed": True, "summary": "Fixture case completed", "log": "fixture harness", "result": result}


@pytest.fixture
def native(monkeypatch):
    stages = _NativeStages()
    reader, writer = os.pipe()
    with os.fdopen(reader, "rb") as incoming, os.fdopen(writer, "wb", buffering=0) as outgoing:
        def publish(line, *, flush):
            assert flush
            result = stages.reply(json.loads(line))
            outgoing.write((json.dumps(result) + "\n").encode())

        monkeypatch.setattr(cdistgrad_compile, "sys", SimpleNamespace(stdin=SimpleNamespace(buffer=incoming)))
        monkeypatch.setattr(cdistgrad_compile, "print", publish, raising=False)
        yield stages


def _planner(monkeypatch, programs):
    receipts, requests, upstream = {}, [], []

    def load(_worker, payload):
        number = payload["iteration"]
        assert payload == {"iteration": number}
        requests.append(number)
        if number in receipts:
            return receipts[number]
        if number not in programs:
            return {"plan": None}
        upstream.append(number)
        receipt = {"plan": {"body": programs[number], "hypothesis": "Reduce vector work", "steps": ["Check FP64"]},
                   "usage": {"llm_calls": len(upstream), "tokens": 50 * len(upstream), "retries": 0}}
        receipts[number] = receipt
        return receipt

    monkeypatch.setattr(opencode_go, "_await_reply", load)
    return requests, upstream


def _run(plugin, worker):
    with worker.publisher:
        plugin.optimize(worker)
        assert worker.publisher.flush(2)
        assert not worker.publisher.delivery_failures()


def _cases(native, digest):
    return [request["case"] for request in native.requests if request.get("case", {}).get("digest") == digest]


def test_auto_rejects_invalid_compile_and_correctness_candidates_then_promotes(
    monkeypatch, start_auto_worker, native, plugin, telemetry_sink,
):
    native.fail_compile.add(1)
    native.fail_check.add(2)
    invalid = "Sub(diff, x1Row, x2Row[1], count);"
    requests, upstream = _planner(monkeypatch, {
        2: invalid,
        3: "Duplicate(tmp, 0.0f, count); " + _PROGRAM,
        4: "Duplicate(tmp, -1.0f, count); " + _PROGRAM,
        5: _PROGRAM,
    })
    _run(plugin, start_auto_worker())

    sink = telemetry_sink
    opened = _events(sink, "experiment.started")
    assert [event["payload"]["strategy"] for event in opened] == [
        "baseline", "generated-2", "generated-3", "generated-4", "generated-5",
    ]
    seed, rejected_program, rejected_build, rejected_check, faster = [event["experiment_id"] for event in opened]
    assert native.requests[0] == {"source": _PINNED_HEADER}
    assert len(native.builds) == 4  # Rejected program never crossed the native boundary.
    assert _events(sink, "code.changed", rejected_program)[0]["payload"] == {
        "snapshot": json.dumps(invalid), "language": "text",
    }
    assert "allowed vector call" in _report(sink, rejected_program, "decision.json")["reason"]
    assert _report(sink, rejected_build, "build.json")["passed"] is False
    assert _report(sink, rejected_check, "correctness.json")["passed"] is False
    base_digest, build_error_digest, check_error_digest, faster_digest = native.builds
    assert _cases(native, build_error_digest) == []
    for digest in (base_digest, check_error_digest, faster_digest):
        expected = [{"digest": digest, "index": index, "stage": "check", "seed": seed}
                    for index in (0, 1) for seed in (731, 732)]
        if digest != check_error_digest:
            expected.extend({"digest": digest, "index": index, "stage": "bench"} for index in (0, 1))
        assert _cases(native, digest) == expected
    assert [event["experiment_id"] for event in _events(sink, "best_version.updated")] == [seed, faster]
    decision = _report(sink, faster, "decision.json")
    assert decision["incumbent_experiment_id"] == seed and decision["latency_us"] == 4.5
    assert requests == [2, 3, 4, 5, 6] and upstream == [2, 3, 4, 5]


@pytest.mark.parametrize("interrupt", ["before_source", "after_build"])
def test_auto_resumes_started_generation_from_exact_receipt_and_build(
    interrupt, monkeypatch, start_auto_worker, native, plugin, telemetry_sink,
):
    requests, upstream = _planner(monkeypatch, {2: _PROGRAM})
    first = start_auto_worker(max_iterations=3)
    generated_iteration = stable_id(first.run_id, "evolution/iteration/2")
    publish = first.publisher.publish

    class Restart(Exception):
        pass

    def interrupt_attempt(event_type, payload, **kwargs):
        if kwargs.get("iteration_id") == generated_iteration:
            if (interrupt == "before_source" and event_type == "code.changed" or
                    interrupt == "after_build" and event_type == "agent.phase.changed" and
                    payload["phase"] == "CORRECTNESS"):
                raise Restart
        return publish(event_type, payload, **kwargs)

    monkeypatch.setattr(first.publisher, "publish", interrupt_attempt)
    with first.publisher, pytest.raises(Restart):
        plugin.optimize(first)
    assert len(native.builds) == (1 if interrupt == "before_source" else 2)

    _run(plugin, start_auto_worker(max_iterations=3))
    assert requests == [2, 2, 3] and upstream == [2]
    baseline, candidate = _events(telemetry_sink, "best_version.updated")
    experiment = candidate["experiment_id"]
    snapshot = _events(telemetry_sink, "code.changed", experiment)[0]["payload"]["snapshot"]
    assert snapshot == _PREFIX + render_body(_PROGRAM) + _SUFFIX
    digest = hashlib.sha256(snapshot.encode()).hexdigest()
    assert list(native.builds)[1:] == [digest]
    assert _report(telemetry_sink, experiment, "decision.json")["incumbent_experiment_id"] == baseline["experiment_id"]
