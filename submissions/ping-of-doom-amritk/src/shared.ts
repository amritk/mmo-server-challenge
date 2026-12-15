// The region every worker maps: the tick clock, the barrier, and the
// positions and names of every player, so that each worker can build its own
// players' views of the whole world.
//
//   [0, 4096)        header: t0, the barrier counter, each worker's high-water slot,
//                    each worker's boss damage and top three fighters per tick parity
//   POS_AT           two tick parities x GS slots x 16 bytes:
//                    u32 id, f32 x, f32 y, u8 flags, u8 alive, 2 pad
//   NAMES_AT         GS slots x 24 bytes: u32 id, u8 len, 16 name bytes
//
// A slot's position is written by the worker that owns it during its tick
// phase A, into the parity of that tick, and read by every worker after the
// barrier. The other parity is the tick before, still being read by a worker
// that has not finished its phase B; nobody writes it until every worker has
// arrived at the next barrier.

export const HDR_READY: i32 = 0
export const HDR_T0: i32 = 8
export const HDR_ARRIVED: i32 = 16
export const HDR_HW: i32 = 64 // + 8 * worker
/**
 * Each worker's boss damage, all time, as of a tick: i64 at
 * HDR_DMG + 8 * (16 * parity + worker), written in phase A like the positions.
 */
export const HDR_DMG: i32 = 512
/**
 * Each worker's top three fighters this period, as of a tick: three i64 at
 * HDR_MVP + 8 * (3 * (16 * parity + worker) + i), each `damage << 32 | id`
 * (0 when empty), written in phase A like the damage.
 */
export const HDR_MVP: i32 = 1024
export const MVP_N: i32 = 3
/** Bitmask of workers that published a local chat message on parity `par`: i32 at HDR_CHAT_MASK + 4 * par. */
export const HDR_CHAT_MASK: i32 = 2048
/** Local chat records: 2 parities x 16 workers x CHAT_REC (u32 fromId, f32 x, f32 y, u8 nameLen, u8 textLen, 16 name, 120 text). */
export const HDR_CHAT_AT: i32 = 4096
export const CHAT_REC: i32 = 160
export const CHAT_MAX: i32 = 120
export const HDR_BYTES: i32 = 12288
export const POS_REC: i32 = 16
export const NAME_REC: i32 = 24
export const NAME_MAX: i32 = 16

export class Layout {
  workers: i32
  cap: i32
  gs: i32
  posAt: i32
  namesAt: i32
  bytes: i32
  constructor(workers: i32, cap: i32) {
    this.workers = workers
    this.cap = cap
    this.gs = workers * cap
    this.posAt = HDR_BYTES
    this.namesAt = this.posAt + 2 * this.gs * POS_REC
    this.bytes = this.namesAt + this.gs * NAME_REC
  }
  /** Where parity `par`'s record of global slot `g` starts. */
  pos(par: i32, g: i32): i32 {
    return this.posAt + (par * this.gs + g) * POS_REC
  }
  name(g: i32): i32 {
    return this.namesAt + g * NAME_REC
  }
  chat(par: i32, worker: i32): i32 {
    return HDR_CHAT_AT + (par * 16 + worker) * CHAT_REC
  }
}
