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
# --cpu x86-64-v3: enables AVX2 256-bit SIMD, FMA, and BMI1/BMI2 (tzcnt/blsr).
"$NISH" --allow-panics --cpu x86-64-v3 src/main.ts -o build/ --link bin/ping-of-doom

# The browser client: client/main.ts, a nish/gfx game, for wasm32 ->
# web/wasm/game.wasm and its loader game.mjs, plus nish/page/gfx and its
# sibling in web/nish/, as the package ships them. clang links it with wasm-ld
# (lld); client/multi3.c stands in for compiler-rt, which the wasm-host profile
# does not link.
PKG="$(dirname "$(dirname "$(readlink -f "$(command -v "$NISH")")")")"
rm -rf build/wasm web/wasm web/nish
mkdir -p build/wasm web/wasm web/nish
"$NISH" --allow-panics client/main.ts --target wasm32 --emit-dts web/wasm/game.d.ts -o build/wasm/
"$PKG/scripts/build.sh" build/wasm/*.ll "$PKG/runtime/runtime-wasm.c" client/multi3.c \
  -o web/wasm/game.wasm --profile wasm-host --memory 64
rm -f web/wasm/game.d.ts web/wasm/game.wasm.sites.json
for f in page-gfx.mjs page.mjs page-socket.mjs; do cp "$PKG/runtime/$f" web/nish/; done
