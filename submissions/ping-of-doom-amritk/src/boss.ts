// The world boss: one per hotspot period, standing on the hotspot. Every
// worker runs this same state machine on the same inputs (the tick, the
// hotspot, and the damage every worker has published, summed after the
// barrier), so they agree on the boss's HP, kill and escape without a leader.
//
// HP is sized from the crowd: every second from period tick 100 to 900 the
// max HP is retargeted so that the damage rate of the last 5 s kills him near
// period tick 1,000, within ±25% of the old max per step so the bar never
// jumps. Damage already dealt always stays below the max until he dies.
import { GOLDEN, HOT_EVERY, mix64 } from "./core"
import { bossKind } from "./bosses"

/** Boss entity ids: 0xFFFF0000 | (period & 0xFFFF). Player sessions never reach a 0xFFFF generation. */
export const BOSS_ID_BASE: u32 = 0xffff0000
/** A USE deals damage only within this distance of the boss. */
export const BOSS_REACH: f32 = 300
const HP_MIN: i64 = 300
const SAMPLE: i32 = 20
const WINDOW: i32 = 5
const SIZE_FROM: i32 = 100
const SIZE_UNTIL: i32 = 900
const KILL_AT: i32 = 1000
export const RUMBLE_AT: i32 = 1000
export const ENRAGE_AT: i32 = 1140

/** Damage per USE outcome (common .. mythic), separate from the core reward. */
const DAMAGE: readonly i32[] = [1, 2, 5, 12, 40, 150]
export const useDamage = (outcome: i32): i32 => DAMAGE[outcome]

// what changed on a tick
export const EV_SPAWN: i32 = 1
export const EV_KILL: i32 = 2
export const EV_ESCAPE: i32 = 4
export const EV_RUMBLE: i32 = 8

// the flags byte of the boss's STATE record
//   bits 0-1 phase (0 above 2/3 HP, 1 above 1/3, 2 below, 3 dead)
//   bit 2 enraged, bits 3-4 HP quarter (0..3)
export class Boss {
  seed: u64
  period: i32 = -1
  kind: i32 = 0
  id: u32 = 0
  x: f32 = 0
  y: f32 = 0
  /** Everyone's damage, all time, when this period began. */
  base: i64 = 0
  /** Damage this period. */
  dmg: i64 = 0
  maxHp: i64 = 0
  /** The period tick he died on, or -1. */
  killedAt: i32 = -1
  hist: i64[]
  /** Per-period ±10% on the HP target, from the seed. */
  noise: f64 = 1
  flags: u8 = 0

  constructor(seed: u64) {
    this.seed = seed
    this.maxHp = HP_MIN
    this.hist = new Array<i64>(toI32(HOT_EVERY / SAMPLE) + 1)
  }

  alive(): boolean {
    return this.period >= 0 && this.killedAt < 0
  }

  /** HP left, in thousandths of the max. */
  hpPermille(): i32 {
    if (!this.alive()) {
      return 0
    }
    const left: i64 = this.maxHp - this.dmg
    return toI32(left * toI64(1000) / this.maxHp)
  }

  /** Advance to tick `tick`, with `total` damage dealt by everyone ever, and the hotspot at (hx, hy). */
  update(tick: i32, total: i64, hx: f64, hy: f64): i32 {
    let ev: i32 = 0
    const k: i32 = toI32(tick / HOT_EVERY)
    const pt: i32 = tick % HOT_EVERY
    if (k !== this.period) {
      this.period = k
      this.kind = bossKind(this.seed, k)
      this.id = BOSS_ID_BASE | toU32(k & 0xffff)
      this.x = toF32(hx)
      this.y = toF32(hy)
      this.base = total
      this.dmg = 0
      this.maxHp = HP_MIN
      this.killedAt = -1
      // a period's draw, in [0.9, 1.1)
      const r: i32 = toI32(mix64(this.seed ^ (toU64(k + 7) * GOLDEN)) % toU64(1000))
      this.noise = toF64(0.9) + toF64(r) / toF64(5000)
      for (let i: i32 = 0; i < toI32(this.hist.length); i++) {
        this.hist[i] = 0
      }
      ev = ev | EV_SPAWN
    }
    if (this.killedAt < 0) {
      this.dmg = total - this.base
      if (pt % SAMPLE === 0) {
        const s: i32 = toI32(pt / SAMPLE)
        this.hist[s] = this.dmg
        if (pt >= SIZE_FROM && pt <= SIZE_UNTIL) {
          this.resize(pt, s)
        }
      }
      if (this.dmg >= this.maxHp) {
        this.killedAt = pt
        ev = ev | EV_KILL
      } else if (pt === HOT_EVERY - 1) {
        ev = ev | EV_ESCAPE
      }
    }
    if (pt === RUMBLE_AT) {
      ev = ev | EV_RUMBLE
    }
    this.flags = this.computeFlags(pt)
    return ev
  }

  resize(pt: i32, s: i32): void {
    const rate: f64 = toF64(this.dmg - this.hist[s - WINDOW]) / toF64(WINDOW * SAMPLE)
    let target: f64 = (toF64(this.dmg) + rate * toF64(KILL_AT - pt)) * this.noise
    const lo: f64 = toF64(this.maxHp) * toF64(0.75)
    const hi: f64 = toF64(this.maxHp) * toF64(1.25)
    if (target < lo) {
      target = lo
    }
    if (target > hi) {
      target = hi
    }
    let m: i64 = toI64(target)
    if (m < HP_MIN) {
      m = HP_MIN
    }
    if (m <= this.dmg) {
      m = this.dmg + toI64(1)
    }
    this.maxHp = m
  }

  computeFlags(pt: i32): u8 {
    if (!this.alive()) {
      return toU8(3)
    }
    const pm: i32 = this.hpPermille()
    let phase: i32 = 2
    if (pm > 666) {
      phase = 0
    } else if (pm > 333) {
      phase = 1
    }
    let quarter: i32 = toI32(pm * 4 / 1000)
    if (quarter > 3) {
      quarter = 3
    }
    const enraged: i32 = pt >= ENRAGE_AT ? 4 : 0
    return toU8(phase | enraged | (quarter << 3))
  }
}
