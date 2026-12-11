#!/usr/bin/env bash
# Builds the server as a normal user -> bin/ping-of-doom, with the compiler and
# LLVM install.sh put in place. Everything the program imports is Nish's
# standard library.
set -euo pipefail
cd "$(dirname "$0")"
NISH="${NISH:-/opt/nish/bin/nish}"
[ -x "$NISH" ] || NISH=nish   # local development: nish on PATH
command -v clang-18 >/dev/null && export CC="${CC:-clang-18}"
mkdir -p bin build
# --allow-panics: a site the compiler cannot prove panic-free (an index, an
# overflow) keeps its run-time check instead of being refused.
"$NISH" --allow-panics src/main.ts -o build/ --link bin/ping-of-doom
