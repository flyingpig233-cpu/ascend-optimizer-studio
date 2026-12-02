"""Summarize existing msProf text exports without requiring an installed profiler.

Export layout and workflow:
https://www.hiascend.com/document/detail/en/mindstudio/2600/TITools/msProf/docs/en/getting_started/quick_start.md
CSV task fields and units:
https://www.hiascend.com/document/detail/en/mindstudio/830/TITools/Profiling/atlasprofiling_16_0067.html
Chrome Trace task encoding (``args['Task Type']``; ``dur`` in μs):
https://github.com/Ascend/msprof/blob/9ba1ac7b/analysis/csrc/application/timeline/ascend_hardware_assembler.cpp
"""

import argparse
import csv
import json
import sys
from collections.abc import Iterator
from dataclasses import dataclass
from math import isfinite
from pathlib import Path


class ProfileExportError(ValueError):
    """No supported msProf export could be read at the requested path."""


# msProf emits both GE and runtime names for compute tasks. Host API spans,
# copies, counters, and host-to-device flow markers are not operator invocations.
_TRACE_COMPUTE_TASK_TYPES = frozenset({
    "AI_CORE", "AI_VECTOR_CORE", "AI_CPU", "MIX_AIC", "MIX_AIV",
    "KERNEL_AICORE", "KERNEL_AIVEC", "KERNEL_AICPU", "KERNEL_MIX_AIC", "KERNEL_MIX_AIV", "KERNEL_SIMT",
})


def _select_export(path: Path) -> tuple[Path, str]:
    formats = (("op_summary_*.csv", "op_summary_csv"), ("msprof_*.json", "chrome_trace_json"))
    if path.is_dir():
        exported = path / "mindstudio_profiler_output"
        directory = exported if exported.is_dir() else path
        for pattern, format_name in formats:
            candidates = sorted(candidate for candidate in directory.glob(pattern) if candidate.is_file())
            if len(candidates) == 1:
                return candidates[0], format_name
            if candidates:
                raise ProfileExportError(f"{directory}: multiple {pattern} exports; pass a specific file")
        raise ProfileExportError(f"{directory}: no msProf text export found")

    for pattern, format_name in formats:
        if path.match(pattern):
            return path, format_name
    raise ProfileExportError(f"{path}: expected op_summary_*.csv, msprof_*.json, or a profile directory")


def _duration_us(value: object) -> float | None:
    if type(value) not in (int, float, str):
        return None
    try:
        duration = float(value)
    except (OverflowError, ValueError):
        return None
    return duration if isfinite(duration) and duration >= 0 else None


def _csv_tasks(path: Path) -> Iterator[tuple[str, float | None]]:
    with path.open(encoding="utf-8-sig", newline="") as stream:
        rows = csv.reader(stream, strict=True)
        header = [column.strip().casefold() for column in next(rows, [])]
        required = ("op name", "task duration(us)")
        if any(header.count(column) != 1 for column in required):
            raise ProfileExportError(f"{path}: expected unique Op Name and Task Duration(us) columns")
        name, duration = (header.index(column) for column in required)
        for row in rows:
            if not row:
                continue
            if len(row) != len(header):
                raise ProfileExportError(f"{path}:{rows.line_num}: column count does not match header")
            yield row[name].strip(), _duration_us(row[duration])


def _trace_tasks(path: Path) -> Iterator[tuple[str, float | None]]:
    with path.open(encoding="utf-8-sig") as stream:
        try:
            trace = json.load(stream)
        except ValueError as error:
            raise ProfileExportError(f"{path}: invalid Chrome Trace JSON: {error}") from error
    events = trace.get("traceEvents") if isinstance(trace, dict) else trace
    if not isinstance(events, list):
        raise ProfileExportError(f"{path}: expected a Chrome Trace event array")
    for index, event in enumerate(events):
        if not isinstance(event, dict):
            raise ProfileExportError(f"{path}: trace event {index} is not an object")
        if event.get("ph") != "X":
            continue
        args = event.get("args")
        task_type = args.get("Task Type") if isinstance(args, dict) else None
        if not isinstance(task_type, str) or task_type.upper() not in _TRACE_COMPUTE_TASK_TYPES:
            continue
        name = event.get("name")
        duration = event.get("dur")
        yield name.strip() if isinstance(name, str) else "", (
            _duration_us(duration) if type(duration) in (int, float) else None
        )


@dataclass(slots=True)
class _Operator:
    count: int = 0
    timed_count: int = 0
    total_us: float = 0.0
    max_us: float = 0.0


def summarize(path: str | Path) -> dict:
    """Summarize one named export file, export directory, or PROF_… capture.

    A directory prefers the detailed CSV; the same tasks may also appear in the
    trace, so the formats are never merged. Timings sum task durations, not
    device wall time: tasks on different streams may overlap. An invocation is
    a named CSV task or a named complete device-compute trace event. Records
    with unavailable/invalid durations still count but never supply timing;
    operators without any timed invocations report null duration statistics.
    """
    export, format_name = _select_export(Path(path))
    tasks = _csv_tasks(export) if format_name == "op_summary_csv" else _trace_tasks(export)
    operators: dict[str, _Operator] = {}
    unidentified = 0
    try:
        for name, duration in tasks:
            if not name or name.upper() == "N/A":
                unidentified += 1
                continue
            operator = operators.get(name)
            if operator is None:
                operator = operators[name] = _Operator()
            operator.count += 1
            if duration is not None:
                operator.timed_count += 1
                operator.total_us += duration
                operator.max_us = max(operator.max_us, duration)
                if not isfinite(operator.total_us):
                    raise ProfileExportError(f"{export}: total duration for {name!r} is not finite")
    except (OSError, UnicodeError, csv.Error) as error:
        raise ProfileExportError(f"{export}: could not read msProf export: {error}") from error

    if not operators:
        raise ProfileExportError(f"{export}: no named operator invocations found")
    ranked = sorted(operators.items(), key=lambda entry: (not entry[1].timed_count, -entry[1].total_us, entry[0]))
    return {
        "source_file": str(export),
        "format": format_name,
        "invocation_count": sum(operator.count for operator in operators.values()),
        "timed_invocation_count": sum(operator.timed_count for operator in operators.values()),
        "unidentified_invocation_count": unidentified,
        "operators": [
            {
                "name": name,
                "invocation_count": operator.count,
                "timed_invocation_count": operator.timed_count,
                "total_duration_us": operator.total_us if operator.timed_count else None,
                "mean_duration_us": operator.total_us / operator.timed_count if operator.timed_count else None,
                "max_duration_us": operator.max_us if operator.timed_count else None,
            }
            for name, operator in ranked
        ],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Summarize per-operator timings from an exported msProf capture.")
    parser.add_argument("path", help="op_summary_*.csv, msprof_*.json, or PROF_…/mindstudio_profiler_output directory")
    args = parser.parse_args(argv)
    try:
        summary = summarize(args.path)
    except ProfileExportError as error:
        parser.exit(1, f"{parser.prog}: {error}\n")
    json.dump(summary, sys.stdout, indent=2, allow_nan=False)
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
