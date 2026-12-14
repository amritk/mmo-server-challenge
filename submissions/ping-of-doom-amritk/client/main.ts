// Ping of Doom — 2.5D isometric browser client in Nish (compiled to wasm32).
// Shares ../src/bosses.ts and ../src/core.ts with the server; talks to
// tide-bridge at /ws through ./socket.ts (WP102 storage rings).
import {
  GAME_FRAME,
  gamePlaySound,
  gameReadInput,
  gameSetSize,
  gameWriteSamples,
} from "nish/host/game"
import { StepInput } from "nish/input"
import {
  RASTER_SOLID,
  rasterDisc,
  rasterGlow,
  rasterGradient,
  rasterMix,
  rasterPixel,
  rasterRect,
  rasterText,
  rasterTextWidth,
} from "nish/raster"
import { SYNTH_NOISE, SYNTH_SQUARE, SYNTH_TRIANGLE, synthSilence, synthTone } from "nish/synth"
import {
  ACTION_PRESS,
  EVENT_KEY,
  EVENT_MOUSE,
  KEY_CHAR,
  KEY_DOWN,
  KEY_LEFT,
  KEY_RIGHT,
  KEY_SPACE,
  KEY_UP,
  KeyState,
  MOUSE_LEFT,
} from "nish/term"
import { bossEscapeLine, bossName, bossSpawnLine, bossTitle } from "../src/bosses"
import { HOT_RADIUS } from "../src/core"
import { SOCKET_IDLE, SOCKET_OPEN, socketConnect, socketReceive, socketSend, socketState } from "./socket"

// ------------------------------------------------------------ protocol
const C_HELLO: i32 = 0x01
const C_MOVE: i32 = 0x02
const C_USE: i32 = 0x03
const C_CLASS: i32 = 0xb0

const S_WELCOME: i32 = 0x81
const S_STATE: i32 = 0x82
const S_LEAVE: i32 = 0x83
const S_INFO: i32 = 0x84
const S_RESULT: i32 = 0x85
const S_HOTSPOT: i32 = 0x86
const S_TICK_END: i32 = 0x87

const X_BOSS_SPAWN: i32 = 0xa0
const X_BOSS: i32 = 0xa1
const X_RING: i32 = 0xa2
const X_HIT: i32 = 0xa3
const X_BOSS_END: i32 = 0xa4
const X_RUMBLE: i32 = 0xa5
const X_ME: i32 = 0xa6

const BOSS_BASE: u32 = 0xffff0000
const HP_MAX: i32 = 100
const REACH: f64 = 300.0
const PARK: f64 = 235.0
const W: i32 = 960
const H: i32 = 540
const ISO_K: f64 = 1.65

const MAX_ENT: i32 = 512
const MAX_RING: i32 = 64
const MAX_POP: i32 = 48

// Sounds
const SND_SWING: i32 = 0
const SND_CRIT: i32 = 1
const SND_ROAR: i32 = 2
const SND_HURT: i32 = 3
const SND_WIN: i32 = 4

// Module storage for page UI bridge (join name, class, touch controls, status):
// PLAYER_NAME: 32 bytes packed in 8 i32s
// CLIENT_UI: [0: wantJoin, 1: nameLen, 2: cls, 3: joined, 4: touchActive, 5: touchDx1000, 6: touchDy1000, 7: touchAttack]
export const PLAYER_NAME: Int32Array = new Int32Array(8)
export const CLIENT_UI: Int32Array = new Int32Array(16)

// Scratch byte buffers (packed 4 bytes/word in Int32Array storage)
const inbox: Int32Array = new Int32Array(16384) // 65536 bytes
const rxBuf: Int32Array = new Int32Array(32768) // 131072 bytes
const txBuf: Int32Array = new Int32Array(64) // 256 bytes

// Entity / ring / pop pools in module storage (zero per-frame allocs)
const entId: Int32Array = new Int32Array(MAX_ENT)
const entX: Float64Array = new Float64Array(MAX_ENT)
const entY: Float64Array = new Float64Array(MAX_ENT)
const entVX: Float64Array = new Float64Array(MAX_ENT)
const entVY: Float64Array = new Float64Array(MAX_ENT)
const entFlags: Int32Array = new Int32Array(MAX_ENT)
const entSeen: Int32Array = new Int32Array(MAX_ENT)
const entSwing: Float64Array = new Float64Array(MAX_ENT)

const ringActive: Int32Array = new Int32Array(MAX_RING)
const ringNo: Int32Array = new Int32Array(MAX_RING)
const ringX: Float64Array = new Float64Array(MAX_RING)
const ringY: Float64Array = new Float64Array(MAX_RING)
const ringR: Float64Array = new Float64Array(MAX_RING)
const ringFrom: Int32Array = new Int32Array(MAX_RING)
const ringAt: Int32Array = new Int32Array(MAX_RING)
const ringBoom: Float64Array = new Float64Array(MAX_RING)

const popActive: Int32Array = new Int32Array(MAX_POP)
const popX: Float64Array = new Float64Array(MAX_POP)
const popY: Float64Array = new Float64Array(MAX_POP)
const popDmg: Int32Array = new Int32Array(MAX_POP)
const popSelf: Int32Array = new Int32Array(MAX_POP)
const popAge: Float64Array = new Float64Array(MAX_POP)

const mvpId: Int32Array = new Int32Array(3)
const mvpDmg: Int32Array = new Int32Array(3)
const sortIdx: Int32Array = new Int32Array(MAX_ENT + 2)
const sortDepth: Float64Array = new Float64Array(MAX_ENT + 2)

// ------------------------------------------------------------ byte helpers
// f64 min/max: Math.min/max with a float literal first is refused in i32 number mode.
const fmin = (a: f64, b: f64): f64 => (a < b ? a : b)
const fmax = (a: f64, b: f64): f64 => (a > b ? a : b)

const getB = (b: Int32Array, o: i32): i32 => {
  const wi: i32 = o / 4
  return (b[wi] >> ((o & 3) * 8)) & 0xff
}
const setB = (b: Int32Array, o: i32, v: i32): void => {
  const wi: i32 = o / 4
  const sh: i32 = (o & 3) * 8
  b[wi] = (b[wi] & ~(0xff << sh)) | ((v & 0xff) << sh)
}
const getU16 = (b: Int32Array, o: i32): i32 => getB(b, o) | (getB(b, o + 1) << 8)
const getU32 = (b: Int32Array, o: i32): u32 =>
  toU32(getB(b, o)) |
  (toU32(getB(b, o + 1)) << toU32(8)) |
  (toU32(getB(b, o + 2)) << toU32(16)) |
  (toU32(getB(b, o + 3)) << toU32(24))
const getU64 = (b: Int32Array, o: i32): u64 => toU64(getU32(b, o)) | (toU64(getU32(b, o + 4)) << toU64(32))
const getF32 = (b: Int32Array, o: i32): f64 => toF64(bitsToF32(toI32(getU32(b, o))))

const putU16 = (b: Int32Array, o: i32, v: i32): void => {
  setB(b, o, v & 0xff)
  setB(b, o + 1, (v >> 8) & 0xff)
}
const putU32 = (b: Int32Array, o: i32, v: u32): void => {
  setB(b, o, toI32(v & toU32(0xff)))
  setB(b, o + 1, toI32((v >> toU32(8)) & toU32(0xff)))
  setB(b, o + 2, toI32((v >> toU32(16)) & toU32(0xff)))
  setB(b, o + 3, toI32((v >> toU32(24)) & toU32(0xff)))
}
const putF32 = (b: Int32Array, o: i32, v: f64): void => putU32(b, o, toU32(f32ToBits(toF32(v))))

const decodeAscii = (b: Int32Array, o: i32, n: i32): string => {
  let s: string = ""
  for (let i: i32 = 0; i < n; i++) {
    s = s + String.fromCharCode(getB(b, o + i))
  }
  return s
}

const classColor = (cls: i32): i32 => {
  if (cls === 1) {
    return 0x9b6bff
  }
  if (cls === 2) {
    return 0x43b581
  }
  if (cls === 3) {
    return 0x5bc0de
  }
  return 0xd9534f
}

const bossColor = (kind: i32): i32 => {
  const k: i32 = kind % 6
  if (k === 0) {
    return 0xc93545
  }
  if (k === 1) {
    return 0x3b8ec2
  }
  if (k === 2) {
    return 0xd4852a
  }
  if (k === 3) {
    return 0x8d4fd4
  }
  if (k === 4) {
    return 0x2fa876
  }
  return 0xc74098
}

const drawLine = (x0: f64, y0: f64, x1: f64, y1: f64, col: i32, thick: i32): void => {
  const dx: f64 = x1 - x0
  const dy: f64 = y1 - y0
  const steps: i32 = toI32(fmax(Math.abs(dx), Math.abs(dy)))
  if (steps <= 0) {
    return
  }
  const n: i32 = steps > 400 ? 400 : steps
  const sx: f64 = dx / toF64(n)
  const sy: f64 = dy / toF64(n)
  for (let i: i32 = 0; i <= n; i++) {
    const px: i32 = rasterPixel(x0 + sx * toF64(i))
    const py: i32 = rasterPixel(y0 + sy * toF64(i))
    rasterRect(GAME_FRAME, W, H, px, py, px + thick, py + thick, col, RASTER_SOLID)
  }
}

const drawTextCenter = (cx: i32, y: i32, scale: i32, text: string, col: i32): void => {
  const tw: i32 = rasterTextWidth(text, scale)
  const x: i32 = cx - tw / 2
  rasterText(GAME_FRAME, W, H, x + 1, y + 1, scale, text, 0x050408)
  rasterText(GAME_FRAME, W, H, x, y, scale, text, col)
}

// ------------------------------------------------------------ root state
class GameState {
  input: StepInput
  rxLen: i32 = 0
  nowTime: f64 = 0.0
  lastStepMs: f64 = 0.0
  tick: i32 = 0
  tickAtMs: f64 = 0.0
  sentHello: boolean = false

  joined: boolean = false
  myId: u32 = 0
  myName: string = "hero"
  myCls: i32 = 0
  myX: f64 = 5000.0
  myY: f64 = 5000.0
  myVX: f64 = 5000.0
  myVY: f64 = 5000.0
  myFlags: i32 = 24
  myHp: i32 = 100
  myReviveAt: i32 = 0
  myGlory: u64 = 0
  myFightDmg: u32 = 0
  myKills: i32 = 0
  moveSeq: u32 = 0
  useSeq: u32 = 0
  curDx: f64 = 0.0
  curDy: f64 = 0.0
  lastUseMs: f64 = -10000.0
  autoRun: boolean = false
  hurtFlash: f64 = 0.0
  shake: f64 = 0.0
  shakeRng: u32 = 0x12345678
  shakeOffX: f64 = 0.0
  shakeOffY: f64 = 0.0

  camX: f64 = 5000.0
  camY: f64 = 5000.0
  camLean: f64 = 0.0

  hasHot: boolean = false
  hotX: f64 = 5000.0
  hotY: f64 = 5000.0
  hotR: f64 = 0.0

  bossId: u32 = 0
  bossKind: i32 = 0
  bossX: f64 = 5000.0
  bossY: f64 = 5000.0
  bossEnd: i32 = 0
  bossFlags: i32 = 0
  bossHpPm: i32 = 1000
  bossAlive: boolean = false
  bossOver: i32 = -1

  hasRumble: boolean = false
  rumbleKind: i32 = 0
  rumbleX: f64 = 5000.0
  rumbleY: f64 = 5000.0
  rumbleLand: i32 = 0

  bannerBig: string = ""
  bannerSub: string = ""
  bannerLine: string = ""
  bannerUntil: f64 = 0.0

  mvpN: i32 = 0
  mvpUntil: f64 = 0.0
  mvpName0: string = ""
  mvpName1: string = ""
  mvpName2: string = ""

  entN: i32 = 0

  constructor(seed: i32) {
    this.input = new StepInput(new KeyState())
    this.myHp = HP_MAX
    this.hotR = HOT_RADIUS
    this.shakeRng = toU32(seed === 0 ? 0x12345678 : seed)
  }

  nextRand(): f64 {
    let r: u32 = this.shakeRng
    r = r ^ (r << toU32(13))
    r = r ^ (r >> toU32(17))
    r = r ^ (r << toU32(5))
    this.shakeRng = r
    return toF64(r & toU32(0xffff)) / 65536.0 - 0.5
  }

  setMvpName(i: i32, s: string): void {
    if (i === 0) {
      this.mvpName0 = s
    } else if (i === 1) {
      this.mvpName1 = s
    } else {
      this.mvpName2 = s
    }
  }

  getMvpName(i: i32): string {
    if (i === 0) {
      return this.mvpName0
    }
    if (i === 1) {
      return this.mvpName1
    }
    return this.mvpName2
  }

  sendHello(): void {
    let n: i32 = CLIENT_UI[1]
    if (n < 1) {
      n = 4
      setB(PLAYER_NAME, 0, 104)
      setB(PLAYER_NAME, 1, 101)
      setB(PLAYER_NAME, 2, 114)
      setB(PLAYER_NAME, 3, 111)
    }
    if (n > 16) {
      n = 16
    }
    const flen: i32 = 1 + 1 + n
    putU16(txBuf, 0, flen)
    setB(txBuf, 2, C_HELLO)
    setB(txBuf, 3, n)
    for (let i: i32 = 0; i < n; i++) {
      setB(txBuf, 4 + i, getB(PLAYER_NAME, i))
    }
    socketSend(txBuf, 0, 2 + flen)
  }

  sendClass(cls: i32): void {
    putU16(txBuf, 0, 2)
    setB(txBuf, 2, C_CLASS)
    setB(txBuf, 3, cls & 3)
    socketSend(txBuf, 0, 4)
  }

  sendMove(dx: f64, dy: f64): void {
    this.moveSeq = this.moveSeq + toU32(1)
    putU16(txBuf, 0, 13)
    setB(txBuf, 2, C_MOVE)
    putU32(txBuf, 3, this.moveSeq)
    putF32(txBuf, 7, dx)
    putF32(txBuf, 11, dy)
    socketSend(txBuf, 0, 15)
  }

  sendUse(): void {
    if (!this.joined || this.nowTime - this.lastUseMs < 1000.0) {
      return
    }
    this.lastUseMs = this.nowTime
    this.useSeq = this.useSeq + toU32(1)
    putU16(txBuf, 0, 5)
    setB(txBuf, 2, C_USE)
    putU32(txBuf, 3, this.useSeq)
    socketSend(txBuf, 0, 7)
    gamePlaySound(SND_SWING)
  }

  findEnt(id: u32): i32 {
    const key: i32 = toI32(id)
    for (let i: i32 = 0; i < this.entN; i++) {
      if (entId[i] === key) {
        return i
      }
    }
    return -1
  }

  removeEnt(id: u32): void {
    const i: i32 = this.findEnt(id)
    if (i < 0) {
      return
    }
    const last: i32 = this.entN - 1
    this.entN = last
    if (i < last) {
      entId[i] = entId[last]
      entX[i] = entX[last]
      entY[i] = entY[last]
      entVX[i] = entVX[last]
      entVY[i] = entVY[last]
      entFlags[i] = entFlags[last]
      entSeen[i] = entSeen[last]
      entSwing[i] = entSwing[last]
    }
  }

  spawnPop(x: f64, y: f64, d: i32, isSelf: i32): void {
    for (let i: i32 = 0; i < MAX_POP; i++) {
      if (popActive[i] === 0) {
        popActive[i] = 1
        popX[i] = x
        popY[i] = y
        popDmg[i] = d
        popSelf[i] = isSelf
        popAge[i] = 0.0
        return
      }
    }
  }

  clearRings(): void {
    for (let i: i32 = 0; i < MAX_RING; i++) {
      ringActive[i] = 0
    }
  }

  addRing(no: i32, x: f64, y: f64, r: f64, at: i32): void {
    for (let i: i32 = 0; i < MAX_RING; i++) {
      if (ringActive[i] === 0 || ringNo[i] === no) {
        ringActive[i] = 1
        ringNo[i] = no
        ringX[i] = x
        ringY[i] = y
        ringR[i] = r
        ringFrom[i] = this.tick
        ringAt[i] = at
        ringBoom[i] = 0.0
        return
      }
    }
  }

  showBanner(big: string, sub: string, line: string, durMs: f64): void {
    this.bannerBig = big
    this.bannerSub = sub
    this.bannerLine = line
    this.bannerUntil = this.nowTime + durMs
  }

  handleFrame(op: i32, p: i32, end: i32): void {
    if (op === S_WELCOME) {
      if (p + 17 > end) {
        return
      }
      this.myId = getU32(rxBuf, p)
      this.tick = toI32(getU32(rxBuf, p + 4))
      this.myX = getF32(rxBuf, p + 8)
      this.myY = getF32(rxBuf, p + 12)
      this.myVX = this.myX
      this.myVY = this.myY
      this.camX = this.myX
      this.camY = this.myY
      const nlen: i32 = getB(rxBuf, p + 16)
      if (p + 17 + nlen <= end) {
        this.myName = decodeAscii(rxBuf, p + 17, nlen)
      }
      this.joined = true
      CLIENT_UI[3] = 1
      this.myCls = CLIENT_UI[2] & 3
      this.sendClass(this.myCls)
    } else if (op === S_STATE) {
      if (p + 6 > end) {
        return
      }
      const n: i32 = getU16(rxBuf, p + 4)
      let o: i32 = p + 6
      for (let i: i32 = 0; i < n; i++) {
        if (o + 13 > end) {
          break
        }
        const id: u32 = getU32(rxBuf, o)
        const x: f64 = getF32(rxBuf, o + 4)
        const y: f64 = getF32(rxBuf, o + 8)
        const fl: i32 = getB(rxBuf, o + 12)
        o = o + 13
        if (id >= BOSS_BASE) {
          continue
        }
        let idx: i32 = this.findEnt(id)
        if (idx < 0) {
          if (this.entN >= MAX_ENT) {
            continue
          }
          idx = this.entN
          this.entN = this.entN + 1
          entId[idx] = toI32(id)
          entVX[idx] = x
          entVY[idx] = y
          entFlags[idx] = fl
          entSwing[idx] = 0.0
        }
        if ((fl >> 5) !== 0 && (entFlags[idx] >> 5) === 0) {
          entSwing[idx] = 1.0
        }
        entX[idx] = x
        entY[idx] = y
        entFlags[idx] = fl
        entSeen[idx] = this.tick
      }
    } else if (op === S_LEAVE) {
      if (p + 6 > end) {
        return
      }
      const n: i32 = getU16(rxBuf, p + 4)
      let o: i32 = p + 6
      for (let i: i32 = 0; i < n; i++) {
        if (o + 4 > end) {
          break
        }
        this.removeEnt(getU32(rxBuf, o))
        o = o + 4
      }
    } else if (op === S_INFO) {
      // top fighter names arrive in BOSS_END
    } else if (op === S_RESULT) {
      if (p + 14 > end) {
        return
      }
      this.myGlory = getU64(rxBuf, p + 6)
    } else if (op === S_HOTSPOT) {
      if (p + 16 > end) {
        return
      }
      this.hasHot = true
      this.hotX = getF32(rxBuf, p + 4)
      this.hotY = getF32(rxBuf, p + 8)
      this.hotR = getF32(rxBuf, p + 12)
    } else if (op === S_TICK_END) {
      if (p + 17 > end) {
        return
      }
      this.tick = toI32(getU32(rxBuf, p))
      this.tickAtMs = this.nowTime
      this.myX = getF32(rxBuf, p + 8)
      this.myY = getF32(rxBuf, p + 12)
      this.myFlags = getB(rxBuf, p + 16)
      let i: i32 = 0
      while (i < this.entN) {
        if (this.tick - entSeen[i] > 30) {
          this.removeEnt(toU32(entId[i]))
        } else {
          i = i + 1
        }
      }
    } else if (op === X_BOSS_SPAWN) {
      if (p + 17 > end) {
        return
      }
      this.bossId = getU32(rxBuf, p)
      this.bossKind = getB(rxBuf, p + 4)
      this.bossX = getF32(rxBuf, p + 5)
      this.bossY = getF32(rxBuf, p + 9)
      this.bossEnd = toI32(getU32(rxBuf, p + 13))
      this.bossAlive = true
      this.bossHpPm = 1000
      this.bossOver = -1
      this.myFightDmg = 0
      this.hasRumble = false
      this.clearRings()
      this.shake = 1.0
      gamePlaySound(SND_ROAR)
      this.showBanner(bossName(this.bossKind), bossTitle(this.bossKind), bossSpawnLine(this.bossKind), 4200.0)
    } else if (op === X_BOSS) {
      if (p + 7 > end) {
        return
      }
      const id: u32 = getU32(rxBuf, p)
      if (id === this.bossId) {
        this.bossFlags = getB(rxBuf, p + 4)
        this.bossHpPm = getU16(rxBuf, p + 5)
        this.bossAlive = (this.bossFlags & 3) !== 3
      }
    } else if (op === X_RING) {
      if (p + 18 > end) {
        return
      }
      const no: i32 = getU16(rxBuf, p)
      const rx: f64 = getF32(rxBuf, p + 2)
      const ry: f64 = getF32(rxBuf, p + 6)
      const rr: f64 = getF32(rxBuf, p + 10)
      const rat: i32 = toI32(getU32(rxBuf, p + 14))
      this.addRing(no, rx, ry, rr, rat)
    } else if (op === X_HIT) {
      if (p + 10 > end) {
        return
      }
      const d: i32 = getU16(rxBuf, p + 4)
      this.myFightDmg = getU32(rxBuf, p + 6)
      this.spawnPop(this.bossX + this.nextRand() * 36.0, this.bossY + this.nextRand() * 36.0, d, 0)
      if (d >= 12) {
        gamePlaySound(SND_CRIT)
      }
      if (d >= 40) {
        const s: f64 = d >= 150 ? 0.9 : 0.5
        if (s > this.shake) {
          this.shake = s
        }
      }
    } else if (op === X_BOSS_END) {
      if (p + 9 > end) {
        return
      }
      const id: u32 = getU32(rxBuf, p)
      const how: i32 = getB(rxBuf, p + 4)
      let o: i32 = p + 9
      this.mvpN = 0
      if (o < end) {
        const n: i32 = getB(rxBuf, o)
        o = o + 1
        for (let i: i32 = 0; i < n && i < 3; i++) {
          if (o + 9 > end) {
            break
          }
          const mid: u32 = getU32(rxBuf, o)
          const mdmg: u32 = getU32(rxBuf, o + 4)
          const mlen: i32 = getB(rxBuf, o + 8)
          o = o + 9
          if (o + mlen > end) {
            break
          }
          mvpId[i] = toI32(mid)
          mvpDmg[i] = toI32(mdmg)
          this.setMvpName(i, mlen > 0 ? decodeAscii(rxBuf, o, mlen) : `#${mid}`)
          o = o + mlen
          this.mvpN = this.mvpN + 1
        }
      }
      if (id !== this.bossId) {
        return
      }
      this.bossAlive = false
      this.bossOver = how
      this.clearRings()
      if (this.mvpN > 0) {
        this.mvpUntil = this.nowTime + 6500.0
      }
      if (how === 0) {
        if (this.myFightDmg > toU32(0)) {
          this.myKills = this.myKills + 1
        }
        this.shake = 0.7
        gamePlaySound(SND_WIN)
        this.showBanner(
          `${bossName(this.bossKind)} DEFEATED`,
          this.myFightDmg > toU32(0) ? `YOU DEALT ${this.myFightDmg} DMG` : "THE CROWD BROUGHT HIM DOWN",
          "",
          3800.0
        )
      } else {
        this.showBanner(`${bossName(this.bossKind)} ESCAPED`, "", bossEscapeLine(this.bossKind), 3000.0)
      }
    } else if (op === X_RUMBLE) {
      if (p + 13 > end) {
        return
      }
      this.hasRumble = true
      this.rumbleKind = getB(rxBuf, p)
      this.rumbleX = getF32(rxBuf, p + 1)
      this.rumbleY = getF32(rxBuf, p + 5)
      this.rumbleLand = toI32(getU32(rxBuf, p + 9))
      this.shake = 0.35
      this.showBanner("THE GROUND RUMBLES...", `${bossName(this.rumbleKind)} LANDS IN 10S`, "FOLLOW THE RED ARROW", 2600.0)
    } else if (op === X_ME) {
      if (p + 7 > end) {
        return
      }
      const nhp: i32 = getB(rxBuf, p)
      const rev: i32 = toI32(getU32(rxBuf, p + 3))
      const was: i32 = this.myHp
      this.myHp = nhp
      this.myReviveAt = rev
      if (nhp < was) {
        this.spawnPop(this.myX, this.myY, nhp - was, 1)
        this.hurtFlash = 1.0
        if (this.shake < 0.45) {
          this.shake = 0.45
        }
        gamePlaySound(SND_HURT)
        if (nhp === 0) {
          this.showBanner("YOU FELL", "GHOSTS DEAL NO DAMAGE — REVIVE IN 15S", "", 3200.0)
        }
      }
    }
  }

  pumpSocket(): void {
    if (CLIENT_UI[0] === 1) {
      CLIENT_UI[0] = 0
      if (socketState() === SOCKET_IDLE) {
        socketConnect("/ws")
      }
    }
    if (socketState() === SOCKET_OPEN && !this.sentHello) {
      this.sentHello = true
      this.sendHello()
    }
    let n: i32 = socketReceive(inbox, 0)
    while (n >= 0) {
      if (this.rxLen + n <= toI32(rxBuf.length) * 4) {
        for (let i: i32 = 0; i < n; i++) {
          setB(rxBuf, this.rxLen + i, getB(inbox, i))
        }
        this.rxLen = this.rxLen + n
      }
      let p: i32 = 0
      while (this.rxLen - p >= 2) {
        const flen: i32 = getU16(rxBuf, p)
        if (flen === 0 || this.rxLen - p - 2 < flen) {
          break
        }
        this.handleFrame(getB(rxBuf, p + 2), p + 3, p + 2 + flen)
        p = p + 2 + flen
      }
      if (p > 0) {
        const rem: i32 = this.rxLen - p
        for (let i: i32 = 0; i < rem; i++) {
          setB(rxBuf, i, getB(rxBuf, p + i))
        }
        this.rxLen = rem
      }
      n = socketReceive(inbox, 0)
    }
  }

  stepInput(): void {
    gameReadInput(this.input, this.nowTime)
    if (!this.joined) {
      return
    }
    if (CLIENT_UI[7] !== 0) {
      CLIENT_UI[7] = 0
      this.sendUse()
    }
    for (let i: i32 = 0; i < toI32(this.input.events.length); i++) {
      const ev = this.input.events[i]
      if (ev.type === EVENT_KEY && ev.action === ACTION_PRESS) {
        if (ev.key === KEY_SPACE) {
          this.sendUse()
        } else if (ev.key === KEY_CHAR && (ev.code === 102 || ev.code === 70)) {
          this.autoRun = !this.autoRun
        }
      } else if (ev.type === EVENT_MOUSE && ev.button === MOUSE_LEFT && ev.action === ACTION_PRESS) {
        this.sendUse()
      }
    }

    let sx: f64 = 0.0
    let sy: f64 = 0.0
    if (this.input.keys.isDown(KEY_UP, 0) || this.input.keys.isDown(KEY_CHAR, 119) || this.input.keys.isDown(KEY_CHAR, 87)) {
      sy = sy - 1.0
    }
    if (this.input.keys.isDown(KEY_DOWN, 0) || this.input.keys.isDown(KEY_CHAR, 115) || this.input.keys.isDown(KEY_CHAR, 83)) {
      sy = sy + 1.0
    }
    if (this.input.keys.isDown(KEY_LEFT, 0) || this.input.keys.isDown(KEY_CHAR, 97) || this.input.keys.isDown(KEY_CHAR, 65)) {
      sx = sx - 1.0
    }
    if (this.input.keys.isDown(KEY_RIGHT, 0) || this.input.keys.isDown(KEY_CHAR, 100) || this.input.keys.isDown(KEY_CHAR, 68)) {
      sx = sx + 1.0
    }
    if (CLIENT_UI[4] !== 0) {
      sx = toF64(CLIENT_UI[5]) / 1000.0
      sy = toF64(CLIENT_UI[6]) / 1000.0
      this.autoRun = false
    } else if (sx !== 0.0 || sy !== 0.0) {
      this.autoRun = false
    }

    let dx: f64 = 0.0
    let dy: f64 = 0.0
    if (this.autoRun) {
      const tx: f64 = this.hasRumble ? this.rumbleX : this.bossX
      const ty: f64 = this.hasRumble ? this.rumbleY : this.bossY
      const stopR: f64 = this.hasRumble ? 120.0 : PARK
      if (this.hasRumble || this.bossId !== toU32(0)) {
        const ddx: f64 = tx - this.myX
        const ddy: f64 = ty - this.myY
        const dist: f64 = Math.sqrt(ddx * ddx + ddy * ddy)
        if (dist < stopR) {
          this.autoRun = false
        } else {
          dx = Math.round(ddx / dist * 50.0) / 50.0
          dy = Math.round(ddy / dist * 50.0) / 50.0
        }
      }
    } else if (sx !== 0.0 || sy !== 0.0) {
      dx = (sx + 2.0 * sy) * 0.5
      dy = (2.0 * sy - sx) * 0.5
      const l: f64 = Math.sqrt(dx * dx + dy * dy)
      if (l > 0.0) {
        dx = Math.round(dx / l * 1000.0) / 1000.0
        dy = Math.round(dy / l * 1000.0) / 1000.0
      }
    }

    if (dx !== this.curDx || dy !== this.curDy) {
      this.curDx = dx
      this.curDy = dy
      this.sendMove(dx, dy)
    }
  }

  isoX(wx: f64, wy: f64): f64 {
    return toF64(W) * 0.5 + (wx - this.camX - (wy - this.camY)) * ISO_K + this.shakeOffX
  }

  isoY(wx: f64, wy: f64): f64 {
    return toF64(H) * 0.62 + ((wx - this.camX) + (wy - this.camY)) * 0.5 * ISO_K + this.shakeOffY
  }

  drawIsoRing(wx: f64, wy: f64, rad: f64, col: i32, thick: i32): void {
    const segs: i32 = 28
    const cx: f64 = this.isoX(wx, wy)
    const cy: f64 = this.isoY(wx, wy)
    const rx: f64 = rad * ISO_K * 1.414
    const ry: f64 = rad * ISO_K * 0.707
    for (let i: i32 = 0; i < segs; i++) {
      const a0: f64 = toF64(i) * 6.2831853 / toF64(segs)
      const a1: f64 = toF64(i + 1) * 6.2831853 / toF64(segs)
      drawLine(cx + Math.cos(a0) * rx, cy + Math.sin(a0) * ry, cx + Math.cos(a1) * rx, cy + Math.sin(a1) * ry, col, thick)
    }
  }

  drawIsoFill(wx: f64, wy: f64, rad: f64, col: i32, alpha: i32): void {
    const cx: f64 = this.isoX(wx, wy)
    const cy: f64 = this.isoY(wx, wy)
    const rx: f64 = rad * ISO_K * 1.414
    const ry: f64 = rad * ISO_K * 0.707
    if (cx + rx < 0.0 || cx - rx > toF64(W) || cy + ry < 0.0 || cy - ry > toF64(H)) {
      return
    }
    const y0: i32 = rasterPixel(cy - ry)
    const y1: i32 = rasterPixel(cy + ry)
    for (let y: i32 = y0; y <= y1; y = y + 2) {
      if (y < 0 || y >= H) {
        continue
      }
      const ny: f64 = (toF64(y) - cy) / (ry > 1.0 ? ry : 1.0)
      const rem: f64 = 1.0 - ny * ny
      if (rem <= 0.0) {
        continue
      }
      const hw: f64 = rx * Math.sqrt(rem)
      rasterRect(GAME_FRAME, W, H, rasterPixel(cx - hw), y, rasterPixel(cx + hw), y + 2, col, alpha)
    }
  }

  drawGround(): void {
    rasterGradient(GAME_FRAME, W, H, 0x161124, 0x0c0916)
    const tile: f64 = 60.0
    const span: i32 = 9
    const gx0: i32 = toI32(Math.floor(this.camX / tile))
    const gy0: i32 = toI32(Math.floor(this.camY / tile))
    for (let gx: i32 = gx0 - span; gx <= gx0 + span; gx++) {
      const wx: f64 = toF64(gx) * tile
      if (wx < 0.0 || wx > 10000.0) {
        continue
      }
      const yA: f64 = fmax(0.0, toF64(gy0 - span) * tile)
      const yB: f64 = fmin(10000.0, toF64(gy0 + span) * tile)
      drawLine(this.isoX(wx, yA), this.isoY(wx, yA), this.isoX(wx, yB), this.isoY(wx, yB), 0x3a2d58, 1)
    }
    for (let gy: i32 = gy0 - span; gy <= gy0 + span; gy++) {
      const wy: f64 = toF64(gy) * tile
      if (wy < 0.0 || wy > 10000.0) {
        continue
      }
      const xA: f64 = fmax(0.0, toF64(gx0 - span) * tile)
      const xB: f64 = fmin(10000.0, toF64(gx0 + span) * tile)
      drawLine(this.isoX(xA, wy), this.isoY(xA, wy), this.isoX(xB, wy), this.isoY(xB, wy), 0x3a2d58, 1)
    }
  }

  drawRings(): void {
    const ft: f64 = toF64(this.tick) + fmin(1.0, (this.nowTime - this.tickAtMs) / 50.0)
    let inside: boolean = false
    for (let i: i32 = 0; i < MAX_RING; i++) {
      if (ringActive[i] === 0) {
        continue
      }
      const rx: f64 = ringX[i]
      const ry: f64 = ringY[i]
      const rr: f64 = ringR[i]
      if (ft >= toF64(ringAt[i])) {
        if (ringBoom[i] === 0.0) {
          ringBoom[i] = this.nowTime
          const d: f64 = Math.sqrt((this.myX - rx) * (this.myX - rx) + (this.myY - ry) * (this.myY - ry))
          if (d < rr + 200.0 && this.shake < 0.3) {
            this.shake = 0.3
          }
        }
        const t: f64 = (this.nowTime - ringBoom[i]) / 420.0
        if (t > 1.0) {
          ringActive[i] = 0
          continue
        }
        this.drawIsoFill(rx, ry, rr * (1.0 + t * 0.15), 0xffbe78, toI32(140.0 * (1.0 - t)))
        continue
      }
      const dur: f64 = toF64(ringAt[i] - ringFrom[i])
      const p: f64 = fmax(0.0, fmin(1.0, (ft - toF64(ringFrom[i])) / (dur > 1.0 ? dur : 1.0)))
      this.drawIsoFill(rx, ry, rr, 0xff283c, 42)
      this.drawIsoFill(rx, ry, rr * p, 0xff283c, toI32(48.0 + 70.0 * p))
      this.drawIsoRing(rx, ry, rr, 0xff5266, 2)
      const d: f64 = Math.sqrt((this.myX - rx) * (this.myX - rx) + (this.myY - ry) * (this.myY - ry))
      if (d <= rr) {
        inside = true
      }
    }
    if (inside && this.myHp > 0) {
      drawTextCenter(rasterPixel(this.isoX(this.myVX, this.myVY)), rasterPixel(this.isoY(this.myVX, this.myVY)) - 48, 2, "MOVE!", 0xff4d5e)
    }
  }

  drawPlayer(wx: f64, wy: f64, fl: i32, swing: f64, isSelf: boolean): void {
    const sx: f64 = this.isoX(wx, wy)
    const sy: f64 = this.isoY(wx, wy)
    if (sx < -40.0 || sx > toF64(W) + 40.0 || sy < -60.0 || sy > toF64(H) + 40.0) {
      return
    }
    const s: f64 = isSelf ? 1.85 : 1.6
    const cls: i32 = fl & 3
    const ghost: boolean = (fl & 4) !== 0
    if (ghost) {
      const bob: f64 = Math.sin(this.nowTime / 260.0 + wx * 0.1) * 3.0
      rasterDisc(GAME_FRAME, W, H, sx, sy - 16.0 * s + bob, 5.0 * s, 0xbcd0ff, isSelf ? 0.7 : 0.35)
      rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 4.0 * s), rasterPixel(sy - 15.0 * s + bob), rasterPixel(sx + 4.0 * s), rasterPixel(sy - 7.0 * s + bob), 0xbcd0ff, isSelf ? 160 : 80)
      if (isSelf) {
        drawTextCenter(rasterPixel(sx), rasterPixel(sy - 32.0 * s), 1, this.myName, 0xbcd0ff)
      }
      return
    }
    rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 5.0 * s), rasterPixel(sy - 2.0), rasterPixel(sx + 5.0 * s), rasterPixel(sy + 2.0), 0x06040a, 120)
    const bodyCol: i32 = isSelf ? 0xffcf5a : classColor(cls)
    const lean: f64 = swing > 0.0 ? Math.sin(swing * 3.14159) * 5.0 : 0.0
    rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 3.5 * s + lean * 0.3), rasterPixel(sy - 14.0 * s), rasterPixel(sx + 3.5 * s + lean * 0.3), rasterPixel(sy - 1.0 * s), bodyCol, RASTER_SOLID)
    rasterDisc(GAME_FRAME, W, H, sx + lean * 0.5, sy - 16.5 * s, 3.2 * s, 0xf2d6b3, 1.0)
    if (cls === 1) {
      rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 3.0 * s + lean * 0.5), rasterPixel(sy - 23.0 * s), rasterPixel(sx + 3.0 * s + lean * 0.5), rasterPixel(sy - 19.0 * s), 0x6f42c1, RASTER_SOLID)
    } else if (cls === 2) {
      rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 3.5 * s + lean * 0.5), rasterPixel(sy - 20.0 * s), rasterPixel(sx + 3.5 * s + lean * 0.5), rasterPixel(sy - 17.5 * s), 0x2d8659, RASTER_SOLID)
    } else if (cls === 3) {
      rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 3.5 * s + lean * 0.5), rasterPixel(sy - 22.0 * s), rasterPixel(sx + 3.5 * s + lean * 0.5), rasterPixel(sy - 20.5 * s), 0xffec99, RASTER_SOLID)
    } else {
      rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 1.2 * s + lean * 0.5), rasterPixel(sy - 22.0 * s), rasterPixel(sx + 1.2 * s + lean * 0.5), rasterPixel(sy - 18.5 * s), 0xc9302c, RASTER_SOLID)
    }
    const act: i32 = fl >> 5
    if (act > 0) {
      const wcol: i32 = act === 3 ? 0xff4dff : act === 2 ? 0xffcf5a : 0xe8e4f4
      drawLine(sx + 3.0 * s, sy - 9.0 * s, sx + 9.0 * s + lean, sy - 19.0 * s, wcol, 2)
    }
    const q: i32 = (fl >> 3) & 3
    if (!isSelf && q < 3) {
      const bx: i32 = rasterPixel(sx - 7.0 * s)
      const by: i32 = rasterPixel(sy - 25.0 * s)
      const bw: i32 = rasterPixel(14.0 * s)
      rasterRect(GAME_FRAME, W, H, bx, by, bx + bw, by + 3, 0x000000, RASTER_SOLID)
      rasterRect(GAME_FRAME, W, H, bx, by, bx + bw * (q + 1) / 4, by + 3, q === 0 ? 0xe0452b : 0xffb347, RASTER_SOLID)
    }
    if (isSelf) {
      drawTextCenter(rasterPixel(sx), rasterPixel(sy - 31.0 * s), 1, this.myName, 0xffffff)
    }
  }

  drawBoss(): void {
    if (this.bossId === toU32(0)) {
      return
    }
    const sx: f64 = this.isoX(this.bossX, this.bossY)
    const sy: f64 = this.isoY(this.bossX, this.bossY)
    if (sx < -140.0 || sx > toF64(W) + 140.0 || sy < -160.0 || sy > toF64(H) + 120.0) {
      return
    }
    const s: f64 = 1.65
    const dead: boolean = !this.bossAlive
    const rage: boolean = (this.bossFlags & 4) !== 0 && !dead
    const bob: f64 = dead ? 0.0 : Math.sin(this.nowTime / 300.0) * 3.0
    rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 26.0 * s), rasterPixel(sy - 6.0 * s), rasterPixel(sx + 26.0 * s), rasterPixel(sy + 6.0 * s), 0x06040a, 130)
    if (dead && this.bossOver === 1) {
      return
    }
    const baseCol: i32 = dead ? 0x4c4855 : rage ? 0xff5a1f : bossColor(this.bossKind)
    const legCol: i32 = dead ? 0x35323d : rasterMix(baseCol, 0x000000, 0.35)
    rasterRect(GAME_FRAME, W, H, rasterPixel(sx - 14.0 * s), rasterPixel(sy - 16.0 * s), rasterPixel(sx - 5.0 * s), rasterPixel(sy), legCol, RASTER_SOLID)
    rasterRect(GAME_FRAME, W, H, rasterPixel(sx + 5.0 * s), rasterPixel(sy - 16.0 * s), rasterPixel(sx + 14.0 * s), rasterPixel(sy), legCol, RASTER_SOLID)
    rasterDisc(GAME_FRAME, W, H, sx, sy - 34.0 * s + bob, 22.0 * s, baseCol, dead ? 0.6 : 1.0)
    rasterDisc(GAME_FRAME, W, H, sx, sy - 59.0 * s + bob, 12.0 * s, baseCol, dead ? 0.6 : 1.0)
    const hornCol: i32 = dead ? 0x33303a : 0xf4ead2
    drawLine(sx - 8.0 * s, sy - 66.0 * s + bob, sx - 20.0 * s, sy - 83.0 * s + bob, hornCol, 4)
    drawLine(sx + 8.0 * s, sy - 66.0 * s + bob, sx + 20.0 * s, sy - 83.0 * s + bob, hornCol, 4)
    if (!dead) {
      const eyeCol: i32 = rage ? 0xffffff : 0xffdd33
      rasterGlow(GAME_FRAME, W, H, sx - 4.5 * s, sy - 60.0 * s + bob, 7.0 * s, rage ? 0xff3d00 : 0xffdd33, 0.7)
      rasterGlow(GAME_FRAME, W, H, sx + 4.5 * s, sy - 60.0 * s + bob, 7.0 * s, rage ? 0xff3d00 : 0xffdd33, 0.7)
      rasterDisc(GAME_FRAME, W, H, sx - 4.5 * s, sy - 60.0 * s + bob, 2.5 * s, eyeCol, 1.0)
      rasterDisc(GAME_FRAME, W, H, sx + 4.5 * s, sy - 60.0 * s + bob, 2.5 * s, eyeCol, 1.0)
      const bw: i32 = 100
      const bx: i32 = rasterPixel(sx) - bw / 2
      const by: i32 = rasterPixel(sy - 96.0 * s)
      rasterRect(GAME_FRAME, W, H, bx - 2, by - 2, bx + bw + 2, by + 10, 0x000000, RASTER_SOLID)
      rasterRect(GAME_FRAME, W, H, bx, by, bx + bw * this.bossHpPm / 1000, by + 8, rage ? 0xff7a00 : 0xe23a4e, RASTER_SOLID)
      drawTextCenter(rasterPixel(sx), by - 14, 1, bossName(this.bossKind), 0xffffff)
    }
  }

  drawArrow(tx: f64, ty: f64, col: i32, label: string): void {
    const sx: f64 = this.isoX(tx, ty)
    const sy: f64 = this.isoY(tx, ty)
    if (sx > 40.0 && sx < toF64(W - 40) && sy > 80.0 && sy < toF64(H - 40)) {
      return
    }
    const cx: f64 = toF64(W) * 0.5
    const cy: f64 = toF64(H) * 0.5
    const dx: f64 = sx - cx
    const dy: f64 = sy - cy
    const d: f64 = Math.sqrt(dx * dx + dy * dy)
    if (d < 1.0) {
      return
    }
    const ux: f64 = dx / d
    const uy: f64 = dy / d
    const ax: f64 = cx + ux * 210.0
    const ay: f64 = fmax(95.0, fmin(toF64(H - 50), cy + uy * 185.0))
    rasterDisc(GAME_FRAME, W, H, ax, ay, 11.0, 0x000000, 0.85)
    rasterDisc(GAME_FRAME, W, H, ax, ay, 9.0, col, 1.0)
    drawLine(ax - ux * 10.0, ay - uy * 10.0, ax + ux * 14.0, ay + uy * 14.0, 0xffffff, 2)
    drawTextCenter(rasterPixel(ax), rasterPixel(ay) + 14, 1, label, 0xffffff)
  }

  drawHud(): void {
    if (this.bossId !== toU32(0)) {
      const bw: i32 = 420
      const bx: i32 = W / 2 - bw / 2
      const rage: boolean = (this.bossFlags & 4) !== 0 && this.bossAlive
      drawTextCenter(W / 2, 10, 2, bossName(this.bossKind), 0xffffff)
      drawTextCenter(W / 2, 27, 1, bossTitle(this.bossKind), 0x9a93b5)
      rasterRect(GAME_FRAME, W, H, bx - 2, 39, bx + bw + 2, 55, 0x000000, RASTER_SOLID)
      rasterRect(GAME_FRAME, W, H, bx, 41, bx + bw, 53, 0x2a1f33, RASTER_SOLID)
      const fillW: i32 = this.bossAlive ? bw * this.bossHpPm / 1000 : 0
      rasterRect(GAME_FRAME, W, H, bx, 41, bx + fillW, 53, rage ? 0xff6b1a : 0xe23a4e, RASTER_SOLID)
      const secsLeft: i32 = this.bossEnd > this.tick ? (this.bossEnd - this.tick) / 20 : 0
      const pct: i32 = this.bossAlive ? this.bossHpPm / 10 : 0
      rasterText(GAME_FRAME, W, H, bx, 58, 1, this.bossAlive ? `${pct}% HP` : this.bossOver === 0 ? "DEFEATED" : "ESCAPED", 0xc8c0dc)
      const tStr: string = `${secsLeft}S`
      rasterText(GAME_FRAME, W, H, bx + bw - rasterTextWidth(tStr, 1), 58, 1, tStr, 0xc8c0dc)
    }

    const hx: i32 = 14
    const hy: i32 = H - 56
    const hw: i32 = 180
    const ghostSecs: i32 = this.myReviveAt > this.tick ? (this.myReviveAt - this.tick) / 20 : 0
    rasterText(GAME_FRAME, W, H, hx, hy - 11, 1, this.myHp > 0 ? `HP ${this.myHp}/${HP_MAX}` : `GHOST (${ghostSecs}S)`, this.myHp > 0 ? 0xc8c0dc : 0xbcd0ff)
    rasterRect(GAME_FRAME, W, H, hx - 2, hy - 2, hx + hw + 2, hy + 12, 0x000000, RASTER_SOLID)
    rasterRect(GAME_FRAME, W, H, hx, hy, hx + hw, hy + 10, 0x2a1f33, RASTER_SOLID)
    rasterRect(GAME_FRAME, W, H, hx, hy, hx + hw * this.myHp / HP_MAX, hy + 10, this.myHp <= 35 ? 0xe0452b : 0x2bc46e, RASTER_SOLID)

    rasterText(GAME_FRAME, W, H, 14, H - 34, 1, `GLORY ${this.myGlory}  DMG ${this.myFightDmg}  KILLS ${this.myKills}`, 0xffcf5a)
    rasterText(GAME_FRAME, W, H, 14, H - 20, 1, `NEAR ${this.entN}  ${this.autoRun ? "[AUTORUN]" : "WASD / F / SPACE"}`, 0x9a93b5)

    const ms: i32 = 112
    const mx: i32 = W - ms - 12
    const my: i32 = H - ms - 12
    rasterRect(GAME_FRAME, W, H, mx - 2, my - 2, mx + ms + 2, my + ms + 2, 0x5b4a6e, RASTER_SOLID)
    rasterRect(GAME_FRAME, W, H, mx, my, mx + ms, my + ms, 0x0e0b18, 220)
    const sc: f64 = toF64(ms) / 10000.0
    if (this.hasHot) {
      rasterDisc(GAME_FRAME, W, H, toF64(mx) + this.hotX * sc, toF64(my) + this.hotY * sc, 4.0, 0xffcf5a, 0.5)
    }
    if (this.hasRumble) {
      rasterDisc(GAME_FRAME, W, H, toF64(mx) + this.rumbleX * sc, toF64(my) + this.rumbleY * sc, 3.5, 0xff3d00, 0.9)
    }
    if (this.bossId !== toU32(0)) {
      const bx: i32 = mx + rasterPixel(this.bossX * sc)
      const by: i32 = my + rasterPixel(this.bossY * sc)
      rasterRect(GAME_FRAME, W, H, bx - 3, by - 3, bx + 3, by + 3, this.bossAlive ? 0xff4d5e : 0x666666, RASTER_SOLID)
    }
    rasterDisc(GAME_FRAME, W, H, toF64(mx) + this.myVX * sc, toF64(my) + this.myVY * sc, 2.5, 0xffcf5a, 1.0)

    if (this.joined) {
      if (this.hasRumble) {
        this.drawArrow(this.rumbleX, this.rumbleY, 0xff3d00, bossName(this.rumbleKind))
      } else if (this.bossId !== toU32(0) && this.bossAlive) {
        const dist: i32 = toI32(Math.sqrt((this.myVX - this.bossX) * (this.myVX - this.bossX) + (this.myVY - this.bossY) * (this.myVY - this.bossY)))
        this.drawArrow(this.bossX, this.bossY, 0xff4d5e, `${dist}`)
      }
    }

    if (this.nowTime < this.bannerUntil) {
      rasterRect(GAME_FRAME, W, H, 120, 86, W - 120, 152, 0x0c0916, 170)
      drawTextCenter(W / 2, 94, 2, this.bannerBig, 0xffffff)
      if (this.bannerSub.length > 0) {
        drawTextCenter(W / 2, 114, 1, this.bannerSub, 0x9a93b5)
      }
      if (this.bannerLine.length > 0) {
        drawTextCenter(W / 2, 130, 1, this.bannerLine, 0xffcf5a)
      }
    }

    if (this.nowTime < this.mvpUntil && this.mvpN > 0) {
      const cw: i32 = 280
      const cx: i32 = W / 2 - cw / 2
      const cy: i32 = 210
      const ch: i32 = 34 + this.mvpN * 18
      rasterRect(GAME_FRAME, W, H, cx - 2, cy - 2, cx + cw + 2, cy + ch + 2, 0xffcf5a, RASTER_SOLID)
      rasterRect(GAME_FRAME, W, H, cx, cy, cx + cw, cy + ch, 0x100c1c, 235)
      drawTextCenter(W / 2, cy + 8, 1, "TOP DAMAGE", 0xffcf5a)
      for (let i: i32 = 0; i < this.mvpN; i++) {
        const rowCol: i32 = toU32(mvpId[i]) === this.myId ? 0xffcf5a : 0xe8e4f4
        const label: string = `#${i + 1} ${this.getMvpName(i)}`
        const dmgStr: string = `${toU32(mvpDmg[i])}`
        rasterText(GAME_FRAME, W, H, cx + 14, cy + 26 + i * 18, 1, label, rowCol)
        rasterText(GAME_FRAME, W, H, cx + cw - 14 - rasterTextWidth(dmgStr, 1), cy + 26 + i * 18, 1, dmgStr, rowCol)
      }
    }

    if (this.hurtFlash > 0.01) {
      const a: i32 = toI32(this.hurtFlash * 180.0)
      rasterRect(GAME_FRAME, W, H, 0, 0, W, 14, 0xff1e32, a)
      rasterRect(GAME_FRAME, W, H, 0, H - 14, W, H, 0xff1e32, a)
      rasterRect(GAME_FRAME, W, H, 0, 0, 14, H, 0xff1e32, a)
      rasterRect(GAME_FRAME, W, H, W - 14, 0, W, H, 0xff1e32, a)
    }
    if (this.joined && this.myHp === 0) {
      rasterRect(GAME_FRAME, W, H, 0, 0, W, H, 0x78a0ff, 36)
    }
  }

  onStep(nowMs: f64): void {
    const dt: f64 = this.lastStepMs > 0.0 ? fmin(0.1, (nowMs - this.lastStepMs) / 1000.0) : 0.016
    this.lastStepMs = nowMs
    this.nowTime = nowMs

    this.pumpSocket()
    this.stepInput()

    const f: f64 = 1.0 - Math.exp(-dt * 18.0)
    this.myVX = this.myVX + (this.myX - this.myVX) * f
    this.myVY = this.myVY + (this.myY - this.myVY) * f
    for (let i: i32 = 0; i < this.entN; i++) {
      entVX[i] = entVX[i] + (entX[i] - entVX[i]) * f
      entVY[i] = entVY[i] + (entY[i] - entVY[i]) * f
      if (entSwing[i] > 0.0) {
        entSwing[i] = fmax(0.0, entSwing[i] - dt * 3.0)
      }
    }
    let targetLean: f64 = 0.0
    if (this.bossId !== toU32(0) && this.bossAlive) {
      const d: f64 = Math.sqrt((this.bossX - this.myVX) * (this.bossX - this.myVX) + (this.bossY - this.myVY) * (this.bossY - this.myVY))
      if (d < 700.0) {
        targetLean = 0.5 * fmin(1.0, (700.0 - d) / 200.0)
      }
    }
    this.camLean = this.camLean + (targetLean - this.camLean) * f * 0.25
    this.camX = this.myVX + (this.bossX - this.myVX) * this.camLean
    this.camY = this.myVY + (this.bossY - this.myVY) * this.camLean

    if (this.shake > 0.0) {
      this.shake = fmax(0.0, this.shake - dt * 1.2)
    }
    if (this.hurtFlash > 0.0) {
      this.hurtFlash = fmax(0.0, this.hurtFlash - dt * 2.0)
    }
    for (let i: i32 = 0; i < MAX_POP; i++) {
      if (popActive[i] !== 0) {
        popAge[i] = popAge[i] + dt
        if (popAge[i] > 1.2) {
          popActive[i] = 0
        }
      }
    }
  }

  onDraw(): void {
    if (this.shake > 0.0) {
      this.shakeOffX = this.nextRand() * this.shake * 14.0
      this.shakeOffY = this.nextRand() * this.shake * 14.0
    } else {
      this.shakeOffX = 0.0
      this.shakeOffY = 0.0
    }

    this.drawGround()
    if (this.hasHot) {
      this.drawIsoRing(this.hotX, this.hotY, this.hotR, 0x5c4c28, 1)
    }
    if (this.bossId !== toU32(0) && this.bossAlive) {
      this.drawIsoRing(this.bossX, this.bossY, REACH, 0x6e2430, 1)
    }
    if (this.hasRumble) {
      const pulse: f64 = 0.5 + 0.5 * Math.sin(this.nowTime / 120.0)
      this.drawIsoRing(this.rumbleX, this.rumbleY, 60.0 + 30.0 * pulse, 0xff3d00, 3)
    }
    this.drawRings()

    let dn: i32 = 0
    for (let i: i32 = 0; i < this.entN; i++) {
      sortIdx[dn] = i
      sortDepth[dn] = entVX[i] + entVY[i]
      dn = dn + 1
    }
    if (this.joined) {
      sortIdx[dn] = -1
      sortDepth[dn] = this.myVX + this.myVY
      dn = dn + 1
    }
    if (this.bossId !== toU32(0)) {
      sortIdx[dn] = -2
      sortDepth[dn] = this.bossX + this.bossY
      dn = dn + 1
    }
    for (let i: i32 = 1; i < dn; i++) {
      const keyIdx: i32 = sortIdx[i]
      const keyD: f64 = sortDepth[i]
      let j: i32 = i - 1
      while (j >= 0 && sortDepth[j] > keyD) {
        sortIdx[j + 1] = sortIdx[j]
        sortDepth[j + 1] = sortDepth[j]
        j = j - 1
      }
      sortIdx[j + 1] = keyIdx
      sortDepth[j + 1] = keyD
    }
    for (let i: i32 = 0; i < dn; i++) {
      const k: i32 = sortIdx[i]
      if (k === -1) {
        this.drawPlayer(this.myVX, this.myVY, this.myFlags, 0.0, true)
      } else if (k === -2) {
        this.drawBoss()
      } else {
        this.drawPlayer(entVX[k], entVY[k], entFlags[k], entSwing[k], false)
      }
    }

    for (let i: i32 = 0; i < MAX_POP; i++) {
      if (popActive[i] === 0) {
        continue
      }
      const sx: i32 = rasterPixel(this.isoX(popX[i], popY[i]))
      const sy: i32 = rasterPixel(this.isoY(popX[i], popY[i]))
      const d: i32 = popDmg[i]
      const isSelf: boolean = popSelf[i] !== 0
      const y: i32 = isSelf ? sy - 40 - toI32(popAge[i] * 40.0) : sy - 105 - toI32(popAge[i] * 50.0)
      const sc: i32 = isSelf ? 2 : d >= 150 ? 3 : d >= 40 ? 2 : 1
      const col: i32 = isSelf ? 0xff3b4e : d >= 150 ? 0xff4dff : d >= 40 ? 0xff9f1a : d >= 5 ? 0xffcf5a : 0xffffff
      const txt: string = isSelf ? `${d}` : d >= 150 ? `MYTHIC ${d}!` : `${d}`
      drawTextCenter(sx, y, sc, txt, col)
    }

    if (this.joined) {
      const cd: f64 = fmin(1.0, (this.nowTime - this.lastUseMs) / 1000.0)
      if (cd < 1.0) {
        const sx: i32 = rasterPixel(this.isoX(this.myVX, this.myVY))
        const sy: i32 = rasterPixel(this.isoY(this.myVX, this.myVY)) + 6
        rasterRect(GAME_FRAME, W, H, sx - 12, sy, sx + 12, sy + 3, 0x000000, 180)
        rasterRect(GAME_FRAME, W, H, sx - 12, sy, sx - 12 + toI32(24.0 * cd), sy + 3, 0xffffff, RASTER_SOLID)
      }
    }

    this.drawHud()
  }
}

const ROOT = new Array<GameState | null>(1)

// ------------------------------------------------------------ nish/page/game exports
export const init = (seed: i32): void => {
  ROOT[0] = new GameState(seed)
  gameSetSize(W, H)
}

export const sound = (id: i32): i32 => {
  const sr: i32 = 22050
  if (id === SND_SWING) {
    const buf = synthSilence(0.08, sr)
    synthTone(buf, sr, 0.0, 0.08, 320.0, 180.0, SYNTH_SQUARE, 0.18, 18.0)
    return gameWriteSamples(buf, sr)
  }
  if (id === SND_CRIT) {
    const buf = synthSilence(0.16, sr)
    synthTone(buf, sr, 0.0, 0.08, 520.0, 880.0, SYNTH_SQUARE, 0.24, 14.0)
    synthTone(buf, sr, 0.06, 0.10, 880.0, 1180.0, SYNTH_SQUARE, 0.20, 16.0)
    return gameWriteSamples(buf, sr)
  }
  if (id === SND_ROAR) {
    const buf = synthSilence(0.45, sr)
    synthTone(buf, sr, 0.0, 0.45, 110.0, 52.0, SYNTH_SQUARE, 0.30, 5.0)
    synthTone(buf, sr, 0.0, 0.35, 90.0, 45.0, SYNTH_NOISE, 0.18, 7.0)
    return gameWriteSamples(buf, sr)
  }
  if (id === SND_HURT) {
    const buf = synthSilence(0.18, sr)
    synthTone(buf, sr, 0.0, 0.18, 190.0, 75.0, SYNTH_NOISE, 0.28, 12.0)
    return gameWriteSamples(buf, sr)
  }
  if (id === SND_WIN) {
    const buf = synthSilence(0.42, sr)
    synthTone(buf, sr, 0.0, 0.14, 440.0, 440.0, SYNTH_TRIANGLE, 0.25, 8.0)
    synthTone(buf, sr, 0.12, 0.14, 554.0, 554.0, SYNTH_TRIANGLE, 0.25, 8.0)
    synthTone(buf, sr, 0.24, 0.18, 659.0, 880.0, SYNTH_SQUARE, 0.22, 10.0)
    return gameWriteSamples(buf, sr)
  }
  return 0
}

export const step = (nowMs: f64): void => {
  const g: GameState | null = ROOT[0]
  if (g !== null) {
    g.onStep(nowMs)
  }
}

export const draw = (_alpha: f64, _frameMs: f64): void => {
  const g: GameState | null = ROOT[0]
  if (g !== null) {
    g.onDraw()
  }
}
