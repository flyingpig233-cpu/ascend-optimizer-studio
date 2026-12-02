from __future__ import annotations

import json
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from ascend_adapter import collector, device
from ascend_adapter.host import HostSampler
from telemetry import EventPublisher

# Shapes from the Atlas A2 24.1.RC3 command reference §4.2/§4.8 and the
# Atlas 800I A2 example in https://www.hiascend.com/developer/techArticles/20251212-1.
# Readings and IDs are varied to detect column shifts and ID aliasing.
EDGE_INFO = """
+--------------------------------------------------------------------------------------------------------+
| npu-smi 24.1.RC3                     Version: 24.1.RC3                                                |
+-------------------------------+-----------------+------------------------------------------------------+
| NPU    Name                   | Health          | Power(W)     Temp(C)       Hugepages-Usage(page)     |
| Chip   Device                 | Bus-Id          | AICore(%)    Memory-Usage(MB)                         |
+===============================+=================+======================================================+
| 6      310B4                  | Warning         | 10.4         66            15 / 15                  |
| 2      9                      | NA              | 37           957 / 10810                             |
+===============================+=================+======================================================+
"""
EDGE_MAPPING = """
NPU ID             Chip ID             Chip Logic ID          Chip Name
6                  2                   9                       Ascend 310B4
6                  3                   -                       Mcu
"""
HBM_INFO = """
+-----------------------------------------------------------------------------------------+
| npu-smi 25.0.rc1.1             Version: 25.0.rc1.1                                       |
+--------------------------+----------------+---------------------------------------------+
| NPU   Name               | Health         | Power(W)    Temp(C)          Hugepages-Usage(page) |
| Chip                     | Bus-Id         | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)        |
+==========================+================+=============================================+
| 3     910B3              | OK             | 99.2        NA               0   / 0         |
| 0                        | 0000:C1:00.0   | 17          0    / 0         3403 / 65536    |
+==========================+================+=============================================+
| 7     910B3              | UNKNOWN        | 88.5        39               0   / 0        |
| 0                        | 0000:C2:00.0   | 23          0    / 0         3394 / 65536    |
+==========================+================+=============================================+
| NPU    Chip              | Process id     | Process name         | Process memory(MB)  |
+==========================+================+=============================================+
| No running processes found in NPU 3                                                    |
+==========================+================+=============================================+
"""
HBM_MAPPING = """
NPU ID             Chip ID             Chip Logic ID          Chip Name
7                  0                   13                      Ascend 910B3
3                  0                   11                      Ascend 910B3
"""


@pytest.fixture
def smi(monkeypatch):
    data = {(): EDGE_INFO, ("-m",): EDGE_MAPPING}

    def run_info(executable, *args, timeout):
        result = data[args]
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(device.shutil, "which", lambda name: f"/installed/{name}" if name == "npu-smi" else None)
    monkeypatch.setattr(device, "_run_info", run_info)
    return data


def test_edge_layout_uses_mapping_metrics_and_health(smi):
    sample = device.AscendDeviceAdapter().sample()
    assert sample.status == "available"
    reading, = sample.devices
    assert (reading.device_id, reading.npu_id, reading.chip_id, reading.model) == ("ascend-9", 6, 2, "Ascend 310B4")
    assert reading.online and reading.health == "degraded"
    assert reading.metrics == {
        "npu.utilization": device.Metric(None, "unsupported"),
        "npu.memory.used": device.Metric(957, "available"),
        "npu.memory.total": device.Metric(10810, "available"),
        "npu.temperature": device.Metric(66, "available"),
        "npu.power": device.Metric(10.4, "available"),
        "npu.ai_core.utilization": device.Metric(37, "available"),
        "npu.memory.bandwidth": device.Metric(None, "unsupported"),
    }


def test_hbm_uses_real_capacity_and_preserves_unavailable(smi):
    smi[()] = HBM_INFO
    smi[("-m",)] = HBM_MAPPING
    first, second = device.AscendDeviceAdapter().sample().devices
    assert first.device_id == "ascend-11" and first.health == "healthy"
    assert first.metrics["npu.memory.used"] == device.Metric(3403, "available")
    assert first.metrics["npu.memory.total"] == device.Metric(65536, "available")
    assert first.metrics["npu.temperature"] == device.Metric(None, "unavailable")
    assert first.metrics["npu.ai_core.utilization"] == device.Metric(17, "available")
    assert second.device_id == "ascend-13" and not second.online and second.health == "offline"
    assert second.metrics["npu.power"] == device.Metric(None, "unavailable")
    assert second.metrics["npu.memory.bandwidth"] == device.Metric(None, "unsupported")


@pytest.mark.parametrize("text", [
    EDGE_INFO.replace("AICore(%)", "Fabric(%)"),
    EDGE_INFO.replace("10.4         66", "10.4"),
    EDGE_INFO.rsplit("\n", 2)[0],
])
def test_unrecognized_or_truncated_layout_fails_closed(smi, text):
    smi[()] = text
    assert device.AscendDeviceAdapter().sample() == device.Discovery("unavailable", reason="unrecognized-layout")


def test_unmapped_chip_is_not_given_physical_or_ordinal_device_id(smi):
    smi[("-m",)] = EDGE_MAPPING.replace("6                  2", "5                  2")
    assert device.AscendDeviceAdapter().sample() == device.Discovery("unavailable", reason="incomplete-chip-mapping")


def test_fake_series_is_reproducible_and_bounded():
    first = device.FakeDeviceAdapter()
    second = device.FakeDeviceAdapter()
    utilization = []
    for _ in range(25):
        sample, = first.sample().devices
        assert sample == second.sample().devices[0]
        assert sample.device_id == "fake-0"
        assert 0 <= sample.metrics["npu.memory.used"].value <= sample.metrics["npu.memory.total"].value
        utilization.append(sample.metrics["npu.utilization"].value)
    assert 0 < min(utilization) < max(utilization) < 100


def test_proc_percentages_require_two_real_cpu_counters(tmp_path):
    stat = tmp_path / "stat"
    meminfo = tmp_path / "meminfo"
    stat.write_text("cpu 100 7 40 100 1 0 0 0 5 0\ncpu0 100 7 40 100 1 0 0 0 5 0\n")
    meminfo.write_text("MemTotal: 10000 kB\nMemFree: 1000 kB\nMemAvailable: 7900 kB\n")
    sampler = HostSampler(tmp_path)
    assert sampler.sample() == {"host.cpu": device.Metric(None, "unavailable"), "host.memory": device.Metric(21, "available")}
    # Guest ticks increased by 9, but they are already counted in user ticks.
    stat.write_text("cpu 110 7 40 105 6 0 0 0 14 0\n")
    assert sampler.sample()["host.cpu"] == device.Metric(50, "available")
    # An unchanged or regressed tick and missing MemAvailable cannot invent values.
    assert sampler.sample()["host.cpu"] == device.Metric(None, "unavailable")
    stat.write_text("cpu 1 7 40 111 9 0 0 0 0 0\n")
    meminfo.write_text("MemTotal: 10000 kB\nMemFree: 9000 kB\n")
    assert sampler.sample() == {"host.cpu": device.Metric(None, "unavailable"), "host.memory": device.Metric(None, "unavailable")}


def test_cann_version_is_metadata_or_explicit_override(tmp_path, monkeypatch):
    monkeypatch.delenv("STUDIO_CANN_VERSION", raising=False)
    monkeypatch.setenv("ASCEND_HOME_PATH", str(tmp_path))
    monkeypatch.delenv("ASCEND_TOOLKIT_HOME", raising=False)
    monkeypatch.setattr(device.platform, "machine", lambda: "aarch64")
    metadata = tmp_path / "aarch64-linux" / "ascend_toolkit_install.info"
    metadata.parent.mkdir()
    metadata.write_text('other_version=25.5.0\nversion="9.0.0-beta.1"\n')
    assert device.discover_cann_version() == "9.0.0-beta.1"
    assert device.discover_cann_metadata() == ("9.0.0-beta.1", str(metadata))
    monkeypatch.setenv("STUDIO_CANN_VERSION", "8.5.0")
    assert device.discover_cann_metadata() == ("8.5.0", "env:STUDIO_CANN_VERSION")


def test_probe_reports_missing_hardware_without_fallback_or_credentials(monkeypatch, capsys):
    monkeypatch.setenv("STUDIO_MODE", "fake")
    monkeypatch.setenv("STUDIO_TELEMETRY_TOKEN", "probe-must-not-print-me")
    monkeypatch.delenv("STUDIO_CANN_VERSION", raising=False)
    monkeypatch.setattr(device, "_toolkit_paths", lambda: iter(()))
    monkeypatch.setattr(device.shutil, "which", lambda _: None)
    monkeypatch.setattr(collector.importlib.util, "find_spec", lambda _: None)
    monkeypatch.setattr(sys, "argv", ["collector", "--probe"])
    assert collector.main() == 0
    assert json.loads(capsys.readouterr().out) == {
        "npu_smi": False, "msprof": False, "torch_npu": False,
        "cann_version": None, "cann_version_source": None, "devices": [],
        "discovery": {"status": "unavailable", "reason": "npu-smi-missing"},
    }


@pytest.fixture
def event_sink():
    accepted = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            accepted.append((self.headers["Authorization"], json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", accepted
        finally:
            server.shutdown()
            thread.join()


def test_once_publishes_fake_npu_and_independent_host(tmp_path, event_sink, monkeypatch):
    url, accepted = event_sink
    monkeypatch.setenv("STUDIO_MODE", "fake")
    monkeypatch.setenv("STUDIO_DATA", str(tmp_path))
    monkeypatch.setenv("STUDIO_COLLECT_INTERVAL", "60")
    monkeypatch.setenv("STUDIO_TELEMETRY_URL", url)
    monkeypatch.setenv("STUDIO_TELEMETRY_TOKEN", "collector-token")
    monkeypatch.setattr(sys, "argv", ["collector", "--once"])
    assert collector.main() == 0
    assert {token for token, _ in accepted} == {"Bearer collector-token"}
    assert all("run_id" not in event for _, event in accepted)
    metrics = {event["payload"]["name"]: event["payload"] for _, event in accepted if event["event_type"] == "metric.updated"}
    assert {metrics[name]["source"] for name in device.NPU_UNITS} == {"fake"}
    assert metrics["host.cpu"] == {"device_id": "host", "name": "host.cpu", "source": "host", "unit": "%",
                                  "availability": "unavailable", "value": None}
    assert metrics["host.memory"]["device_id"] == "host" and metrics["host.memory"]["source"] == "host"


def test_lost_discovery_after_restart_only_marks_known_devices_offline(tmp_path, event_sink, smi):
    url, accepted = event_sink
    with EventPublisher(tmp_path / "ascend.sqlite", url, "collector-token") as publisher:
        collector.Collector(publisher, "ascend", tmp_path).sample()
        assert publisher.flush(2)
        assert any(event["payload"].get("online") for _, event in accepted if event["payload"]["device_id"] == "ascend-9")
        accepted.clear()
        smi[()] = subprocess.TimeoutExpired(["npu-smi", "info"], 2)
        collector.Collector(publisher, "ascend", tmp_path).sample()
        assert publisher.flush(2)
    payloads = [event["payload"] for _, event in accepted if event["payload"]["source"] != "host"]
    assert {payload["device_id"] for payload in payloads} == {"ascend-9"}
    status, = [payload for payload in payloads if "online" in payload]
    assert status["online"] is False and status["health"] == "offline"
    by_name = {payload["name"]: payload for payload in payloads if "name" in payload}
    assert by_name["npu.temperature"]["value"] is None and by_name["npu.temperature"]["availability"] == "unavailable"
    assert by_name["npu.memory.bandwidth"]["value"] is None and by_name["npu.memory.bandwidth"]["availability"] == "unsupported"
