// The world boss: one per hotspot period, standing on the hotspot. Every
// worker runs this same state machine on the same inputs (the tick, the
// hotspot, and the damage every worker has published, summed after the
// barrier), so they agree on the boss's HP, kill and escape without a leader.
//
// While he lives he drops telegraphed rings around himself: each warns for
// RING_WARN ticks, then hurts every player inside. Their schedule depends only
// on the seed, the period and his HP, so every worker draws the same rings.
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
/** A ring was drawn this tick: it is in slot `ringNew`. */
export const EV_RING: i32 = 16
/** A ring resolves this tick: the slots whose `ringAt` is this tick. */
export const EV_RESOLVE: i32 = 32
/** An expanding Stadium Wave shockwave ring launches this tick (jump over it!). */
export const EV_WAVE: i32 = 64

export const WAVE_EVERY: i32 = 160 // every 8 seconds
export const WAVE_SPEED: f32 = 6.5 // units per tick (130 u/s)
export const WAVE_MAX_R: f32 = 260
export const WAVE_THICK: f32 = 14
export const WAVE_HURT: i32 = 18
export const BUFF_TICKS: i32 = 6000 // 5 minutes at 20 Hz
export const BUFF_MAX: i32 = 5

export const RING_MAX: i32 = 8
/** Ticks from a ring's warning to its hit: 2 s, room to walk 200 units. */
export const RING_WARN: i32 = 40
const RING_FROM: i32 = 100
/** Ring centres fall within this distance of the boss. */
const RING_SPREAD: f64 = 260
const RING_SALT: u64 = 0x91e10da5c79e7b1d
/** Every STOMP_EVERY-th ring is centred on the boss himself. */
const STOMP_EVERY: i32 = 4
const STOMP_R: f32 = 190

// the flags byte of the boss's STATE record
//   bits 0-1 phase (0 above 2/3 HP, 1 above 1/3, 2 below, 3 dead)
//   bit 2 enraged, bits 3-4 HP quarter (0..3)
export class Boss {
  seed: u64
  /** Everyone's damage, all time, when this period began. */
  base: i64 = 0
  /** Damage this period. */
  dmg: i64 = 0
  maxHp: i64 = 0
  hist: i64[]
  /** Per-period ±10% on the HP target, from the seed. */
  noise: f64 = 1
  /** Per ring slot: its number this period, centre, radius, and the tick it hits (0 when empty). */
  ringNo: i32[]
  ringX: f32[]
  ringY: f32[]
  ringR: f32[]
  ringAt: i32[]
  period: i32 = -1
  kind: i32 = 0
  id: u32 = 0
  x: f32 = 0
  y: f32 = 0
  /** The period tick he died on, or -1. */
  killedAt: i32 = -1
  /** Rings drawn this period, and the period tick of the last. */
  ringSeq: i32 = 0
  ringLast: i32 = 0
  /** The slot of the ring drawn this tick, or -1. */
  ringNew: i32 = -1
  /** Expanding Stadium Wave shockwave ring state (zero extra entities). */
  waveSeq: i32 = 0
  waveStart: i32 = 0
  waveX: f32 = 0
  waveY: f32 = 0
  flags: u8 = 0

  constructor(seed: u64) {
    this.seed = seed
    this.maxHp = HP_MIN
    this.hist = new Array<i64>(toI32(HOT_EVERY / SAMPLE) + 1)
    this.ringNo = new Array<i32>(RING_MAX)
    this.ringX = new Array<f32>(RING_MAX)
    this.ringY = new Array<f32>(RING_MAX)
    this.ringR = new Array<f32>(RING_MAX)
    this.ringAt = new Array<i32>(RING_MAX)
  }

  /** 0 above 2/3 HP, 1 above 1/3, 2 below. */
  phase(): i32 {
    const pm: i32 = this.hpPermille()
    if (pm > 666) {
      return 0
    }
    if (pm > 333) {
      return 1
    }
    return 2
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
      this.ringSeq = 0
      this.ringLast = 0
      this.clearRings()
      ev = ev | EV_SPAWN
    }
    this.ringNew = -1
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
        this.clearRings()
        ev = ev | EV_KILL
      } else {
        ev = ev | this.rings(tick, pt)
        if (pt >= WAVE_EVERY && pt % WAVE_EVERY === 0 && pt + 50 < HOT_EVERY) {
          this.waveSeq = this.waveSeq + 1
          this.waveStart = tick
          this.waveX = this.x
          this.waveY = this.y
          ev = ev | EV_WAVE
        }
        if (pt === HOT_EVERY - 1) {
          this.clearRings()
          this.waveStart = 0
          ev = ev | EV_ESCAPE
        }
      }
    }
    if (pt === RUMBLE_AT) {
      ev = ev | EV_RUMBLE
    }
    this.flags = this.computeFlags(pt)
    return ev
  }

  clearRings(): void {
    for (let i: i32 = 0; i < RING_MAX; i++) {
      this.ringAt[i] = 0
    }
  }

  /** Resolve the rings due now and maybe draw one: EV_RESOLVE and EV_RING. */
  rings(tick: i32, pt: i32): i32 {
    let ev: i32 = 0
    let free: i32 = -1
    for (let i: i32 = 0; i < RING_MAX; i++) {
      if (this.ringAt[i] === tick) {
        ev = ev | EV_RESOLVE
      } else if (this.ringAt[i] < tick && free < 0) {
        free = i
      }
    }
    const enraged: boolean = pt >= ENRAGE_AT
    let every: i32 = 60
    const ph: i32 = this.phase()
    if (enraged) {
      every = 20
    } else if (ph === 2) {
      every = 28
    } else if (ph === 1) {
      every = 40
    }
    if (free < 0 || pt < RING_FROM || pt - this.ringLast < every || pt + RING_WARN >= HOT_EVERY) {
      return ev
    }
    this.ringSeq = this.ringSeq + 1
    this.ringLast = pt
    const h: u64 = mix64(this.seed ^ (toU64(this.period + 1) * GOLDEN) ^ (toU64(this.ringSeq) * RING_SALT))
    let x: f32 = this.x
    let y: f32 = this.y
    let r: f32 = STOMP_R
    if (this.ringSeq % STOMP_EVERY !== 0) {
      const a: f64 = toF64(h & toU64(0xffff)) / toF64(65536) * toF64(6.283185307179586)
      const d: f64 = Math.sqrt(toF64((h >> toU64(16)) & toU64(0xffff)) / toF64(65536)) * RING_SPREAD
      x = toF32(toF64(this.x) + Math.cos(a) * d)
      y = toF32(toF64(this.y) + Math.sin(a) * d)
      r = toF32(80 + toI32((h >> toU64(32)) % toU64(60)))
    }
    if (enraged) {
      r = r * toF32(1.4)
    }
    this.ringNo[free] = this.ringSeq
    this.ringX[free] = x
    this.ringY[free] = y
    this.ringR[free] = r
    this.ringAt[free] = tick + RING_WARN
    this.ringNew = free
    return ev | EV_RING
  }

  resize(pt: i32, s: i32): void {
    const rate: f64 = toF64(this.dmg - this.hist[s - WINDOW]) / (toF64(WINDOW) * toF64(SAMPLE))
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
    const phase: i32 = this.phase()
    let quarter: i32 = toI32(pm * 4 / 1000)
    if (quarter > 3) {
      quarter = 3
    }
    const enraged: i32 = pt >= ENRAGE_AT ? 4 : 0
    return toU8(phase | enraged | (quarter << 3))
  }
}
