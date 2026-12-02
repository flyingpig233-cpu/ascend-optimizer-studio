"""Request a server-side plan using only the worker's Run-scoped credential."""

import http.client
import json
import os
from concurrent.futures import Future
from threading import Thread
from urllib.parse import urlsplit

from telemetry.runtime import stable_id

from .evolution import Proposal
from .worker import ManagedWorker, WorkerError

MODEL_PREFIX = "opencode-go/"
_PATH = "/internal/v1/agent/opencode-go/plan"


def _request(run_id: str, iteration: int) -> dict:
    url = urlsplit(os.environ["STUDIO_TELEMETRY_URL"])
    connection_type = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    headers = {
        "Authorization": f"Bearer {os.environ['STUDIO_TELEMETRY_TOKEN']}",
        "X-Studio-Run-Id": run_id,
        "Content-Type": "application/json",
    }
    body = json.dumps({"iteration": iteration})
    connection = connection_type(url.hostname, url.port, timeout=32)
    try:
        connection.request("POST", url.path.rstrip("/") + _PATH, body=body, headers=headers)
        with connection.getresponse() as response:
            status = response.status
            data = response.read(32_769)
    finally:
        connection.close()
    try:
        if len(data) > 32_768:
            raise ValueError("planner response too large")
        result = json.loads(data)
        if not isinstance(result, dict):
            raise ValueError("expected a JSON object")
    except (ValueError, UnicodeError) as error:
        raise WorkerError("Studio returned an invalid OpenCode Go planner response") from error
    if status != 200:
        reason = result.get("error")
        raise WorkerError(reason if isinstance(reason, str) and reason else f"OpenCode Go planner returned HTTP {status}")
    return result


def _await_reply(worker: ManagedWorker, iteration: int) -> dict:
    def collect(result: Future[dict]) -> None:
        try:
            result.set_result(_request(worker.run_id, iteration))
        except BaseException as error:
            result.set_exception(error)

    for attempt in range(2):
        worker.checkpoint(False)
        result: Future[dict] = Future()
        thread = Thread(target=collect, args=(result,), name="opencode-go-planner", daemon=True)
        thread.start()
        while thread.is_alive():
            worker.checkpoint(False)
            thread.join(0.05)
        worker.checkpoint(False)
        try:
            return result.result()
        except (OSError, http.client.HTTPException) as error:
            # Retry transport errors only; the receipt is keyed by Run and iteration.
            if attempt == 1:
                raise WorkerError("Could not reach Studio's OpenCode Go planner") from error


def request_plan(worker: ManagedWorker, iteration: int) -> Proposal | None:
    # The API plans from committed evidence, not producer-local events.
    worker.checkpoint(False)
    while not worker.publisher.flush(0.1):
        worker.checkpoint(False)
    if worker.publisher.delivery_failures():
        raise WorkerError("OpenCode Go planning requires the preceding evidence to be accepted by Studio")
    reply = _await_reply(worker, iteration)
    if "usage" in reply:
        worker.publisher.publish("agent.usage.updated", reply["usage"],
                                 event_id=stable_id(worker.run_id, f"opencode-go/usage/{iteration}"))
    if "error" in reply:
        raise WorkerError(reply["error"])
    plan = reply["plan"]
    return None if plan is None else Proposal(plan["strategy"], plan["hypothesis"], plan["steps"])
