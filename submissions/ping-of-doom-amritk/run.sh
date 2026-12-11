#!/usr/bin/env bash
# Runs in the foreground as a normal user. Receives HOTSPOT_SEED and PORT
# (default 7000); serves UDP on PORT..PORT+15. The supervisor forks one worker
# per CPU (at most 16); WORKERS and CAP override the defaults.
set -euo pipefail
cd "$(dirname "$0")"
export PORT="${PORT:-7000}"
export HOTSPOT_SEED="${HOTSPOT_SEED:-1}"
exec ./bin/ping-of-doom
