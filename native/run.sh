#!/usr/bin/env bash
set -eu
cd -- "$(dirname -- "$0")"
export PATH="$PWD/bin:/usr/bin:/bin"
export PYTHONPATH="$PWD/vendor"
export PYTHONDONTWRITEBYTECODE=1
export PYTHONNOUSERSITE=1
# Keep native media threads from retaining a separate large arena each.
export MALLOC_ARENA_MAX=2
export MALLOC_TRIM_THRESHOLD_=131072
exec /usr/bin/python3 -u vps.py "$@"
