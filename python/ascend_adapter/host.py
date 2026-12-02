from __future__ import annotations

from pathlib import Path

from .device import Metric, measurement


class HostSampler:
    """Sample the Linux host exposed by procfs, not container resource limits."""

    def __init__(self, proc: Path = Path("/proc")) -> None:
        self._proc = proc
        self._previous_cpu: tuple[int, ...] | None = None

    def _cpu_ticks(self) -> tuple[int, ...] | None:
        try:
            with (self._proc / "stat").open(encoding="ascii") as stat:
                fields = stat.readline().split()
            if not fields or fields[0] != "cpu" or len(fields) < 9:
                return None
            # Guest and guest_nice are already included in user and nice.
            ticks = tuple(map(int, fields[1:9]))
            return ticks if all(tick >= 0 for tick in ticks) else None
        except (OSError, ValueError):
            return None

    def _cpu(self) -> float | None:
        previous, current = self._previous_cpu, self._cpu_ticks()
        self._previous_cpu = current
        if previous is None or current is None:
            return None
        deltas = tuple(now - before for now, before in zip(current, previous))
        total = sum(deltas)
        if total <= 0 or min(deltas) < 0:
            return None
        idle = deltas[3] + deltas[4]  # Idle plus iowait.
        return (total - idle) * 100 / total

    def _memory(self) -> float | None:
        values = {}
        try:
            with (self._proc / "meminfo").open(encoding="ascii") as meminfo:
                for line in meminfo:
                    key, _, value = line.partition(":")
                    if key not in {"MemTotal", "MemAvailable"}:
                        continue
                    amount, unit = value.split()
                    if unit != "kB":
                        return None
                    values[key] = int(amount)
                    if len(values) == 2:
                        break
        except (OSError, ValueError):
            return None
        total, available = values.get("MemTotal"), values.get("MemAvailable")
        if total is None or available is None or not (0 <= available <= total) or total == 0:
            return None
        return (total - available) * 100 / total

    def sample(self) -> dict[str, Metric]:
        return {"host.cpu": measurement(self._cpu()), "host.memory": measurement(self._memory())}
