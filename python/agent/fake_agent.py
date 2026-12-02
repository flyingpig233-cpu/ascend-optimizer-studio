import os

from .scenario import FakeScenario
from .worker import ManagedWorker


def optimize(worker: ManagedWorker) -> None:
    FakeScenario(worker.publisher, worker.run_id, worker.config, worker.checkpoint).run()


def main() -> int:
    step = float(os.environ.get("STUDIO_FAKE_STEP_SECONDS", "0.3"))
    return ManagedWorker.from_environment(step).run("fake", optimize)


if __name__ == "__main__":
    raise SystemExit(main())
