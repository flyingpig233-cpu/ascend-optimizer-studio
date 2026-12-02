import json
import threading
from concurrent.futures import Future
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agent.opencode_go import request_plan
from agent.worker import ManagedWorker
from test_fake_agent import _control, _events, _read, _until
from test_telemetry import telemetry_sink


def test_pause_and_resume_while_inference_is_pending(tmp_path, monkeypatch, telemetry_sink):
    run_id = "slow-go-plan"
    monkeypatch.setenv("STUDIO_RUN_ID", run_id)
    monkeypatch.setenv("STUDIO_TELEMETRY_TOKEN", "run-scoped-fixture")
    monkeypatch.setenv("STUDIO_TELEMETRY_URL", telemetry_sink.url)
    worker = ManagedWorker(tmp_path, run_id, {}, tmp_path / "heartbeat.json", 0)
    requested = threading.Event()
    release = threading.Event()
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers["X-Studio-Run-Id"], body))
            requested.set()
            if release.wait(5):
                reply = json.dumps({"plan": {"strategy": "ascendc-t1024-b8", "hypothesis": "Try smaller tiles",
                                            "steps": ["Compare the synchronized median workload latency"]},
                                    "usage": {"tokens": 64, "llm_calls": 1, "retries": 0}}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

        def log_message(self, *_args):
            pass

    result = Future()

    def optimize():
        try:
            result.set_result(request_plan(worker, 2))
        except BaseException as error:
            result.set_exception(error)

    with worker.publisher, ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        monkeypatch.setenv("STUDIO_TELEMETRY_URL", f"http://127.0.0.1:{server.server_address[1]}")
        listener = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        listener.start()
        optimizer = threading.Thread(target=optimize, daemon=True)
        optimizer.start()
        try:
            assert requested.wait(2)
            _control(tmp_path, "paused", 1)
            _until(lambda: _read(worker.ack) == {"mode": "paused", "revision": 1}, timeout=1.5)
            assert not result.done()
            _control(tmp_path, "running", 2)
            _until(lambda: _read(worker.ack) == {"mode": "running", "revision": 2}, timeout=1.5)
            assert not result.done()
            release.set()
            assert result.result(timeout=2).strategy == "ascendc-t1024-b8"
            assert worker.publisher.flush(2)
        finally:
            release.set()
            _control(tmp_path, "running", 3)
            optimizer.join(2)
            server.shutdown()
            listener.join()

    assert requests == [("/internal/v1/agent/opencode-go/plan", run_id, {"iteration": 2})]
    assert [event["event_type"] for event in _events(telemetry_sink, run_id)
            if event["event_type"] != "agent.heartbeat"] == ["run.paused", "run.resumed", "agent.usage.updated"]
