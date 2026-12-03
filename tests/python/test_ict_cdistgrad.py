import subprocess
from importlib import import_module
from pathlib import Path

import pytest

from agent.evolution import CandidateError
from agent.worker import WorkerError


@pytest.fixture
def integration_path(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "integrations/ict"))


@pytest.fixture
def plugin(integration_path):
    return import_module("studio_ict_worker")


@pytest.fixture
def packager(integration_path):
    return import_module("package_cdistgrad")


@pytest.mark.parametrize(("changes", "message"), [
    ({"shapes": [[3, 17, 7]]}, "requires \\[B,P,R,M\\]"),
    ({"shapes": [[1, 1, 1, 4097]]}, "M <= 4096"),
    ({"shapes": [[2, 32, 1024, 128]]}, r"B\*P\*R\*M <= 4194304"),
    ({"dtype": "bfloat16"}, "supports float16 and float32"),
])
def test_invalid_workloads_fail_before_building(plugin, changes, message):
    config = {"device_id": "ascend-7", "agent_model": "built-in",
              "benchmark": {"dtype": "float32", "shapes": [[1, 3, 17, 7]], **changes}}
    with pytest.raises(WorkerError, match=message):
        plugin._workloads(config)


@pytest.mark.parametrize("content", [
    None,
    "CANN exited without a result\n",
    '{"passed":false}\n{"passed":true}\n',
    '{"passed":true,\n',
])
def test_missing_or_malformed_native_report_cannot_pass(plugin, tmp_path, content):
    report = tmp_path / "check.json"
    if content is not None:
        report.write_text(content, encoding="utf-8")
    with pytest.raises(CandidateError):
        plugin._result(report)


def test_vendor_warning_does_not_corrupt_native_evidence(plugin, tmp_path):
    (tmp_path / "check.log").write_text("[LOG_WARNING] can not create directory", encoding="utf-8")
    report = tmp_path / "check.json"
    report.write_text('{"passed":true,"max_abs_error":0.000001,"max_rel_error":0.000002}', encoding="utf-8")
    assert plugin._check_report(plugin._result(report)) == (True, 1e-6, 2e-6)


@pytest.mark.parametrize("fields", [
    {"passed": "true"},
    {"max_abs_error": float("inf")},
    {"max_rel_error": float("nan")},
    {"max_rel_error": -1},
])
def test_unusable_precision_reports_cannot_pass_the_gate(plugin, fields):
    result = {"passed": True, "max_abs_error": 0, "max_rel_error": 0, **fields}
    with pytest.raises(CandidateError):
        plugin._check_report(result)


def _patch(path, header, before, after, *, git_header=False):
    a, b = f"a/{header}", f"b/{header}"
    prefix = f"diff --git {a} {b}\n" if git_header else ""
    path.write_text(f"{prefix}--- {a}\n+++ {b}\n@@ -1 +1 @@\n-{before}+{after}", encoding="utf-8")
    return path


def test_recipe_patches_apply_in_a_nested_git_worktree(packager, tmp_path):
    checkout = tmp_path / "checkout"
    subprocess.run(["git", "init", "--quiet", str(checkout)], check=True)
    recipe = checkout / "staging/bundle/recipes/float32/bounded-div"
    header = packager.OP_HEADERS / packager.KERNEL_HEADER
    kernel = recipe / header
    kernel.parent.mkdir(parents=True)
    baseline, dma, bounded = "// row DMA\n", "// chunk DMA\n", "// chunk DMA with bounded divide\n"
    kernel.write_text(baseline, encoding="utf-8")
    patches = (_patch(tmp_path / "dma.patch", header, baseline, dma, git_header=True),
               _patch(tmp_path / "bounded.patch", header, dma, bounded))
    packager._apply_kernel_patches(recipe, patches, baseline.encode())
    assert kernel.read_bytes() == bounded.encode()


def test_recipe_cannot_claim_a_patch_that_does_not_change_the_kernel(packager, tmp_path):
    recipe = tmp_path / "recipe"
    directory = recipe / packager.OP_HEADERS
    directory.mkdir(parents=True)
    source = b"// unchanged kernel\n"
    (directory / packager.KERNEL_HEADER).write_bytes(source)
    tiling = packager.OP_HEADERS / "cdist_grad_tiling_data.h"
    (recipe / tiling).write_text("// old tiling\n", encoding="utf-8")
    patch = _patch(tmp_path / "tiling-only.patch", tiling, "// old tiling\n", "// new tiling\n")
    with pytest.raises(RuntimeError, match="tiling-only.patch did not change cdist_grad_p2.h"):
        packager._apply_kernel_patches(recipe, (patch,), source)
