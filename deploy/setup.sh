#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."

if command -v pnpm >/dev/null 2>&1; then
  pnpm_cmd=(pnpm)
else
  pnpm_cmd=(corepack pnpm)
fi
for executable in node uv bwrap flock; do
  command -v "$executable" >/dev/null || { printf 'Missing prerequisite: %s\n' "$executable" >&2; exit 1; }
done
node --disable-warning=ExperimentalWarning --input-type=module -e 'import "node:sqlite"; const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || major === 22 && minor < 13) throw new Error("Node.js 22.13+ required");'
bwrap --unshare-user --ro-bind / / -- /bin/true
"${pnpm_cmd[@]}" install --frozen-lockfile
uv sync --locked --python "${STUDIO_BOOTSTRAP_PYTHON:-/usr/bin/python3}" --no-python-downloads
"${pnpm_cmd[@]}" build
