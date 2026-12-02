from __future__ import annotations

import argparse
import importlib.util
import json
import logging
import math
import os
import shutil
import signal
import threading
from pathlib import Path

from telemetry import EventPublisher, utc_timestamp

from .device import AscendDeviceAdapter, DeviceReading, FakeDeviceAdapter, NPU_UNITS, discover_cann_metadata
from .host import HostSampler

_LOG = logging.getLogger(__name__)
_FLUSH_SECONDS = 2.0
_HOST_ID = "host"


class _JsonLog(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return json.dumps({"time": utc_timestamp(), "service": "collector",
                           "level": record.levelname.lower(), "message": record.getMessage()})


def _descriptor(device: DeviceReading, source: str, cann_version: str | None) -> dict:
    return {"device_id": device.device_id, "model": device.model, "source": source,
            "cann_version": cann_version, "online": device.online, "health": device.health}


def probe() -> dict:
    cann_version, cann_source = discover_cann_metadata()
    discovery = AscendDeviceAdapter().sample()
    return {
        "npu_smi": shutil.which("npu-smi") is not None,
        "msprof": shutil.which("msprof") is not None,
        "cann_version": cann_version,
        "cann_version_source": cann_source,
        "torch_npu": importlib.util.find_spec("torch_npu") is not None,
        "discovery": {"status": discovery.status, "reason": discovery.reason},
        "devices": [
            {**_descriptor(device, "ascend", cann_version), "logical_id": device.logical_id,
             "npu_id": device.npu_id, "chip_id": device.chip_id}
            for device in discovery.devices
        ],
    }


class Collector:
    def __init__(self, publisher: EventPublisher, mode: str, directory: Path) -> None:
        self._publisher = publisher
        self._adapter = AscendDeviceAdapter() if mode == "ascend" else FakeDeviceAdapter()
        self._source = mode
        self._cann_version = discover_cann_metadata()[0] if mode == "ascend" else None
        self._host = HostSampler()
        self._host_health = None
        self._discovery_reason = None
        self._state_path = directory / "ascend-devices.json" if mode == "ascend" else None
        self._online = {}
        if self._state_path is not None:
            try:
                self._online = json.loads(self._state_path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                pass

    def _sample_host(self) -> None:
        metrics = self._host.sample()
        # The host is reachable because this process is running. Health reflects
        # visibility into procfs, not whether the CPU sampler has a prior tick.
        health = "healthy" if metrics["host.memory"].value is not None else "unknown"
        if health != self._host_health:
            self._publisher.publish("device.updated", {
                "device_id": _HOST_ID, "model": "Linux host", "source": "host", "cann_version": None,
                "online": True, "health": health,
            })
            self._host_health = health
        for name, metric in metrics.items():
            self._publisher.metric(_HOST_ID, name, metric.value, "%", source="host", availability=metric.availability)

    def sample(self) -> None:
        discovery = self._adapter.sample()
        if discovery.reason != self._discovery_reason:
            if discovery.reason is not None:
                _LOG.warning("Ascend device discovery: %s", discovery.reason)
            self._discovery_reason = discovery.reason

        online = {}
        for device in discovery.devices:
            descriptor = _descriptor(device, self._source, self._cann_version)
            self._publisher.publish("device.updated", descriptor)
            if device.online:
                online[device.device_id] = {
                    "device": descriptor,
                    "unsupported": [name for name, metric in device.metrics.items() if metric.availability == "unsupported"],
                }
            for name, metric in device.metrics.items():
                self._publisher.metric(device.device_id, name, metric.value, NPU_UNITS[name], source=self._source,
                                       availability=metric.availability)

        observed = {device.device_id for device in discovery.devices}
        for device_id in self._online.keys() - observed:
            old = self._online[device_id]
            self._publisher.publish("device.updated", {**old["device"], "online": False, "health": "offline"})
            for name, unit in NPU_UNITS.items():
                self._publisher.metric(device_id, name, None, unit, source=self._source,
                                       availability="unsupported" if name in old["unsupported"] else "unavailable")

        if self._state_path is not None and online != self._online:
            temporary = self._state_path.with_suffix(".tmp")
            temporary.write_text(json.dumps(online), encoding="utf-8")
            temporary.replace(self._state_path)
        self._online = online
        self._sample_host()


def main() -> int:
    parser = argparse.ArgumentParser(description="Collect independent Ascend, simulated NPU and Linux host telemetry")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--probe", action="store_true", help="print actual host capabilities without sending telemetry")
    action.add_argument("--once", action="store_true", help="sample once and wait briefly for telemetry delivery")
    args = parser.parse_args()
    if args.probe:
        print(json.dumps(probe(), ensure_ascii=False))
        return 0

    mode = os.environ.get("STUDIO_MODE", "fake")
    if mode not in {"fake", "ascend"}:
        parser.error("STUDIO_MODE must be fake or ascend")
    interval_text = os.environ.get("STUDIO_COLLECT_INTERVAL", "5")
    try:
        interval = float(interval_text)
    except ValueError:
        interval = math.nan
    if not math.isfinite(interval) or not 0 < interval <= threading.TIMEOUT_MAX:
        parser.error("STUDIO_COLLECT_INTERVAL must be a positive finite number of seconds")
    url = os.environ.get("STUDIO_TELEMETRY_URL")
    token = os.environ.get("STUDIO_TELEMETRY_TOKEN")
    if not url or not token:
        parser.error("STUDIO_TELEMETRY_URL and STUDIO_TELEMETRY_TOKEN are required for collection")
    directory = Path(os.environ.get("STUDIO_DATA", "data")) / "collector"

    handler = logging.StreamHandler()
    handler.setFormatter(_JsonLog())
    logging.basicConfig(level=logging.INFO, handlers=[handler])
    publisher = EventPublisher(directory / f"{mode}.sqlite", url, token)
    try:
        collector = Collector(publisher, mode, directory)
        if args.once:
            prior_failures = publisher.delivery_failures().keys()
            collector.sample()
            if not publisher.flush(_FLUSH_SECONDS):
                _LOG.error("Telemetry flush timed out; pending events remain in the collector spool")
                return 1
            return int(bool(publisher.delivery_failures().keys() - prior_failures))

        stop = threading.Event()
        for signum in (signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, lambda *_: stop.set())
        while not stop.is_set():
            collector.sample()
            stop.wait(interval)
        publisher.flush(_FLUSH_SECONDS)
        return 0
    finally:
        # Even a relay blocked in DNS must not extend the one-shot flush deadline.
        publisher.close(wait=False)


if __name__ == "__main__":
    raise SystemExit(main())
