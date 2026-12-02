from __future__ import annotations

import json
import math
from collections.abc import Callable

from telemetry import EventPublisher
from telemetry.runtime import stable_id

DEVICE_MODEL = "Studio Fake Ascend"
TOKENS_PER_ITERATION = 320
STRATEGIES = {
    "baseline": "Scalar reference fixture",
    "unrolled": "Unroll the loop to reduce per-element overhead",
    "staged": "Stage values before writing; intentionally models a regression",
    "invalid": "Try a fixture that the simulated compiler rejects",
    "inaccurate": "Try a fixture that fails configured correctness tolerances",
}
KERNELS = {
    "baseline": "    for (int i = 0; i < n; ++i) out[i] = a[i] + b[i];",
    "unrolled": "    int i = 0;\n    for (; i < n - {tail}; i += {width})\n        for (int k = 0; k < {width}; ++k) out[i + k] = a[i + k] + b[i + k];\n    for (; i < n; ++i) out[i] = a[i] + b[i];",
    "staged": "    for (int i = 0; i < n; ++i) {\n        volatile float staged = a[i] + b[i];\n        out[i] = staged;\n    }",
    "invalid": "    for (int i = 0; i < n; ++i) out[i] = a[i] + missing_operand[i];",
    "inaccurate": "    for (int i = 0; i < n; ++i) out[i] = a[i] - b[i];",
}


class FakeScenario:
    def __init__(self, publisher: EventPublisher, run_id: str, config: dict, checkpoint: Callable[[bool], None]):
        self.publisher = publisher
        self.run_id = run_id
        self.config = config
        self.checkpoint = checkpoint

    def iteration_id(self, number: int) -> str:
        return stable_id(self.run_id, f"iteration/{number}")

    def experiment_id(self, number: int, strategy: str) -> str:
        return stable_id(self.run_id, f"experiment/{number}/{strategy}")

    def run(self) -> None:
        config = self.config
        device = config["device_id"]
        self.checkpoint(False)
        self.publisher.publish("device.updated", {
            "device_id": device, "model": DEVICE_MODEL, "source": "fake",
            "cann_version": None, "online": True, "health": "healthy",
        }, event_id=stable_id(self.run_id, "device"))

        count = min(config["max_iterations"], (config["max_tokens"] + TOKENS_PER_ITERATION - 1) // TOKENS_PER_ITERATION)
        for number in range(1, count + 1):
            self.checkpoint(False)
            iteration_id = self.iteration_id(number)
            if self.publisher.has_event(stable_id(self.run_id, f"{iteration_id}/iteration.completed")):
                continue
            self.run_iteration(number, iteration_id)

    def run_iteration(self, number: int, iteration_id: str) -> None:
        case = _Case(self, iteration_id)
        config = self.config
        case.event("iteration.started", {"number": number})
        case.phase("ANALYZING")
        case.event("agent.task.updated", {"role": "planner", "task": "Select synthetic kernel variants"}, key="planner")
        case.event("agent.hypothesis.created", {"hypothesis": f"[Fake] {config['objective']}. Test whether loop unrolling reduces fixture latency while preserving correctness."})
        case.phase("PLANNING")
        case.event("agent.plan.created", {"steps": [
            "Build and validate candidate snapshots", "Compare synthetic benchmarks across configured workloads",
            "Profile eligible candidates and record promotion decisions",
        ]})
        case.event("agent.task.updated", {"role": "developer", "task": "Generate and benchmark synthetic candidates"}, key="developer")
        self.metrics(number)

        previous = "unrolled" if number > 1 and config["auto_promote"] else "baseline"
        previous_iteration = number - 1 if previous == "unrolled" else 1
        parent = self.experiment_id(previous_iteration, previous)
        incumbent = self.benchmarks(previous_iteration, previous)
        strategies = tuple(STRATEGIES) if number == 1 else tuple(STRATEGIES)[1:]
        outcomes = {}
        for strategy in strategies:
            experiment = _Case(self, iteration_id, self.experiment_id(number, strategy))
            outcomes[strategy] = self.run_candidate(experiment, number, strategy,
                                                    None if strategy == "baseline" else parent, incumbent)

        usage = {"tokens": min(config["max_tokens"], number * TOKENS_PER_ITERATION), "llm_calls": number, "retries": 0}
        self.checkpoint(False)
        self.publisher.publish("agent.usage.updated", usage, event_id=stable_id(self.run_id, f"usage/{number}"))
        case.event("agent.task.updated", {"role": "reviewer", "task": "Record candidate decisions and usage totals"}, key="reviewer")
        case.report("iteration", "agent", {
            "iteration": number, "operator": config["operator"], "objective": config["objective"],
            "agent_model": config["agent_model"], "auto_promote": config["auto_promote"],
            "outcomes": outcomes, "simulated_usage": usage,
        })
        case.phase("IDLE", pace=False)
        case.event("iteration.completed", {})

    def run_candidate(
        self, case: _Case, iteration: int, strategy: str, parent: str | None, incumbent: list[dict],
    ) -> str:
        case.event("experiment.started", {
            "parent_experiment_id": parent, "strategy": strategy, "description": f"[Fake] {STRATEGIES[strategy]}",
        })
        case.phase("DEVELOPING")
        operator_label = json.dumps(self.config["operator"], ensure_ascii=True)
        kernel = KERNELS[strategy]
        if strategy == "unrolled":
            kernel = kernel.format(tail=iteration + 2, width=iteration + 3)
        snapshot = (f"// Fake vector-add fixture for configured operator {operator_label}\n"
                    f"void vector_add(const float* a, const float* b, float* out, int n) {{\n{kernel}\n}}\n")
        case.event("code.changed", {"snapshot": snapshot, "language": "cpp"})
        case.artifact("kernel.cpp", "source", "text/plain", snapshot.encode("utf-8"))
        case.phase("REVIEWING", pace=False)
        case.phase("COMPILING")
        case.event("tool.started", {"tool": "fake-compiler", "summary": "Simulate fixture build"})
        case.event("build.started", {})
        built = strategy != "invalid"
        build = {"passed": built, "summary": "[Fake] Build succeeded" if built else "[Fake] Undefined operand"}
        case.report("build", "build", build)
        case.event("build.completed", build, level="info" if built else "warn")
        tool_result = {"tool": "fake-compiler", "summary" if built else "reason": build["summary"]}
        case.event("tool.completed" if built else "tool.failed", tool_result, level="info" if built else "warn")
        if not built:
            return case.reject("[Fake] Compilation failed")

        case.phase("CORRECTNESS")
        correct = strategy != "inaccurate"
        error = 0.0 if correct else 2.0
        correctness = {"passed": correct, "max_abs_error": error, "max_rel_error": error,
                       "summary": "[Fake] Matched reference" if correct else "[Fake] Exceeded tolerance"}
        case.report("correctness", "correctness", {**correctness, "tolerance": self.config["tolerance"]})
        case.event("correctness.completed", correctness, level="info" if correct else "warn")
        if not correct:
            return case.reject("[Fake] Correctness check failed")

        case.phase("BENCHMARKING")
        case.event("benchmark.started", {})
        results = incumbent if strategy == "baseline" else self.benchmarks(iteration, strategy)
        case.report("benchmark", "benchmark", {"results": results})
        case.event("benchmark.completed", {"source": "fake", "results": results})
        if strategy in {"baseline", "unrolled"}:
            case.phase("PROFILING")
            profile_id = case.report("profile", "profile", {"strategy": strategy, "samples": [
                {"shape": result["shape"], "kernel_duration_us": result["latency_us"],
                 "ai_core_utilization_percent": 55 if strategy == "baseline" else 68} for result in results
            ]})
            case.event("profile.completed", {"summary": "[Fake] Synthetic kernel timing and AI core utilization", "artifact_id": profile_id})

        case.phase("EVALUATING", pace=False)
        if strategy == "baseline":
            reason = "[Fake] Establish correctness-verified benchmark baseline"
        else:
            if not all(candidate["latency_us"] < current["latency_us"] for candidate, current in zip(results, incumbent)):
                return case.reject("[Fake] Benchmark regressed against reference")
            reason = "[Fake] Passed correctness and reduced latency across all configured shapes"
        case.event("experiment.accepted", {"reason": reason})
        if not self.config["auto_promote"]:
            return "accepted"
        case.phase("COMMITTING", pace=False)
        case.event("best_version.updated", {"reason": reason})
        return "promoted"

    def benchmarks(self, iteration: int, strategy: str) -> list[dict]:
        benchmark = self.config["benchmark"]
        dtype = benchmark["dtype"]
        dtype_factor = {"float16": 1, "float32": 1.22, "bfloat16": 1.06}[dtype]
        factor = {"baseline": 1, "unrolled": 0.7 + 0.15 / max(1, iteration), "staged": 1.1 + 0.02 * (iteration % 4)}[strategy]
        results = []
        for shape in benchmark["shapes"]:
            elements = math.prod(shape)
            latency = round((20 + 1.3 * math.log2(elements)) * dtype_factor * factor, 8)
            results.append({
                "shape": shape, "dtype": dtype, "latency_us": latency, "throughput": elements * 1_000_000 / latency,
                "warmup_count": benchmark["warmup_count"], "repeat_count": benchmark["repeat_count"],
                "device_model": DEVICE_MODEL, "cann_version": None,
            })
        return results

    def metrics(self, iteration: int) -> None:
        for name, value, unit in (
            ("npu.utilization", 57 + iteration % 8, "%"), ("npu.memory.used", 3072 + iteration % 8 * 64, "MiB"),
            ("npu.memory.total", 32768, "MiB"), ("npu.temperature", 43 + iteration % 5, "°C"),
            ("npu.power", 71 + iteration % 6, "W"), ("npu.ai_core.utilization", 53 + iteration % 9, "%"),
            ("npu.memory.bandwidth", 128 + iteration % 11, "GB/s"),
        ):
            self.checkpoint(False)
            self.publisher.metric(self.config["device_id"], name, value, unit, source="fake",
                                  event_id=stable_id(self.run_id, f"metric/{iteration}/{name}"))


class _Case:
    def __init__(self, scenario: FakeScenario, iteration_id: str, experiment_id: str | None = None):
        self.scenario = scenario
        self.iteration_id = iteration_id
        self.context = {"iteration_id": iteration_id, "experiment_id": experiment_id}
        self.prefix = experiment_id or iteration_id

    def _id(self, key: str) -> str:
        return stable_id(self.scenario.run_id, f"{self.prefix}/{key}")

    def event(self, event_type: str, payload: dict, *, key: str | None = None, level: str = "info") -> None:
        self.scenario.checkpoint(False)
        self.scenario.publisher.publish(event_type, payload, event_id=self._id(key or event_type), level=level, **self.context)

    def phase(self, phase: str, *, pace: bool = True) -> None:
        self.scenario.checkpoint(False)
        event_id = self._id(f"phase/{phase}")
        new_phase = pace and not self.scenario.publisher.has_event(event_id)
        self.scenario.publisher.publish("agent.phase.changed", {"phase": phase}, event_id=event_id,
                                        iteration_id=self.iteration_id)
        if new_phase:
            self.scenario.checkpoint(True)

    def artifact(self, name: str, kind: str, media_type: str, data: bytes) -> str:
        self.scenario.checkpoint(False)
        artifact_id = self._id(f"artifact/{name}")
        self.scenario.publisher.artifact(artifact_id, name, kind, media_type, data, event_id=self._id(f"register/{name}"), **self.context)
        return artifact_id

    def report(self, name: str, kind: str, fields: dict) -> str:
        return self.artifact(f"{name}.json", kind, "application/json",
                             json.dumps({"source": "fake", **fields}, sort_keys=True, allow_nan=False).encode("utf-8"))

    def reject(self, reason: str) -> str:
        self.event("experiment.rejected", {"reason": reason}, level="warn")
        return "rejected"
