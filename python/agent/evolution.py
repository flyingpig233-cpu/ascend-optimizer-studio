"""Run one build / test / score cycle per iteration using the durable worker journal."""

from __future__ import annotations

import json
import math
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from ascend_adapter.profiling import ProfileExportError, summarize
from telemetry.runtime import stable_id

from .worker import ManagedWorker, WorkerError

_MIN_IMPROVEMENT = 0.005


class CandidateError(RuntimeError):
    """A candidate-specific failure; a valid incumbent remains usable."""


@dataclass(frozen=True)
class BuildCandidate:
    description: str
    source: str
    source_name: str
    language: str
    build: Callable[[Path], str]


@dataclass(frozen=True)
class Candidate(BuildCandidate):
    correctness: Callable[[Path], dict]
    benchmark: Callable[[Path], list[dict]]
    profile: Callable[[Path], Path] | None = None


@dataclass(frozen=True)
class Trial:
    experiment_id: str
    strategy: str
    accepted: bool
    reason: str
    latency_us: float | None
    results: list[dict] | None


@dataclass(frozen=True)
class Proposal:
    strategy: str
    hypothesis: str
    steps: list[str]


class Backend(Protocol):
    """A trusted workload integration; planning and candidate lookup must be replayable."""

    device_model: str
    cann_version: str

    def propose(self, incumbent: Trial | None, history: Sequence[Trial]) -> str | Proposal | None: ...
    def candidate(self, strategy: str) -> Candidate: ...


def _mean_latency(results: list[dict]) -> float:
    # Match the API's order-independent arithmetic mean.
    mean = 0.0
    for count, value in enumerate(sorted(row["latency_us"] for row in results), 1):
        mean += (value - mean) / count
    return mean


def _failure(error: Exception) -> str:
    return str(error)[:500] or "Candidate stage failed"


class _Iteration:
    def __init__(self, worker: ManagedWorker, number: int):
        self.worker = worker
        self.number = number
        self.id = stable_id(worker.run_id, f"evolution/iteration/{number}")
        self.experiment = stable_id(worker.run_id, f"evolution/experiment/{number}")

    def key(self, event_type: str, label: str = "") -> str:
        return stable_id(self.worker.run_id, f"{self.id}/{event_type}/{label}")

    def payload(self, event_type: str, label: str = "") -> dict | None:
        event = self.worker.publisher.get_event(self.key(event_type, label))
        return None if event is None else event["payload"]

    def event(self, event_type: str, payload: dict, *, experiment: bool = False,
              label: str = "", level: str = "info") -> None:
        self.worker.checkpoint(False)
        self.worker.publisher.publish(event_type, payload, iteration_id=self.id,
                                      experiment_id=self.experiment if experiment else None,
                                      event_id=self.key(event_type, label), level=level)

    def task(self, phase: str, role: str, task: str) -> None:
        self.event("agent.phase.changed", {"phase": phase}, label=phase)
        self.event("agent.task.updated", {"role": role, "task": task}, label=phase)

    def stage_failure(self, stage: str) -> str | None:
        failure = self.payload("tool.failed", stage)
        return None if failure is None else failure["reason"]

    def fail_stage(self, stage: str, error: Exception) -> str:
        reason = _failure(error)
        self.event("tool.failed", {"tool": stage, "reason": reason}, experiment=True, label=stage, level="warn")
        return reason

    def artifact(self, name: str, kind: str, media_type: str, data: bytes) -> str:
        self.worker.checkpoint(False)
        key = self.key("artifact.registered", name)
        artifact_id = stable_id(self.worker.run_id, f"artifact/{key}")
        self.worker.publisher.artifact(artifact_id, name, kind, media_type, data,
                                       event_id=key, iteration_id=self.id, experiment_id=self.experiment)
        return artifact_id

    def report(self, name: str, kind: str, data: dict) -> str:
        return self.artifact(name, kind, "application/json", json.dumps(data, sort_keys=True, allow_nan=False).encode())

    def outcome(self, strategy: str) -> Trial | None:
        accepted = self.payload("experiment.accepted")
        decision = accepted if accepted is not None else self.payload("experiment.rejected")
        if decision is None:
            return None
        benchmark = self.payload("benchmark.completed")
        results = None if benchmark is None else benchmark["results"]
        return Trial(self.experiment, strategy, accepted is not None, decision["reason"],
                     None if results is None else _mean_latency(results), results)

    def finish(self, trial: Trial) -> None:
        if trial.accepted and self.worker.config["auto_promote"]:
            self.task("COMMITTING", "architect", "Promote the verified candidate")
            self.event("best_version.updated", {"reason": trial.reason}, experiment=True)
        self.event("iteration.completed", {})

    def build_candidate(self, strategy: str, candidate: BuildCandidate, parent: str | None,
                        provenance: list[str], checks: list[str], proposal: Proposal | None,
                        *, offline: bool = False) -> tuple[Path, dict]:
        plan = self.payload("agent.plan.created")
        if plan is None:
            model_steps = [f"Model: {self.worker.config['agent_model']}", *proposal.steps] if proposal else []
            plan = {"steps": [
                *provenance,
                *model_steps,
                *checks,
            ]}
        elif plan["steps"][:2] != provenance:
            raise WorkerError("Device model or CANN version changed since the iteration was planned")
        self.event("iteration.started", {"number": self.number})
        self.task("ANALYZING", "architect", "Review the pinned source" if offline else
                  "Choose one optimization direction from the verified lineage")
        hypothesis = self.payload("agent.hypothesis.created")
        if hypothesis is None:
            hypothesis = {"hypothesis": proposal.hypothesis if proposal else candidate.description}
        self.event("agent.hypothesis.created", hypothesis)
        self.task("PLANNING", "architect", "Plan an isolated compile without hardware" if offline else
                  "Plan build, correctness and benchmark gates")
        self.event("agent.plan.created", plan)
        self.event("experiment.started", {"parent_experiment_id": parent, "strategy": strategy,
                                          "description": candidate.description}, experiment=True)
        self.task("DEVELOPING", "developer", "Record the candidate implementation")
        self.event("code.changed", {"snapshot": candidate.source, "language": candidate.language}, experiment=True)
        self.artifact(candidate.source_name, "source", "text/plain", candidate.source.encode())
        workspace = self.worker.workspace / "candidates" / self.experiment
        workspace.mkdir(parents=True, exist_ok=True)

        self.task("COMPILING", "tester", "Compile in the offline sandbox" if offline else "Build the candidate")
        self.event("build.started", {}, experiment=True)
        build = self.payload("build.completed")
        if build is None:
            try:
                build = {"passed": True, "summary": candidate.build(workspace)}
            except CandidateError as error:
                build = {"passed": False, "summary": _failure(error)}
            self.event("build.completed", build, experiment=True, level="info" if build["passed"] else "warn")
        self.report("build.json", "build", build)
        return workspace, build

    def evaluate(self, backend: Backend, strategy: str, candidate: Candidate, incumbent: Trial | None,
                 proposal: Proposal | None) -> Trial:
        provenance = [
            f"Run on {self.worker.config['device_id']}: {backend.device_model}",
            f"CANN toolkit: {backend.cann_version}",
        ]
        workspace, build = self.build_candidate(
            strategy, candidate, incumbent.experiment_id if incumbent else None, provenance, [
                "Record the candidate source and build it in its own workspace",
                "Pass correctness for all configured workloads before measuring latency",
                "Compare complete measurements against the best verified candidate" if incumbent else "Establish a verified baseline",
            ], proposal)
        if not build["passed"]:
            return self.decide(strategy, incumbent, False, f"Build failed: {build['summary']}")

        self.task("CORRECTNESS", "tester", "Validate every configured workload against the reference")
        failed = self.stage_failure("correctness")
        if failed is not None:
            return self.decide(strategy, incumbent, False, f"Correctness check failed: {failed}")
        correctness = self.payload("correctness.completed")
        if correctness is None:
            try:
                correctness = candidate.correctness(workspace)
            except CandidateError as error:
                reason = self.fail_stage("correctness", error)
                return self.decide(strategy, incumbent, False, f"Correctness check failed: {reason}")
            self.event("correctness.completed", correctness, experiment=True,
                       level="info" if correctness["passed"] else "warn")
        self.report("correctness.json", "correctness", correctness)
        if not correctness["passed"]:
            return self.decide(strategy, incumbent, False, f"Correctness gate failed: {correctness['summary']}")

        self.task("BENCHMARKING", "tester", "Measure latency for the configured workloads")
        self.event("benchmark.started", {}, experiment=True)
        failed = self.stage_failure("benchmark")
        report = self.payload("benchmark.completed")
        if report is None and failed is None:
            try:
                results = candidate.benchmark(workspace)
                self.check_benchmarks(backend, results)
            except CandidateError as error:
                failed = self.fail_stage("benchmark", error)
            else:
                report = {"source": "ascend", "results": results}
                self.event("benchmark.completed", report, experiment=True)
        if failed is not None:
            return self.decide(strategy, incumbent, False, f"Benchmark failed: {failed}")
        assert report is not None
        self.report("benchmark.json", "benchmark", report)
        results = report["results"]
        latency = _mean_latency(results)
        reference = incumbent.latency_us if incumbent else None
        accepted = reference is None or latency <= reference * (1 - _MIN_IMPROVEMENT)
        if accepted and candidate.profile is not None:
            self.profile(workspace, candidate.profile)
        if reference is None:
            reason = "Established the correctness-verified Ascend baseline"
        elif accepted:
            reason = "Improved mean latency by at least 0.5% against the verified incumbent"
        else:
            reason = "Did not improve mean latency by at least 0.5% against the verified incumbent"
        return self.decide(strategy, incumbent, accepted, reason, results, latency)

    def check_benchmarks(self, backend: Backend, results: list[dict]) -> None:
        config = self.worker.config["benchmark"]
        if Counter(tuple(row["shape"]) for row in results) != Counter(map(tuple, config["shapes"])):
            raise CandidateError("Benchmark did not cover exactly the configured workloads")
        for row in results:
            if any(row[field] != config[field] for field in ("dtype", "warmup_count", "repeat_count")):
                raise CandidateError("Benchmark dtype or sampling counts did not match the run configuration")
            if (row["device_model"], row["cann_version"]) != (backend.device_model, backend.cann_version):
                raise CandidateError("Benchmark device model or CANN version did not match the run device")
            latency, throughput = row["latency_us"], row["throughput"]
            if not (math.isfinite(latency) and latency > 0 and math.isfinite(throughput) and throughput >= 0):
                raise CandidateError("Benchmark reported an invalid latency or throughput")

    def profile(self, workspace: Path, collect: Callable[[Path], Path]) -> None:
        self.task("PROFILING", "tester", "Summarize an msProf capture of the candidate")
        if self.stage_failure("msprof") is not None:
            return
        saved = self.payload("artifact.registered", "profile.json")
        if saved is None:
            try:
                profile = summarize(collect(workspace))
            except (CandidateError, ProfileExportError) as error:
                self.fail_stage("msprof", error)
                return
            artifact_id = self.report("profile.json", "profile", profile)
        else:
            artifact_id = saved["artifact_id"]
        self.event("profile.completed", {"summary": "msProf operator timing summary", "artifact_id": artifact_id}, experiment=True)

    def decide(self, strategy: str, incumbent: Trial | None, accepted: bool, reason: str,
               results: list[dict] | None = None, latency: float | None = None) -> Trial:
        reason = reason[:500]
        self.task("EVALUATING", "reviewer", "Decide whether the evidence justifies accepting the candidate")
        self.report("decision.json", "agent", {"strategy": strategy, "accepted": accepted, "reason": reason,
                                               "latency_us": latency, "incumbent_experiment_id": incumbent.experiment_id if incumbent else None,
                                               "incumbent_latency_us": incumbent.latency_us if incumbent else None})
        self.event("experiment.accepted" if accepted else "experiment.rejected", {"reason": reason}, experiment=True)
        return Trial(self.experiment, strategy, accepted, reason, latency, results)


def evolve(worker: ManagedWorker, create_backend: Callable[[], Backend]) -> None:
    """Evaluate the baseline, then distinct variants against the best verified result."""
    backend: Backend | None = None
    history: list[Trial] = []
    attempted: set[str] = set()
    incumbent: Trial | None = None
    for number in range(1, worker.config["max_iterations"] + 1):
        worker.checkpoint(False)
        iteration = _Iteration(worker, number)
        started = iteration.payload("experiment.started")
        trial = None if started is None else iteration.outcome(started["strategy"])
        if trial is None:
            if backend is None:
                backend = create_backend()
            proposed = backend.propose(incumbent, history) if started is None else started["strategy"]
            proposal = proposed if isinstance(proposed, Proposal) else None
            strategy = proposal.strategy if proposal else proposed
            if strategy is None:
                if incumbent is None:
                    raise WorkerError("The Ascend backend did not propose a baseline")
                break
            if incumbent is not None:
                assert incumbent.results is not None
                row = incumbent.results[0]
                if (row["device_model"], row["cann_version"]) != (backend.device_model, backend.cann_version):
                    raise WorkerError("Device model or CANN version changed since the incumbent was benchmarked")
            if strategy in attempted:
                raise WorkerError(f"The Ascend backend proposed a previously evaluated strategy: {strategy}")
            trial = iteration.evaluate(backend, strategy, backend.candidate(strategy), incumbent, proposal)
        if not worker.publisher.has_event(iteration.key("iteration.completed")):
            iteration.finish(trial)
        if trial.accepted:
            incumbent = trial
        elif incumbent is None:
            raise WorkerError(f"Ascend baseline rejected: {trial.reason}")
        attempted.add(trial.strategy)
        history.append(trial)


def compile_candidates(worker: ManagedWorker,
                       generate: Callable[[int], tuple[BuildCandidate, Proposal] | None],
                       provenance: list[str]) -> None:
    """Store generated source and isolated build evidence without accepting or executing it."""
    compiled = False
    failure = "The OpenCode Go budget did not allow a generated candidate"
    for number in range(1, worker.config["max_iterations"] + 1):
        worker.checkpoint(False)
        iteration = _Iteration(worker, number)
        if not worker.publisher.has_event(iteration.key("iteration.completed")):
            generated = generate(number)
            if generated is None:
                break
            candidate, proposal = generated
            workspace, build = iteration.build_candidate(proposal.strategy, candidate, None, provenance, [
                "Record the generated source and compile with no network, Run credentials, or NPU devices",
                "Keep successful builds for review; do not execute, measure or promote them",
            ], proposal, offline=True)
            log = workspace / "compile.log"
            if log.is_file():
                iteration.artifact("compile.log", "build", "text/plain", log.read_bytes())
            diff = workspace / "candidate.diff"
            if diff.is_file():
                iteration.artifact("candidate.diff", "source", "text/plain", diff.read_bytes())
            if build["passed"]:
                iteration.task("REVIEWING", "reviewer", "Await code review; hardware execution is disabled")
            iteration.event("iteration.completed", {})
        else:
            build = iteration.payload("build.completed")
            assert build is not None
        if build["passed"]:
            compiled = True
        else:
            failure = f"Generated CdistGrad candidate did not compile: {build['summary']}"
    if not compiled:
        raise WorkerError(failure)
