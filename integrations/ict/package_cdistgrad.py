"""Package the ICT bench and pinned kernel recipes for the Studio read-only mount."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
from collections.abc import Iterable
from pathlib import Path
from tempfile import TemporaryDirectory

REGISTRY = json.loads(Path(__file__).with_name("cdistgrad-recipes.json").read_text(encoding="utf-8"))
REVISION = REGISTRY["revision"]
RECIPES = REGISTRY["variants"]
OP_HEADERS = Path("experimental/math/cdist_grad/op_kernel/common")
KERNEL_HEADER = "cdist_grad_p2.h"
HEADERS = (KERNEL_HEADER, "cdist_grad_tiling_data.h", "cdist_grad_tiling_key.h")


def _apply_kernel_patches(root: Path, patches: Iterable[Path], source: bytes) -> None:
    # Git apply --no-index still discovers an enclosing worktree and can skip paths.
    env = dict(os.environ, GIT_CEILING_DIRECTORIES=str(root.parent.resolve()))
    kernel = root / OP_HEADERS / KERNEL_HEADER
    for patch in patches:
        subprocess.run(["git", "apply", "--no-index", str(patch)], cwd=root, env=env, check=True)
        updated = kernel.read_bytes()
        if updated == source:
            raise RuntimeError(f"Patch {patch.name} did not change {KERNEL_HEADER}")
        source = updated


def package(ict: Path, ops_math: Path, output: Path) -> None:
    task = ict.resolve() / "tasks/cdistgrad"
    output = output.absolute()
    if output.exists():
        raise FileExistsError(f"Choose a new integration directory: {output}")

    def pinned(path: Path | str) -> bytes:
        return subprocess.check_output(["git", "-C", str(ops_math), "show", f"{REVISION}:{path}"])

    original = {name: pinned(OP_HEADERS / name) for name in HEADERS}
    with TemporaryDirectory(dir=output.parent) as temp:
        bundle = Path(temp) / "bundle"
        (bundle / "bench").mkdir(parents=True)
        for name in ("CMakeLists.txt", "bench_common.h", "bench_modes.h.in", "kernels.cpp", "managed_main.cpp"):
            shutil.copyfile(task / "bench" / name, bundle / "bench" / name)
        shutil.copyfile(Path(__file__).with_name("studio_ict_worker.py"), bundle / "studio_ict_worker.py")
        (bundle / "LICENSE.ops-math").write_bytes(pinned("LICENSE"))
        variants: dict[str, list[dict]] = {}
        for dtype, recipes in RECIPES.items():
            picked: list[dict] = []
            variants[dtype] = picked
            for recipe in recipes:
                root = bundle / "recipes" / dtype / recipe["name"]
                directory = root / OP_HEADERS
                directory.mkdir(parents=True)
                for header, content in original.items():
                    (directory / header).write_bytes(content)
                patches = recipe["patches"]
                if patches:
                    _apply_kernel_patches(root, (task / "patches" / patch for patch in patches), original[KERNEL_HEADER])
                picked.append({**recipe, "headers": str(directory.relative_to(bundle))})
        manifest = {"revision": REVISION, "variants": variants}
        (bundle / "cdistgrad.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        bundle.rename(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ict", type=Path, help="ICT repository or staged task source")
    parser.add_argument("ops_math", type=Path, help="ops-math checkout containing the pinned commit")
    parser.add_argument("output", type=Path, help="New directory for the integration mount")
    args = parser.parse_args()
    package(args.ict, args.ops_math, args.output)
