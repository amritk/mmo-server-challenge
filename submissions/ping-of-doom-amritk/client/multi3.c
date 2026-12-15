// compiler-rt's __multi3 (the low 128 bits of a 128-bit product), which clang
// emits on wasm32 for the overflow checks on i32 multiplies. The wasm-host
// link profile takes no compiler-rt, and CI's clang-18 ships none for wasm32,
// so the client links this instead.
typedef unsigned long long u64;
typedef __int128 ti;
typedef unsigned __int128 tu;

static tu mul64x64(u64 a, u64 b) {
  u64 a0 = a & 0xffffffffu, a1 = a >> 32, b0 = b & 0xffffffffu, b1 = b >> 32;
  u64 p00 = a0 * b0, p01 = a0 * b1, p10 = a1 * b0, p11 = a1 * b1;
  u64 mid = (p00 >> 32) + (p01 & 0xffffffffu) + (p10 & 0xffffffffu);
  u64 lo = (p00 & 0xffffffffu) | (mid << 32);
  u64 hi = p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32);
  return ((tu)hi << 64) | lo;
}

ti __multi3(ti a, ti b) {
  tu ua = (tu)a, ub = (tu)b;
  u64 alo = (u64)ua, ahi = (u64)(ua >> 64), blo = (u64)ub, bhi = (u64)(ub >> 64);
  tu r = mul64x64(alo, blo);
  r += (tu)(ahi * blo + alo * bhi) << 64;
  return (ti)r;
}
