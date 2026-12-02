from __future__ import annotations

import json
import math
import os
import signal
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Literal

from telemetry import utc_timestamp
from telemetry.runtime import RUN_COMPLETED, SUPERVISOR_TERMINAL, publisher_from_env, stable_id

_CONTROL_POLL_SECONDS = 0.05
_HEARTBEAT_SECONDS = 0.5


def _read_json(path: Path, default: dict) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def _atomic_json(path: Path, value: dict, *, durable: bool = True) -> None:
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(value, handle, separators=(",", ":"))
            if durable:
                handle.flush()
                os.fsync(handle.fileno())
        os.replace(temporary, path)
        temporary = None
        if durable:
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


class _Stopped(Exception):
    pass


class WorkerError(RuntimeError):
    """An expected, non-retryable workload or hardware precondition failure."""


class ManagedWorker:
    """Own control checkpoints, heartbeat, durable completion, and delivery for an optimizer."""

    def __init__(self, workspace: Path, run_id: str, config: dict, heartbeat: Path, step_seconds: float):
        self.workspace = workspace
        self.run_id = run_id
        self.config = config
        self.heartbeat_path = heartbeat
        self.step_seconds = step_seconds
        self.publisher = publisher_from_env(workspace)
        self.stopping = False
        self.heartbeat_error: OSError | None = None
        self.exit_heartbeat = threading.Event()
        self.next_telemetry_heartbeat = 0.0
        self.control = workspace / "control.json"
        self.ack = workspace / "control-ack.json"
        state = _read_json(self.ack, {"mode": "running", "revision": -1})
        self.mode, self.revision = state["mode"], state["revision"]

    def stop(self, _signum: int, _frame: object) -> None:
        # No locks inside a signal handler: it may have interrupted an enqueue.
        self.stopping = True

    def local_heartbeat(self) -> None:
        pid = os.getpid()
        try:
            while not self.exit_heartbeat.is_set() and not self.stopping:
                _atomic_json(self.heartbeat_path, {"pid": pid, "timestamp": time.time()}, durable=False)
                self.exit_heartbeat.wait(_HEARTBEAT_SECONDS)
        except OSError as error:
            self.heartbeat_error = error

    def check_stopping(self) -> None:
        if self.stopping:
            raise _Stopped
        if self.heartbeat_error is not None:
            raise self.heartbeat_error

    def poll_control(self) -> None:
        state = _read_json(self.control, {})
        if not state or state["revision"] <= self.revision:
            return
        mode, revision = state["mode"], state["revision"]
        if mode not in {"paused", "running"}:
            raise ValueError(f"Unknown worker control mode: {mode}")
        self.check_stopping()
        if mode != self.mode:
            event_type = "run.paused" if mode == "paused" else "run.resumed"
            self.publisher.publish(event_type, {}, event_id=stable_id(self.run_id, f"control/{revision}"))
        _atomic_json(self.ack, {"mode": mode, "revision": revision})
        self.mode, self.revision = mode, revision

    def checkpoint(self, pace: bool) -> None:
        remaining = self.step_seconds if pace else 0.0
        while True:
            self.check_stopping()
            self.poll_control()
            self.check_stopping()
            if self.mode == "paused":
                time.sleep(_CONTROL_POLL_SECONDS)
                continue
            now = time.monotonic()
            if now >= self.next_telemetry_heartbeat:
                self.publisher.heartbeat()
                self.next_telemetry_heartbeat = now + 1.0
            if remaining <= 0:
                return
            interval = min(remaining, _CONTROL_POLL_SECONDS)
            time.sleep(interval)
            remaining -= interval

    def run(self, mode: Literal["fake", "ascend"], optimize: Callable[[ManagedWorker], None]) -> int:
        signal.signal(signal.SIGTERM, self.stop)
        signal.signal(signal.SIGINT, self.stop)
        pulse = threading.Thread(target=self.local_heartbeat, name="worker-heartbeat", daemon=True)
        pulse.start()
        publisher = self.publisher
        completed_id = stable_id(self.run_id, RUN_COMPLETED)
        try:
            if publisher.has_event(stable_id(self.run_id, SUPERVISOR_TERMINAL)):
                return 1
            if not publisher.has_event(completed_id):
                self.check_stopping()
                publisher.publish("run.started", {"mode": mode}, event_id=stable_id(self.run_id, "run-started"))
                optimize(self)
                self.checkpoint(False)
                publisher.publish("run.completed", {}, event_id=completed_id)
            marker = self.workspace / "completed.json"
            if not marker.exists():
                _atomic_json(marker, {"status": "completed", "timestamp": utc_timestamp()})
            # The supervisor can see that work finished even if the backend is down.
            # The sidecar continues throughout drain; no events are enqueued after completion.
            while True:
                self.check_stopping()
                if publisher.flush(_CONTROL_POLL_SECONDS):
                    return int(bool(publisher.delivery_failures()))
        except _Stopped:
            return 143
        except WorkerError as error:
            reason = str(error)[:500] or "Workload precondition failed"
            _atomic_json(self.workspace / "failed.json", {"reason": reason, "timestamp": utc_timestamp()})
            return 78
        finally:
            self.exit_heartbeat.set()
            publisher.close(wait=not self.stopping)
            if not self.stopping:
                pulse.join()


    @classmethod
    def from_environment(cls, step_seconds: float = 0) -> ManagedWorker:
        workspace = Path(os.environ["STUDIO_WORK_DIR"])
        run_id = os.environ["STUDIO_RUN_ID"]
        config = json.loads(os.environ["STUDIO_RUN_CONFIG"])
        heartbeat = workspace / Path(os.environ["STUDIO_HEARTBEAT_FILE"])
        if not math.isfinite(step_seconds) or step_seconds < 0:
            raise ValueError("Worker checkpoint interval must be finite and nonnegative")
        return cls(workspace, run_id, config, heartbeat, step_seconds)
