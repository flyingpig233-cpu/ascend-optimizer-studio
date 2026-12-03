"""Request a server-side plan using only the worker's Run-scoped credential."""

import http.client
import json
import os
from concurrent.futures import Future
from dataclasses import dataclass
from threading import Thread
from urllib.parse import urlsplit

from telemetry.runtime import stable_id

from .evolution import Proposal
from .worker import ManagedWorker, WorkerError

MODEL_PREFIX = "opencode-go/"
_PATH = "/internal/v1/agent/opencode-go/plan"


@dataclass(frozen=True)
class CodegenProposal:
    body: str
    hypothesis: str
    steps: list[str]


def _request(run_id: str, payload: dict[str, int | str]) -> dict:
    url = urlsplit(os.environ["STUDIO_TELEMETRY_URL"])
    connection_type = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    headers = {
        "Authorization": f"Bearer {os.environ['STUDIO_TELEMETRY_TOKEN']}",
        "X-Studio-Run-Id": run_id,
        "Content-Type": "application/json",
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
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


def _await_reply(worker: ManagedWorker, payload: dict[str, int | str]) -> dict:
    def collect(result: Future[dict]) -> None:
        try:
            result.set_result(_request(worker.run_id, payload))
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


def _request_proposal(worker: ManagedWorker, iteration: int, *, source: str | None = None) -> dict | None:
    # The API plans from committed evidence, not producer-local events.
    worker.checkpoint(False)
    while not worker.publisher.flush(0.1):
        worker.checkpoint(False)
    if worker.publisher.delivery_failures():
        raise WorkerError("OpenCode Go planning requires the preceding evidence to be accepted by Studio")
    payload: dict[str, int | str] = {"iteration": iteration}
    if source is not None:
        payload["source"] = source
    reply = _await_reply(worker, payload)
    if "usage" in reply:
        worker.publisher.publish("agent.usage.updated", reply["usage"],
                                 event_id=stable_id(worker.run_id, f"opencode-go/usage/{iteration}"))
    if "error" in reply:
        raise WorkerError(reply["error"])
    if "plan" not in reply or (reply["plan"] is not None and not isinstance(reply["plan"], dict)):
        raise WorkerError("Studio returned an invalid OpenCode Go planner response")
    return reply["plan"]


def request_plan(worker: ManagedWorker, iteration: int) -> Proposal | None:
    plan = _request_proposal(worker, iteration)
    return None if plan is None else Proposal(plan["strategy"], plan["hypothesis"], plan["steps"])


def request_codegen(worker: ManagedWorker, iteration: int, source: str | None = None) -> CodegenProposal | None:
    """Request code generation; auto uses committed evidence instead of a caller-supplied body."""
    plan = _request_proposal(worker, iteration, source=source)
    if plan is None:
        return None
    if (
        plan.keys() != {"body", "hypothesis", "steps"}
        or not isinstance(plan["body"], str)
        or (source is not None and not plan["body"].strip())
        or not isinstance(plan["hypothesis"], str)
        or not isinstance(plan["steps"], list)
        or not all(isinstance(step, str) for step in plan["steps"])
    ):
        raise WorkerError("Studio returned an invalid OpenCode Go code generation plan")
    return CodegenProposal(plan["body"], plan["hypothesis"], plan["steps"])
