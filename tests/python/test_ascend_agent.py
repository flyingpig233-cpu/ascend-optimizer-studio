import base64
import json
from contextlib import nullcontext
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent.ascend_worker import _VectorAddEvidence, optimize
from agent.evolution import Candidate, CandidateError, evolve
from agent.worker import ManagedWorker, WorkerError
from test_telemetry import telemetry_sink


_CONFIG = {
    "operator": "vector-add",
    "device_id": "ascend-0",
    "auto_promote": True,
    "max_iterations": 8,
    "benchmark": {"shapes": [[2, 3], [8]], "dtype": "float32", "warmup_count": 1, "repeat_count": 2},
}


class _Interrupted(RuntimeError):
    pass


class _Backend:
    """Deterministic stage results for exercising the pipeline without a device."""

    device_model = "Ascend test fixture"
    cann_version = "8.0.0"

    def __init__(self, config, trials, *, blocked=()):
        self.config = config
        self.trials = trials
        self.blocked = blocked

    def propose(self, incumbent, history):
        return next((name for name in self.trials if all(trial.strategy != name for trial in history)), None)

    def candidate(self, strategy):
        options = self.trials[strategy]
        snapshot = f"# {strategy}\ndef add(left, right):\n    return left + right\n"

        def build(workspace):
            assert (strategy, "build") not in self.blocked
            if "build_error" in options:
                raise CandidateError(options["build_error"])
            compile(snapshot, "candidate.py", "exec")
            (workspace / "build.ok").write_text(strategy)
            return "Fixture built"

        def correctness(workspace):
            assert (strategy, "correctness") not in self.blocked
            assert (workspace / "build.ok").read_text() == strategy
            if "dispatch_error" in options:
                raise CandidateError(options["dispatch_error"])
            passed = options.get("correct", True)
            return {"passed": passed, "max_abs_error": 0 if passed else 1, "max_rel_error": 0 if passed else 1,
                    "summary": "Fixture matched" if passed else "Fixture exceeds tolerance"}

        def benchmark(workspace):
            assert (strategy, "benchmark") not in self.blocked
            assert (workspace / "build.ok").read_text() == strategy
            config = self.config["benchmark"]
            results = [
                {"shape": shape, "dtype": config["dtype"], "latency_us": latency, "throughput": 100,
                 "warmup_count": config["warmup_count"], "repeat_count": config["repeat_count"],
                 "device_model": self.device_model, "cann_version": self.cann_version}
                for shape, latency in zip(config["shapes"], options.get("latencies", (20, 20)))
            ]
            if "alter_results" in options:
                options["alter_results"](results)
            return results

        return Candidate(strategy, snapshot, "candidate.py", "python", build, correctness, benchmark,
                         options.get("profile"))


@pytest.fixture
def start_worker(tmp_path, monkeypatch, telemetry_sink):
    run_id = "ascend-fixture"
    monkeypatch.setenv("STUDIO_RUN_ID", run_id)
    monkeypatch.setenv("STUDIO_TELEMETRY_URL", telemetry_sink.url)
    monkeypatch.setenv("STUDIO_TELEMETRY_TOKEN", "test-token")

    def start(**options):
        return ManagedWorker(tmp_path, run_id, {**_CONFIG, **options}, tmp_path / "heartbeat.json", 0)

    return start


def _run(worker, backend):
    with worker.publisher:
        evolve(worker, lambda: backend)
        assert worker.publisher.flush(2)
        assert not worker.publisher.delivery_failures()


def _events(sink, event_type, experiment_id=None):
    events = (body.get("event", body) for _, _, _, body in sink.accepted)
    return [event for event in events if event["event_type"] == event_type
            and (experiment_id is None or event.get("experiment_id") == experiment_id)]


def _report(sink, experiment_id, name):
    return next(json.loads(base64.b64decode(body["content_base64"])) for _, _, _, body in sink.accepted
                if "event" in body and body["event"].get("experiment_id") == experiment_id
                and body["event"]["payload"]["name"] == name)


@pytest.mark.parametrize("stage", ["correctness", "benchmark"])
def test_deferred_torchnpu_failure_rejects_candidate_and_keeps_incumbent(start_worker, telemetry_sink, monkeypatch, stage):
    worker = start_worker(max_iterations=3, tolerance={"atol": 0.001, "rtol": 0.001},
                          benchmark={**_CONFIG["benchmark"], "warmup_count": 0})
    backend = _Backend(worker.config, {"seed": {}, "deferred-error": {}, "next": {"latencies": (8, 10)}})
    evidence = _VectorAddEvidence.__new__(_VectorAddEvidence)
    evidence.worker = worker
    evidence.config = worker.config["benchmark"]
    evidence.torch = SimpleNamespace(inference_mode=nullcontext)
    evidence.device = "npu:0"
    evidence.device_model = backend.device_model
    evidence.cann_version = backend.cann_version
    launched = False

    def complete():
        if launched:
            raise RuntimeError("deferred device error")

    tensor = SimpleNamespace(shape=(2, 3), dtype="float32", device=evidence.device, cpu=complete)
    evidence.npu = SimpleNamespace(synchronize=lambda _device: complete())
    monkeypatch.setattr(evidence, "tensors", lambda _shape, _seed, _reuse, *, reference: (None, None, None, tensor if reference else None))

    def launch(_left, _right, _out):
        nonlocal launched
        launched = True
        return tensor

    lookup = backend.candidate

    def candidate(strategy):
        definition = lookup(strategy)
        if strategy != "deferred-error":
            return definition
        evaluate = getattr(evidence, stage)
        return replace(definition, **{stage: lambda _workspace: evaluate(launch, False)})

    monkeypatch.setattr(backend, "candidate", candidate)
    _run(worker, backend)

    seed, failed, next_trial = _events(telemetry_sink, "experiment.started")
    experiment = failed["experiment_id"]
    [failure] = _events(telemetry_sink, "tool.failed", experiment)
    assert failure["payload"]["tool"] == stage
    assert "deferred device error" in failure["payload"]["reason"]
    assert _events(telemetry_sink, "experiment.rejected", experiment)
    assert not _events(telemetry_sink, f"{stage}.completed", experiment)
    assert next_trial["payload"]["parent_experiment_id"] == seed["experiment_id"]
    assert _events(telemetry_sink, "best_version.updated", next_trial["experiment_id"])


def test_rejects_failed_stages_and_scores_against_incumbent_within_budget(start_worker, telemetry_sink):
    trials = {
        "seed": {},
        "broken-build": {"build_error": "compiler diagnostic " * 40},
        "numerical-regression": {"correct": False},
        "invalid-output": {"dispatch_error": "wrong dtype"},
        "first-improvement": {"latencies": (8, 12)},
        "faster-than-seed-only": {"latencies": (11, 11)},
        "under-threshold": {"latencies": (9.95, 10)},
        "second-improvement": {"latencies": (7, 8)},
        "outside-budget": {"latencies": (1, 2)},
    }
    worker = start_worker()
    _run(worker, _Backend(worker.config, trials))
    sink = telemetry_sink
    opened = {event["payload"]["strategy"]: event for event in _events(sink, "experiment.started")}
    assert list(opened) == list(trials)[:-1]
    seed = opened["seed"]["experiment_id"]
    first = opened["first-improvement"]["experiment_id"]
    last = opened["second-improvement"]["experiment_id"]
    assert [event["experiment_id"] for event in _events(sink, "best_version.updated")] == [seed, first, last]
    assert opened["second-improvement"]["payload"]["parent_experiment_id"] == first
    assert _report(sink, last, "decision.json")["incumbent_latency_us"] == 10
    for rejected in ("broken-build", "numerical-regression", "invalid-output"):
        experiment = opened[rejected]["experiment_id"]
        assert _events(sink, "experiment.rejected", experiment)
        assert not _events(sink, "benchmark.started", experiment)
    invalid = opened["invalid-output"]["experiment_id"]
    assert not _events(sink, "correctness.completed", invalid)
    assert _events(sink, "tool.failed", invalid)[0]["payload"]["reason"] == "wrong dtype"
    for rejected in ("faster-than-seed-only", "under-threshold"):
        experiment = opened[rejected]["experiment_id"]
        assert _events(sink, "experiment.rejected", experiment)
        assert _report(sink, experiment, "decision.json")["incumbent_experiment_id"] == first


def test_incomparable_measurements_never_become_evidence_or_a_parent(start_worker, telemetry_sink):
    worker = start_worker()
    _run(worker, _Backend(worker.config, {
        "seed": {},
        "partial": {"latencies": (1,)},
        "wrong-device": {"alter_results": lambda rows: rows[1].update(cann_version="8.1.0")},
        "wrong-count": {"alter_results": lambda rows: rows[0].update(repeat_count=3)},
        "invalid-timing": {"alter_results": lambda rows: rows[0].update(latency_us=float("nan"))},
        "valid": {"latencies": (9, 3)},
    }))
    opened = _events(telemetry_sink, "experiment.started")
    seed, *incomparable, valid = opened
    assert valid["payload"]["parent_experiment_id"] == seed["experiment_id"]
    assert [event["experiment_id"] for event in _events(telemetry_sink, "benchmark.completed")] == [
        seed["experiment_id"], valid["experiment_id"],
    ]
    assert [event["experiment_id"] for event in _events(telemetry_sink, "experiment.rejected")] == [
        event["experiment_id"] for event in incomparable
    ]


def _interrupted(*_args):
    raise _Interrupted("Restart between durable stages")


def _capture(workspace: Path) -> Path:
    export = workspace / "op_summary_test.csv"
    export.write_text("Op Name,Task Duration(us)\nAdd,3.25\n", encoding="utf-8")
    return export


def test_resume_reuses_measured_candidate_and_profiles_without_auto_promotion(start_worker, telemetry_sink):
    worker = start_worker(auto_promote=False, max_iterations=2)
    first = {"seed": {}, "faster": {"latencies": (6, 8), "profile": _interrupted}}
    with worker.publisher, pytest.raises(_Interrupted):
        evolve(worker, lambda: _Backend(worker.config, first))

    recovered = start_worker(auto_promote=False, max_iterations=2)
    second = {"seed": {}, "faster": {"latencies": (3, 3), "profile": _capture}}
    blocked = {(strategy, step) for strategy in second for step in ("build", "correctness", "benchmark")}
    _run(recovered, _Backend(recovered.config, second, blocked=blocked))
    sink = telemetry_sink
    seed, candidate = _events(sink, "experiment.accepted")
    experiment = candidate["experiment_id"]
    assert _report(sink, experiment, "decision.json")["incumbent_experiment_id"] == seed["experiment_id"]
    assert _report(sink, experiment, "decision.json")["latency_us"] == 7
    profile = _report(sink, experiment, "profile.json")
    assert profile["operators"][0]["total_duration_us"] == 3.25
    assert len(_events(sink, "profile.completed", experiment)) == 1
    assert not _events(sink, "best_version.updated")


def test_device_change_after_correctness_does_not_mix_measurements(start_worker, telemetry_sink):
    worker = start_worker(max_iterations=1)
    trials = {"seed": {"alter_results": _interrupted}}
    with worker.publisher, pytest.raises(_Interrupted):
        evolve(worker, lambda: _Backend(worker.config, trials))

    recovered = start_worker(max_iterations=1)
    backend = _Backend(recovered.config, {"seed": {}})
    backend.cann_version = "9.0.0"
    with recovered.publisher:
        with pytest.raises(WorkerError, match="CANN version changed"):
            evolve(recovered, lambda: backend)
        assert recovered.publisher.flush(2)
    assert _events(telemetry_sink, "correctness.completed")
    assert not _events(telemetry_sink, "benchmark.completed")
    assert not _events(telemetry_sink, "experiment.accepted")


def test_failed_baseline_is_recorded_before_run_error(start_worker, telemetry_sink):
    worker = start_worker()
    backend = _Backend(worker.config, {"seed": {"correct": False}, "variant": {}})
    with worker.publisher:
        with pytest.raises(WorkerError, match="Ascend baseline rejected"):
            evolve(worker, lambda: backend)
        assert worker.publisher.flush(2)
    rejected = _events(telemetry_sink, "experiment.rejected")
    assert len(rejected) == 1
    assert len(_events(telemetry_sink, "iteration.completed")) == 1
    assert not _events(telemetry_sink, "experiment.accepted")


@pytest.mark.parametrize(("config", "error"), [
    ({"operator": "matmul"}, "supports vector-add"),
    ({"device_id": "ascend-00"}, "Select a discovered Ascend device"),
    ({"benchmark": {**_CONFIG["benchmark"], "shapes": [[4_194_305]]}}, "caps each shape"),
])
def test_builtin_worker_rejects_unsupported_work_before_needing_torchnpu(start_worker, config, error):
    worker = start_worker(**config)
    with worker.publisher, pytest.raises(WorkerError, match=error):
        optimize(worker)
