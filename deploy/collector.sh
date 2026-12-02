#!/bin/sh
set -eu
umask 077
cd "$(dirname -- "$0")/.."
export PYTHONPATH="$PWD/python${PYTHONPATH:+:$PYTHONPATH}"
export PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
exec "${STUDIO_PYTHON:-.venv/bin/python}" -m ascend_adapter.collector "$@"
