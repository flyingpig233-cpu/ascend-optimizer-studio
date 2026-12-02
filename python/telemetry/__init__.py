from __future__ import annotations

import base64
import hashlib
import http.client
import json
import logging
import os
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from jsonschema import Draft7Validator, FormatChecker

_SCHEMA_PATH = Path(__file__).resolve().parents[2] / "packages/contracts/telemetry-v1.schema.json"
_FORMATS = FormatChecker()


@_FORMATS.checks("date-time", raises=ValueError)
def _utc_date_time(value: object) -> bool:
    if not isinstance(value, str):
        return True  # The schema separately checks the type.
    return value.endswith("Z") and bool(datetime.fromisoformat(value[:-1] + "+00:00"))


_VALIDATOR = Draft7Validator(json.loads(_SCHEMA_PATH.read_text(encoding="utf-8")), format_checker=_FORMATS)
_ROUTES = {
    "agent.heartbeat": "heartbeat",
    "artifact.registered": "artifacts",
    "metric.updated": "metrics",
}
_DEVICE_EVENTS = {"device.updated", "metric.updated"}
_LOG = logging.getLogger(__name__)


def utc_timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def validate_event(event: dict) -> None:
    _VALIDATOR.validate(event)


def _json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True)


class EventPublisher:
    """A single producer/relay for a SQLite spool. Delivery is ordered and at least once.

    The immutable event journal also remembers IDs after delivery, so replaying a
    logical event (even after a process crash) never assigns it another envelope.
    Consumers must deduplicate the ID if a request succeeded before its acknowledgement
    could be persisted locally. Permanent HTTP failures leave a durable receipt.
    """

    def __init__(
        self,
        spool: Path,
        base_url: str,
        token: str,
        *,
        run_id: str | None = None,
        scope_run_id: str | None = None,
        request_timeout: float = 0.75,
        retry_initial: float = 0.1,
        retry_max: float = 2.0,
    ) -> None:
        self._url = urlsplit(base_url)
        if self._url.scheme not in {"http", "https"} or not self._url.hostname or any(
            part is not None for part in (self._url.username, self._url.password)
        ) or self._url.query or self._url.fragment:
            raise ValueError("Telemetry URL must be an HTTP(S) base URL without credentials, query or fragment")
        if not token or not 0 < request_timeout or not 0 < retry_initial <= retry_max:
            raise ValueError("Telemetry token and positive timeout/retry settings are required")
        self._headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
        if scope_run_id is not None:
            self._headers["x-studio-run-id"] = scope_run_id
        self._run_id = run_id
        self._timeout = request_timeout
        self._retry_initial = retry_initial
        self._retry_max = retry_max
        self._condition = threading.Condition()
        self._closed = False
        self._relay_error: Exception | None = None
        spool = Path(spool)
        spool.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(spool, isolation_level=None, check_same_thread=False)
        try:
            self._db.executescript("""
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = FULL;
                CREATE TABLE IF NOT EXISTS events (
                    sequence INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, event_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS outbox (sequence INTEGER PRIMARY KEY, artifact BLOB);
                CREATE TABLE IF NOT EXISTS delivery_failures (sequence INTEGER PRIMARY KEY, status INTEGER NOT NULL);
            """)
            self._worker = threading.Thread(target=self._relay, name="telemetry-relay", daemon=True)
            self._worker.start()
        except BaseException:
            self._db.close()
            raise

    def __enter__(self) -> EventPublisher:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self, *, wait: bool = True) -> None:
        """Stop retrying; any unacknowledged records stay in the spool."""
        with self._condition:
            self._closed = True
            self._condition.notify_all()
        if wait:
            self._worker.join()

    def _check_open(self) -> None:
        if self._relay_error is not None:
            raise RuntimeError("Telemetry relay failed") from self._relay_error
        if self._closed:
            raise RuntimeError("Telemetry publisher is closed")

    def has_event(self, event_id: str) -> bool:
        """Return whether this event was durably enqueued, not whether it was delivered."""
        with self._condition:
            self._check_open()
            return self._db.execute("SELECT 1 FROM events WHERE event_id = ?", (event_id,)).fetchone() is not None

    def get_event(self, event_id: str) -> dict | None:
        """Read the original durable payload before retrying a measured operation."""
        with self._condition:
            self._check_open()
            row = self._db.execute("SELECT event_json FROM events WHERE event_id = ?", (event_id,)).fetchone()
            return None if row is None else json.loads(row[0])

    def publish(
        self,
        event_type: str,
        payload: dict,
        *,
        event_id: str | None = None,
        iteration_id: str | None = None,
        experiment_id: str | None = None,
        level: str = "info",
    ) -> dict:
        if event_type == "artifact.registered":
            raise ValueError("Use artifact() to publish artifact content with the event")
        return self._enqueue(event_type, payload, event_id, iteration_id, experiment_id, level, None)

    def heartbeat(self, *, pid: int | None = None) -> dict:
        return self.publish("agent.heartbeat", {"pid": os.getpid() if pid is None else pid})

    def metric(
        self,
        device_id: str,
        name: str,
        value: float | None,
        unit: str,
        *,
        source: str,
        availability: str = "available",
        event_id: str | None = None,
    ) -> dict:
        return self.publish("metric.updated", {
            "device_id": device_id, "name": name, "value": value, "unit": unit,
            "source": source, "availability": availability,
        }, event_id=event_id)

    def artifact(
        self,
        artifact_id: str,
        name: str,
        kind: str,
        media_type: str,
        content: bytes,
        *,
        event_id: str | None = None,
        iteration_id: str | None = None,
        experiment_id: str | None = None,
    ) -> dict:
        return self._enqueue("artifact.registered", {
            "artifact_id": artifact_id, "name": name, "kind": kind, "media_type": media_type,
            "sha256": hashlib.sha256(content).hexdigest(), "size": len(content),
        }, event_id, iteration_id, experiment_id, "info", content)

    def _enqueue(
        self,
        event_type: str,
        payload: dict,
        event_id: str | None,
        iteration_id: str | None,
        experiment_id: str | None,
        level: str,
        content: bytes | None,
    ) -> dict:
        event = {"schema_version": 1, "event_id": uuid.uuid4().hex if event_id is None else event_id,
                 "event_type": event_type, "level": level, "payload": payload}
        if self._run_id is not None and event_type not in _DEVICE_EVENTS:
            event["run_id"] = self._run_id
        if iteration_id is not None:
            event["iteration_id"] = iteration_id
        if experiment_id is not None:
            event["experiment_id"] = experiment_id
        with self._condition:
            self._check_open()
            key = event["event_id"]
            self._db.execute("BEGIN IMMEDIATE")
            try:
                existing = self._db.execute("SELECT event_json FROM events WHERE event_id = ?", (key,)).fetchone()
                if existing is not None:
                    prior = json.loads(existing[0])
                    event.update(sequence=prior["sequence"], timestamp=prior["timestamp"])
                    validate_event(event)
                    if event != prior:
                        raise ValueError(f"Telemetry event ID already has different contents: {key}")
                    self._db.execute("COMMIT")
                    return prior
                sequence = self._db.execute("SELECT COALESCE(MAX(sequence), 0) + 1 FROM events").fetchone()[0]
                event.update(sequence=sequence, timestamp=utc_timestamp())
                validate_event(event)
                self._db.execute("INSERT INTO events VALUES (?, ?, ?)", (sequence, key, _json(event)))
                self._db.execute("INSERT INTO outbox VALUES (?, ?)", (sequence, content))
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise
            self._condition.notify_all()
        return event

    def flush(self, timeout: float) -> bool:
        """Wait for the current backlog to be acknowledged or permanently rejected."""
        with self._condition:
            self._check_open()
            target = self._db.execute("SELECT COALESCE(MAX(sequence), 0) FROM outbox").fetchone()[0]

            def drained() -> bool:
                self._check_open()
                return self._db.execute("SELECT 1 FROM outbox WHERE sequence <= ? LIMIT 1", (target,)).fetchone() is None

            return self._condition.wait_for(drained, timeout)

    def delivery_failures(self) -> dict[str, int]:
        with self._condition:
            self._check_open()
            return dict(self._db.execute("""
                SELECT event_id, status FROM events JOIN delivery_failures USING (sequence) ORDER BY sequence
            """))

    def _send(self, event_json: str, artifact: bytes | None) -> int | None:
        event = json.loads(event_json)
        route = _ROUTES.get(event["event_type"], "events")
        body = event_json if artifact is None else _json({
            "event": event, "content_base64": base64.b64encode(artifact).decode("ascii"),
        })
        connection_type = http.client.HTTPSConnection if self._url.scheme == "https" else http.client.HTTPConnection
        connection = connection_type(self._url.hostname, self._url.port, timeout=self._timeout)
        try:
            connection.request("POST", f"{self._url.path.rstrip('/')}/internal/v1/telemetry/{route}",
                               body=body.encode("utf-8"), headers=self._headers)
            with connection.getresponse() as response:
                return response.status
        except (OSError, http.client.HTTPException):
            return None
        finally:
            connection.close()

    def _relay(self) -> None:
        delay = self._retry_initial
        try:
            while True:
                with self._condition:
                    if self._closed:
                        return
                    pending = self._db.execute("""
                        SELECT sequence, event_json, artifact FROM outbox JOIN events USING (sequence)
                        ORDER BY sequence LIMIT 1
                    """).fetchone()
                    if pending is None:
                        self._condition.wait()
                        continue
                sequence, event_json, artifact = pending
                status = self._send(event_json, artifact)
                delivered = status is not None and 200 <= status < 300
                rejected = status is not None and 400 <= status < 500 and status not in {408, 429}
                with self._condition:
                    if delivered or rejected:
                        self._db.execute("BEGIN IMMEDIATE")
                        try:
                            if rejected:
                                self._db.execute("INSERT OR IGNORE INTO delivery_failures VALUES (?, ?)", (sequence, status))
                            self._db.execute("DELETE FROM outbox WHERE sequence = ?", (sequence,))
                            self._db.execute("COMMIT")
                        except BaseException:
                            self._db.execute("ROLLBACK")
                            raise
                        self._condition.notify_all()
                        delay = self._retry_initial
                    else:
                        self._condition.wait_for(lambda: self._closed, delay)
                        delay = min(delay * 2, self._retry_max)
                if rejected:
                    _LOG.error("Telemetry event %s permanently rejected (HTTP %s)", json.loads(event_json)["event_id"], status)
        except Exception as error:
            with self._condition:
                self._relay_error = error
        finally:
            with self._condition:
                self._db.close()
                self._closed = True
                self._condition.notify_all()
