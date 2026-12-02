import os
from pathlib import Path

from .runtime import RETRY_EXIT, RUN_COMPLETED, SUPERVISOR_TERMINAL, publisher_from_env, stable_id


def main() -> int:
    workspace = Path(os.environ["STUDIO_WORK_DIR"])
    run_id = os.environ["STUDIO_RUN_ID"]
    terminal = os.environ.get("STUDIO_TERMINAL_TYPE")
    if terminal not in {None, "run.failed", "run.stopped"}:
        raise ValueError("STUDIO_TERMINAL_TYPE must be run.failed or run.stopped")

    publisher = publisher_from_env(workspace)
    try:
        if terminal and not publisher.has_event(stable_id(run_id, RUN_COMPLETED)):
            event_id = stable_id(run_id, SUPERVISOR_TERMINAL)
            if not publisher.has_event(event_id):
                publisher.publish(terminal, {"reason": os.environ["STUDIO_TERMINAL_REASON"]}, event_id=event_id,
                                  level="error" if terminal == "run.failed" else "info")
        if not publisher.flush(2.0):
            return RETRY_EXIT
        return int(bool(publisher.delivery_failures()))
    finally:
        publisher.close(wait=False)


if __name__ == "__main__":
    raise SystemExit(main())
