#!/usr/bin/env bash
# Diffs src/core.ts against the referee's code (crates/common) for the same
# seeds and inputs: hotspot path, splitmix64, f32 movement, USE table.
# Development only; needs cargo and the repo's crates.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
NISH="${NISH:-/opt/nish/bin/nish}"
[ -x "$NISH" ] || NISH=nish
export PATH="/opt/node/bin:$PATH" CC="${CC:-clang-18}"
mkdir -p "$HERE/build/core-check" "$HERE/bin"
"$NISH" "$HERE/src/core-check.ts" --allow-panics -o "$HERE/build/core-check/" --link "$HERE/bin/core-check" >/dev/null 2>&1 \
  || "$NISH" "$HERE/src/core-check.ts" --allow-panics -o "$HERE/build/core-check/" --link "$HERE/bin/core-check"
CARGO_TARGET_DIR="$HERE/build/core-check-rs" cargo run -q --release --manifest-path "$HERE/dev/core-check-rs/Cargo.toml" > "$HERE/build/core-check/rust.txt"
"$HERE/bin/core-check" > "$HERE/build/core-check/nish.txt"
if diff "$HERE/build/core-check/rust.txt" "$HERE/build/core-check/nish.txt"; then
  echo "core-check: identical ($(wc -l < "$HERE/build/core-check/rust.txt") lines)"
else
  echo "core-check: DIFFERS from the referee" >&2
  exit 1
fi
