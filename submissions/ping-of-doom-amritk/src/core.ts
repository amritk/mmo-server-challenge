// The core contract's fixed numbers and the deterministic pieces every worker
// computes the same way: the hotspot path (splitmix64, docs/CORE.md), the USE
// odds (data/core.json) and the movement rule (f32, as the bots compute it).

export const TICK_NS: i64 = 50000000
export const HOT_EVERY: i32 = 1200
export const HOT_RADIUS: f64 = 200
const TAU: f64 = 6.283185307179586
const INV53: f64 = 1.1102230246251565e-16
export const USE_COOLDOWN: i32 = 20

/** splitmix64's constants (docs/CORE.md). */
export const GOLDEN: u64 = 0x9e3779b97f4a7c15
const MIX1: u64 = 0xbf58476d1ce4e5b9
const MIX2: u64 = 0x94d049bb133111eb

/** splitmix64's output function. */
export const mix64 = (s: u64): u64 => {
  let z: u64 = s
  z = (z ^ (z >> 30)) * MIX1
  z = (z ^ (z >> 27)) * MIX2
  return z ^ (z >> 31)
}

/** splitmix64, the generator the hotspot path is defined with. */
export class SplitMix {
  state: u64
  constructor(seed: u64) {
    this.state = seed
  }
  next(): u64 {
    this.state = this.state + GOLDEN
    return mix64(this.state)
  }
  /** Uniform in [0, 1): the top 53 bits. */
  f64(): f64 {
    return toF64(this.next() >> 11) * INV53
  }
}

/** `(c - 500) mod 18000` folded back into [500, 9500]. */
const reflect = (c: f64): f64 => {
  const span: f64 = 9000
  const lo: f64 = 500
  const two: f64 = 18000
  let t: f64 = (c - lo) % two
  if (t < toF64(0)) {
    t = t + two
  }
  if (t > span) {
    t = two - t
  }
  return lo + t
}

/**
 * The hotspot path on the open map, where every first draw stands: period 0
 * draws u then v, each later period jumps exactly 3,000 units at a drawn angle
 * and reflects off [500, 9500].
 */
export class HotspotPath {
  rng: SplitMix
  k: i32 = 0
  x: f64 = 0
  y: f64 = 0
  nextX: f64 = 0
  nextY: f64 = 0
  constructor(seed: u64) {
    this.rng = new SplitMix(seed)
    const u: f64 = this.rng.f64()
    const v: f64 = this.rng.f64()
    this.x = toF64(500) + toF64(9000) * u
    this.y = toF64(500) + toF64(9000) * v
  }
  advance(): void {
    const a: f64 = TAU * this.rng.f64()
    this.x = reflect(this.x + Math.cos(a) * toF64(3000))
    this.y = reflect(this.y + Math.sin(a) * toF64(3000))
    this.k = this.k + 1
  }
  /** Where the next `advance()` will land, into nextX/nextY, without moving. */
  peek(): void {
    const r = new SplitMix(this.rng.state)
    const a: f64 = TAU * r.f64()
    this.nextX = reflect(this.x + Math.cos(a) * toF64(3000))
    this.nextY = reflect(this.y + Math.sin(a) * toF64(3000))
  }
  seek(k: i32): void {
    while (this.k < k) {
      this.advance()
    }
  }
}

/** Cumulative USE weights out of 1000 (data/core.json) and each outcome's reward. */
const USE_CUM: readonly i32[] = [600, 850, 950, 990, 999, 1000]
const USE_REWARD: readonly i32[] = [1, 5, 25, 100, 1000, 10000]

/** The outcome index for a uniform draw `r` in [0, 1000). */
export const useOutcome = (r: i32): i32 => {
  for (let i: i32 = 0; i < 5; i++) {
    if (r < USE_CUM[i]) {
      return i
    }
  }
  return 5
}

export const useReward = (outcome: i32): u64 => toU64(USE_REWARD[outcome])

/** One movement step on the open map, clamped to the world, in f32. */
export const stepAxis = (p: f32, d: f32): f32 => {
  const world: f32 = 10000
  const step: f32 = 5
  const q: f32 = p + d * step
  if (q < 0) {
    return 0
  }
  if (q > world) {
    return world
  }
  return q
}

/**
 * The length a MOVE direction is divided by, or 0 when it means stop: as
 * `unit_dir` in crates/common/src/core.rs, `sqrt(dx² + dy²)` in f32, used only
 * when it is above 1e-6 and finite.
 */
export const moveLength = (dx: f32, dy: f32): f32 => {
  const ln: f32 = toF32(Math.sqrt(toF64(dx * dx + dy * dy)))
  // NaN and infinity both fail `ln - ln === 0`
  if (ln > toF32(1e-6) && ln - ln === toF32(0)) {
    return ln
  }
  return 0
}
