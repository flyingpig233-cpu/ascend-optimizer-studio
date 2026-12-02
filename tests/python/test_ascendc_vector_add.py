import os
import sys
from types import SimpleNamespace

import pytest

from agent.ascendc_vector_add import AscendCToolchain, recipes, render_source
from agent.evolution import CandidateError
from agent.worker import WorkerError


def test_missing_bisheng_prevents_native_planning(tmp_path, monkeypatch):
    monkeypatch.setenv("PATH", str(tmp_path))
    worker = SimpleNamespace(config={"benchmark": {"dtype": "float32"}})
    with pytest.raises(WorkerError, match="bisheng on the Worker PATH"):
        AscendCToolchain(worker, "Ascend910B4", "9.0.0")


@pytest.mark.parametrize(("device", "version", "dtype", "reason"), [
    ("Ascend310P", "9.0.0", "float16", "dav-2201"),
    ("Ascend910B4", "8.5.0", "float32", "requires CANN 9.0"),
    ("Ascend910_9362", "9.0.0", "bfloat16", "supports float16 and float32"),
])
def test_rejects_unsupported_native_targets(device, version, dtype, reason):
    worker = SimpleNamespace(config={"benchmark": {"dtype": dtype}})
    with pytest.raises(WorkerError, match=reason):
        AscendCToolchain(worker, device, version)


@pytest.mark.parametrize(("compiler_body", "reason"), [
    ("sys.exit('compiler found an invalid kernel')", "compiler found an invalid kernel"),
    ("pass", "did not produce the AscendC shared library"),
    ("Path(sys.argv[-1]).write_bytes(b'not an ELF image')", "Could not load the compiled AscendC launcher"),
])
def test_build_refuses_bad_compiler_outputs_without_leaking_credentials(tmp_path, monkeypatch, compiler_body, reason):
    compiler = tmp_path / "bisheng"
    compiler.write_text(f"#!{sys.executable}\nimport os, sys\nfrom pathlib import Path\n"
                        "assert 'STUDIO_TELEMETRY_TOKEN' not in os.environ\n"
                        "assert 'STUDIO_OPENCODE_GO_API_KEY' not in os.environ\n"
                        + compiler_body + "\n", encoding="utf-8")
    compiler.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ.get("PATH", ""))
    monkeypatch.setenv("STUDIO_TELEMETRY_TOKEN", "test-worker-only-key")
    monkeypatch.setenv("STUDIO_OPENCODE_GO_API_KEY", "test-operator-only-key")
    workspace = tmp_path / "trial"
    workspace.mkdir()
    worker = SimpleNamespace(config={"benchmark": {"dtype": "float32"}}, checkpoint=lambda _pace: None)
    toolchain = AscendCToolchain(worker, "Ascend910B4", "9.0.0")
    source = render_source(recipes()["ascendc-t1024-b8"], "float32")
    with pytest.raises(CandidateError, match=reason):
        toolchain.build(workspace, source)
    assert (workspace / "candidate.asc").read_text(encoding="utf-8") == source
    assert "test-worker-only-key" not in (workspace / "build.log").read_text(encoding="utf-8")
