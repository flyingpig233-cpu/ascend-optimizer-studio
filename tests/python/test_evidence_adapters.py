import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from ascend_adapter.benchmark import measure
from ascend_adapter.profiling import ProfileExportError, summarize


def test_benchmark_waits_for_device_before_reporting_latency():
    now = 0
    pending = 10_000_000  # Setup work already in flight.
    device_times = iter((100_000, 200_000, 900, 1_900, 2_900))
    completed = 0
    checkpoints = 0

    def operation():
        nonlocal now, pending
        assert not pending
        now += 100  # Dispatch latency.
        pending = next(device_times)

    def synchronize():
        nonlocal now, pending, completed
        now += pending
        pending = 0
        completed += 1

    def checkpoint():
        nonlocal now, checkpoints
        assert not pending
        assert completed == checkpoints + 2  # The setup wait and this invocation.
        checkpoints += 1
        now += 1_000_000  # Cooperative control is not timed.

    result = measure(
        operation, synchronize, shape=(2, 3), dtype="bfloat16", warmup_count=2, repeat_count=3,
        device_model="Ascend 910B", cann_version="8.5.0", checkpoint=checkpoint, clock_ns=lambda: now,
    )

    assert result == {
        "shape": [2, 3], "dtype": "bfloat16", "latency_us": 2.0, "throughput": 3_000_000.0,
        "warmup_count": 2, "repeat_count": 3, "device_model": "Ascend 910B", "cann_version": "8.5.0",
    }
    assert completed == 6
    assert checkpoints == 5
    assert next(device_times, None) is None


def test_benchmark_preserves_missing_cann_version_and_refuses_zero_duration():
    options = dict(shape=(1,), dtype="float32", warmup_count=0, repeat_count=1,
                   device_model="Ascend 910B", cann_version=None)
    ticks = iter((100, 350))
    result = measure(lambda: None, lambda: None, clock_ns=lambda: next(ticks), **options)
    assert result["latency_us"] == 0.25
    assert result["throughput"] == 4_000_000.0
    assert result["cann_version"] is None
    with pytest.raises(RuntimeError, match="positive elapsed duration"):
        measure(lambda: None, lambda: None, clock_ns=lambda: 100, **options)


def test_csv_profile_uses_exported_task_microseconds_and_does_not_merge_trace(tmp_path):
    capture = tmp_path / "PROF_capture"
    directory = capture / "mindstudio_profiler_output"
    directory.mkdir(parents=True)
    csv = directory / "op_summary_20260501120000.csv"
    csv.write_text(
        'Device_id,Op Name,OP Type,Task Type,Task Start Time(us),Task Duration(us),aicore_time(us)\n'
        '0,"Add, fused",Add,AI_CORE,123.5,2.25,0.125\n'
        '1,"Add, fused",Add,AI_CORE,126.0,3.75,0.125\n'
        '1,"Add, fused",Add,AI_CORE,130.0,NaN,0.125\n'
        '0,Relu,Relu,AI_VECTOR_CORE,200.0,0,0\n'
        '0,MatMul,MatMul,AI_CORE,210.0,N/A,0.5\n'
        '0,MatMul,MatMul,AI_CORE,220.0,1e999,0.5\n'
        '0,N/A,N/A,N/A,240.0,1.5,0.5\n',
        encoding="utf-8-sig",
    )
    (directory / "msprof_20260501120000.json").write_text(
        json.dumps([_event("Add, fused", 2.25)]), encoding="utf-8",
    )

    assert summarize(capture) == {
        "source_file": str(csv), "format": "op_summary_csv",
        "invocation_count": 6, "timed_invocation_count": 3, "unidentified_invocation_count": 1,
        "operators": [
            {"name": "Add, fused", "invocation_count": 3, "timed_invocation_count": 2,
             "total_duration_us": 6.0, "mean_duration_us": 3.0, "max_duration_us": 3.75},
            {"name": "Relu", "invocation_count": 1, "timed_invocation_count": 1,
             "total_duration_us": 0.0, "mean_duration_us": 0.0, "max_duration_us": 0.0},
            {"name": "MatMul", "invocation_count": 2, "timed_invocation_count": 0,
             "total_duration_us": None, "mean_duration_us": None, "max_duration_us": None},
        ],
    }


def _event(name, duration, *, task_type="AI_CORE", phase="X"):
    return {"ph": phase, "name": name, "pid": 1, "tid": 2, "ts": "100.25", "dur": duration,
            "args": {"Task Type": task_type, "Task Id": 5}}


@pytest.mark.parametrize("wrapped", [False, True])
def test_chrome_trace_counts_only_named_device_compute_tasks(tmp_path, wrapped):
    export = tmp_path / "msprof_20260501120000.json"
    events = [
        {"ph": "M", "name": "process_name", "pid": 1, "args": {"name": "Ascend Hardware"}},
        {"ph": "X", "name": "Runtime@rtKernelLaunch", "pid": 6, "tid": 2, "ts": 90, "dur": 99, "args": {}},
        _event("MemcpyAsync", 123, task_type="MEMCPY_ASYNC"),
        _event("communication", 123, task_type="COMMUNICATION"),
        _event("Add", 123, phase="s"),
        _event("Add", 0.125),
        _event("Add", 3.375, task_type="KERNEL_AIVEC"),
        _event("Add", True),
        _event("Add", float("nan")),
        _event("MatMul", -5, task_type="MIX_AIC"),
        _event("N/A", 5.0),
    ]
    # displayTimeUnit controls the viewer, not the units in dur.
    trace = {"traceEvents": events, "displayTimeUnit": "ms"} if wrapped else events
    export.write_text(json.dumps(trace), encoding="utf-8")

    result = summarize(tmp_path)
    assert result == {
        "source_file": str(export), "format": "chrome_trace_json",
        "invocation_count": 5, "timed_invocation_count": 2, "unidentified_invocation_count": 1,
        "operators": [
            {"name": "Add", "invocation_count": 4, "timed_invocation_count": 2,
             "total_duration_us": 3.5, "mean_duration_us": 1.75, "max_duration_us": 3.375},
            {"name": "MatMul", "invocation_count": 1, "timed_invocation_count": 0,
             "total_duration_us": None, "mean_duration_us": None, "max_duration_us": None},
        ],
    }


@pytest.mark.parametrize(("filename", "text", "error"), [
    ("op_summary_x.csv", "Op Name,Task Duration(ms)\nAdd,2.5\n", "Task Duration"),
    ("op_summary_x.csv", "Op Name,Task Duration(us)\nAdd,1\nRelu", "column count"),
    ("op_summary_x.csv", 'Op Name,Task Duration(us)\nAdd,1\n"Relu', "could not read"),
    ("op_summary_x.csv", "Op Name,Task Duration(us)\nAdd,1e308\nAdd,1e308\n", "not finite"),
    ("msprof_x.json", '[{"ph":"X"},', "invalid Chrome Trace JSON"),
    ("msprof_x.json", '{"traceEvents":42}', "expected a Chrome Trace event array"),
    ("msprof_x.json", '[{"ph":"X","name":"Runtime@Foo","dur":100}]', "no named operator"),
])
def test_malformed_or_empty_profile_does_not_produce_operator_timings(tmp_path, filename, text, error):
    export = tmp_path / filename
    export.write_text(text, encoding="utf-8")
    with pytest.raises(ProfileExportError, match=error):
        summarize(export)


def test_profile_directory_rejects_ambiguous_exports(tmp_path):
    for name in ("op_summary_x.csv", "op_summary_y.csv"):
        (tmp_path / name).write_text("Op Name,Task Duration(us)\nAdd,1.25\n", encoding="utf-8")
    with pytest.raises(ProfileExportError, match="pass a specific file"):
        summarize(tmp_path)


def test_cli_prints_profile_json_and_reports_invalid_paths_on_stderr(tmp_path):
    export = tmp_path / "op_summary_x.csv"
    export.write_text("Op Name,Task Duration(us)\nAdd,1.25\nAdd,2.0\n", encoding="utf-8")
    python = Path(__file__).resolve().parents[2] / "python"
    env = dict(os.environ, PYTHONPATH=str(python))
    cli = [sys.executable, "-m", "ascend_adapter.profiling"]

    result = subprocess.run([*cli, str(export)], env=env, capture_output=True, text=True, timeout=5)
    assert result.returncode == 0, result.stderr
    largest = json.loads(result.stdout)["operators"][0]
    assert (largest["name"], largest["invocation_count"], largest["total_duration_us"]) == ("Add", 2, 3.25)

    result = subprocess.run([*cli, str(tmp_path / "missing.json")], env=env, capture_output=True, text=True, timeout=5)
    assert result.returncode == 1
    assert not result.stdout
    assert "expected op_summary_*.csv, msprof_*.json" in result.stderr
