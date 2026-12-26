// One worker process: it owns a share of the players (the clients that land
// on its sockets), their sessions and reliable lanes, moves them, and builds
// and sends their views of the whole world every tick.
//
// A tick T, in every worker at once:
//   A. take what arrived, move own players, write their positions into the
//      shared region's parity T % 2, and arrive at the barrier;
//   B. once every worker has arrived, read every worker's positions, bucket
//      them into a grid, and build and send each own player's datagrams.
//
// Visibility. Players within 50 units are sent every tick. Farther ones, up
// to 150 (155 for one already in view), are sent on the tick whose phase,
// T % 4, is their global slot % 4, so a grid is kept per phase and a view
// reads only the due phase's cells past 50 units. Each viewer keeps a bitset
// of the slots it has been told about (INFO); a slot leaves (LEAVE) when its
// phase comes round and it is no longer in range. A freed slot is held empty
// for QUARANTINE ticks, so that every viewer's bit for it is cleared before
// another player takes it.
import { pollAdd, pollCreate, pollWait, udpBind, udpRecvBatch, udpSendBatch, udpSendTo, netSetOption, NET_SO_RCVBUF, NET_SO_SNDBUF } from "nish:net"
import { monotonicNanos } from "nish:process"
import { copyBytes } from "nish/bytes"
import { uncheckedGet, uncheckedSet } from "nish:unsafe"
import { ACQUIRE, RELEASE, SEQ_CST, SharedRegion } from "nish/sync/shm"
import { GOLDEN, HOT_EVERY, HOT_RADIUS, HotspotPath, mix64, moveLength, SplitMix, stepAxis, TICK_NS, USE_COOLDOWN, useOutcome, useReward } from "./core"
import { CHAT_MAX, CHAT_REC, HDR_ARRIVED, HDR_CHAT_MASK, HDR_DMG, HDR_HW, HDR_MVP, HDR_T0, Layout, MVP_N, NAME_MAX, NAME_REC, POS_REC } from "./shared"
import { Boss, BOSS_REACH, BUFF_MAX, BUFF_TICKS, ENRAGE_AT, EV_ESCAPE, EV_KILL, EV_RESOLVE, EV_RING, EV_RUMBLE, EV_SPAWN, EV_WAVE, RING_MAX, useDamage, WAVE_HURT, WAVE_MAX_R, WAVE_SPEED, WAVE_THICK } from "./boss"
import { bossKind, bossName } from "./bosses"

// Datagram kinds (docs/PROTOCOL.md).
const K_HELLO: i32 = 1
const K_CHALLENGE: i32 = 2
const K_CONNECT: i32 = 3
const K_ACCEPT: i32 = 4
const K_DATA: i32 = 5
const K_BYE: i32 = 6
const DATA_HDR: i32 = 21
/** Exact fit for DATA_HDR (21) + STATE_HDR (9) + 105 * 13 = 1395 bytes: zero padding on STATE segments. */
const SEG: i32 = 1395
/**
 * Messages queued per socket before a sendmmsg. Small on purpose: flushing every
 * 64 messages interleaves sends with the view work, which held 24k locally with
 * lower jitter than one 1,024-message batch at the end of the tick (23k).
 */
const BATCH: i32 = 64
const RECV_BATCH: i32 = 64
const RECV_STRIDE: i32 = 2048
/** Small L1/L2-hot output buffer (~535 KB max, flushed every ~67 KB so sends stay in cache and pace ENA TX). */
const OUT_CAP: i32 = SEG * 384
const OUT_FLUSH_AT: i32 = SEG * 48
const SEED_SALT: u64 = 0x5eed12349abcdef1
const FNV_PRIME: u64 = 0x100000001b3
/** Every fourth bit: shifted left by a phase p, the slots `s % 4 == p` of a 64-slot word. */
const PHASE_MASK: u64 = 0x1111111111111111
const REL_MAX: i32 = 1368
const REL_HDR: i32 = 6
const CHUNK: i32 = REL_HDR + REL_MAX
/** Segments one GSO send carries at most: 46 x 1400 stays under 64 KB. */
const GSO_MAX: i32 = 46

// Core opcodes.
const C_HELLO: i32 = 0x01
const C_MOVE: i32 = 0x02
const C_USE: i32 = 0x03
const C_LAYER: i32 = 0x04
const S_WELCOME: i32 = 0x81
const S_STATE: i32 = 0x82
const S_LEAVE: i32 = 0x83
const S_INFO: i32 = 0x84
const S_RESULT: i32 = 0x85
const S_HOTSPOT: i32 = 0x86
const S_TICK_END: i32 = 0x87
const S_REJECT: i32 = 0x88
const EXT_FIRST: i32 = 0xa0
// Ping of Doom extensions, server to client (docs/PROTOCOL.md of this entry)
const X_BOSS_SPAWN: i32 = 0xa0
const X_BOSS: i32 = 0xa1
const X_HIT: i32 = 0xa3
const X_BOSS_END: i32 = 0xa4
const X_RUMBLE: i32 = 0xa5
const X_RING: i32 = 0xa2
const X_ME: i32 = 0xa6
const X_CHAT: i32 = 0xa8
const X_WAVE: i32 = 0xa9
const X_BUFF: i32 = 0xaa
// Ping of Doom extensions, client to server
const C_CLASS: i32 = 0xb0
const C_JUMP: i32 = 0xb2
const C_SKILL: i32 = 0xb3
const C_SPRINT: i32 = 0xb4
const JUMP_TICKS: i32 = 11 // 0.55s air time
const JUMP_COOLDOWN: i32 = 16 // 0.8s cooldown
const CHAT_COOLDOWN: i32 = 40
/** The unreliable BOSS frame goes out every this many ticks (4 Hz). */
const BOSS_EVERY: i32 = 5
/** How long a USE's attack pose shows in the flags byte. */
const ACT_TICKS: i32 = 10
const HP_MAX: i32 = 100
const RING_HURT: i32 = 34
const RING_HURT_ENRAGED: i32 = 50
/** A ghost revives this long after falling, or at the next boss if sooner. */
const GHOST_TICKS: i32 = 300
/** Players within this distance of a ring's centre are told about it. */
const RING_SEE: f32 = 450
// the low bits of a player's flags: bit 2 ghost, bits 3-4 HP quarter
const FL_GHOST: i32 = 4
const LOW32: u64 = 0xffffffff

// Session states.
const ST_FREE: i32 = 0
const ST_CONNECTED: i32 = 1 // ACCEPTed, waiting for HELLO
const ST_JOINED: i32 = 2
const ST_QUARANTINE: i32 = 3

const QUARANTINE: i32 = 20
const TIMEOUT_TICKS: i32 = 100
const RESEND_TICKS: i32 = 20
/** Unacked messages resent to one player in one tick, at most. */
const RESEND_MAX: i32 = 4
/** Reliable messages a player may have unacked before it is dropped. */
const RELQ: i32 = 128

// The grid: 32-unit cells, single world grid (viewer-staggered heavy ticks, whole-cell copies).
const CELL: f32 = 32
const INV_CELL: f32 = 0.03125
const GRID: i32 = 313
const BUCKETS: i32 = GRID * GRID
const HIST: i32 = 5


export class Config {
  worker: i32 = 0
  workers: i32 = 1
  cap: i32 = 4096
  port: i32 = 7000
  ports: i32 = 16
  shareAll: boolean = false
  seed: u64 = 1
  chunks: i32 = 65536
  sockBuf: i32 = 16777216
}

const cellOf = (v: f32): i32 => {
  let c: i32 = toI32(v * INV_CELL)
  if (c < 0) {
    c = 0
  }
  if (c >= GRID) {
    c = GRID - 1
  }
  return c
}

const put16 = (b: u8[], o: i32, v: i32): void => {
  uncheckedSet(b, o, toU8(v & 0xff))
  uncheckedSet(b, o + 1, toU8((v >> 8) & 0xff))
}
const put32 = (b: u8[], o: i32, v: u32): void => {
  uncheckedSet(b, o, toU8(v & 0xff))
  uncheckedSet(b, o + 1, toU8((v >> 8) & 0xff))
  uncheckedSet(b, o + 2, toU8((v >> 16) & 0xff))
  uncheckedSet(b, o + 3, toU8((v >> 24) & 0xff))
}
const put64 = (b: u8[], o: i32, v: u64): void => {
  put32(b, o, toU32(v & 0xffffffff))
  put32(b, o + 4, toU32(v >> 32))
}
const get16 = (b: u8[], o: i32): i32 => toI32(uncheckedGet(b, o)) | (toI32(uncheckedGet(b, o + 1)) << 8)
const get32 = (b: u8[], o: i32): u32 =>
  toU32(uncheckedGet(b, o)) |
  (toU32(uncheckedGet(b, o + 1)) << 8) |
  (toU32(uncheckedGet(b, o + 2)) << 16) |
  (toU32(uncheckedGet(b, o + 3)) << 24)
const get64 = (b: u8[], o: i32): u64 => toU64(get32(b, o)) | (toU64(get32(b, o + 4)) << 32)
const getF32 = (b: u8[], o: i32): f32 => bitsToF32(toI32(get32(b, o)))
const putF32 = (b: u8[], o: i32, v: f32): void => put32(b, o, toU32(f32ToBits(v)))

export class Worker {
  cfg: Config
  lay: Layout
  region: SharedRegion
  me: i32
  cap: i32
  gs: i32
  secret: u64
  rng: SplitMix
  hot: HotspotPath
  tick: i32 = 0
  t0: i64 = 0

  // sockets
  fds: i32[] = []
  loop: i32 = -1
  ready: i32[]
  rbuf: u8[]
  rLens: i32[]
  rFrom: u8[]
  replyTo: u8[]
  small: u8[]

  // sessions and players, by local slot
  state: i32[]
  sess: u32[]
  gen: i32[]
  sock: i32[]
  addr: u8[]
  addrKey: u64[]
  nonce: u64[]
  since: i32[]
  lastRx: i32[]
  quarUntil: i32[]
  freeList: i32[]
  freeN: i32 = 0
  hw: i32 = 0
  px: f32[]
  py: f32[]
  dx: f32[]
  dy: f32[]
  moveSeq: u32[]
  flags: u8[]
  lastUse: i32[]
  balance: u64[]
  recvNext: u32[]
  nameLen: u8[]
  nameBytes: u8[]

  // reliable lane: a pool of chunks, a ring of them per player
  chBuf: u8[]
  chLen: i32[]
  chSeq: u32[]
  chSent: i32[]
  chFree: i32[]
  chFreeN: i32 = 0
  relQ: i32[]
  relHead: i32[]
  relCount: i32[]
  relOpen: i32[]
  relNext: u32[]
  overflow: u8[]

  // the world as read after the barrier, by global slot
  wid: u32[]
  wx: f32[]
  wy: f32[]
  wfl: u8[]
  walive: u8[]
  whw: i32[]
  posOut: u8[]
  posIn: u8[]
  nameCacheId: u32[]
  nameCache: u8[]
  nameIn: u8[]

  // the grid
  bstart: i32[]
  gcell: i32[]
  gx: f32[]
  gy: f32[]
  gslot: i32[]
  grec: u8[]

  // views: 5-tick world history + whole-cell contiguous runs (zero vis[] bitset!)
  histId: u32[]
  histX: f32[]
  histY: f32[]
  joinTick: i32[]
  joinRing: i32[]
  joinRingN: i32[]
  leaveRingId: u32[]
  leaveRingG: i32[]
  leaveRingN: i32[]
  lastFullTick: i32[]
  ownJoinTick: i32[]
  ownHistX: f32[]
  ownHistY: f32[]
  runStart: i32[]
  runLen: i32[]
  runN: i32 = 0
  emitN: i32 = 0
  leaves: u32[]
  leavesN: i32 = 0
  out: u8[]
  zeros: u8[]
  /** Where the next player's datagrams start in `out`. */
  ob: i32
  /** Per socket: queued messages, and each one's offset, length, address offset and segment size. */
  bN: i32[]
  bOff: i32[][]
  bLen: i32[][]
  bAddr: i32[][]
  bSeg: i32[][]
  sOff: i32[]
  sLen: i32[]
  sAddr: i32[]
  sSeg: i32[]
  sentBytes: i64 = 0
  sentDgrams: i64 = 0
  resentBytes: i64 = 0
  maxViews: i64 = 0
  maxLate: i64 = 0
  maxDrain: i64 = 0
  maxA: i64 = 0
  maxWait: i64 = 0

  // the boss game
  boss: Boss
  bossEv: i32 = 0
  /** This worker's boss damage, all time, published in phase A. */
  dmgOut: i64 = 0
  /** Each player's damage to this period's boss. */
  fightDmg: u32[]
  /** The boss id each player has been told about (INFO), or 0. */
  bossSeen: u32[]
  actUntil: i32[]
  /** grec's record index of the boss: one past every player's. */
  bossRec: i32
  hp: i32[]
  /** The tick a ghost revives on, or 0 while alive. */
  ghostUntil: i32[]
  /** Set when a player's HP changed and they have not been told. */
  hpDirty: u8[]
  /** The ring number that last hurt each player, for their ME frame. */
  hurtBy: i32[]
  jumpUntil: i32[]
  jumpCd: i32[]
  skillCd: i32[]
  sprintOn: u8[]
  waveHit: i32[]
  buffStacks: i32[]
  buffUntil: i32[]
  /** This worker's top fighters this period: local slots, -1 when empty. */
  top: i32[]
  /** The whole server's top fighters at the boss's end: ids and damage. */
  mvpId: u32[]
  mvpDmg: u32[]
  mvpN: i32 = 0

  // local chat (0xA8, zero cost when nobody chats)
  lastChat: i32[]
  chatPending: i32 = 0
  chatOut: u8[]
  chatCount: i32 = 0
  chatIn: u8[]
  chatX: f32[]
  chatY: f32[]

  constructor(cfg: Config, lay: Layout, region: SharedRegion) {
    this.cfg = cfg
    this.lay = lay
    this.region = region
    this.me = cfg.worker
    this.cap = cfg.cap
    this.gs = lay.gs
    this.secret = mix64(toU64(monotonicNanos()) ^ (toU64(cfg.worker) << 40) ^ SEED_SALT)
    this.rng = new SplitMix(cfg.seed ^ (toU64(cfg.worker + 1) * GOLDEN) ^ toU64(monotonicNanos()))
    this.hot = new HotspotPath(cfg.seed)
    this.boss = new Boss(cfg.seed)
    const cap = cfg.cap
    const gs = lay.gs
    this.ready = new Array<i32>(128)
    this.rbuf = new Array<u8>(RECV_BATCH * RECV_STRIDE)
    this.rLens = new Array<i32>(RECV_BATCH)
    this.rFrom = new Array<u8>(RECV_BATCH * 18)
    this.replyTo = new Array<u8>(18)
    this.small = new Array<u8>(64)
    this.state = new Array<i32>(cap)
    this.sess = new Array<u32>(cap)
    this.gen = new Array<i32>(cap)
    this.sock = new Array<i32>(cap)
    this.addr = new Array<u8>(cap * 18)
    this.addrKey = new Array<u64>(cap)
    this.nonce = new Array<u64>(cap)
    this.since = new Array<i32>(cap)
    this.lastRx = new Array<i32>(cap)
    this.quarUntil = new Array<i32>(cap)
    this.freeList = new Array<i32>(cap)
    for (let l: i32 = cap - 1; l >= 0; l--) {
      this.freeList[this.freeN] = l
      this.freeN = this.freeN + 1
    }
    this.px = new Array<f32>(cap)
    this.py = new Array<f32>(cap)
    this.dx = new Array<f32>(cap)
    this.dy = new Array<f32>(cap)
    this.moveSeq = new Array<u32>(cap)
    this.flags = new Array<u8>(cap)
    this.lastUse = new Array<i32>(cap)
    this.balance = new Array<u64>(cap)
    this.recvNext = new Array<u32>(cap)
    this.nameLen = new Array<u8>(cap)
    this.nameBytes = new Array<u8>(cap * NAME_MAX)

    const nch = cfg.chunks
    this.chBuf = new Array<u8>(nch * CHUNK)
    this.chLen = new Array<i32>(nch)
    this.chSeq = new Array<u32>(nch)
    this.chSent = new Array<i32>(nch)
    this.chFree = new Array<i32>(nch)
    for (let c: i32 = nch - 1; c >= 0; c--) {
      this.chFree[this.chFreeN] = c
      this.chFreeN = this.chFreeN + 1
    }
    this.relQ = new Array<i32>(cap * RELQ)
    this.relHead = new Array<i32>(cap)
    this.relCount = new Array<i32>(cap)
    this.relOpen = new Array<i32>(cap)
    this.relNext = new Array<u32>(cap)
    this.overflow = new Array<u8>(cap)

    this.wid = new Array<u32>(gs)
    this.wx = new Array<f32>(gs)
    this.wy = new Array<f32>(gs)
    this.wfl = new Array<u8>(gs)
    this.walive = new Array<u8>(gs)
    this.whw = new Array<i32>(lay.workers)
    this.posOut = new Array<u8>(cap * POS_REC)
    this.posIn = new Array<u8>(gs * POS_REC)
    this.nameCacheId = new Array<u32>(gs)
    this.nameCache = new Array<u8>(gs * NAME_REC)
    this.nameIn = new Array<u8>(NAME_REC)

    this.bstart = new Array<i32>(BUCKETS + 1)
    this.gcell = new Array<i32>(gs)
    this.gx = new Array<f32>(gs)
    this.gy = new Array<f32>(gs)
    this.gslot = new Array<i32>(gs)
    this.bossRec = gs
    this.grec = new Array<u8>((gs + 1) * 13)
    this.fightDmg = new Array<u32>(cap)
    this.bossSeen = new Array<u32>(cap)
    this.actUntil = new Array<i32>(cap)
    this.hp = new Array<i32>(cap)
    this.ghostUntil = new Array<i32>(cap)
    this.hpDirty = new Array<u8>(cap)
    this.hurtBy = new Array<i32>(cap)
    this.jumpUntil = new Array<i32>(cap)
    this.jumpCd = new Array<i32>(cap)
    this.skillCd = new Array<i32>(cap * 3)
    this.sprintOn = new Array<u8>(cap)
    this.waveHit = new Array<i32>(cap)
    this.buffStacks = new Array<i32>(cap)
    this.buffUntil = new Array<i32>(cap)
    this.top = new Array<i32>(MVP_N)
    for (let i: i32 = 0; i < MVP_N; i++) {
      this.top[i] = -1
    }
    this.mvpId = new Array<u32>(MVP_N)
    this.mvpDmg = new Array<u32>(MVP_N)
    this.lastChat = new Array<i32>(cap)
    this.chatOut = new Array<u8>(CHAT_REC)
    this.chatIn = new Array<u8>(16 * CHAT_REC)
    this.chatX = new Array<f32>(16)
    this.chatY = new Array<f32>(16)

    this.histId = new Array<u32>(HIST * gs)
    this.histX = new Array<f32>(HIST * gs)
    this.histY = new Array<f32>(HIST * gs)
    this.joinTick = new Array<i32>(gs)
    this.joinRing = new Array<i32>(4 * gs)
    this.joinRingN = new Array<i32>(4)
    this.leaveRingId = new Array<u32>(4 * gs)
    this.leaveRingG = new Array<i32>(4 * gs)
    this.leaveRingN = new Array<i32>(4)
    this.lastFullTick = new Array<i32>(cap)
    this.ownJoinTick = new Array<i32>(cap)
    this.ownHistX = new Array<f32>(HIST * cap)
    this.ownHistY = new Array<f32>(HIST * cap)
    this.runStart = new Array<i32>(gs + 1)
    this.runLen = new Array<i32>(gs + 1)
    this.leaves = new Array<u32>(gs + 1)
    this.out = new Array<u8>(OUT_CAP)
    this.zeros = new Array<u8>(SEG)
    this.ob = 0
    this.bN = new Array<i32>(16)
    this.bOff = []
    this.bLen = []
    this.bAddr = []
    this.bSeg = []
    for (let k: i32 = 0; k < 16; k++) {
      this.bOff.push(new Array<i32>(BATCH))
      this.bLen.push(new Array<i32>(BATCH))
      this.bAddr.push(new Array<i32>(BATCH))
      this.bSeg.push(new Array<i32>(BATCH))
    }
    this.sOff = new Array<i32>(BATCH)
    this.sLen = new Array<i32>(BATCH)
    this.sAddr = new Array<i32>(BATCH)
    this.sSeg = new Array<i32>(BATCH)
  }

  /** Bind this worker's sockets: its share of the ports, or every port shared. */
  bind(): boolean {
    this.loop = pollCreate()
    for (let i: i32 = 0; i < this.cfg.ports; i++) {
      if (!this.cfg.shareAll && i % this.lay.workers !== this.me) {
        continue
      }
      const fd: i32 = udpBind("0.0.0.0", this.cfg.port + i, this.cfg.shareAll ? 1 : 0)
      if (fd < 0) {
        console.error(`worker ${this.me}: udp bind ${this.cfg.port + i}: ${fd}`)
        return false
      }
      netSetOption(fd, NET_SO_RCVBUF, this.cfg.sockBuf)
      netSetOption(fd, NET_SO_SNDBUF, this.cfg.sockBuf)
      pollAdd(this.loop, fd, 1, toI32(this.fds.length))
      this.fds.push(fd)
    }
    return true
  }

  // ------------------------------------------------------------ receive

  drain(): void {
    for (let k: i32 = 0; k < toI32(this.fds.length); k++) {
      const fd: i32 = this.fds[k]
      while (true) {
        const r: Result<i32, i32> = udpRecvBatch(fd, this.rbuf, RECV_STRIDE, RECV_BATCH, this.rLens, this.rFrom)
        if (!r.ok || r.value <= 0) {
          break
        }
        const cnt: i32 = r.value
        for (let i: i32 = 0; i < cnt; i++) {
          this.onDatagram(k, i * RECV_STRIDE, this.rLens[i], i * 18)
        }
        if (cnt < RECV_BATCH) {
          break
        }
      }
    }
  }

  addrHash(a: u8[], o: i32): u64 {
    let h: u64 = this.secret
    for (let i: i32 = 0; i < 18; i++) {
      h = (h ^ toU64(a[o + i])) * FNV_PRIME
    }
    return mix64(h)
  }

  cookie(key: u64, nonce: u64, epoch: i32): u64 {
    return mix64(key ^ mix64(nonce ^ toU64(epoch) ^ this.secret))
  }

  sameAddr(l: i32, foff: i32): boolean {
    const o: i32 = l * 18
    for (let i: i32 = 0; i < 18; i++) {
      if (this.addr[o + i] !== this.rFrom[foff + i]) {
        return false
      }
    }
    return true
  }

  reply(k: i32, n: i32, foff: i32): void {
    for (let i: i32 = 0; i < 18; i++) {
      this.replyTo[i] = this.rFrom[foff + i]
    }
    udpSendTo(this.fds[k], this.small, 0, n, this.replyTo, 0, 0)
  }

  onDatagram(k: i32, off: i32, n: i32, foff: i32): void {
    if (n < 1) {
      return
    }
    const kind: i32 = toI32(this.rbuf[off])
    if (kind === K_DATA) {
      this.onData(k, off, n, foff)
      return
    }
    const epoch: i32 = toI32(this.tick / 200)
    if (kind === K_HELLO) {
      if (n < 32) {
        return
      }
      const nonce: u64 = get64(this.rbuf, off + 1)
      const key: u64 = this.addrHash(this.rFrom, foff)
      this.small[0] = toU8(K_CHALLENGE)
      put64(this.small, 1, nonce)
      put64(this.small, 9, this.cookie(key, nonce, epoch))
      this.reply(k, 17, foff)
      return
    }
    if (kind === K_CONNECT) {
      if (n < 17) {
        return
      }
      const nonce: u64 = get64(this.rbuf, off + 1)
      const ck: u64 = get64(this.rbuf, off + 9)
      const key: u64 = this.addrHash(this.rFrom, foff)
      if (ck !== this.cookie(key, nonce, epoch) && ck !== this.cookie(key, nonce, epoch - 1)) {
        return
      }
      // a resent CONNECT: answer with the session it already has
      let l: i32 = -1
      for (let i: i32 = 0; i < this.hw; i++) {
        const st: i32 = this.state[i]
        if ((st === ST_CONNECTED || st === ST_JOINED) && this.addrKey[i] === key && this.nonce[i] === nonce && this.sameAddr(i, foff)) {
          l = i
          break
        }
      }
      if (l < 0) {
        l = this.open(k, key, nonce, foff)
        if (l < 0) {
          return
        }
      }
      this.small[0] = toU8(K_ACCEPT)
      put64(this.small, 1, nonce)
      put32(this.small, 9, this.sess[l])
      this.reply(k, 13, foff)
      return
    }
    if (kind === K_BYE) {
      if (n < 5) {
        return
      }
      const l: i32 = this.slotOf(get32(this.rbuf, off + 1), foff)
      if (l >= 0) {
        this.close(l)
      }
    }
  }

  /** The local slot of a session this worker holds from this address, or -1. */
  slotOf(session: u32, foff: i32): i32 {
    const g: i32 = toI32(session & 0xffff)
    const l: i32 = g - this.me * this.cap
    if (l < 0 || l >= this.cap) {
      return -1
    }
    const st: i32 = this.state[l]
    if ((st !== ST_CONNECTED && st !== ST_JOINED) || this.sess[l] !== session || !this.sameAddr(l, foff)) {
      return -1
    }
    return l
  }

  open(k: i32, key: u64, nonce: u64, foff: i32): i32 {
    if (this.freeN === 0) {
      return -1
    }
    this.freeN = this.freeN - 1
    const l: i32 = this.freeList[this.freeN]
    if (l >= this.hw) {
      this.hw = l + 1
    }
    const g: i32 = this.me * this.cap + l
    let gen: i32 = this.gen[l] + 1
    // 0xFFFF is never a generation: ids from 0xFFFF0000 are bosses
    if (gen >= 0xffff) {
      gen = 1
    }
    this.gen[l] = gen
    this.sess[l] = (toU32(gen) << 16) | toU32(g)
    this.state[l] = ST_CONNECTED
    this.sock[l] = k
    for (let i: i32 = 0; i < 18; i++) {
      this.addr[l * 18 + i] = this.rFrom[foff + i]
    }
    this.addrKey[l] = key
    this.nonce[l] = nonce
    this.since[l] = this.tick
    this.lastRx[l] = this.tick
    this.recvNext[l] = 1
    this.relNext[l] = 1
    this.relHead[l] = 0
    this.relCount[l] = 0
    this.relOpen[l] = -1
    this.overflow[l] = 0
    this.dx[l] = 0
    this.dy[l] = 0
    this.moveSeq[l] = 0
    this.hp[l] = HP_MAX
    this.ghostUntil[l] = 0
    this.hpDirty[l] = 0
    this.hurtBy[l] = 0
    this.flags[l] = toU8((3 << 3) | (g & 3))
    this.lastUse[l] = -1000
    this.lastChat[l] = -1000
    this.balance[l] = 0
    this.fightDmg[l] = 0
    this.bossSeen[l] = 0
    this.actUntil[l] = 0
    this.jumpUntil[l] = 0
    this.jumpCd[l] = 0
    this.sprintOn[l] = toU8(0)
    this.skillCd[l * 3] = 0
    this.skillCd[l * 3 + 1] = 0
    this.skillCd[l * 3 + 2] = 0
    this.waveHit[l] = 0
    this.buffStacks[l] = 0
    this.buffUntil[l] = 0
    this.lastFullTick[l] = -1
    this.ownJoinTick[l] = this.tick
    return l
  }

  /** Drop a session: its slot is held empty for QUARANTINE ticks. */
  close(l: i32): void {
    const st: i32 = this.state[l]
    if (st !== ST_CONNECTED && st !== ST_JOINED) {
      return
    }
    // give back its reliable chunks
    while (this.relCount[l] > 0) {
      this.chFree[this.chFreeN] = this.relQ[l * RELQ + this.relHead[l]]
      this.chFreeN = this.chFreeN + 1
      this.relHead[l] = (this.relHead[l] + 1) % RELQ
      this.relCount[l] = this.relCount[l] - 1
    }
    if (this.relOpen[l] >= 0) {
      this.chFree[this.chFreeN] = this.relOpen[l]
      this.chFreeN = this.chFreeN + 1
      this.relOpen[l] = -1
    }
    this.state[l] = ST_QUARANTINE
    this.quarUntil[l] = this.tick + QUARANTINE
  }

  onData(k: i32, off: i32, n: i32, foff: i32): void {
    if (n < DATA_HDR) {
      return
    }
    const l: i32 = this.slotOf(get32(this.rbuf, off + 1), foff)
    if (l < 0) {
      return
    }
    this.lastRx[l] = this.tick
    // acks: everything below `ack` has arrived
    const ack: u32 = get32(this.rbuf, off + 5)
    while (this.relCount[l] > 0) {
      const c: i32 = this.relQ[l * RELQ + this.relHead[l]]
      if (this.chSeq[c] >= ack) {
        break
      }
      this.chFree[this.chFreeN] = c
      this.chFreeN = this.chFreeN + 1
      this.relHead[l] = (this.relHead[l] + 1) % RELQ
      this.relCount[l] = this.relCount[l] - 1
    }
    const nrel: i32 = get16(this.rbuf, off + 19)
    const end: i32 = off + n
    let p: i32 = off + DATA_HDR
    for (let r: i32 = 0; r < nrel; r++) {
      if (p + REL_HDR > end) {
        return
      }
      const seq: u32 = get32(this.rbuf, p)
      const len: i32 = get16(this.rbuf, p + 4)
      p = p + REL_HDR
      if (p + len > end) {
        return
      }
      if (seq === this.recvNext[l]) {
        this.recvNext[l] = seq + 1
        if (!this.frames(l, p, p + len)) {
          this.close(l)
          return
        }
      }
      p = p + len
    }
  }

  /** The client frames in `rbuf[p, end)`; false for a malformed core frame. */
  frames(l: i32, p0: i32, end: i32): boolean {
    let p: i32 = p0
    while (p < end) {
      if (p + 2 > end) {
        return false
      }
      const len: i32 = get16(this.rbuf, p)
      if (len === 0 || p + 2 + len > end) {
        return false
      }
      const op: i32 = toI32(this.rbuf[p + 2])
      const a: i32 = p + 3
      const plen: i32 = len - 1
      p = p + 2 + len
      if (op >= EXT_FIRST) {
        if (op === C_CLASS && this.state[l] === ST_JOINED && plen === 1) {
          const cls: i32 = toI32(this.rbuf[a]) & 3
          this.flags[l] = toU8((toI32(this.flags[l]) & 0xfc) | cls)
        } else if (op === C_JUMP && this.state[l] === ST_JOINED) {
          this.onJump(l)
        } else if (op === C_SKILL && this.state[l] === ST_JOINED && plen === 1) {
          this.onSkill(l, toI32(this.rbuf[a]))
        } else if (op === C_SPRINT && this.state[l] === ST_JOINED && plen === 1) {
          this.sprintOn[l] = toU8(toI32(this.rbuf[a]) !== 0 ? 1 : 0)
        } else if (op === X_CHAT && this.state[l] === ST_JOINED) {
          this.onChat(l, a, plen)
        }
        continue
      }
      if (this.state[l] !== ST_JOINED) {
        if (op !== C_HELLO || plen < 1 || toI32(this.rbuf[a]) + 1 !== plen) {
          return false
        }
        this.join(l, a + 1, plen - 1)
        continue
      }
      if (op === C_MOVE) {
        if (plen !== 12) {
          return false
        }
        const seq: u32 = get32(this.rbuf, a)
        const x: f32 = getF32(this.rbuf, a + 4)
        const y: f32 = getF32(this.rbuf, a + 8)
        const ln: f32 = moveLength(x, y)
        if (ln > toF32(0)) {
          this.dx[l] = x / ln
          this.dy[l] = y / ln
        } else {
          this.dx[l] = 0
          this.dy[l] = 0
        }
        this.moveSeq[l] = seq
      } else if (op === C_USE) {
        if (plen !== 4) {
          return false
        }
        this.onUse(l, get32(this.rbuf, a))
      } else if (op === C_LAYER) {
        if (plen !== 5) {
          return false
        }
        const layer: i32 = toI32(this.rbuf[a + 4])
        if (layer !== 0) {
          this.reject(l, C_LAYER, 16)
        }
      } else if (op === C_HELLO) {
        if (plen < 1 || toI32(this.rbuf[a]) + 1 !== plen) {
          return false
        }
        this.reject(l, C_HELLO, 1)
      } else {
        return false
      }
    }
    return true
  }

  join(l: i32, at: i32, n: i32): void {
    // the name: letters, digits, space, _ - . (others dropped), trimmed, at most 16 bytes
    let m: i32 = 0
    const nb: i32 = l * NAME_MAX
    let ok: boolean = true
    for (let i: i32 = 0; i < n; i++) {
      const c: i32 = toI32(this.rbuf[at + i])
      const keep: boolean = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 32 || c === 95 || c === 45 || c === 46
      if (!keep) {
        continue
      }
      if (c === 32 && m === 0) {
        continue
      }
      if (m >= NAME_MAX) {
        ok = false
        break
      }
      this.nameBytes[nb + m] = toU8(c)
      m = m + 1
    }
    while (m > 0 && toI32(this.nameBytes[nb + m - 1]) === 32) {
      m = m - 1
    }
    if (!ok || m === 0) {
      // "pilot" and the slot's global index
      const s: string = `pilot${this.me * this.cap + l}`
      m = 0
      for (let i: i32 = 0; i < toI32(s.length) && i < NAME_MAX; i++) {
        this.nameBytes[nb + i] = toU8(s.charCodeAt(i))
        m = m + 1
      }
    }
    this.nameLen[l] = toU8(m)
    const g: i32 = this.me * this.cap + l
    // publish the name before the player first appears in a position
    const rec: u8[] = this.nameIn
    put32(rec, 0, this.sess[l])
    rec[4] = toU8(m)
    for (let i: i32 = 0; i < m && 5 + i < toI32(rec.length); i++) {
      rec[5 + i] = this.nameBytes[nb + i]
    }
    this.region.write(this.lay.name(g), rec, 0, NAME_REC)

    this.state[l] = ST_JOINED
    this.lastFullTick[l] = -1
    this.ownJoinTick[l] = this.tick
    this.px[l] = toF32(toF64(100) + toF64(9800) * this.rng.f64())
    this.py[l] = toF32(toF64(100) + toF64(9800) * this.rng.f64())
    // WELCOME id, tick, x, y, name
    const f: i32 = this.frameAt(l, S_WELCOME, 4 + 4 + 4 + 4 + 1 + m)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, this.sess[l])
    put32(this.chBuf, f + 4, toU32(this.tick))
    putF32(this.chBuf, f + 8, this.px[l])
    putF32(this.chBuf, f + 12, this.py[l])
    this.chBuf[f + 16] = toU8(m)
    for (let i: i32 = 0; i < m; i++) {
      this.chBuf[f + 17 + i] = this.nameBytes[nb + i]
    }
    this.hotspotTo(l)
    if (this.boss.period >= 0) {
      this.bossSpawnTo(l)
    }
  }

  onChat(l: i32, a: i32, plen: i32): void {
    if (plen < 2) {
      this.reject(l, X_CHAT, 2)
      return
    }
    const rawLen: i32 = toI32(this.rbuf[a])
    if (rawLen + 1 !== plen || rawLen > CHAT_MAX) {
      this.reject(l, X_CHAT, 2)
      return
    }
    let s0: i32 = 0
    let s1: i32 = rawLen
    while (s0 < s1 && toI32(this.rbuf[a + 1 + s0]) === 32) {
      s0 = s0 + 1
    }
    while (s1 > s0 && toI32(this.rbuf[a + 1 + s1 - 1]) === 32) {
      s1 = s1 - 1
    }
    const tlen: i32 = s1 - s0
    if (tlen <= 0) {
      this.reject(l, X_CHAT, 2)
      return
    }
    for (let i: i32 = 0; i < tlen; i++) {
      const c: i32 = toI32(this.rbuf[a + 1 + s0 + i])
      if (c < 32 || c === 127) {
        this.reject(l, X_CHAT, 2)
        return
      }
    }
    if (this.tick - this.lastChat[l] < CHAT_COOLDOWN || this.chatPending !== 0) {
      this.reject(l, X_CHAT, 15)
      return
    }
    this.lastChat[l] = this.tick
    const co: u8[] = this.chatOut
    put32(co, 0, this.sess[l])
    putF32(co, 4, this.px[l])
    putF32(co, 8, this.py[l])
    const nlen: i32 = toI32(this.nameLen[l])
    co[12] = toU8(nlen)
    co[13] = toU8(tlen)
    const nb: i32 = l * NAME_MAX
    for (let i: i32 = 0; i < nlen && 14 + i < toI32(co.length); i++) {
      co[14 + i] = this.nameBytes[nb + i]
    }
    for (let i: i32 = 0; i < tlen && 30 + i < toI32(co.length); i++) {
      co[30 + i] = this.rbuf[a + 1 + s0 + i]
    }
    this.chatPending = 1
  }

  /** CHAT: u32 fromId, u8 nameLen, name, u8 textLen, text. */
  chatTo(l: i32, ci: i32): void {
    const o: i32 = ci * CHAT_REC
    const nlen: i32 = toI32(this.chatIn[o + 12])
    const tlen: i32 = toI32(this.chatIn[o + 13])
    const f: i32 = this.frameAt(l, X_CHAT, 4 + 1 + nlen + 1 + tlen)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, get32(this.chatIn, o))
    this.chBuf[f + 4] = toU8(nlen)
    for (let i: i32 = 0; i < nlen; i++) {
      this.chBuf[f + 5 + i] = this.chatIn[o + 14 + i]
    }
    this.chBuf[f + 5 + nlen] = toU8(tlen)
    for (let i: i32 = 0; i < tlen; i++) {
      this.chBuf[f + 6 + nlen + i] = this.chatIn[o + 30 + i]
    }
  }

  onUse(l: i32, seq: u32): void {
    if (this.tick - this.lastUse[l] < USE_COOLDOWN) {
      this.reject(l, C_USE, 15)
      return
    }
    this.lastUse[l] = this.tick
    const r: i32 = toI32(this.rng.next() % 1000)
    const o: i32 = useOutcome(r)
    this.balance[l] = this.balance[l] + useReward(o)
    const f: i32 = this.frameAt(l, S_RESULT, 4 + 2 + 8)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, seq)
    put16(this.chBuf, f + 4, o)
    put64(this.chBuf, f + 6, this.balance[l])
    // the attack: every USE strikes a pose; within reach of a live boss it hits
    let act: i32 = 1
    if (o >= 4) {
      act = 3
    } else if (o >= 2) {
      act = 2
    }
    this.flags[l] = toU8((toI32(this.flags[l]) & 0x1f) | (act << 5))
    this.actUntil[l] = this.tick + ACT_TICKS
    const b: Boss = this.boss
    if (!b.alive() || this.ghostUntil[l] !== 0) {
      return
    }
    const ex: f32 = this.px[l] - b.x
    const ey: f32 = this.py[l] - b.y
    if (ex * ex + ey * ey > BOSS_REACH * BOSS_REACH) {
      return
    }
    let d: i32 = useDamage(o)
    if (this.buffUntil[l] > this.tick && this.buffStacks[l] > 0) {
      d = toI32((d * (100 + this.buffStacks[l] * 15)) / 100)
    }
    this.dmgOut = this.dmgOut + toI64(d)
    this.fightDmg[l] = this.fightDmg[l] + toU32(d)
    this.rank(l)
    const h: i32 = this.frameAt(l, X_HIT, 4 + 2 + 4)
    if (h < 0) {
      return
    }
    put32(this.chBuf, h, seq)
    put16(this.chBuf, h + 4, d)
    put32(this.chBuf, h + 6, this.fightDmg[l])
  }

  /** Spacebar Jump: airborne for JUMP_TICKS (dodges Stadium Wave rings!). */
  onJump(l: i32): void {
    if (this.ghostUntil[l] !== 0 || this.tick < this.jumpCd[l]) {
      return
    }
    this.jumpUntil[l] = this.tick + JUMP_TICKS
    this.jumpCd[l] = this.tick + JUMP_COOLDOWN
    // pose 4 in bits 5..7 so nearby players see the leap with zero extra wire bytes
    this.flags[l] = toU8((toI32(this.flags[l]) & 0x1f) | (4 << 5))
    this.actUntil[l] = this.tick + JUMP_TICKS
  }

  /** Class Skills 2..4 (zero overhead during tide-bot runs). */
  onSkill(l: i32, slot: i32): void {
    if (this.ghostUntil[l] !== 0 || slot < 2 || slot > 4) {
      return
    }
    const si: i32 = l * 3 + (slot - 2)
    if (this.tick < this.skillCd[si]) {
      return
    }
    const cd: i32 = slot === 2 ? 80 : slot === 3 ? 100 : 200
    this.skillCd[si] = this.tick + cd
    const act: i32 = slot === 2 ? 2 : slot === 3 ? 5 : 3
    this.flags[l] = toU8((toI32(this.flags[l]) & 0x1f) | (act << 5))
    this.actUntil[l] = this.tick + (slot === 3 ? 8 : 12)
    if (slot === 3) {
      // Skill 3 Dash/Guard also gives brief airborne/invuln window over waves
      if (this.jumpUntil[l] < this.tick + 8) {
        this.jumpUntil[l] = this.tick + 8
      }
    }
    const b: Boss = this.boss
    if (!b.alive()) {
      return
    }
    const ex: f32 = this.px[l] - b.x
    const ey: f32 = this.py[l] - b.y
    const reach: f32 = BOSS_REACH * toF32(1.15)
    if (ex * ex + ey * ey > reach * reach) {
      return
    }
    let d: i32 = slot === 2 ? 24 : slot === 3 ? 8 : 65
    if (this.buffUntil[l] > this.tick && this.buffStacks[l] > 0) {
      d = toI32((d * (100 + this.buffStacks[l] * 15)) / 100)
    }
    this.dmgOut = this.dmgOut + toI64(d)
    this.fightDmg[l] = this.fightDmg[l] + toU32(d)
    this.rank(l)
    const h: i32 = this.frameAt(l, X_HIT, 4 + 2 + 4)
    if (h < 0) {
      return
    }
    put32(this.chBuf, h, toU32(0))
    put16(this.chBuf, h + 4, d)
    put32(this.chBuf, h + 6, this.fightDmg[l])
  }

  /** X_WAVE: u16 waveNo, f32 x, f32 y, u32 startTick, f32 speed. */
  waveTo(l: i32): void {
    const b: Boss = this.boss
    const f: i32 = this.frameAt(l, X_WAVE, 2 + 4 + 4 + 4 + 4)
    if (f < 0) {
      return
    }
    put16(this.chBuf, f, b.waveSeq)
    putF32(this.chBuf, f + 2, b.waveX)
    putF32(this.chBuf, f + 6, b.waveY)
    put32(this.chBuf, f + 10, toU32(b.waveStart))
    putF32(this.chBuf, f + 14, WAVE_SPEED)
  }

  /** X_BUFF: u8 stacks (0..5), u32 untilTick. */
  buffTo(l: i32): void {
    const f: i32 = this.frameAt(l, X_BUFF, 1 + 4)
    if (f < 0) {
      return
    }
    this.chBuf[f] = toU8(this.buffStacks[l])
    put32(this.chBuf, f + 1, toU32(this.buffUntil[l]))
  }

  /** Move player `l` into this worker's top fighters if their damage now earns it. */
  rank(l: i32): void {
    const top: i32[] = this.top
    const tlen: i32 = toI32(top.length)
    let at: i32 = -1
    for (let i: i32 = 0; i < MVP_N && i < tlen; i++) {
      if (top[i] === l) {
        at = i
      }
    }
    if (at < 0) {
      const last: i32 = top[MVP_N - 1]
      if (last >= 0 && this.fightDmg[last] >= this.fightDmg[l]) {
        return
      }
      at = MVP_N - 1
      top[at] = l
    }
    // bubble up
    while (at > 0 && at < tlen && (top[at - 1] < 0 || this.fightDmg[top[at - 1]] < this.fightDmg[l])) {
      top[at] = top[at - 1]
      top[at - 1] = l
      at = at - 1
    }
  }

  /** Set player `l`'s HP, their ghost and HP-quarter flag bits, and mark them to be told. */
  setHp(l: i32, hp: i32): void {
    this.hp[l] = hp
    let q: i32 = toI32(hp * 4 / HP_MAX)
    if (q > 3) {
      q = 3
    }
    const ghost: i32 = hp === 0 ? FL_GHOST : 0
    this.flags[l] = toU8((toI32(this.flags[l]) & 0xe3) | ghost | (q << 3))
    this.hpDirty[l] = 1
  }

  revive(l: i32): void {
    this.ghostUntil[l] = 0
    this.hurtBy[l] = 0
    this.setHp(l, HP_MAX)
  }

  /** ME: u8 hp, u16 ring that hurt (0 for a revive), u32 the tick a ghost revives on (0 alive). */
  meTo(l: i32): void {
    this.hpDirty[l] = 0
    const f: i32 = this.frameAt(l, X_ME, 1 + 2 + 4)
    if (f < 0) {
      return
    }
    this.chBuf[f] = toU8(this.hp[l])
    put16(this.chBuf, f + 1, this.hurtBy[l] & 0xffff)
    put32(this.chBuf, f + 3, toU32(this.ghostUntil[l]))
  }

  /** RING: u16 number, f32 x, f32 y, f32 radius, u32 the tick it hits. */
  ringTo(l: i32, i: i32): void {
    const b: Boss = this.boss
    const f: i32 = this.frameAt(l, X_RING, 2 + 4 + 4 + 4 + 4)
    if (f < 0) {
      return
    }
    put16(this.chBuf, f, b.ringNo[i] & 0xffff)
    putF32(this.chBuf, f + 2, b.ringX[i])
    putF32(this.chBuf, f + 6, b.ringY[i])
    putF32(this.chBuf, f + 10, b.ringR[i])
    put32(this.chBuf, f + 14, toU32(b.ringAt[i]))
  }

  /** BOSS_SPAWN: u32 id, u8 kind, f32 x, f32 y, u32 endTick. */
  bossSpawnTo(l: i32): void {
    const b: Boss = this.boss
    const f: i32 = this.frameAt(l, X_BOSS_SPAWN, 4 + 1 + 4 + 4 + 4)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, b.id)
    this.chBuf[f + 4] = toU8(b.kind)
    putF32(this.chBuf, f + 5, b.x)
    putF32(this.chBuf, f + 9, b.y)
    put32(this.chBuf, f + 13, toU32((b.period + 1) * HOT_EVERY))
  }

  /**
   * BOSS_END: u32 id, u8 how (0 killed, 1 escaped), u32 tick, then the top
   * fighters: u8 n, n x (u32 id, u32 damage, u8 name length, name).
   */
  bossEndTo(l: i32, how: i32): void {
    let plen: i32 = 4 + 1 + 4 + 1
    for (let i: i32 = 0; i < this.mvpN; i++) {
      plen = plen + 9 + this.mvpNameLen(i)
    }
    const f: i32 = this.frameAt(l, X_BOSS_END, plen)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, this.boss.id)
    this.chBuf[f + 4] = toU8(how)
    put32(this.chBuf, f + 5, toU32(this.tick))
    this.chBuf[f + 9] = toU8(this.mvpN)
    let o: i32 = f + 10
    for (let i: i32 = 0; i < this.mvpN; i++) {
      put32(this.chBuf, o, this.mvpId[i])
      put32(this.chBuf, o + 4, this.mvpDmg[i])
      const m: i32 = this.mvpNameLen(i)
      this.chBuf[o + 8] = toU8(m)
      const nc: i32 = toI32(this.mvpId[i] & toU32(0xffff)) * NAME_REC
      for (let c: i32 = 0; c < m; c++) {
        this.chBuf[o + 9 + c] = this.nameCache[nc + 5 + c]
      }
      o = o + 9 + m
    }
  }

  /** The cached name length of top fighter `i`, or 0 when the cache holds someone else. */
  mvpNameLen(i: i32): i32 {
    const g: i32 = toI32(this.mvpId[i] & toU32(0xffff))
    if (g >= this.gs || this.nameCacheId[g] !== this.mvpId[i]) {
      return 0
    }
    return toI32(this.nameCache[g * NAME_REC + 4])
  }

  /** RUMBLE: u8 nextKind, f32 x, f32 y, u32 landTick: where the next boss lands. */
  rumbleTo(l: i32, kind: i32): void {
    const f: i32 = this.frameAt(l, X_RUMBLE, 1 + 4 + 4 + 4)
    if (f < 0) {
      return
    }
    this.chBuf[f] = toU8(kind)
    putF32(this.chBuf, f + 1, toF32(this.hot.nextX))
    putF32(this.chBuf, f + 5, toF32(this.hot.nextY))
    put32(this.chBuf, f + 9, toU32((this.boss.period + 1) * HOT_EVERY))
  }

  /** INFO for the boss entity: its name. */
  bossInfoTo(l: i32): void {
    const name: string = bossName(this.boss.kind)
    const m: i32 = toI32(name.length)
    const f: i32 = this.frameAt(l, S_INFO, 4 + 1 + m)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, this.boss.id)
    this.chBuf[f + 4] = toU8(m)
    for (let i: i32 = 0; i < m; i++) {
      this.chBuf[f + 5 + i] = toU8(name.charCodeAt(i))
    }
  }

  reject(l: i32, op: i32, reason: i32): void {
    const f: i32 = this.frameAt(l, S_REJECT, 2)
    if (f < 0) {
      return
    }
    this.chBuf[f] = toU8(op)
    this.chBuf[f + 1] = toU8(reason)
  }

  hotspotTo(l: i32): void {
    const f: i32 = this.frameAt(l, S_HOTSPOT, 16)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, toU32(this.tick))
    putF32(this.chBuf, f + 4, toF32(this.hot.x))
    putF32(this.chBuf, f + 8, toF32(this.hot.y))
    putF32(this.chBuf, f + 12, toF32(HOT_RADIUS))
  }

  // ------------------------------------------------------------ reliable lane

  /** Seal player `l`'s open chunk as the next reliable message. */
  seal(l: i32): boolean {
    const c: i32 = this.relOpen[l]
    if (c < 0) {
      return true
    }
    this.relOpen[l] = -1
    if (this.relCount[l] >= RELQ) {
      this.chFree[this.chFreeN] = c
      this.chFreeN = this.chFreeN + 1
      return false
    }
    const seq: u32 = this.relNext[l]
    this.relNext[l] = seq + 1
    this.chSeq[c] = seq
    this.chSent[c] = -1
    const o: i32 = c * CHUNK
    put32(this.chBuf, o, seq)
    put16(this.chBuf, o + 4, this.chLen[c])
    this.relQ[l * RELQ + (this.relHead[l] + this.relCount[l]) % RELQ] = c
    this.relCount[l] = this.relCount[l] + 1
    return true
  }

  /**
   * Room for one frame of `plen` payload bytes in player `l`'s open chunk,
   * header written: the offset in chBuf where its payload goes, or -1 when the
   * player's backlog is full (the player is then dropped at the next tick).
   */
  frameAt(l: i32, op: i32, plen: i32): i32 {
    const fl: i32 = 3 + plen
    let c: i32 = this.relOpen[l]
    if (c >= 0 && this.chLen[c] + fl > REL_MAX) {
      if (!this.seal(l)) {
        this.overflow[l] = 1
        return -1
      }
      c = -1
    }
    if (c < 0) {
      if (this.chFreeN === 0 || this.relCount[l] >= RELQ) {
        this.overflow[l] = 1
        return -1
      }
      this.chFreeN = this.chFreeN - 1
      c = this.chFree[this.chFreeN]
      this.chLen[c] = 0
      this.relOpen[l] = c
    }
    const o: i32 = c * CHUNK + REL_HDR + this.chLen[c]
    put16(this.chBuf, o, fl - 2)
    this.chBuf[o + 2] = toU8(op)
    this.chLen[c] = this.chLen[c] + fl
    return o + 3
  }

  // ------------------------------------------------------------ the tick

  /** Phase A: move own players and publish their positions. */
  phaseA(): void {
    const par: i32 = this.tick & 1
    const po: u8[] = this.posOut
    const ohOff: i32 = (this.tick % HIST) * this.cap
    const ohx: f32[] = this.ownHistX
    const ohy: f32[] = this.ownHistY
    for (let l: i32 = 0; l < this.hw; l++) {
      const o: i32 = l * POS_REC
      const st: i32 = this.state[l]
      if (st === ST_JOINED) {
        if (this.actUntil[l] !== 0 && this.tick >= this.actUntil[l]) {
          this.actUntil[l] = 0
          this.flags[l] = toU8(toI32(this.flags[l]) & 0x1f)
        }
        if (this.ghostUntil[l] !== 0 && this.tick >= this.ghostUntil[l]) {
          this.revive(l)
        }
        const ddx: f32 = this.dx[l]
        const ddy: f32 = this.dy[l]
        if (ddx !== 0 || ddy !== 0) {
          const sp: f32 = this.sprintOn[l] !== 0 ? toF32(1.65) : toF32(1.0)
          this.px[l] = stepAxis(this.px[l], ddx * sp)
          this.py[l] = stepAxis(this.py[l], ddy * sp)
        }
        uncheckedSet(ohx, ohOff + l, this.px[l])
        uncheckedSet(ohy, ohOff + l, this.py[l])
        put32(po, o, this.sess[l])
        putF32(po, o + 4, this.px[l])
        putF32(po, o + 8, this.py[l])
        uncheckedSet(po, o + 12, this.flags[l])
        uncheckedSet(po, o + 13, toU8(1))
      } else {
        // keep the id of a slot in quarantine, so viewers can name it in LEAVE
        if (st === ST_FREE) {
          put32(po, o, 0)
        } else {
          put32(po, o, this.sess[l])
        }
        uncheckedSet(po, o + 13, toU8(0))
      }
    }
    this.region.write(this.lay.pos(par, this.me * this.cap), po, 0, this.hw * POS_REC)
    this.region.storeI32(HDR_HW + 8 * this.me, this.hw, RELEASE)
    this.region.storeI64(HDR_DMG + 8 * (16 * par + this.me), this.dmgOut, RELEASE)
    for (let i: i32 = 0; i < MVP_N; i++) {
      const l: i32 = this.top[i]
      let v: i64 = 0
      if (l >= 0 && this.state[l] === ST_JOINED) {
        v = (toI64(this.fightDmg[l]) << toI64(32)) | toI64(this.sess[l])
      }
      this.region.storeI64(HDR_MVP + 8 * (3 * (16 * par + this.me) + i), v, RELEASE)
    }
    if (this.chatPending !== 0) {
      this.region.write(this.lay.chat(par, this.me), this.chatOut, 0, CHAT_REC)
      this.region.addI32(HDR_CHAT_MASK + 4 * par, 1 << this.me, RELEASE)
      this.chatPending = 0
    }
  }

  barrier(): void {
    const target: i32 = (this.tick + 1) * this.lay.workers
    const v: i32 = this.region.addI32(HDR_ARRIVED, 1, SEQ_CST) + 1
    if (v >= target) {
      this.region.wake(HDR_ARRIVED, 1000)
      return
    }
    let cur: i32 = v
    let spins: i32 = 0
    while (cur < target) {
      if (spins < 200) {
        spins = spins + 1
      } else {
        this.region.waitI32(HDR_ARRIVED, cur, 20)
      }
      cur = this.region.loadI32(HDR_ARRIVED, ACQUIRE)
    }
  }

  /** Read every worker's positions into the world arrays and bucket them. */
  gather(): void {
    const par: i32 = this.tick & 1
    const cap: i32 = this.cap
    const gs: i32 = this.gs
    const curSlot: i32 = (this.tick % HIST) * gs
    const prevSlot: i32 = ((this.tick + HIST - 1) % HIST) * gs
    const hasPrev: boolean = this.tick > 0
    const rSlot: i32 = this.tick & 3
    const rBase: i32 = rSlot * gs
    let jn: i32 = 0
    let lvn: i32 = 0
    const hid: u32[] = this.histId
    const hx: f32[] = this.histX
    const hy: f32[] = this.histY
    const jtk: i32[] = this.joinTick
    const jring: i32[] = this.joinRing
    const lrid: u32[] = this.leaveRingId
    const lrg: i32[] = this.leaveRingG
    const st: i32[] = this.bstart
    for (let b: i32 = 0; b <= BUCKETS; b++) {
      uncheckedSet(st, b, 0)
    }
    for (let j: i32 = 0; j < this.lay.workers; j++) {
      const hw: i32 = this.region.loadI32(HDR_HW + 8 * j, ACQUIRE)
      const gBase: i32 = j * cap
      // slots past a worker's high-water mark were never written: clear them
      for (let l: i32 = hw; l < this.whw[j]; l++) {
        const g: i32 = gBase + l
        uncheckedSet(this.walive, g, toU8(0))
        uncheckedSet(this.wid, g, toU32(0))
        uncheckedSet(hid, curSlot + g, toU32(0))
        if (hasPrev) {
          const pid: u32 = uncheckedGet(hid, prevSlot + g)
          if (pid !== toU32(0)) {
            uncheckedSet(lrid, rBase + lvn, pid)
            uncheckedSet(lrg, rBase + lvn, g)
            lvn = lvn + 1
          }
        }
      }
      this.whw[j] = hw
      if (hw === 0) {
        continue
      }
      this.region.read(this.lay.pos(par, gBase), this.posIn, gBase * POS_REC, hw * POS_REC)
      const pin0: u8[] = this.posIn
      const wida: u32[] = this.wid
      const wal: u8[] = this.walive
      const wxa: f32[] = this.wx
      const wya: f32[] = this.wy
      const wfla: u8[] = this.wfl
      const gca: i32[] = this.gcell
      const ncid: u32[] = this.nameCacheId
      for (let l: i32 = 0; l < hw; l++) {
        const g: i32 = gBase + l
        const o: i32 = g * POS_REC
        const id: u32 = get32(pin0, o)
        uncheckedSet(wida, g, id)
        const alive: u8 = uncheckedGet(pin0, o + 13)
        uncheckedSet(wal, g, alive)
        const pid: u32 = hasPrev ? uncheckedGet(hid, prevSlot + g) : toU32(0)
        if (alive === 0) {
          uncheckedSet(hid, curSlot + g, toU32(0))
          if (pid !== toU32(0)) {
            uncheckedSet(lrid, rBase + lvn, pid)
            uncheckedSet(lrg, rBase + lvn, g)
            lvn = lvn + 1
          }
          continue
        }
        const x: f32 = getF32(pin0, o + 4)
        const y: f32 = getF32(pin0, o + 8)
        uncheckedSet(wxa, g, x)
        uncheckedSet(wya, g, y)
        uncheckedSet(wfla, g, uncheckedGet(pin0, o + 12))
        uncheckedSet(hid, curSlot + g, id)
        uncheckedSet(hx, curSlot + g, x)
        uncheckedSet(hy, curSlot + g, y)
        if (pid !== id) {
          uncheckedSet(jtk, g, this.tick)
          uncheckedSet(jring, rBase + jn, g)
          jn = jn + 1
          if (pid !== toU32(0)) {
            uncheckedSet(lrid, rBase + lvn, pid)
            uncheckedSet(lrg, rBase + lvn, g)
            lvn = lvn + 1
          }
        }
        const b: i32 = cellOf(y) * GRID + cellOf(x)
        uncheckedSet(gca, g, b)
        uncheckedSet(st, b + 1, uncheckedGet(st, b + 1) + 1)
        if (uncheckedGet(ncid, g) !== id) {
          this.region.read(this.lay.name(g), this.nameCache, g * NAME_REC, NAME_REC)
          uncheckedSet(ncid, g, id)
        }
      }
    }
    this.joinRingN[rSlot] = jn
    this.leaveRingN[rSlot] = lvn
    // inclusive prefix sums: st[b + 1] is the end of bucket b, then a
    // scatter from the back leaves st[b] at bucket b's start
    for (let b: i32 = 0; b < BUCKETS; b++) {
      uncheckedSet(st, b + 1, uncheckedGet(st, b + 1) + uncheckedGet(st, b))
    }
    const total: i32 = uncheckedGet(st, BUCKETS)
    const pin: u8[] = this.posIn
    const grec: u8[] = this.grec
    const gxa: f32[] = this.gx
    const gya: f32[] = this.gy
    const gsl: i32[] = this.gslot
    const wal2: u8[] = this.walive
    const wxa2: f32[] = this.wx
    const wya2: f32[] = this.wy
    const gca2: i32[] = this.gcell
    for (let j: i32 = this.lay.workers - 1; j >= 0; j--) {
      const gBase: i32 = j * cap
      for (let l: i32 = this.whw[j] - 1; l >= 0; l--) {
        const g: i32 = gBase + l
        if (uncheckedGet(wal2, g) === 0) {
          continue
        }
        const x: f32 = uncheckedGet(wxa2, g)
        const y: f32 = uncheckedGet(wya2, g)
        const b: i32 = uncheckedGet(gca2, g)
        const at: i32 = uncheckedGet(st, b + 1) - 1
        uncheckedSet(st, b + 1, at)
        uncheckedSet(gxa, at, x)
        uncheckedSet(gya, at, y)
        uncheckedSet(gsl, at, g)
        // a STATE record is the first 13 bytes of the position record
        copyBytes(grec, at * 13, pin, g * POS_REC, 13)
      }
    }
    // now st[b + 1] is bucket b's start; shift down so st[b] is
    for (let b: i32 = 0; b < BUCKETS; b++) {
      uncheckedSet(st, b, uncheckedGet(st, b + 1))
    }
    uncheckedSet(st, BUCKETS, total)
    this.gatherBoss(par)
    if (this.me === 0) {
      this.region.storeI32(HDR_CHAT_MASK + 4 * (par ^ 1), 0, RELEASE)
    }
    const cmask: i32 = this.region.loadI32(HDR_CHAT_MASK + 4 * par, ACQUIRE)
    let cn: i32 = 0
    if (cmask !== 0) {
      for (let j: i32 = 0; j < this.lay.workers; j++) {
        if ((cmask & (1 << j)) !== 0) {
          const co: i32 = cn * CHAT_REC
          this.region.read(this.lay.chat(par, j), this.chatIn, co, CHAT_REC)
          this.chatX[cn] = getF32(this.chatIn, co + 4)
          this.chatY[cn] = getF32(this.chatIn, co + 8)
          cn = cn + 1
        }
      }
    }
    this.chatCount = cn
  }

  /** Everyone's damage this tick, the boss's step, and his STATE record. */
  gatherBoss(par: i32): void {
    let all: i64 = 0
    for (let j: i32 = 0; j < this.lay.workers; j++) {
      all = all + this.region.loadI64(HDR_DMG + 8 * (16 * par + j), ACQUIRE)
    }
    const b: Boss = this.boss
    const before: i32 = b.period
    this.bossEv = b.update(this.tick, all, this.hot.x, this.hot.y)
    if (b.period !== before) {
      // a new boss: fights start over and every ghost rises
      for (let i: i32 = 0; i < MVP_N; i++) {
        this.top[i] = -1
      }
      for (let l: i32 = 0; l < this.hw; l++) {
        this.fightDmg[l] = 0
        if (this.state[l] === ST_JOINED && (this.ghostUntil[l] !== 0 || this.hp[l] < HP_MAX)) {
          this.revive(l)
        }
      }
    }
    if ((this.bossEv & EV_RESOLVE) !== 0) {
      this.resolveRings()
    }
    if (b.alive() && b.waveStart > 0) {
      this.resolveWave()
    }
    if ((this.bossEv & (EV_KILL | EV_ESCAPE)) !== 0) {
      this.mergeMvp(par)
    }
    if ((this.bossEv & EV_RUMBLE) !== 0) {
      this.hot.peek()
    }
    if (this.me === 0 && (this.bossEv & (EV_SPAWN | EV_KILL | EV_ESCAPE)) !== 0) {
      const what: string = (this.bossEv & EV_KILL) !== 0 ? "killed" : ((this.bossEv & EV_ESCAPE) !== 0 ? "escaped" : "landed")
      console.error(`boss t${this.tick} ${bossName(b.kind)} ${what} at ${toI32(b.x)},${toI32(b.y)}: damage ${b.dmg} of ${b.maxHp}, rings ${b.ringSeq}`)
      for (let i: i32 = 0; i < this.mvpN && (this.bossEv & EV_SPAWN) === 0; i++) {
        console.error(`  mvp ${i + 1}: id ${this.mvpId[i]} damage ${this.mvpDmg[i]}`)
      }
    }
    const o: i32 = this.bossRec * 13
    put32(this.grec, o, b.id)
    putF32(this.grec, o + 4, b.x)
    putF32(this.grec, o + 8, b.y)
    this.grec[o + 12] = b.flags
  }

  /** Hurt this worker's players standing in the rings that hit this tick. */
  resolveRings(): void {
    const b: Boss = this.boss
    const hurt: i32 = this.tick % HOT_EVERY >= ENRAGE_AT ? RING_HURT_ENRAGED : RING_HURT
    for (let i: i32 = 0; i < RING_MAX; i++) {
      if (b.ringAt[i] !== this.tick) {
        continue
      }
      const cx: f32 = b.ringX[i]
      const cy: f32 = b.ringY[i]
      const r2: f32 = b.ringR[i] * b.ringR[i]
      for (let l: i32 = 0; l < this.hw; l++) {
        if (this.state[l] !== ST_JOINED || this.ghostUntil[l] !== 0) {
          continue
        }
        const ex: f32 = this.px[l] - cx
        const ey: f32 = this.py[l] - cy
        if (ex * ex + ey * ey > r2) {
          continue
        }
        let hp: i32 = this.hp[l] - hurt
        if (hp <= 0) {
          hp = 0
          this.ghostUntil[l] = this.tick + GHOST_TICKS
          if (this.buffStacks[l] > 0) {
            this.buffStacks[l] = 0
            this.buffUntil[l] = 0
            this.buffTo(l)
          }
        }
        this.hurtBy[l] = b.ringNo[i]
        this.setHp(l, hp)
      }
    }
  }

  /** Expanding Stadium Wave ring: hurts grounded players at |dist - r| <= WAVE_THICK; jumping dodges it! */
  resolveWave(): void {
    const b: Boss = this.boss
    const age: i32 = this.tick - b.waveStart
    if (age < 1) {
      return
    }
    const r: f32 = toF32(age) * WAVE_SPEED
    if (r > WAVE_MAX_R) {
      return
    }
    const rLo: f32 = r > WAVE_THICK ? r - WAVE_THICK : toF32(0)
    const rHi: f32 = r + WAVE_THICK
    const rLo2: f32 = rLo * rLo
    const rHi2: f32 = rHi * rHi
    const cx: f32 = b.waveX
    const cy: f32 = b.waveY
    const wseq: i32 = b.waveSeq
    for (let l: i32 = 0; l < this.hw; l++) {
      if (this.state[l] !== ST_JOINED || this.ghostUntil[l] !== 0 || this.waveHit[l] === wseq) {
        continue
      }
      if (this.jumpUntil[l] >= this.tick) {
        // Player leaped over the shockwave ring!
        continue
      }
      const ex: f32 = this.px[l] - cx
      const ey: f32 = this.py[l] - cy
      const d2: f32 = ex * ex + ey * ey
      if (d2 < rLo2 || d2 > rHi2) {
        continue
      }
      // Line-of-Sight cover check: 4 Runic Aegis Monoliths at R = 215u (45, 135, 225, 315 deg) block the wave behind them!
      if (d2 > toF32(205.0 * 205.0)) {
        const ax: f32 = ex < toF32(0) ? -ex : ex
        const ay: f32 = ey < toF32(0) ? -ey : ey
        // Distance to the 45-degree diagonal ray (|ax - ay| / sqrt(2)) <= 28u -> tucked behind an Aegis Monolith!
        const diff: f32 = ax - ay
        const adiff: f32 = diff < toF32(0) ? -diff : diff
        if (adiff <= toF32(39.6)) {
          continue
        }
      }
      this.waveHit[l] = wseq
      let hp: i32 = this.hp[l] - WAVE_HURT
      if (hp <= 0) {
        hp = 0
        this.ghostUntil[l] = this.tick + GHOST_TICKS
        if (this.buffStacks[l] > 0) {
          this.buffStacks[l] = 0
          this.buffUntil[l] = 0
          this.buffTo(l)
        }
      }
      this.hurtBy[l] = wseq
      this.setHp(l, hp)
    }
  }

  /** The whole server's top fighters, from every worker's published three. */
  mergeMvp(par: i32): void {
    this.mvpN = 0
    for (let j: i32 = 0; j < this.lay.workers; j++) {
      for (let i: i32 = 0; i < MVP_N; i++) {
        const v: i64 = this.region.loadI64(HDR_MVP + 8 * (3 * (16 * par + j) + i), ACQUIRE)
        if (v === toI64(0)) {
          continue
        }
        const id: u32 = toU32(toU64(v) & LOW32)
        const d: u32 = toU32(v >> toI64(32))
        if (d === toU32(0)) {
          continue
        }
        // insert in order, highest damage first; ties keep the lower worker
        let at: i32 = this.mvpN
        while (at > 0 && this.mvpDmg[at - 1] < d) {
          at = at - 1
        }
        if (at >= MVP_N) {
          continue
        }
        let k: i32 = this.mvpN < MVP_N ? this.mvpN : MVP_N - 1
        while (k > at) {
          this.mvpId[k] = this.mvpId[k - 1]
          this.mvpDmg[k] = this.mvpDmg[k - 1]
          k = k - 1
        }
        this.mvpId[at] = id
        this.mvpDmg[at] = d
        if (this.mvpN < MVP_N) {
          this.mvpN = this.mvpN + 1
        }
      }
    }
  }

  /** Phase B: every own player's view, packed and sent. */
  phaseB(): void {
    const hotMoved: boolean = this.tick > 0 && this.tick % HOT_EVERY === 0
    const rumbleKind: i32 = bossKind(this.cfg.seed, this.boss.period + 1)
    for (let l: i32 = 0; l < this.hw; l++) {
      const st: i32 = this.state[l]
      if (st === ST_QUARANTINE) {
        if (this.tick >= this.quarUntil[l]) {
          this.state[l] = ST_FREE
          this.freeList[this.freeN] = l
          this.freeN = this.freeN + 1
        }
        continue
      }
      if (st === ST_FREE) {
        continue
      }
      if (this.tick - this.lastRx[l] > TIMEOUT_TICKS) {
        this.close(l)
        continue
      }
      if (st !== ST_JOINED) {
        continue
      }
      if (hotMoved) {
        this.hotspotTo(l)
      }
      const ev: i32 = this.bossEv
      if (ev !== 0) {
        if ((ev & EV_SPAWN) !== 0) {
          this.bossSpawnTo(l)
        }
        if ((ev & EV_KILL) !== 0) {
          this.bossEndTo(l, 0)
          if (this.fightDmg[l] > toU32(0)) {
            let stks: i32 = this.buffUntil[l] > this.tick ? this.buffStacks[l] + 1 : 1
            if (stks > BUFF_MAX) {
              stks = BUFF_MAX
            }
            this.buffStacks[l] = stks
            this.buffUntil[l] = this.tick + BUFF_TICKS
            this.buffTo(l)
          }
        }
        if ((ev & EV_ESCAPE) !== 0) {
          this.bossEndTo(l, 1)
        }
        if ((ev & EV_RUMBLE) !== 0) {
          this.rumbleTo(l, rumbleKind)
        }
        if ((ev & EV_RING) !== 0) {
          const ri: i32 = this.boss.ringNew
          const ex: f32 = this.px[l] - this.boss.ringX[ri]
          const ey: f32 = this.py[l] - this.boss.ringY[ri]
          if (ex * ex + ey * ey <= RING_SEE * RING_SEE) {
            this.ringTo(l, ri)
          }
        }
        if ((ev & EV_WAVE) !== 0) {
          const ex: f32 = this.px[l] - this.boss.waveX
          const ey: f32 = this.py[l] - this.boss.waveY
          if (ex * ex + ey * ey <= RING_SEE * RING_SEE) {
            this.waveTo(l)
          }
        }
      }
      if (this.hpDirty[l] !== 0) {
        this.meTo(l)
      }
      if (this.chatCount > 0) {
        const px: f32 = this.px[l]
        const py: f32 = this.py[l]
        for (let ci: i32 = 0; ci < this.chatCount; ci++) {
          const ex: f32 = px - this.chatX[ci]
          const ey: f32 = py - this.chatY[ci]
          if (ex * ex + ey * ey <= toF32(22500)) {
            this.chatTo(l, ci)
          }
        }
      }
      this.view(l)
      if (this.overflow[l] !== 0 || !this.seal(l)) {
        this.close(l)
        continue
      }
      this.send(l)
    }
    this.flushAll()
    // the high-water mark falls back past freed slots at the end
    while (this.hw > 0 && this.state[this.hw - 1] === ST_FREE) {
      this.hw = this.hw - 1
    }
  }

  infoTo(l: i32, g: i32): void {
    const nc: i32 = g * NAME_REC
    const m: i32 = toI32(this.nameCache[nc + 4])
    const f: i32 = this.frameAt(l, S_INFO, 4 + 1 + m)
    if (f < 0) {
      return
    }
    put32(this.chBuf, f, this.wid[g])
    this.chBuf[f + 4] = toU8(m)
    for (let i: i32 = 0; i < m; i++) {
      this.chBuf[f + 5 + i] = this.nameCache[nc + 5 + i]
    }
  }

  /** True if player `g` (with `id`) was within 50u of viewer `l` on any light tick in `[fromT, toT)`. */
  seenNear(l: i32, g: i32, id: u32, fromT: i32, toT: i32): boolean {
    const gs: i32 = this.gs
    const cap: i32 = this.cap
    const hid: u32[] = this.histId
    const hx: f32[] = this.histX
    const hy: f32[] = this.histY
    const ohx: f32[] = this.ownHistX
    const ohy: f32[] = this.ownHistY
    for (let s: i32 = fromT; s < toT; s++) {
      const slot: i32 = s % HIST
      const ho: i32 = slot * gs + g
      if (uncheckedGet(hid, ho) !== id) {
        continue
      }
      const dx: f32 = uncheckedGet(hx, ho) - uncheckedGet(ohx, slot * cap + l)
      const dy: f32 = uncheckedGet(hy, ho) - uncheckedGet(ohy, slot * cap + l)
      if (dx * dx + dy * dy <= toF32(2500)) {
        return true
      }
    }
    return false
  }

  view(l: i32): void {
    const NEAR2: f32 = 2500
    const AOI2: f32 = 22500
    const self: i32 = this.me * this.cap + l
    const x: f32 = this.px[l]
    const y: f32 = this.py[l]
    const heavy: boolean = (l & 3) === (this.tick & 3)
    const ft: i32 = this.lastFullTick[l]
    const jtOwn: i32 = this.ownJoinTick[l]
    const st: i32[] = this.bstart
    const gxa: f32[] = this.gx
    const gya: f32[] = this.gy
    const gsl: i32[] = this.gslot
    const wida: u32[] = this.wid
    const hid: u32[] = this.histId
    const hx: f32[] = this.histX
    const hy: f32[] = this.histY
    const rStart: i32[] = this.runStart
    const rLen: i32[] = this.runLen
    const leaves: u32[] = this.leaves
    let rn: i32 = 0
    let en: i32 = 0
    let ln: i32 = 0
    const cr: i32 = cellOf(y)
    const cc: i32 = cellOf(x)

    if (!heavy) {
      // LIGHT TICK (75% of viewers): only scan <= 50u!
      const r0: i32 = cellOf(y - toF32(50))
      const r1: i32 = cellOf(y + toF32(50))
      const lightFrom: i32 = ft >= 0 ? ft + 1 : jtOwn
      for (let r: i32 = r0; r <= r1; r++) {
        const ry0: f32 = toF32(r) * CELL
        const ry1: f32 = ry0 + CELL
        let ndy: f32 = 0
        if (y < ry0) {
          ndy = ry0 - y
        } else if (y > ry1) {
          ndy = y - ry1
        }
        const rem2: f32 = NEAR2 - ndy * ndy
        if (rem2 < toF32(0)) {
          continue
        }
        const maxDx: f32 = toF32(Math.sqrt(toF64(rem2)))
        const c0: i32 = cellOf(x - maxDx)
        const c1: i32 = cellOf(x + maxDx)
        const fdy0: f32 = y - ry0 < toF32(0) ? ry0 - y : y - ry0
        const fdy1: f32 = y - ry1 < toF32(0) ? ry1 - y : y - ry1
        const farDy: f32 = fdy0 > fdy1 ? fdy0 : fdy1
        const farDy2: f32 = farDy * farDy
        const rowBase: i32 = r * GRID
        for (let c: i32 = c0; c <= c1; c++) {
          const a: i32 = uncheckedGet(st, rowBase + c)
          const b: i32 = uncheckedGet(st, rowBase + c + 1)
          if (a === b) {
            continue
          }
          const cx0: f32 = toF32(c) * CELL
          const cx1: f32 = cx0 + CELL
          const fdx0: f32 = x - cx0 < toF32(0) ? cx0 - x : x - cx0
          const fdx1: f32 = x - cx1 < toF32(0) ? cx1 - x : x - cx1
          const farDx: f32 = fdx0 > fdx1 ? fdx0 : fdx1
          const whole: boolean = farDx * farDx + farDy2 <= NEAR2
          if (whole && (r !== cr || c !== cc)) {
            // Entire cell is <= 50u and doesn't contain self: emit as 1 contiguous run!
            if (rn > 0 && uncheckedGet(rStart, rn - 1) + uncheckedGet(rLen, rn - 1) === a) {
              uncheckedSet(rLen, rn - 1, uncheckedGet(rLen, rn - 1) + (b - a))
            } else {
              uncheckedSet(rStart, rn, a)
              uncheckedSet(rLen, rn, b - a)
              rn = rn + 1
            }
            en = en + (b - a)
            if (ft < 0) {
              for (let k: i32 = a; k < b; k++) {
                const g: i32 = uncheckedGet(gsl, k)
                const id: u32 = uncheckedGet(wida, g)
                if (!this.seenNear(l, g, id, lightFrom, this.tick)) {
                  this.infoTo(l, g)
                }
              }
            }
          } else {
            for (let k: i32 = a; k < b; k++) {
              if (!whole) {
                const ex: f32 = uncheckedGet(gxa, k) - x
                const ey: f32 = uncheckedGet(gya, k) - y
                if (ex * ex + ey * ey > NEAR2) {
                  continue
                }
              }
              const g: i32 = uncheckedGet(gsl, k)
              if (g === self) {
                continue
              }
              if (ft < 0) {
                const id: u32 = uncheckedGet(wida, g)
                if (!this.seenNear(l, g, id, lightFrom, this.tick)) {
                  this.infoTo(l, g)
                }
              }
              if (rn > 0 && uncheckedGet(rStart, rn - 1) + uncheckedGet(rLen, rn - 1) === k) {
                uncheckedSet(rLen, rn - 1, uncheckedGet(rLen, rn - 1) + 1)
              } else {
                uncheckedSet(rStart, rn, k)
                uncheckedSet(rLen, rn, 1)
                rn = rn + 1
              }
              en = en + 1
            }
          }
        }
      }
      // If viewer already had a full tick (ft >= 0), the ONLY players who can be new in <= 50u are recent joins (joinTick > ft)!
      if (ft >= 0 && (this.joinRingN[0] + this.joinRingN[1] + this.joinRingN[2] + this.joinRingN[3]) > 0) {
        const gs: i32 = this.gs
        const jring: i32[] = this.joinRing
        const wxa: f32[] = this.wx
        const wya: f32[] = this.wy
        const wal: u8[] = this.walive
        const jtk: i32[] = this.joinTick
        for (let s: i32 = ft + 1; s <= this.tick; s++) {
          const rs: i32 = s & 3
          const jcnt: i32 = this.joinRingN[rs]
          const rb: i32 = rs * gs
          for (let qi: i32 = 0; qi < jcnt; qi++) {
            const g: i32 = uncheckedGet(jring, rb + qi)
            if (g === self || uncheckedGet(wal, g) === 0 || uncheckedGet(jtk, g) !== s) {
              continue
            }
            const ex: f32 = uncheckedGet(wxa, g) - x
            const ey: f32 = uncheckedGet(wya, g) - y
            if (ex * ex + ey * ey <= NEAR2) {
              const id: u32 = uncheckedGet(wida, g)
              if (!this.seenNear(l, g, id, lightFrom, this.tick)) {
                this.infoTo(l, g)
              }
            }
          }
        }
      }
    } else {
      // HEAVY TICK (25% of viewers): full 150u AOI + whole-cell contiguous copy + history-based INFO & LEAVE!
      const hasOld: boolean = ft >= 0
      const oldSlot: i32 = hasOld ? ft % HIST : 0
      const oldOff: i32 = oldSlot * this.gs
      const oldX: f32 = hasOld ? uncheckedGet(this.ownHistX, oldSlot * this.cap + l) : x
      const oldY: f32 = hasOld ? uncheckedGet(this.ownHistY, oldSlot * this.cap + l) : y
      const lightFrom: i32 = hasOld ? ft + 1 : jtOwn
      const vdx: f32 = x - oldX
      const vdy: f32 = y - oldY
      const vMove: f32 = hasOld ? toF32(Math.sqrt(toF64(vdx * vdx + vdy * vdy))) : toF32(0)
      const otherMax: f32 = toF32(20.1)
      const scanR: f32 = hasOld ? toF32(150) + vMove + otherMax : toF32(150)
      const scanR2: f32 = scanR * scanR
      const r0: i32 = cellOf(y - scanR)
      const r1: i32 = cellOf(y + scanR)
      const safeR: f32 = toF32(150) - vMove - otherMax
      const safeIn2: f32 = safeR > toF32(0) ? safeR * safeR : toF32(0)

      for (let r: i32 = r0; r <= r1; r++) {
        const ry0: f32 = toF32(r) * CELL
        const ry1: f32 = ry0 + CELL
        let ndy: f32 = 0
        if (y < ry0) {
          ndy = ry0 - y
        } else if (y > ry1) {
          ndy = y - ry1
        }
        const rem2: f32 = scanR2 - ndy * ndy
        if (rem2 < toF32(0)) {
          continue
        }
        const maxDx: f32 = toF32(Math.sqrt(toF64(rem2)))
        const c0: i32 = cellOf(x - maxDx)
        const c1: i32 = cellOf(x + maxDx)
        const ndy2: f32 = ndy * ndy
        const fdy0: f32 = y - ry0 < toF32(0) ? ry0 - y : y - ry0
        const fdy1: f32 = y - ry1 < toF32(0) ? ry1 - y : y - ry1
        const farDy: f32 = fdy0 > fdy1 ? fdy0 : fdy1
        const farDy2: f32 = farDy * farDy
        const rowBase: i32 = r * GRID

        for (let c: i32 = c0; c <= c1; c++) {
          const a: i32 = uncheckedGet(st, rowBase + c)
          const b: i32 = uncheckedGet(st, rowBase + c + 1)
          if (a === b) {
            continue
          }
          const cx0: f32 = toF32(c) * CELL
          const cx1: f32 = cx0 + CELL
          let ndx: f32 = 0
          if (x < cx0) {
            ndx = cx0 - x
          } else if (x > cx1) {
            ndx = x - cx1
          }
          const nearD2: f32 = ndx * ndx + ndy2
          if (nearD2 > scanR2) {
            continue
          }
          const fdx0: f32 = x - cx0 < toF32(0) ? cx0 - x : x - cx0
          const fdx1: f32 = x - cx1 < toF32(0) ? cx1 - x : x - cx1
          const farDx: f32 = fdx0 > fdx1 ? fdx0 : fdx1
          const farD2: f32 = farDx * farDx + farDy2

          if (farD2 <= AOI2) {
            // WHOLLY INSIDE 150u! Emit ENTIRE cell as 1 contiguous run (zero per-player distance checks!)
            if (r === cr && c === cc) {
              // Split around self
              for (let k: i32 = a; k < b; k++) {
                const g: i32 = uncheckedGet(gsl, k)
                if (g === self) {
                  continue
                }
                if (rn > 0 && uncheckedGet(rStart, rn - 1) + uncheckedGet(rLen, rn - 1) === k) {
                  uncheckedSet(rLen, rn - 1, uncheckedGet(rLen, rn - 1) + 1)
                } else {
                  uncheckedSet(rStart, rn, k)
                  uncheckedSet(rLen, rn, 1)
                  rn = rn + 1
                }
                en = en + 1
              }
            } else {
              if (rn > 0 && uncheckedGet(rStart, rn - 1) + uncheckedGet(rLen, rn - 1) === a) {
                uncheckedSet(rLen, rn - 1, uncheckedGet(rLen, rn - 1) + (b - a))
              } else {
                uncheckedSet(rStart, rn, a)
                uncheckedSet(rLen, rn, b - a)
                rn = rn + 1
              }
              en = en + (b - a)
            }
            // INFO check: ZERO work if hasOld && farD2 <= safeIn2 (110u)!
            if (!hasOld) {
              for (let k: i32 = a; k < b; k++) {
                const g: i32 = uncheckedGet(gsl, k)
                if (g === self) {
                  continue
                }
                const id: u32 = uncheckedGet(wida, g)
                if (!this.seenNear(l, g, id, lightFrom, this.tick)) {
                  this.infoTo(l, g)
                }
              }
            } else if (farD2 > safeIn2) {
              for (let k: i32 = a; k < b; k++) {
                const g: i32 = uncheckedGet(gsl, k)
                const id: u32 = uncheckedGet(wida, g)
                const ho: i32 = oldOff + g
                if (uncheckedGet(hid, ho) === id) {
                  const odx: f32 = uncheckedGet(hx, ho) - oldX
                  const ody: f32 = uncheckedGet(hy, ho) - oldY
                  if (odx * odx + ody * ody > AOI2) {
                    this.infoTo(l, g)
                  }
                }
              }
            }
          } else if (nearD2 <= AOI2) {
            // BOUNDARY CELL (straddles 150u): per-player check for STATE + INFO + LEAVE
            for (let k: i32 = a; k < b; k++) {
              const ex: f32 = uncheckedGet(gxa, k) - x
              const ey: f32 = uncheckedGet(gya, k) - y
              const d2: f32 = ex * ex + ey * ey
              const g: i32 = uncheckedGet(gsl, k)
              const id: u32 = uncheckedGet(wida, g)
              if (d2 <= AOI2) {
                if (rn > 0 && uncheckedGet(rStart, rn - 1) + uncheckedGet(rLen, rn - 1) === k) {
                  uncheckedSet(rLen, rn - 1, uncheckedGet(rLen, rn - 1) + 1)
                } else {
                  uncheckedSet(rStart, rn, k)
                  uncheckedSet(rLen, rn, 1)
                  rn = rn + 1
                }
                en = en + 1
                if (!hasOld) {
                  if (!this.seenNear(l, g, id, lightFrom, this.tick)) {
                    this.infoTo(l, g)
                  }
                } else {
                  const ho: i32 = oldOff + g
                  if (uncheckedGet(hid, ho) === id) {
                    const odx: f32 = uncheckedGet(hx, ho) - oldX
                    const ody: f32 = uncheckedGet(hy, ho) - oldY
                    if (odx * odx + ody * ody > AOI2) {
                      this.infoTo(l, g)
                    }
                  }
                }
              } else if (hasOld) {
                const ho: i32 = oldOff + g
                if (uncheckedGet(hid, ho) === id) {
                  const odx: f32 = uncheckedGet(hx, ho) - oldX
                  const ody: f32 = uncheckedGet(hy, ho) - oldY
                  if (odx * odx + ody * ody <= AOI2) {
                    uncheckedSet(leaves, ln, id)
                    ln = ln + 1
                  }
                }
              }
            }
          } else if (hasOld) {
            // OUTER LEAVE RING (150u .. 190u): check if anyone was <= 150u at t-4
            for (let k: i32 = a; k < b; k++) {
              const g: i32 = uncheckedGet(gsl, k)
              const id: u32 = uncheckedGet(wida, g)
              const ho: i32 = oldOff + g
              if (uncheckedGet(hid, ho) === id) {
                const odx: f32 = uncheckedGet(hx, ho) - oldX
                const ody: f32 = uncheckedGet(hy, ho) - oldY
                if (odx * odx + ody * ody <= AOI2) {
                  uncheckedSet(leaves, ln, id)
                  ln = ln + 1
                }
              }
            }
          }
        }
      }

      // Recent joins & disconnects over (ft, this.tick]
      if (hasOld && (this.joinRingN[0] + this.joinRingN[1] + this.joinRingN[2] + this.joinRingN[3] + this.leaveRingN[0] + this.leaveRingN[1] + this.leaveRingN[2] + this.leaveRingN[3]) > 0) {
        const gs: i32 = this.gs
        const jring: i32[] = this.joinRing
        const lrid: u32[] = this.leaveRingId
        const lrg: i32[] = this.leaveRingG
        const wxa: f32[] = this.wx
        const wya: f32[] = this.wy
        const wal: u8[] = this.walive
        const jtk: i32[] = this.joinTick
        for (let s: i32 = ft + 1; s <= this.tick; s++) {
          const rs: i32 = s & 3
          const rb: i32 = rs * gs
          const jcnt: i32 = this.joinRingN[rs]
          for (let qi: i32 = 0; qi < jcnt; qi++) {
            const g: i32 = uncheckedGet(jring, rb + qi)
            if (g === self || uncheckedGet(wal, g) === 0 || uncheckedGet(jtk, g) !== s) {
              continue
            }
            const ex: f32 = uncheckedGet(wxa, g) - x
            const ey: f32 = uncheckedGet(wya, g) - y
            if (ex * ex + ey * ey <= AOI2) {
              const id: u32 = uncheckedGet(wida, g)
              if (!this.seenNear(l, g, id, lightFrom, this.tick)) {
                this.infoTo(l, g)
              }
            }
          }
          const lcnt: i32 = this.leaveRingN[rs]
          for (let qi: i32 = 0; qi < lcnt; qi++) {
            const deadId: u32 = uncheckedGet(lrid, rb + qi)
            const deadG: i32 = uncheckedGet(lrg, rb + qi)
            const ho: i32 = oldOff + deadG
            if (uncheckedGet(hid, ho) === deadId) {
              const odx: f32 = uncheckedGet(hx, ho) - oldX
              const ody: f32 = uncheckedGet(hy, ho) - oldY
              if (odx * odx + ody * ody <= AOI2) {
                uncheckedSet(leaves, ln, deadId)
                ln = ln + 1
              }
            } else if (this.seenNear(l, deadG, deadId, lightFrom, s)) {
              uncheckedSet(leaves, ln, deadId)
              ln = ln + 1
            }
          }
        }
      }
      this.lastFullTick[l] = this.tick
    }

    // the boss: in view like a player, a new entity each period
    {
      const b: Boss = this.boss
      const bseen: u32 = this.bossSeen[l]
      if (bseen !== 0 && bseen !== b.id) {
        uncheckedSet(leaves, ln, bseen)
        ln = ln + 1
        this.bossSeen[l] = 0
      }
      const ex: f32 = b.x - x
      const ey: f32 = b.y - y
      const d2: f32 = ex * ex + ey * ey
      const had: boolean = this.bossSeen[l] === b.id
      if (d2 <= NEAR2 || (heavy && d2 <= AOI2)) {
        if (!had) {
          this.bossSeen[l] = b.id
          this.bossInfoTo(l)
        }
        uncheckedSet(rStart, rn, this.bossRec)
        uncheckedSet(rLen, rn, 1)
        rn = rn + 1
        en = en + 1
      } else if (heavy && had && d2 > AOI2) {
        uncheckedSet(leaves, ln, b.id)
        ln = ln + 1
        this.bossSeen[l] = 0
      }
    }
    this.runN = rn
    this.emitN = en
    this.leavesN = ln
    // LEAVE frames, at most 300 ids each
    let i: i32 = 0
    while (i < ln) {
      let n: i32 = ln - i
      if (n > 300) {
        n = 300
      }
      const f: i32 = this.frameAt(l, S_LEAVE, 6 + 4 * n)
      if (f < 0) {
        return
      }
      put32(this.chBuf, f, toU32(this.tick))
      put16(this.chBuf, f + 4, n)
      for (let q: i32 = 0; q < n; q++) {
        put32(this.chBuf, f + 6 + 4 * q, uncheckedGet(leaves, i + q))
      }
      i = i + n
    }
  }

  /** Pack player `l`'s tick: reliable messages, STATE, TICK_END; one GSO send. */
  send(l: i32): void {
    if (this.ob >= OUT_FLUSH_AT) {
      this.flushAll()
    }
    const out: u8[] = this.out
    const b: i32 = this.ob
    let seg: i32 = 0
    let o: i32 = this.dataHeader(l, 0)
    let nrel: i32 = 0
    // reliable messages: new ones, and resends of the unacked
    const qb: i32 = l * RELQ
    let resends: i32 = 0
    for (let q: i32 = 0; q < this.relCount[l]; q++) {
      const c: i32 = this.relQ[qb + (this.relHead[l] + q) % RELQ]
      const sent: i32 = this.chSent[c]
      if (sent >= 0) {
        if (this.tick - sent < RESEND_TICKS || resends >= RESEND_MAX) {
          continue
        }
        resends = resends + 1
        this.resentBytes = this.resentBytes + toI64(REL_HDR + this.chLen[c])
      }
      this.chSent[c] = this.tick
      const sz: i32 = REL_HDR + this.chLen[c]
      if (o + sz > b + (seg + 1) * SEG) {
        put16(out, b + seg * SEG + 19, nrel)
        this.pad(o, b + (seg + 1) * SEG)
        seg = seg + 1
        o = this.dataHeader(l, seg)
        nrel = 0
      }
      copyBytes(out, o, this.chBuf, c * CHUNK, sz)
      o = o + sz
      nrel = nrel + 1
    }
    put16(out, b + seg * SEG + 19, nrel)
    // STATE records (copied directly from whole-cell contiguous runs)
    const grec: u8[] = this.grec
    const rStart: i32[] = this.runStart
    const rLen: i32[] = this.runLen
    let ri: i32 = 0
    let rOff: i32 = 0
    let e: i32 = 0
    while (e < this.emitN) {
      let room: i32 = toI32((b + (seg + 1) * SEG - o - 9) / 13)
      if (room < 1) {
        this.pad(o, b + (seg + 1) * SEG)
        seg = seg + 1
        o = this.dataHeader(l, seg)
        room = toI32((SEG - DATA_HDR - 9) / 13)
      }
      let n: i32 = this.emitN - e
      if (n > room) {
        n = room
      }
      put16(out, o, 1 + 4 + 2 + 13 * n)
      uncheckedSet(out, o + 2, toU8(S_STATE))
      put32(out, o + 3, toU32(this.tick))
      put16(out, o + 7, n)
      o = o + 9
      let rem: i32 = n
      while (rem > 0) {
        const start: i32 = uncheckedGet(rStart, ri) + rOff
        const avail: i32 = uncheckedGet(rLen, ri) - rOff
        const take: i32 = rem < avail ? rem : avail
        const bytes: i32 = take * 13
        copyBytes(out, o, grec, start * 13, bytes)
        o = o + bytes
        rem = rem - take
        if (take === avail) {
          ri = ri + 1
          rOff = 0
        } else {
          rOff = rOff + take
        }
      }
      e = e + n
    }
    // BOSS (4 Hz, unreliable): u32 id, u8 flags, u16 hpPermille
    const bossNow: boolean = this.tick % BOSS_EVERY === 0 && this.boss.period >= 0
    const tail: i32 = bossNow ? 21 + 10 : 21
    if (o + tail > b + (seg + 1) * SEG) {
      this.pad(o, b + (seg + 1) * SEG)
      seg = seg + 1
      o = this.dataHeader(l, seg)
    }
    if (bossNow) {
      put16(out, o, 8)
      uncheckedSet(out, o + 2, toU8(X_BOSS))
      put32(out, o + 3, this.boss.id)
      uncheckedSet(out, o + 7, this.boss.flags)
      put16(out, o + 8, this.boss.hpPermille())
      o = o + 10
    }
    // TICK_END (room already guaranteed by `tail` check above)
    put16(out, o, 19)
    uncheckedSet(out, o + 2, toU8(S_TICK_END))
    put32(out, o + 3, toU32(this.tick))
    put32(out, o + 7, this.moveSeq[l])
    putF32(out, o + 11, this.px[l])
    putF32(out, o + 15, this.py[l])
    uncheckedSet(out, o + 19, this.flags[l])
    uncheckedSet(out, o + 20, toU8(0))
    o = o + 21
    const nseg: i32 = seg + 1
    for (let s: i32 = 0; s < nseg; s++) {
      uncheckedSet(out, b + s * SEG + 18, toU8(nseg))
    }
    // queue on the socket's batch: messages of at most GSO_MAX segments each
    const k: i32 = this.sock[l]
    if (this.bN[k] + toI32(nseg / GSO_MAX) + 1 > BATCH) {
      this.flush(k)
    }
    const bOff: i32[] = this.bOff[k]
    const bLen: i32[] = this.bLen[k]
    const bAddr: i32[] = this.bAddr[k]
    const bSeg: i32[] = this.bSeg[k]
    let bn: i32 = this.bN[k]
    const at: i32 = l * 18
    let s0: i32 = 0
    while (s0 < nseg) {
      let n: i32 = nseg - s0
      if (n > GSO_MAX) {
        n = GSO_MAX
      }
      const from: i32 = b + s0 * SEG
      const to: i32 = s0 + n === nseg ? o : b + (s0 + n) * SEG
      uncheckedSet(bOff, bn, from)
      uncheckedSet(bLen, bn, to - from)
      uncheckedSet(bAddr, bn, at)
      uncheckedSet(bSeg, bn, n > 1 ? SEG : 0)
      bn = bn + 1
      s0 = s0 + n
    }
    this.bN[k] = bn
    this.ob = b + nseg * SEG
    this.sentBytes = this.sentBytes + toI64(o - b)
    this.sentDgrams = this.sentDgrams + toI64(nseg)
  }

  pad(from: i32, to: i32): void {
    const n: i32 = to - from
    if (n > 0) {
      copyBytes(this.out, from, this.zeros, 0, n)
    }
  }

  dataHeader(l: i32, seg: i32): i32 {
    const o: i32 = this.ob + seg * SEG
    const out: u8[] = this.out
    uncheckedSet(out, o, toU8(K_DATA))
    put32(out, o + 1, this.sess[l])
    put32(out, o + 5, this.recvNext[l])
    put32(out, o + 9, toU32(this.tick))
    put32(out, o + 13, this.relNext[l])
    uncheckedSet(out, o + 17, toU8(seg))
    uncheckedSet(out, o + 18, toU8(0))
    put16(out, o + 19, 0)
    return o + DATA_HDR
  }

  /**
   * Hands socket `k`'s queued messages to the kernel, sendmmsg by sendmmsg. A
   * message the kernel refuses (a full send buffer) is dropped, as a lost
   * datagram would be: the clients' reliable lane and the next tick recover.
   */
  flush(k: i32): void {
    const n: i32 = this.bN[k]
    if (n === 0) {
      return
    }
    const bOff: i32[] = this.bOff[k]
    const bLen: i32[] = this.bLen[k]
    const bAddr: i32[] = this.bAddr[k]
    const bSeg: i32[] = this.bSeg[k]
    let i: i32 = 0
    while (i < n) {
      if (i > 0) {
        for (let j: i32 = 0; j < n - i; j++) {
          this.sOff[j] = bOff[i + j]
          this.sLen[j] = bLen[i + j]
          this.sAddr[j] = bAddr[i + j]
          this.sSeg[j] = bSeg[i + j]
        }
        const r: Result<i32, i32> = udpSendBatch(this.fds[k], this.out, this.sOff, this.sLen, this.addr, this.sAddr, this.sSeg, n - i)
        i = i + (r.ok ? (r.value > 0 ? r.value : 1) : 1)
      } else {
        const r: Result<i32, i32> = udpSendBatch(this.fds[k], this.out, bOff, bLen, this.addr, bAddr, bSeg, n)
        i = i + (r.ok ? (r.value > 0 ? r.value : 1) : 1)
      }
    }
    this.bN[k] = 0
  }

  /** Sends every socket's batch; the output buffer is free again after. */
  flushAll(): void {
    for (let k: i32 = 0; k < toI32(this.fds.length); k++) {
      this.flush(k)
    }
    this.ob = 0
  }

  // ------------------------------------------------------------ the loop

  /** Touch large buffers once at startup to avoid minor page faults in the tick loop. */
  prefault(): void {
    for (let i: i32 = 0; i < toI32(this.out.length); i = i + 4096) {
      this.out[i] = 0
    }
    for (let i: i32 = 0; i < toI32(this.chBuf.length); i = i + 4096) {
      this.chBuf[i] = 0
    }
    for (let i: i32 = 0; i < toI32(this.histId.length); i = i + 1024) {
      this.histId[i] = 0
    }
    for (let i: i32 = 0; i < toI32(this.histX.length); i = i + 1024) {
      this.histX[i] = 0
      this.histY[i] = 0
    }
    for (let i: i32 = 0; i < toI32(this.posIn.length); i = i + 4096) {
      this.posIn[i] = 0
    }
    for (let i: i32 = 0; i < toI32(this.grec.length); i = i + 4096) {
      this.grec[i] = 0
    }
  }

  run(): void {
    this.prefault()
    this.t0 = this.region.loadI64(HDR_T0, ACQUIRE)
    let lastLog: i32 = 0
    while (true) {
      const deadline: i64 = this.t0 + toI64(this.tick) * TICK_NS
      while (true) {
        const now: i64 = monotonicNanos()
        const rem: i64 = deadline - now
        if (rem <= 0) {
          break
        }
        if (rem > 2000000) {
          const ms: i32 = toI32((rem - 1000000) / 1000000)
          const n: i32 = pollWait(this.loop, this.ready, ms)
          if (n > 0) {
            this.drain()
          }
        } else {
          // within 2 ms of the tick deadline: spin to avoid epoll_wait oversleep jitter
          while (monotonicNanos() < deadline) {
            // busy-wait for the final <= 2 ms
          }
          break
        }
      }
      this.drain()
      const td: i64 = monotonicNanos()
      this.phaseA()
      const ta: i64 = monotonicNanos()
      this.barrier()
      const tb: i64 = monotonicNanos()
      if (td - deadline > this.maxDrain) {
        this.maxDrain = td - deadline
      }
      if (ta - td > this.maxA) {
        this.maxA = ta - td
      }
      if (tb - ta > this.maxWait) {
        this.maxWait = tb - ta
      }
      this.gather()
      const tg: i64 = monotonicNanos()
      this.phaseB()
      const te: i64 = monotonicNanos()
      if (te - tg > this.maxViews) {
        this.maxViews = te - tg
      }
      if (tb - deadline > this.maxLate) {
        this.maxLate = tb - deadline
      }
      if (this.tick - lastLog >= 100) {
        lastLog = this.tick
        let joined: i32 = 0
        for (let l: i32 = 0; l < this.hw; l++) {
          if (this.state[l] === ST_JOINED) {
            joined = joined + 1
          }
        }
        console.error(`w${this.me} t${this.tick} players ${joined} gather ${(tg - tb) / 1000}us views ${(te - tg) / 1000}us late ${(tb - deadline) / 1000}us bytes/tick ${this.sentBytes / 100} dgrams/tick ${this.sentDgrams / 100} resent/tick ${this.resentBytes / 100} maxViews ${this.maxViews / 1000}us maxLate ${this.maxLate / 1000}us drainEnd ${this.maxDrain / 1000}us phaseA ${this.maxA / 1000}us barrier ${this.maxWait / 1000}us`)
        this.maxDrain = 0
        this.maxA = 0
        this.maxWait = 0
        this.resentBytes = 0
        this.maxViews = 0
        this.maxLate = 0
        this.sentBytes = 0
        this.sentDgrams = 0
      }
      this.tick = this.tick + 1
      // the hotspot moves before anything of the new period is sent, joins included
      if (this.tick % HOT_EVERY === 0) {
        this.hot.advance()
      }
    }
  }
}
