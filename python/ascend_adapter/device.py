from __future__ import annotations

import math
import os
import platform
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

Availability = Literal["available", "unavailable", "unsupported"]
Health = Literal["healthy", "degraded", "unknown", "offline"]
DiscoveryStatus = Literal["available", "partial", "unavailable"]

NPU_UNITS = {
    "npu.utilization": "%",
    "npu.memory.used": "MiB",
    "npu.memory.total": "MiB",
    "npu.temperature": "°C",
    "npu.power": "W",
    "npu.ai_core.utilization": "%",
    "npu.memory.bandwidth": "GB/s",
}


@dataclass(frozen=True)
class Metric:
    value: int | float | None
    availability: Availability


def measurement(value: int | float | None) -> Metric:
    return Metric(value, "unavailable" if value is None else "available")


_UNAVAILABLE = measurement(None)
_UNSUPPORTED = Metric(None, "unsupported")


@dataclass(frozen=True)
class DeviceReading:
    device_id: str
    model: str
    health: Health
    metrics: dict[str, Metric]
    logical_id: int
    npu_id: int
    chip_id: int

    @property
    def online(self) -> bool:
        return self.health != "offline"


@dataclass(frozen=True)
class Discovery:
    status: DiscoveryStatus
    devices: tuple[DeviceReading, ...] = ()
    reason: str | None = None


# Atlas A2 edge command reference, sections 4.2 and 4.8. Atlas 800I A2
# also shows HBM-Usage(MB) and omits Device from the plain table.
_BOARD_METRICS = {"Power(W)", "Temp(C)", "Hugepages-Usage(page)"}
_CHIP_METRICS = {"AICore(%)", "Memory-Usage(MB)", "HBM-Usage(MB)"}
_HEALTH: dict[str, Health] = {
    "ok": "healthy", "warning": "degraded", "alarm": "degraded",
    "critical": "degraded", "unknown": "offline",
}
_BORDER = re.compile(r"\+[+=\- ]*\+")
_BUS_ID = re.compile(r"[\da-fA-F]{4,8}:[\da-fA-F]{2}:[\da-fA-F]{2}\.[0-7]")
_ID = r"[0-9]{1,10}"
_MAPPING_ROW = re.compile(rf"({_ID})\s+({_ID})\s+({_ID}|-)\s+(.{{1,120}})")
_NUMBER = re.compile(r"[0-9]+(?:\.[0-9]+)?")
_MISSING = {"NA", "N/A", "-", "--"}


class LayoutError(ValueError):
    """A hardware command did not return a recognized table."""


def _header_fields(line: str) -> tuple[str, ...]:
    return tuple(" ".join(cell.split()) for cell in line.strip("|").split("|"))


def _values(cells: str, headers: list[str]) -> dict[str, str]:
    values = re.sub(r"\s*/\s*", "/", cells).split()
    if len(values) != len(headers):
        raise LayoutError("Metric columns do not match their contents")
    return dict(zip(headers, values))


def _numeric(value: str, maximum: float = math.inf) -> float | None:
    if not _NUMBER.fullmatch(value):
        return None
    number = float(value)
    return number if math.isfinite(number) and number <= maximum else None


def _memory(value: str) -> tuple[float, float] | None:
    used, sep, total = value.partition("/")
    if sep:
        used, total = _numeric(used), _numeric(total)
        if used is not None and total is not None and 0 < total and used <= total:
            return used, total
    return None


def _metrics(board: dict[str, str], chip: dict[str, str], health: Health) -> dict[str, Metric]:
    result = dict.fromkeys(NPU_UNITS, _UNSUPPORTED)
    for headers, column, name, maximum in (
        (board, "Power(W)", "npu.power", math.inf),
        (board, "Temp(C)", "npu.temperature", math.inf),
        (chip, "AICore(%)", "npu.ai_core.utilization", 100),
    ):
        if column in headers:
            result[name] = measurement(_numeric(headers[column], maximum))
    if "Memory-Usage(MB)" in chip or "HBM-Usage(MB)" in chip:
        # The driver labels these binary capacities MB (e.g. 65536 for a 64 GiB card).
        # Prefer populated HBM; on DDR devices the runtime memory is Memory-Usage.
        used, total = (_memory(chip.get("HBM-Usage(MB)", ""))
                       or _memory(chip.get("Memory-Usage(MB)", "")) or (None, None))
        result["npu.memory.used"] = measurement(used)
        result["npu.memory.total"] = measurement(total)
    # AICore(%) isn't whole-device utilization. No documented bandwidth-throughput
    # column is present in these tables; HBM capacity and bandwidth % aren't GB/s.
    if health == "offline":
        for name, metric in result.items():
            if metric.availability != "unsupported":
                result[name] = _UNAVAILABLE
    return result


def _info_rows(text: str) -> dict[tuple[int, int], tuple[str, Health, dict[str, Metric]]]:
    rows = iter(line.strip() for line in text.splitlines() if line.strip())
    for line in rows:
        if line.startswith("|") and _header_fields(line)[:2] == ("NPU Name", "Health"):
            board_header = _header_fields(line)
            break
    else:
        raise LayoutError("Device info header not found")
    chip_header = _header_fields(next(rows, ""))
    if len(board_header) != 3 or len(chip_header) != 3 or chip_header[:2] not in {
        ("Chip", "Bus-Id"), ("Chip Device", "Bus-Id"),
    }:
        raise LayoutError("Unexpected device info header")
    board_columns, chip_columns = board_header[2].split(), chip_header[2].split()
    if not (len(board_columns) == len(set(board_columns)) and set(board_columns) <= _BOARD_METRICS
            and len(chip_columns) == len(set(chip_columns)) and set(chip_columns) <= _CHIP_METRICS):
        raise LayoutError("Unexpected device metric columns")
    if not _BORDER.fullmatch(next(rows, "")):
        raise LayoutError("Expected device table separator")

    devices = {}
    board = None
    has_chip = False
    ended_at_border = True
    for line in rows:
        if _BORDER.fullmatch(line):
            ended_at_border = True
            continue
        fields = _header_fields(line)
        if fields[:2] == ("NPU Chip", "Process id") or (line.startswith("|") and fields[0].startswith("No running processes found in NPU ")):
            break
        if not line.startswith("|") or not line.endswith("|") or len(fields) != 3:
            raise LayoutError("Unexpected device info row")
        ended_at_border = False
        left, middle, right = fields
        chip_pattern = rf"({_ID})\s+(?:{_ID}|NA|N/A|-)" if chip_header[0] == "Chip Device" else rf"({_ID})"
        chip = re.fullmatch(chip_pattern, left)
        if chip and (middle in _MISSING or _BUS_ID.fullmatch(middle)):
            if board is None:
                raise LayoutError("Chip row without an NPU row")
            npu_id, model, health, board_metrics = board
            key = (npu_id, int(chip[1]))
            if key in devices:
                raise LayoutError("Duplicate NPU / chip ID")
            devices[key] = (model, health, _metrics(board_metrics, _values(right, chip_columns), health))
            has_chip = True
            continue
        npu = re.fullmatch(rf"({_ID})\s+(.{{1,120}})", left)
        if not npu or not middle or (board is not None and not has_chip):
            raise LayoutError("Unexpected NPU row")
        board = (int(npu[1]), npu[2], _HEALTH.get(middle.casefold(), "unknown"), _values(right, board_columns))
        has_chip = False
    if (board is not None and not has_chip) or not ended_at_border:
        raise LayoutError("Incomplete device info table")
    return devices


def _chip_mapping(text: str) -> dict[tuple[int, int], tuple[int, str]]:
    rows = iter(line.strip() for line in text.splitlines() if line.strip())
    if " ".join(next(rows, "").split()) != "NPU ID Chip ID Chip Logic ID Chip Name":
        raise LayoutError("Chip mapping header not found")
    mapping = {}
    seen_keys = set()
    seen_ids = set()
    for line in rows:
        row = _MAPPING_ROW.fullmatch(line)
        if row is None:
            raise LayoutError("Unexpected chip mapping row")
        npu, chip, logical, model = row.groups()
        key = (int(npu), int(chip))
        if key in seen_keys:
            raise LayoutError("Duplicate NPU / chip mapping")
        seen_keys.add(key)
        if logical == "-":
            continue  # Management MCU, not a runtime NPU.
        logical_id = int(logical)
        if logical_id in seen_ids:
            raise LayoutError("Duplicate logical chip ID")
        seen_ids.add(logical_id)
        mapping[key] = (logical_id, " ".join(model.split()))
    return mapping


def _run_info(executable: str, *args: str, timeout: float) -> str:
    return subprocess.run(
        [executable, "info", *args], stdin=subprocess.DEVNULL, capture_output=True, check=True,
        timeout=timeout, text=True, encoding="utf-8", env={**os.environ, "LC_ALL": "C"},
    ).stdout


class AscendDeviceAdapter:
    def sample(self) -> Discovery:
        executable = shutil.which("npu-smi")
        if executable is None:
            return Discovery("unavailable", reason="npu-smi-missing")
        try:
            rows = _info_rows(_run_info(executable, timeout=2))
            if not rows:
                return Discovery("available")
            # Device/NPU ID and chip-local ID are not torch runtime device indices.
            mapping = _chip_mapping(_run_info(executable, "-m", timeout=2))
        except LayoutError:
            return Discovery("unavailable", reason="unrecognized-layout")
        except subprocess.TimeoutExpired:
            return Discovery("unavailable", reason="npu-smi-timeout")
        except (OSError, subprocess.CalledProcessError, UnicodeError):
            return Discovery("unavailable", reason="npu-smi-failed")
        devices = []
        for npu_id, chip_id in rows.keys() & mapping.keys():
            logical_id, model = mapping[npu_id, chip_id]
            displayed_model, health, metrics = rows[npu_id, chip_id]
            devices.append(DeviceReading(f"ascend-{logical_id}", displayed_model if model.upper() in _MISSING else model,
                                         health, metrics, logical_id, npu_id, chip_id))
        devices.sort(key=lambda device: device.logical_id)
        if len(devices) != len(rows) or len(devices) != len(mapping):
            return Discovery("partial" if devices else "unavailable", tuple(devices), "incomplete-chip-mapping")
        return Discovery("available", tuple(devices))


class FakeDeviceAdapter:
    def __init__(self) -> None:
        self._tick = 0

    def sample(self) -> Discovery:
        tick = self._tick
        self._tick = (tick + 1) % 120
        values = (51 + tick % 12, 3072 + tick % 8 * 64, 32768, 42 + tick % 5,
                  70 + tick % 6, 47 + (tick * 3) % 24, 125 + tick % 10)
        return Discovery("available", (
            DeviceReading("fake-0", "Studio Fake Ascend", "healthy",
                          {name: measurement(value) for name, value in zip(NPU_UNITS, values)}, 0, 0, 0),
        ))


_VERSION = r"[0-9][A-Za-z0-9._+-]{0,255}"
_VERSION_LINE = re.compile(rf"\s*version\s*=\s*(?P<quote>[\"']?)(?P<value>{_VERSION})(?P=quote)\s*")
_INSTALL_INFO = "ascend_toolkit_install.info"


def _toolkit_paths():
    arch = platform.machine().lower()
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(arch, arch)
    for name in ("ASCEND_HOME_PATH", "ASCEND_TOOLKIT_HOME"):
        if configured := os.environ.get(name):
            root = Path(configured).expanduser()
            yield root / _INSTALL_INFO
            yield root / f"{arch}-linux" / _INSTALL_INFO
            yield root / "latest" / f"{arch}-linux" / _INSTALL_INFO
    for root in (Path("/usr/local/Ascend"), Path.home() / "Ascend"):
        yield root / "cann" / f"{arch}-linux" / _INSTALL_INFO
        yield root / "ascend-toolkit" / "latest" / f"{arch}-linux" / _INSTALL_INFO


def discover_cann_metadata() -> tuple[str | None, str | None]:
    """Return the CANN Toolkit version and its source, not a driver or tool version."""
    configured = os.environ.get("STUDIO_CANN_VERSION", "").strip()
    if re.fullmatch(_VERSION, configured):
        return configured, "env:STUDIO_CANN_VERSION"
    for path in _toolkit_paths():
        try:
            with path.open(encoding="utf-8") as source:
                versions = [match["value"] for line in source if (match := _VERSION_LINE.fullmatch(line))]
        except (OSError, UnicodeError):
            continue
        if len(versions) == 1:
            return versions[0], str(path)
    return None, None


def discover_cann_version() -> str | None:
    return discover_cann_metadata()[0]
