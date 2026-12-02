import base64
import hashlib
import json
import threading
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from jsonschema.exceptions import ValidationError

from telemetry import EventPublisher, validate_event


@pytest.fixture
def telemetry_sink():
    class Sink:
        def __init__(self):
            self.outage = threading.Event()
            self.hold = threading.Event()
            self.statuses = {}
            self.requests = []
            self.accepted = []

    sink = Sink()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            event = body.get("event", body)
            record = (self.path, self.headers.get("Authorization"), self.headers.get("x-studio-run-id"), body)
            sink.requests.append(record)
            responses = sink.statuses.get(event["event_id"])
            status = responses.popleft() if responses else (503 if sink.outage.is_set() else 204)
            if status is None:  # A peer that accepts the request but hangs before replying.
                sink.hold.wait(3)
                return
            if 200 <= status < 300:
                sink.accepted.append(record)
            try:
                self.send_response(status)
                self.end_headers()
            except OSError:
                pass  # A deliberate test timeout can close the client connection first.

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        sink.url = f"http://127.0.0.1:{server.server_address[1]}"
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            yield sink
        finally:
            sink.hold.set()
            server.shutdown()
            thread.join()


def test_validates_canonical_payload_context_and_calendar(tmp_path, telemetry_sink):
    with EventPublisher(tmp_path / "spool.sqlite", telemetry_sink.url, "secret", run_id="demo") as publisher:
        with pytest.raises(ValidationError):
            publisher.publish("agent.heartbeat", {"pid": 0})
        with pytest.raises(ValidationError):
            publisher.publish("build.started", {}, experiment_id="exp")
        with pytest.raises(ValidationError):
            publisher.metric("fake-0", "npu.utilization", 81, "%", source="fake", availability="unsupported")
        valid = publisher.heartbeat(pid=42)
        assert valid["sequence"] == 1
        for invalid in ("2026-02-30T00:00:00Z", "2026-01-02T31:00:00Z", "2026-01-02T00:00:00+00:00"):
            with pytest.raises(ValidationError):
                validate_event({**valid, "timestamp": invalid})
        assert publisher.flush(1)


def test_spool_recovers_ordered_payloads_and_deduplicates_across_delivery(tmp_path, telemetry_sink):
    sink = telemetry_sink
    sink.outage.set()
    path = tmp_path / "spool.sqlite"

    def open_publisher():
        return EventPublisher(path, sink.url, "secret", run_id="demo", scope_run_id="demo", retry_max=0.1)

    content = b"synthetic report\0\xff"
    with open_publisher() as first:
        started = first.publish("run.started", {"mode": "fake"}, event_id="start")
        metric = first.metric("fake-0", "npu.utilization", 81, "%", source="fake", event_id="sample")
        artifact = first.artifact("report-id", "report.bin", "profile", "application/octet-stream", content,
                                  event_id="report", iteration_id="iter", experiment_id="exp")
        assert not first.flush(0.03)
    assert not sink.accepted

    sink.outage.clear()
    with open_publisher() as resumed:
        assert resumed.publish("run.started", {"mode": "fake"}, event_id="start") == started
        with pytest.raises(ValueError, match="different contents"):
            resumed.publish("run.started", {"mode": "ascend"}, event_id="start")
        heartbeat = resumed.heartbeat(pid=123)
        assert resumed.flush(2)
        assert not resumed.delivery_failures()

    assert [(path.rsplit("/", 1)[-1], auth, scope) for path, auth, scope, _ in sink.accepted] == [
        ("events", "Bearer secret", "demo"), ("metrics", "Bearer secret", "demo"),
        ("artifacts", "Bearer secret", "demo"), ("heartbeat", "Bearer secret", "demo"),
    ]
    start_request, metric_request, artifact_request, heartbeat_request = [record[3] for record in sink.accepted]
    assert (start_request, metric_request, heartbeat_request) == (started, metric, heartbeat)
    assert "run_id" not in metric_request
    assert artifact_request == {"event": artifact, "content_base64": base64.b64encode(content).decode()}
    assert artifact["payload"]["sha256"] == hashlib.sha256(content).hexdigest()
    assert artifact["payload"]["size"] == len(content)
    assert artifact["iteration_id"] == "iter" and artifact["experiment_id"] == "exp"
    assert heartbeat["sequence"] == 4

    with open_publisher() as delivered:
        assert delivered.publish("run.started", {"mode": "fake"}, event_id="start") == started
        assert delivered.flush(0)
    assert len(sink.accepted) == 4


def test_timeout_and_retryable_status_reuse_envelope_but_terminal_status_does_not(tmp_path, telemetry_sink):
    sink = telemetry_sink
    sink.statuses["retried"] = deque([None, 408, 429, 502, 200])
    sink.statuses["rejected"] = deque([422])
    path = tmp_path / "spool.sqlite"
    with EventPublisher(path, sink.url, "secret", run_id="demo", request_timeout=0.05,
                        retry_initial=0.01, retry_max=0.02) as publisher:
        publisher.publish("run.started", {"mode": "fake"}, event_id="retried")
        publisher.publish("run.paused", {}, event_id="rejected")
        publisher.publish("run.completed", {}, event_id="later")
        assert publisher.flush(2)
        assert publisher.delivery_failures() == {"rejected": 422}
    attempts = [record[3] for record in sink.requests]
    assert [event["event_id"] for event in attempts] == ["retried"] * 5 + ["rejected", "later"]
    assert attempts[:5] == [attempts[0]] * 5
    assert all(record[2] is None for record in sink.requests)
    with EventPublisher(path, sink.url, "secret", run_id="demo") as publisher:
        assert publisher.flush(0)
        assert publisher.delivery_failures() == {"rejected": 422}
