import base64
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

from telemetry import validate_event
from telemetry.runtime import SPOOL_NAME
from test_telemetry import telemetry_sink  # Shared local HTTP server fixture.

_PYTHON = str(Path(__file__).resolve().parents[2] / "python")
_CONFIG = {
    "operator": "vector-add",
    "objective": "Lower kernel latency while preserving numerical accuracy",
    "device_id": "fake-0",
    "max_iterations": 2,
    "max_runtime_seconds": 60,
    "max_tokens": 641,
    "benchmark": {"shapes": [[13], [7, 17]], "dtype": "bfloat16", "warmup_count": 2, "repeat_count": 9},
    "tolerance": {"atol": 0.001, "rtol": 0.001},
    "agent_model": "fake-agent",
    "auto_promote": True,
}


def _env(workspace, sink, *, config=_CONFIG, step="0.005"):
    return {
        **os.environ,
        "PYTHONPATH": _PYTHON,
        "STUDIO_RUN_ID": workspace.name,
        "STUDIO_RUN_CONFIG": json.dumps(config),
        "STUDIO_TELEMETRY_URL": sink.url,
        "STUDIO_TELEMETRY_TOKEN": "test-token",
        "STUDIO_WORK_DIR": str(workspace),
        "STUDIO_HEARTBEAT_FILE": str(workspace / "heartbeat.json"),
        "STUDIO_FAKE_STEP_SECONDS": step,
    }


@contextmanager
def _agent(workspace, env):
    workspace.mkdir(exist_ok=True)
    process = subprocess.Popen([sys.executable, "-m", "agent.fake_agent"], cwd=workspace, env=env, stderr=subprocess.PIPE)
    try:
        yield process
    finally:
        if process.poll() is None:
            process.kill()
        process.communicate(timeout=2)


def _exit(process, expected=0):
    _, error = process.communicate(timeout=5)
    assert process.returncode == expected, error.decode()


def _read(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def _control(workspace, mode, revision):
    temporary = workspace / "control.new"
    temporary.write_text(json.dumps({"mode": mode, "revision": revision}))
    temporary.replace(workspace / "control.json")


def _journal(workspace):
    spool = workspace / SPOOL_NAME
    if not spool.exists():
        return []
    with sqlite3.connect(f"{spool.as_uri()}?mode=ro", uri=True) as database:
        if not database.execute("SELECT 1 FROM sqlite_master WHERE name = 'events'").fetchone():
            return []
        return [json.loads(raw) for (raw,) in database.execute("SELECT event_json FROM events ORDER BY sequence")]


def _until(predicate, timeout=3):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        result = predicate()
        if result:
            return result
        time.sleep(0.01)
    raise AssertionError("timed out waiting for worker")


def _events(sink, run_id):
    records = [body for _, _, scope, body in sink.accepted if scope == run_id]
    return [body.get("event", body) for body in records]


def test_fake_scenario_has_gated_best_and_reproducible_evidence(tmp_path, telemetry_sink):
    sink = telemetry_sink
    auto = tmp_path / "promoted"
    manual = tmp_path / "manual"
    with _agent(auto, _env(auto, sink)) as enabled, _agent(manual, _env(manual, sink, config={**_CONFIG, "auto_promote": False})) as disabled:
        _exit(enabled)
        _exit(disabled)

    events = _events(sink, auto.name)
    manual_events = _events(sink, manual.name)
    # Recover the enqueue-before-marker crash gap without projecting another terminal transition.
    (auto / "completed.json").unlink()
    with _agent(auto, _env(auto, sink)) as recovered:
        _exit(recovered)
    assert _events(sink, auto.name) == events
    for event in events + manual_events:
        validate_event(event)
    assert [event["sequence"] for event in events] == list(range(1, len(events) + 1))
    assert events[0]["event_type"] == "run.started"
    assert events[-1]["event_type"] == "run.completed"
    assert _read(auto / "completed.json")["status"] == "completed"
    assert {e["payload"]["source"] for e in events if e["event_type"] in {"metric.updated", "benchmark.completed"}} == {"fake"}
    assert [e["payload"]["number"] for e in events if e["event_type"] == "iteration.started"] == [1, 2]
    assert [e["payload"]["tokens"] for e in events if e["event_type"] == "agent.usage.updated"] == [320, 640]
    assert len({e["payload"]["role"] for e in events if e["event_type"] == "agent.task.updated"}) >= 3

    variants = {e["experiment_id"]: e["payload"]["strategy"] for e in events if e["event_type"] == "experiment.started"}
    assert len(variants) == 9
    assert [variants[e["experiment_id"]] for e in events if e["event_type"] == "best_version.updated"] == ["baseline", "unrolled", "unrolled"]
    assert not any(e["event_type"] == "best_version.updated" for e in manual_events)
    improved_sources = [e["payload"]["snapshot"] for e in events
                        if e["event_type"] == "code.changed" and variants[e["experiment_id"]] == "unrolled"]
    assert improved_sources[0] != improved_sources[1]
    for experiment_id, variant in variants.items():
        timeline = {e["event_type"]: e["payload"] for e in events if e.get("experiment_id") == experiment_id}
        assert timeline["build.completed"]["passed"] == (variant != "invalid")
        if variant in {"invalid", "inaccurate"}:
            assert "benchmark.completed" not in timeline and "experiment.rejected" in timeline
        if variant == "inaccurate":
            assert not timeline["correctness.completed"]["passed"]
        if variant == "staged":
            assert "benchmark.completed" in timeline and "experiment.rejected" in timeline

    benchmark = lambda stream: [event["payload"]["results"] for event in stream if event["event_type"] == "benchmark.completed"]
    assert benchmark(events) == benchmark(manual_events)
    baseline, improved, regression, next_improvement, _ = benchmark(events)
    assert all(n["latency_us"] < i["latency_us"] < b["latency_us"] < r["latency_us"]
               for n, i, b, r in zip(next_improvement, improved, baseline, regression))
    for result, shape in zip(improved, _CONFIG["benchmark"]["shapes"]):
        assert (result["shape"], result["dtype"], result["warmup_count"], result["repeat_count"], result["cann_version"]) == (
            shape, "bfloat16", 2, 9, None,
        )

    artifacts = {}
    for _, _, scope, body in sink.accepted:
        if scope == auto.name and "content_base64" in body:
            event = body["event"]
            payload = event["payload"]
            content = base64.b64decode(body["content_base64"])
            assert hashlib.sha256(content).hexdigest() == payload["sha256"]
            if payload["media_type"] == "application/json":
                assert json.loads(content)["source"] == "fake"
            artifacts[payload["artifact_id"]] = event
    assert {event["payload"]["kind"] for event in artifacts.values()} == {"source", "build", "correctness", "benchmark", "profile", "agent"}
    for event in events:
        if event["event_type"] == "profile.completed":
            registration = artifacts[event["payload"]["artifact_id"]]
            assert registration["experiment_id"] == event["experiment_id"]
            assert registration["sequence"] < event["sequence"]


def test_pause_during_outage_survives_crash_and_resumes_from_spool(tmp_path, telemetry_sink):
    sink = telemetry_sink
    sink.outage.set()
    workspace = tmp_path / "restart"
    env = _env(workspace, sink, config={**_CONFIG, "max_iterations": 1}, step="0.05")
    heartbeat_path = workspace / "heartbeat.json"
    ack_path = workspace / "control-ack.json"

    with _agent(workspace, env) as first:
        _until(lambda: any(e["event_type"] == "experiment.started" for e in _journal(workspace)))
        _control(workspace, "paused", 1)
        _until(lambda: _read(ack_path) == {"mode": "paused", "revision": 1})
        prefix = _journal(workspace)
        assert prefix[-1]["event_type"] == "run.paused"
        previous_heartbeat = _read(heartbeat_path)["timestamp"]
        _until(lambda: _read(heartbeat_path)["timestamp"] > previous_heartbeat)
        assert _journal(workspace) == prefix
        first.kill()

    with _agent(workspace, env) as second:
        _until(lambda: _read(heartbeat_path).get("pid") == second.pid)
        assert _journal(workspace) == prefix
        _control(workspace, "running", 2)
        _until(lambda: _read(ack_path) == {"mode": "running", "revision": 2})
        sink.outage.clear()
        _exit(second)

    events = _events(sink, workspace.name)
    assert events[:len(prefix)] == prefix
    assert events[len(prefix)]["event_type"] == "run.resumed"
    assert [e["event_type"] for e in events if e["event_type"].startswith("run.")] == ["run.started", "run.paused", "run.resumed", "run.completed"]
    assert len({e["event_id"] for e in events}) == len(events)


def test_sigterm_leaves_terminal_ownership_with_supervisor(tmp_path, telemetry_sink):
    sink = telemetry_sink
    sink.outage.set()
    workspace = tmp_path / "terminated"
    env = _env(workspace, sink, step="0.3")
    with _agent(workspace, env) as process:
        _until(lambda: any(e["event_type"] == "iteration.started" for e in _journal(workspace)))
        process.terminate()
        _exit(process, 143)
    before_terminal = _journal(workspace)
    assert not any(e["event_type"] in {"run.stopped", "run.failed", "run.completed"} for e in before_terminal)
    assert not (workspace / "completed.json").exists()

    sink.outage.clear()
    env.update(STUDIO_TERMINAL_TYPE="run.stopped", STUDIO_TERMINAL_REASON="operator requested stop")
    for _ in range(2):
        subprocess.run([sys.executable, "-m", "telemetry"], cwd=workspace, env=env, check=True, timeout=4)
    events = _events(sink, workspace.name)
    assert events[:-1] == before_terminal
    assert (events[-1]["event_type"], events[-1]["payload"]) == ("run.stopped", {"reason": "operator requested stop"})
