#!/bin/sh
set -eu
mkdir -p "${CGV_RUNTIME_DIR:-/app/runtime/cgv}"
# A kernel-owned lock is released even after SIGKILL or container restart.
exec flock --no-fork --nonblock "${CGV_RUNTIME_DIR:-/app/runtime/cgv}/service.lock" env CGV_EXTERNAL_LOCK=1 "$@"
