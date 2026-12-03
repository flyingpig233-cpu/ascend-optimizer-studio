"""Exercise the production planner and outbox with deterministic NPU evidence."""

import os

from agent import ascend_worker
from agent.evolution import Candidate, evolve
from agent.worker import ManagedWorker
from package_cdistgrad import RECIPES
from studio_ict_worker import _CdistGradBackend, _workloads


class _DeviceFixture(ascend_worker._VectorAddBackend):
    device_model = "Ascend fixture"
    cann_version = "9.0.0"

    @property
    def evidence(self):
        return self

    @property
    def native_toolchain(self):
        return self

    @property
    def dtype(self):
        return self.worker.config["benchmark"]["dtype"]

    def build(self, workspace, source):
        if os.environ["STUDIO_TEST_INTERRUPT"] == "during-build":
            assert self.worker.publisher.flush(2)
            raise SystemExit(73)
        (workspace / "candidate.asc").write_text(source, encoding="utf-8")
        return "Fixture build, not a BiSheng result"

    def bind(self, workspace, _stream):
        assert (workspace / "candidate.asc").is_file()
        return lambda _left, _right, out: out

    def correctness(self, _function, reuse):
        passed = not (reuse and os.environ["STUDIO_TEST_INTERRUPT"] == "incorrect")
        return {"passed": passed, "max_abs_error": 0 if passed else 1, "max_rel_error": 0 if passed else 1,
                "summary": "Fixture correctness passed" if passed else "Fixture exceeded tolerance"}

    def benchmark(self, _function, reuse):
        assert not (reuse and os.environ["STUDIO_TEST_INTERRUPT"] == "incorrect")
        benchmark = self.worker.config["benchmark"]
        return [{"shape": shape, "dtype": benchmark["dtype"], "latency_us": 10 if reuse else 20,
                 "throughput": 100, "warmup_count": benchmark["warmup_count"], "repeat_count": benchmark["repeat_count"],
                 "device_model": self.device_model, "cann_version": self.cann_version} for shape in benchmark["shapes"]]

    def candidate(self, strategy):
        if strategy != "baseline":
            if os.environ["STUDIO_TEST_INTERRUPT"] == "after-plan":
                assert self.worker.publisher.flush(2)
                raise SystemExit(72)
            return super().candidate(strategy)
        return Candidate("Fixture baseline", "def add(x, y): return x + y\n", "candidate.py", "python",
                         lambda _workspace: "Fixture build", lambda _workspace: self.correctness(None, False),
                         lambda _workspace: self.benchmark(None, False))


class _CdistGradFixture(_CdistGradBackend):
    cann_version = "9.1.0-beta.3"

    def __init__(self, worker):
        self.worker = worker
        self.device, self.bench = _workloads(worker.config)
        self.recipes = {recipe["name"]: recipe for recipe in RECIPES[self.bench["dtype"]]}
        self.measurement = _DeviceFixture(worker)
        self.measurement.device_model = self.device_model
        self.measurement.cann_version = self.cann_version

    def candidate(self, strategy):
        candidate = strategy != "baseline"
        return Candidate(self.recipes[strategy]["description"], f"// fixture {strategy}\n", "candidate.h", "cpp",
                         lambda _: "Fixture build, not a BiSheng result",
                         lambda _: self.measurement.correctness(None, candidate),
                         lambda _: self.measurement.benchmark(None, candidate))


if __name__ == "__main__":
    worker = ManagedWorker.from_environment()
    backend = _CdistGradFixture if worker.config["operator"] == "cdistgrad" else _DeviceFixture
    raise SystemExit(worker.run("ascend", lambda current: evolve(current, lambda: backend(current))))
