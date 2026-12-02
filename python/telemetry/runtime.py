import hashlib
import os
from pathlib import Path

from . import EventPublisher

SPOOL_NAME = "telemetry.sqlite3"
RUN_COMPLETED = "run-completed"
SUPERVISOR_TERMINAL = "supervisor-terminal"
RETRY_EXIT = 75


def stable_id(run_id: str, key: str) -> str:
    return hashlib.sha256(f"{run_id}/{key}".encode("utf-8")).hexdigest()

def publisher_from_env(workspace: Path) -> EventPublisher:
    run_id = os.environ["STUDIO_RUN_ID"]
    return EventPublisher(workspace / SPOOL_NAME, os.environ["STUDIO_TELEMETRY_URL"],
                          os.environ["STUDIO_TELEMETRY_TOKEN"], run_id=run_id, scope_run_id=run_id)
