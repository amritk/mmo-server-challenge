#!/usr/bin/env bash
# udpSendBatch with GSO from 1, 2, 4 and 8 processes, each pinned to its own
# CPU (CPU_BASE + i), to see how the send path scales across cores.
# env: SEGS (10) BATCH (256) SECS (5) CPU_BASE (0) PROCS ("1 2 4 8")
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
NISH="${NISH:-/opt/nish/bin/nish}"
[ -x "$NISH" ] || NISH=nish
export PATH="/opt/node/bin:$PATH"
command -v clang-18 >/dev/null && export CC="${CC:-clang-18}"
mkdir -p "$HERE/../build/gso" "$HERE/../bin"
"$NISH" "$HERE/gso-bench.ts" --allow-panics -o "$HERE/../build/gso/" --link "$HERE/../bin/gso-bench" >/dev/null
CPU_BASE="${CPU_BASE:-0}"
for p in ${PROCS:-1 2 4 8}; do
  pids=(); outs=()
  for i in $(seq 0 $((p - 1))); do
    o="$(mktemp)"; outs+=("$o")
    SINK=$((9000 + i)) taskset -c $((CPU_BASE + i)) "$HERE/../bin/gso-bench" > "$o" &
    pids+=($!)
  done
  wait "${pids[@]}"
  total=$(cat "${outs[@]}" | awk '{s+=$2} END {print s}')
  echo "procs $p: $(cat "${outs[@]}" | awk '{s+=$2; g+=$4} END {printf "%d dgrams/s, %.1f Gbit/s total", s, g}') ($(( total / p )) per process)"
  rm -f "${outs[@]}"
done
