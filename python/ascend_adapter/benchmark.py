"""Synchronized, end-to-end benchmark evidence for an Ascend workload."""

from collections.abc import Callable, Sequence
from math import prod
from time import perf_counter_ns


def measure(
    operation: Callable[[], object],
    synchronize: Callable[[], None],
    *,
    shape: Sequence[int],
    dtype: str,
    warmup_count: int,
    repeat_count: int,
    device_model: str,
    cann_version: str | None,
    checkpoint: Callable[[], None] | None = None,
    clock_ns: Callable[[], int] = perf_counter_ns,
) -> dict:
    """Measure mean host wall time per dispatch plus device completion, in μs.

    ``synchronize`` must wait for the same device as ``operation``. It drains
    pending setup work and waits after every launch; this measures more than
    device kernel time alone. ``checkpoint`` runs outside timing windows and
    must not enqueue work on the measured device. Throughput is workload
    elements per second, not FLOP/s or bytes/s.
    """
    dimensions = list(shape)
    if not dimensions or any(dimension <= 0 for dimension in dimensions):
        raise ValueError("benchmark shape must have positive dimensions")
    if warmup_count < 0 or repeat_count < 1:
        raise ValueError("benchmark requires nonnegative warmups and at least one repeat")

    synchronize()
    for _ in range(warmup_count):
        result = operation()
        synchronize()
        del result
        if checkpoint is not None:
            checkpoint()

    total_ns = 0
    for _ in range(repeat_count):
        start = clock_ns()
        result = operation()
        synchronize()
        elapsed_ns = clock_ns() - start
        del result
        if elapsed_ns <= 0:
            raise RuntimeError("benchmark clock did not produce a positive elapsed duration")
        total_ns += elapsed_ns
        if checkpoint is not None:
            checkpoint()

    return {
        "shape": dimensions,
        "dtype": dtype,
        "latency_us": total_ns / (repeat_count * 1_000),
        "throughput": prod(dimensions) * repeat_count * 1_000_000_000 / total_ns,
        "warmup_count": warmup_count,
        "repeat_count": repeat_count,
        "device_model": device_model,
        "cann_version": cann_version,
    }
