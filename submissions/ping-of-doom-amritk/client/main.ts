// Ping of Doom — 2.5D isometric browser client on nish/gfx (wasm32 in a page
// under nish/page/gfx). Sprites of one atlas (./draw.ts) on the GPU, input
// through a GfxActionMap (keys, mouse, gamepads and a GfxStick on touch),
// sounds made with nish/synth and played through nish/gfx/audio.
// Shares ../src/bosses.ts and ../src/core.ts with the server; talks to
// tide-bridge at /ws through ./socket.ts.
import { App, runApp } from "nish/gfx"
import { GfxActionMap } from "nish/gfx/actions"
import { GFX_AXIS_LEFT_X, GFX_AXIS_LEFT_Y, GFX_PAD_NORTH, GFX_PAD_SOUTH, GfxInput, gfxReadInput } from "nish/gfx/input"
import { GfxStick } from "nish/gfx/touch"
import { GFX_NO_SOUND, gfxAddSound, gfxPlaySound } from "nish/gfx/audio"
import { RASTER_SOLID, rasterMix, rasterPixel } from "nish/raster"
import { SYNTH_NOISE, SYNTH_SQUARE, SYNTH_TRIANGLE, synthSilence, synthTone } from "nish/synth"
import { ACTION_PRESS, EVENT_KEY, KEY_CHAR, KEY_DOWN, KEY_LEFT, KEY_RIGHT, KEY_SPACE, KEY_UP, MOUSE_LEFT } from "nish/term"
import { bossEscapeLine, bossName, bossSpawnLine, bossTitle } from "../src/bosses"
import { HOT_RADIUS } from "../src/core"
import { Draw, drawSetup } from "./draw"
import { SOCKET_CLOSED, SOCKET_IDLE, SOCKET_OPEN, socketConnect, socketReceive, socketSend, socketState } from "nish/host/socket"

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
const X_CHAT: i32 = 0xa8

const BOSS_BASE: u32 = 0xffff0000
const HP_MAX: i32 = 100
const REACH: f64 = 300.0
const PARK: f64 = 235.0
// The view is VIEW_H virtual pixels tall and as wide as the window's shape.
const VIEW_H: i32 = 540
const STEP_MS: f64 = 1000.0 / 60.0
const ISO_K: f64 = 1.65

const MAX_ENT: i32 = 512
const MAX_RING: i32 = 64
const MAX_POP: i32 = 48
const MAX_PART: i32 = 256
const MAX_PROJ: i32 = 160

// Sounds
const SND_SWING: i32 = 0
const SND_CRIT: i32 = 1
const SND_ROAR: i32 = 2
const SND_HURT: i32 = 3
const SND_WIN: i32 = 4

// Module storage the page reads and writes (web/index.html):
// PLAYER_NAME: the join card's name, 32 bytes packed 4 to a word.
// CHAT_TX: outgoing chat text, 128 bytes packed 4 to a word.
// CLIENT_UI: [0 wantJoin, 1 nameLen, 2 class, 3 joined, 4 touch device seen, 5 seed, 6 screen height in CSS pixels, 7 connection lost, 8 chatLen, 9 chatOpen]
export const PLAYER_NAME: Int32Array = new Int32Array(8)
export const CHAT_TX: Int32Array = new Int32Array(32)
export const CLIENT_UI: Int32Array = new Int32Array(16)

// Each SND_* sound's id from gfxAddSound, GFX_NO_SOUND until start adds it.
const SOUND_ID: Int32Array = new Int32Array(8)

const playSound = (n: i32): void => {
  const id: i32 = SOUND_ID[n]
  if (id !== GFX_NO_SOUND) {
    gfxPlaySound(id, 0.6, 0.0)
  }
}

// Scratch byte buffers for nish/host/socket's messages
const inbox: u8[] = new Array<u8>(65536)
const rxBuf: u8[] = new Array<u8>(131072)
const txBuf: u8[] = new Array<u8>(256)

// Entity / ring / pop pools in module storage (zero per-frame allocs)
const entId: Int32Array = new Int32Array(MAX_ENT)
const entX: Float64Array = new Float64Array(MAX_ENT)
const entY: Float64Array = new Float64Array(MAX_ENT)
const entVX: Float64Array = new Float64Array(MAX_ENT)
const entVY: Float64Array = new Float64Array(MAX_ENT)
const entFlags: Int32Array = new Int32Array(MAX_ENT)
const entSeen: Int32Array = new Int32Array(MAX_ENT)
const entSwing: Float64Array = new Float64Array(MAX_ENT)
const entFace: Float64Array = new Float64Array(MAX_ENT)
const entWalk: Float64Array = new Float64Array(MAX_ENT)
const entSpeed: Float64Array = new Float64Array(MAX_ENT)

// Particles (zero-alloc fixed pool): kind 0 = glow spark, 1 = solid dust/confetti, 2 = expanding iso shockwave
const partActive: Int32Array = new Int32Array(MAX_PART)
const partKind: Int32Array = new Int32Array(MAX_PART)
const partCol: Int32Array = new Int32Array(MAX_PART)
const partX: Float64Array = new Float64Array(MAX_PART)
const partY: Float64Array = new Float64Array(MAX_PART)
const partZ: Float64Array = new Float64Array(MAX_PART)
const partVX: Float64Array = new Float64Array(MAX_PART)
const partVY: Float64Array = new Float64Array(MAX_PART)
const partVZ: Float64Array = new Float64Array(MAX_PART)
const partAge: Float64Array = new Float64Array(MAX_PART)
const partLife: Float64Array = new Float64Array(MAX_PART)
const partSize: Float64Array = new Float64Array(MAX_PART)

// Attack projectiles flying from players toward the boss
const projActive: Int32Array = new Int32Array(MAX_PROJ)
const projCls: Int32Array = new Int32Array(MAX_PROJ)
const projCol: Int32Array = new Int32Array(MAX_PROJ)
const projBig: Int32Array = new Int32Array(MAX_PROJ)
const projX0: Float64Array = new Float64Array(MAX_PROJ)
const projY0: Float64Array = new Float64Array(MAX_PROJ)
const projX1: Float64Array = new Float64Array(MAX_PROJ)
const projY1: Float64Array = new Float64Array(MAX_PROJ)
const projAge: Float64Array = new Float64Array(MAX_PROJ)
const projDur: Float64Array = new Float64Array(MAX_PROJ)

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
// Which touch slots were down last step, to see a touch land.
const TOUCH_DOWN: Int32Array = new Int32Array(10)

// ------------------------------------------------------------ byte helpers
// f64 min/max: Math.min/max with a float literal first is refused in i32 number mode.
const fmin = (a: f64, b: f64): f64 => (a < b ? a : b)
const fmax = (a: f64, b: f64): f64 => (a > b ? a : b)

// A stable pseudo-random 0..1 for a tile.
const tileHash = (x: i32, y: i32): f64 => {
  const v: f64 = Math.sin(toF64(x) * 12.9898 + toF64(y) * 78.233) * 43758.5453
  return v - Math.floor(v)
}

const getB = (b: u8[], o: i32): i32 => toI32(b[o])
const setB = (b: u8[], o: i32, v: i32): void => {
  b[o] = toU8(v & 0xff)
}
// PLAYER_NAME's bytes, packed 4 to a word so the page can write them as an Int32Array.
const nameByte = (o: i32): i32 => (PLAYER_NAME[o / 4] >> ((o & 3) * 8)) & 0xff
const setNameByte = (o: i32, v: i32): void => {
  const sh: i32 = (o & 3) * 8
  PLAYER_NAME[o / 4] = (PLAYER_NAME[o / 4] & ~(0xff << sh)) | ((v & 0xff) << sh)
}
const chatByte = (o: i32): i32 => (CHAT_TX[o / 4] >> ((o & 3) * 8)) & 0xff
const getU16 = (b: u8[], o: i32): i32 => getB(b, o) | (getB(b, o + 1) << 8)
const getU32 = (b: u8[], o: i32): u32 =>
  toU32(getB(b, o)) |
  (toU32(getB(b, o + 1)) << toU32(8)) |
  (toU32(getB(b, o + 2)) << toU32(16)) |
  (toU32(getB(b, o + 3)) << toU32(24))
const getU64 = (b: u8[], o: i32): u64 => toU64(getU32(b, o)) | (toU64(getU32(b, o + 4)) << toU64(32))
const getF32 = (b: u8[], o: i32): f64 => toF64(bitsToF32(toI32(getU32(b, o))))

const putU16 = (b: u8[], o: i32, v: i32): void => {
  setB(b, o, v & 0xff)
  setB(b, o + 1, (v >> 8) & 0xff)
}
const putU32 = (b: u8[], o: i32, v: u32): void => {
  setB(b, o, toI32(v & toU32(0xff)))
  setB(b, o + 1, toI32((v >> toU32(8)) & toU32(0xff)))
  setB(b, o + 2, toI32((v >> toU32(16)) & toU32(0xff)))
  setB(b, o + 3, toI32((v >> toU32(24)) & toU32(0xff)))
}
const putF32 = (b: u8[], o: i32, v: f64): void => putU32(b, o, toU32(f32ToBits(toF32(v))))

const decodeAscii = (b: u8[], o: i32, n: i32): string => {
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

const className = (cls: i32): string => {
  if (cls === 1) {
    return "MAGE"
  }
  if (cls === 2) {
    return "RANGER"
  }
  if (cls === 3) {
    return "CLERIC"
  }
  return "WARRIOR"
}

const classAttackName = (cls: i32): string => {
  if (cls === 1) {
    return "ARCANE BOLT"
  }
  if (cls === 2) {
    return "PIERCING SHOT"
  }
  if (cls === 3) {
    return "HOLY SMITE"
  }
  return "CLEAVE"
}

const classCritName = (cls: i32): string => {
  if (cls === 1) {
    return "METEOR NOVA"
  }
  if (cls === 2) {
    return "STARFALL VOLLEY"
  }
  if (cls === 3) {
    return "JUDGMENT"
  }
  return "EXECUTION"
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

// ------------------------------------------------------------ root state
class GameState {
  map: GfxActionMap
  stick: GfxStick
  aMove: i32
  aAttack: i32
  aRun: i32
  dr: Draw
  winW: f64 = 960.0
  winH: f64 = 540.0
  vw: i32 = 960
  vh: i32 = 540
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
  mySwing: f64 = 0.0
  myCastText: string = ""
  myCastUntil: f64 = 0.0
  myFace: f64 = 1.0
  myWalk: f64 = 0.0
  mySpeed: f64 = 0.0
  myDustCd: f64 = 0.0
  emberCd: f64 = 0.0
  autoRun: boolean = false
  hurtFlash: f64 = 0.0
  shake: f64 = 0.0
  shakeRng: u32 = 0x12345678
  shakeOffX: f64 = 0.0
  shakeOffY: f64 = 0.0

  camX: f64 = 5000.0
  camY: f64 = 5000.0
  camLean: f64 = 0.0
  camYaw: f64 = 0.0
  camFwdX: f64 = 1.0
  camFwdY: f64 = 0.0
  camRightX: f64 = 0.0
  camRightY: f64 = 1.0
  camPosX: f64 = 4825.0
  camPosY: f64 = 5000.0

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
  bossDrop: f64 = 0.0
  bossHitFlash: f64 = 0.0
  bossDeathT: f64 = 0.0
  partCursor: i32 = 0
  projCursor: i32 = 0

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

  chat0: string = ""
  chat1: string = ""
  chat2: string = ""
  chat3: string = ""
  chatUntil0: f64 = 0.0
  chatUntil1: f64 = 0.0
  chatUntil2: f64 = 0.0
  chatUntil3: f64 = 0.0

  entN: i32 = 0

  constructor(seed: i32) {
    this.dr = new Draw(960.0, 540.0, 960.0, 540.0)
    this.stick = new GfxStick(0, 0, 480, 540, 50.0, 0.15)
    const m = new GfxActionMap()
    this.aMove = m.addAxes("move")
    this.aAttack = m.addButton("attack")
    this.aRun = m.addButton("run")
    m.bindKey(this.aMove, KEY_UP, 0, 0.0, -1.0)
    m.bindKey(this.aMove, KEY_DOWN, 0, 0.0, 1.0)
    m.bindKey(this.aMove, KEY_LEFT, 0, -1.0, 0.0)
    m.bindKey(this.aMove, KEY_RIGHT, 0, 1.0, 0.0)
    m.bindKey(this.aMove, KEY_CHAR, 119, 0.0, -1.0)
    m.bindKey(this.aMove, KEY_CHAR, 115, 0.0, 1.0)
    m.bindKey(this.aMove, KEY_CHAR, 97, -1.0, 0.0)
    m.bindKey(this.aMove, KEY_CHAR, 100, 1.0, 0.0)
    m.bindPadStick(this.aMove, -1, GFX_AXIS_LEFT_X, GFX_AXIS_LEFT_Y, 0.2)
    m.bindStick(this.aMove, this.stick)
    m.bindKey(this.aAttack, KEY_SPACE, 0, 0.0, 0.0)
    m.bindMouse(this.aAttack, MOUSE_LEFT, 0.0, 0.0)
    m.bindPadButton(this.aAttack, -1, GFX_PAD_SOUTH, 0.0, 0.0)
    m.bindKey(this.aRun, KEY_CHAR, 102, 0.0, 0.0)
    m.bindPadButton(this.aRun, -1, GFX_PAD_NORTH, 0.0, 0.0)
    this.map = m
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
      setNameByte(0, 104)
      setNameByte(1, 101)
      setNameByte(2, 114)
      setNameByte(3, 111)
    }
    if (n > 16) {
      n = 16
    }
    const flen: i32 = 1 + 1 + n
    putU16(txBuf, 0, flen)
    setB(txBuf, 2, C_HELLO)
    setB(txBuf, 3, n)
    for (let i: i32 = 0; i < n; i++) {
      setB(txBuf, 4 + i, nameByte(i))
    }
    socketSend(txBuf, 0, 2 + flen)
  }

  sendClass(cls: i32): void {
    putU16(txBuf, 0, 2)
    setB(txBuf, 2, C_CLASS)
    setB(txBuf, 3, cls & 3)
    socketSend(txBuf, 0, 4)
  }

  sendChat(n: i32): void {
    let m: i32 = n
    if (m < 1) {
      return
    }
    if (m > 120) {
      m = 120
    }
    const flen: i32 = 1 + 1 + m
    putU16(txBuf, 0, flen)
    setB(txBuf, 2, X_CHAT)
    setB(txBuf, 3, m)
    for (let i: i32 = 0; i < m; i++) {
      setB(txBuf, 4 + i, chatByte(i))
    }
    socketSend(txBuf, 0, 2 + flen)
  }

  pushChat(line: string): void {
    this.chat3 = this.chat2
    this.chatUntil3 = this.chatUntil2
    this.chat2 = this.chat1
    this.chatUntil2 = this.chatUntil1
    this.chat1 = this.chat0
    this.chatUntil1 = this.chatUntil0
    this.chat0 = line
    this.chatUntil0 = this.nowTime + 10000.0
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
    this.mySwing = 1.0
    this.myCastText = `${classAttackName(this.myCls)}!`
    this.myCastUntil = this.nowTime + 550.0
    if (this.bossId !== toU32(0) && this.bossAlive) {
      const bdx: f64 = (this.bossX - this.myVX) - (this.bossY - this.myVY)
      if (bdx < -1.0) {
        this.myFace = -1.0
      } else if (bdx > 1.0) {
        this.myFace = 1.0
      }
      const d2: f64 = (this.bossX - this.myVX) * (this.bossX - this.myVX) + (this.bossY - this.myVY) * (this.bossY - this.myVY)
      if (d2 <= (REACH + 20.0) * (REACH + 20.0)) {
        this.spawnAttackFx(this.myVX, this.myVY, this.myCls, 1, true)
      }
    }
    playSound(SND_SWING)
  }

  spawnPart(x: f64, y: f64, z: f64, vx: f64, vy: f64, vz: f64, life: f64, size: f64, col: i32, kind: i32): void {
    const i: i32 = this.partCursor
    this.partCursor = (i + 1) % MAX_PART
    partActive[i] = 1
    partKind[i] = kind
    partCol[i] = col
    partX[i] = x
    partY[i] = y
    partZ[i] = z
    partVX[i] = vx
    partVY[i] = vy
    partVZ[i] = vz
    partAge[i] = 0.0
    partLife[i] = life
    partSize[i] = size
  }

  spawnBurst(wx: f64, wy: f64, z: f64, count: i32, speed: f64, col: i32, kind: i32, size: f64): void {
    for (let k: i32 = 0; k < count; k++) {
      const a: f64 = this.nextRand() * 6.2831853 + 3.1415926
      const sp: f64 = (0.35 + (this.nextRand() + 0.5) * 0.85) * speed
      const vz: f64 = 40.0 + (this.nextRand() + 0.5) * 90.0
      this.spawnPart(wx, wy, z, Math.cos(a) * sp, Math.sin(a) * sp, vz, 0.35 + (this.nextRand() + 0.5) * 0.45, size, col, kind)
    }
  }

  spawnAttackFx(wx: f64, wy: f64, cls: i32, act: i32, isSelf: boolean): void {
    if (this.bossId === toU32(0) || !this.bossAlive) {
      return
    }
    const shots: i32 = cls === 2 && act >= 2 ? 3 : 1
    for (let s: i32 = 0; s < shots; s++) {
      const i: i32 = this.projCursor
      this.projCursor = (i + 1) % MAX_PROJ
      projActive[i] = 1
      projCls[i] = cls
      projBig[i] = act >= 3 ? 2 : act >= 2 ? 1 : isSelf ? 1 : 0
      projCol[i] = act >= 3 ? 0xff4dff : act >= 2 ? 0xffcf5a : cls === 1 ? 0xb48eff : cls === 2 ? 0x6ce8a5 : cls === 3 ? 0xfff0a0 : 0xff7b7b
      projX0[i] = wx
      projY0[i] = wy
      const spread: f64 = shots === 3 ? toF64(s - 1) * 26.0 : 0.0
      projX1[i] = this.bossX + this.nextRand() * 22.0 + spread
      projY1[i] = this.bossY + this.nextRand() * 22.0 - spread * 0.5
      projAge[i] = 0.0
      projDur[i] = cls === 0 ? 0.17 : cls === 3 ? 0.24 : cls === 2 ? 0.22 : 0.30
    }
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
      entFace[i] = entFace[last]
      entWalk[i] = entWalk[last]
      entSpeed[i] = entSpeed[last]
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
          entFace[idx] = 1.0
          entWalk[idx] = (x + y) * 0.07
          entSpeed[idx] = 0.0
        }
        if ((fl >> 5) !== 0 && (entFlags[idx] >> 5) === 0) {
          entSwing[idx] = 1.0
          if (this.bossId !== toU32(0) && this.bossAlive) {
            const d2: f64 = (this.bossX - x) * (this.bossX - x) + (this.bossY - y) * (this.bossY - y)
            if (d2 <= (REACH + 20.0) * (REACH + 20.0)) {
              this.spawnAttackFx(x, y, fl & 3, fl >> 5, false)
            }
          }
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
      this.bossDrop = 1.0
      this.bossHitFlash = 0.0
      this.bossDeathT = 0.0
      this.myFightDmg = 0
      this.hasRumble = false
      this.clearRings()
      this.shake = 1.0
      this.spawnPart(this.bossX, this.bossY, 0.0, 0.0, 0.0, 0.0, 0.65, 180.0, 0xffcf5a, 2)
      this.spawnBurst(this.bossX, this.bossY, 10.0, 22, 130.0, 0xff9f40, 1, 4.0)
      playSound(SND_ROAR)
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
      this.bossHitFlash = d >= 40 ? 1.0 : 0.65
      if (d >= 40) {
        this.myCastText = `${classCritName(this.myCls)}!`
        this.myCastUntil = this.nowTime + 750.0
        this.spawnAttackFx(this.myVX, this.myVY, this.myCls, d >= 150 ? 3 : 2, true)
      }
      this.spawnPop(this.bossX + this.nextRand() * 36.0, this.bossY + this.nextRand() * 36.0, d, 0)
      this.spawnBurst(this.bossX, this.bossY, 45.0, d >= 150 ? 24 : d >= 40 ? 12 : 6, d >= 40 ? 120.0 : 75.0, d >= 150 ? 0xff4dff : d >= 40 ? 0xffcf5a : 0xffffff, 0, d >= 40 ? 5.0 : 3.2)
      if (d >= 12) {
        playSound(SND_CRIT)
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
      this.bossDeathT = 0.01
      this.clearRings()
      if (this.mvpN > 0) {
        this.mvpUntil = this.nowTime + 6500.0
      }
      if (how === 0) {
        if (this.myFightDmg > toU32(0)) {
          this.myKills = this.myKills + 1
        }
        this.shake = 0.85
        this.spawnPart(this.bossX, this.bossY, 0.0, 0.0, 0.0, 0.0, 0.8, 260.0, 0xffcf5a, 2)
        this.spawnBurst(this.bossX, this.bossY, 35.0, 28, 150.0, 0xffcf5a, 0, 5.0)
        this.spawnBurst(this.bossX, this.bossY, 30.0, 20, 120.0, 0xff5a8a, 1, 3.8)
        playSound(SND_WIN)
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
        playSound(SND_HURT)
        if (nhp === 0) {
          this.showBanner("YOU FELL", "GHOSTS DEAL NO DAMAGE — REVIVE IN 15S", "", 3200.0)
        }
      }
    } else if (op === X_CHAT) {
      if (p + 6 > end) {
        return
      }
      const nlen: i32 = getB(rxBuf, p + 4)
      if (p + 5 + nlen + 1 > end) {
        return
      }
      const tlen: i32 = getB(rxBuf, p + 5 + nlen)
      if (p + 6 + nlen + tlen > end) {
        return
      }
      const who: string = decodeAscii(rxBuf, p + 5, nlen)
      const txt: string = decodeAscii(rxBuf, p + 6 + nlen, tlen)
      this.pushChat(`${who}: ${txt}`)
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
    if (this.joined && CLIENT_UI[8] > 0) {
      const n: i32 = CLIENT_UI[8]
      CLIENT_UI[8] = 0
      this.sendChat(n)
    }
    if (this.sentHello && socketState() === SOCKET_CLOSED) {
      CLIENT_UI[7] = 1
    }
    let n: i32 = socketReceive(inbox, 0)
    while (n >= 0) {
      if (this.rxLen + n <= toI32(rxBuf.length)) {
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
    const input: GfxInput = gfxReadInput()
    if (input.width > 0 && input.height > 0) {
      this.winW = toF64(input.width)
      this.winH = toF64(input.height)
      // The view is as tall as the screen in CSS pixels (the page writes it
      // into CLIENT_UI[6]), held to 360..VIEW_H, so a phone's text and
      // sprites are as large as a desktop's at 540.
      const css: i32 = CLIENT_UI[6]
      this.vh = css <= 0 ? VIEW_H : css < 360 ? 360 : css > VIEW_H ? VIEW_H : css
      this.vw = toI32(Math.round(toF64(this.vh) * this.winW / this.winH))
      // The stick floats anywhere on the left half of the window.
      this.stick.width = input.width / 2
      this.stick.height = input.height
      this.stick.radius = this.winH * 0.09
    }
    this.stick.update(input)
    this.map.update(input)
    // A touch that lands on the attack button (window pixels) is an attack.
    let tapAttack: boolean = false
    let tapRun: boolean = false
    for (let i: i32 = 0; i < toI32(input.touches.length); i++) {
      const t = input.touches[i]
      const was: boolean = TOUCH_DOWN[i] !== 0
      TOUCH_DOWN[i] = t.down ? 1 : 0
      if (t.down) {
        CLIENT_UI[4] = 1
        if (!was && this.onButton(toF64(t.x), toF64(t.y), this.attackY(), 46.0)) {
          tapAttack = true
        } else if (!was && this.onButton(toF64(t.x), toF64(t.y), this.runY(), 32.0)) {
          tapRun = true
        }
      }
    }
    if (!this.joined || CLIENT_UI[9] !== 0) {
      return
    }
    // GfxActionMap samples whether a key is held once a step, so a press and
    // release inside one step never reads as pressed: the step's key events
    // catch those taps.
    let keyAttack: boolean = false
    let keyRun: boolean = false
    for (let i: i32 = 0; i < toI32(input.step.events.length); i++) {
      const ev = input.step.events[i]
      if (ev.type === EVENT_KEY && ev.action === ACTION_PRESS) {
        if (ev.key === KEY_SPACE) {
          keyAttack = true
        } else if (ev.key === KEY_CHAR && ev.code === 102) {
          keyRun = true
        }
      }
    }
    if (this.map.pressed(this.aAttack) || keyAttack || tapAttack) {
      this.sendUse()
    }
    if (this.map.pressed(this.aRun) || keyRun || tapRun) {
      this.autoRun = !this.autoRun
    }
    const sx: f64 = this.map.x(this.aMove)
    const sy: f64 = this.map.y(this.aMove)
    if (sx !== 0.0 || sy !== 0.0) {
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
      // WoW-style camera-relative movement: W/Up = forward into view, S/Down = back, A/D = strafe
      dx = this.camFwdX * (-sy) + this.camRightX * sx
      dy = this.camFwdY * (-sy) + this.camRightY * sx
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

  // 3D third-person WoW-style camera behind the player looking toward the boss.
  horizonY(): f64 {
    return toF64(this.vh) * 0.28
  }

  projDepth(wx: f64, wy: f64): f64 {
    return (wx - this.camPosX) * this.camFwdX + (wy - this.camPosY) * this.camFwdY
  }

  projScale(depth: f64): f64 {
    const d: f64 = depth < 24.0 ? 24.0 : depth
    return 520.0 / d
  }

  isoX(wx: f64, wy: f64): f64 {
    const depth: f64 = this.projDepth(wx, wy)
    const lat: f64 = (wx - this.camPosX) * this.camRightX + (wy - this.camPosY) * this.camRightY
    return toF64(this.vw) * 0.5 + lat * this.projScale(depth) + this.shakeOffX
  }

  isoY(wx: f64, wy: f64): f64 {
    return this.isoYZ(wx, wy, 0.0)
  }

  isoYZ(wx: f64, wy: f64, wz: f64): f64 {
    const depth: f64 = this.projDepth(wx, wy)
    return this.horizonY() + (110.0 - wz) * this.projScale(depth) * 0.85 + this.shakeOffY
  }

  drawIsoRing(wx: f64, wy: f64, rad: f64, col: i32, thick: f64): void {
    this.drawIsoRingA(wx, wy, rad, col, thick, 1.0)
  }

  drawIsoRingA(wx: f64, wy: f64, rad: f64, col: i32, thick: f64, alpha: f64): void {
    const segs: i32 = 32
    for (let i: i32 = 0; i < segs; i++) {
      const a0: f64 = toF64(i) * 6.2831853 / toF64(segs)
      const a1: f64 = toF64(i + 1) * 6.2831853 / toF64(segs)
      const x0: f64 = wx + Math.cos(a0) * rad
      const y0: f64 = wy + Math.sin(a0) * rad
      const x1: f64 = wx + Math.cos(a1) * rad
      const y1: f64 = wy + Math.sin(a1) * rad
      if (this.projDepth(x0, y0) < 26.0 || this.projDepth(x1, y1) < 26.0) {
        continue
      }
      this.dr.lineA(this.isoX(x0, y0), this.isoY(x0, y0), this.isoX(x1, y1), this.isoY(x1, y1), col, thick, alpha)
    }
  }

  drawIsoFill(wx: f64, wy: f64, rad: f64, col: i32, alpha: i32): void {
    const depth: f64 = this.projDepth(wx, wy)
    if (depth < 35.0) {
      return
    }
    const cx: f64 = this.isoX(wx, wy)
    const cy: f64 = this.isoY(wx, wy)
    const ps: f64 = this.projScale(depth)
    const rx: f64 = rad * ps
    const nearD: f64 = depth - rad > 26.0 ? depth - rad : 26.0
    const farD: f64 = depth + rad
    const ry: f64 = (this.horizonY() + 110.0 * this.projScale(nearD) * 0.85 - (this.horizonY() + 110.0 * this.projScale(farD) * 0.85)) * 0.5
    if (cx + rx < -40.0 || cx - rx > toF64(this.vw) + 40.0 || cy + ry < -40.0 || cy - ry > toF64(this.vh) + 40.0) {
      return
    }
    this.dr.ellipse(cx, cy, rx, ry > 2.0 ? ry : 2.0, col, toF64(alpha) / 256.0)
  }

  // Volcanic cavern horizon + 3D perspective obsidian floor with glowing molten lava cracks.
  drawGround(): void {
    const hy: f64 = this.horizonY()
    const vw: f64 = toF64(this.vw)
    const vh: f64 = toF64(this.vh)
    // Cavern sky gradient
    this.dr.clear(0x0b0811)
    this.dr.rect(0.0, 0.0, vw, hy, 0x130d18, 256)
    this.dr.rect(0.0, hy - 55.0, vw, hy, 0x26151c, 160)
    // Warm molten horizon glow
    this.dr.glowEllipse(vw * 0.5, hy + 6.0, vw * 0.65, 68.0, 0xff4e18, 0.22)
    // Distant volcanic cavern ridges (parallax with camYaw)
    const ridgeShift: f64 = this.camYaw * 160.0
    for (let i: i32 = -2; i < 14; i++) {
      const rx: f64 = ((toF64(i) * 115.0 - ridgeShift) % (vw + 260.0) + (vw + 260.0)) % (vw + 260.0) - 130.0
      const rh: f64 = 38.0 + toF64((i * 37 + 19) & 63)
      const rw: f64 = 75.0 + toF64((i * 23 + 11) & 47)
      this.dr.ellipse(rx, hy + 6.0, rw, rh, 0x110c14, 0.96)
    }
    // Obsidian volcanic floor base
    this.dr.rect(0.0, hy, vw, vh, 0x16111a, 256)
    this.dr.rect(0.0, hy, vw, hy + 65.0, 0x22141a, 110)

    // Perspective stone grid + molten lava fissures + basalt rocks
    const tile: f64 = 80.0
    const cxWorld: f64 = this.myVX + this.camFwdX * 260.0
    const cyWorld: f64 = this.myVY + this.camFwdY * 260.0
    const gx0: i32 = toI32(Math.floor(cxWorld / tile))
    const gy0: i32 = toI32(Math.floor(cyWorld / tile))
    const span: i32 = 8

    // Subtle stone grid lines on the ground
    for (let gx: i32 = gx0 - span; gx <= gx0 + span; gx++) {
      const wx: f64 = toF64(gx) * tile
      if (wx < 0.0 || wx > 10000.0) {
        continue
      }
      for (let gy: i32 = gy0 - span; gy < gy0 + span; gy++) {
        const wy0: f64 = toF64(gy) * tile
        const wy1: f64 = toF64(gy + 1) * tile
        const d0: f64 = this.projDepth(wx, wy0)
        const d1: f64 = this.projDepth(wx, wy1)
        if (d0 < 30.0 || d1 < 30.0 || d0 > 1200.0 || d1 > 1200.0) {
          continue
        }
        const a: f64 = fmax(0.04, 0.22 * (1.0 - fmin(1.0, (d0 + d1) / 2200.0)))
        this.dr.lineA(this.isoX(wx, wy0), this.isoY(wx, wy0), this.isoX(wx, wy1), this.isoY(wx, wy1), 0x2b2133, 1.0, a)
      }
    }
    for (let gy: i32 = gy0 - span; gy <= gy0 + span; gy++) {
      const wy: f64 = toF64(gy) * tile
      if (wy < 0.0 || wy > 10000.0) {
        continue
      }
      for (let gx: i32 = gx0 - span; gx < gx0 + span; gx++) {
        const wx0: f64 = toF64(gx) * tile
        const wx1: f64 = toF64(gx + 1) * tile
        const d0: f64 = this.projDepth(wx0, wy)
        const d1: f64 = this.projDepth(wx1, wy)
        if (d0 < 30.0 || d1 < 30.0 || d0 > 1200.0 || d1 > 1200.0) {
          continue
        }
        const a: f64 = fmax(0.04, 0.22 * (1.0 - fmin(1.0, (d0 + d1) / 2200.0)))
        this.dr.lineA(this.isoX(wx0, wy), this.isoY(wx0, wy), this.isoX(wx1, wy), this.isoY(wx1, wy), 0x2b2133, 1.0, a)
      }
    }

    // Molten lava cracks & basalt rocks per tile
    const lavaPulse: f64 = 0.72 + 0.28 * Math.sin(this.nowTime / 420.0)
    for (let gx: i32 = gx0 - span; gx <= gx0 + span; gx++) {
      for (let gy: i32 = gy0 - span; gy <= gy0 + span; gy++) {
        const wx: f64 = (toF64(gx) + 0.5) * tile
        const wy: f64 = (toF64(gy) + 0.5) * tile
        if (wx < 0.0 || wx >= 10000.0 || wy < 0.0 || wy >= 10000.0) {
          continue
        }
        const d: f64 = this.projDepth(wx, wy)
        if (d < 36.0 || d > 1150.0) {
          continue
        }
        const cx: f64 = this.isoX(wx, wy)
        const cy: f64 = this.isoY(wx, wy)
        if (cx < -100.0 || cx > vw + 100.0 || cy < hy - 20.0 || cy > vh + 80.0) {
          continue
        }
        const ps: f64 = this.projScale(d)
        const fade: f64 = fmax(0.0, 1.0 - d / 1150.0)
        const h: f64 = tileHash(gx, gy)
        if (h < 0.22) {
          // Glowing molten lava fissure
          const ang: f64 = tileHash(gy * 7 + 3, gx * 11 + 5) * 3.14159
          const lx: f64 = Math.cos(ang) * 28.0
          const ly: f64 = Math.sin(ang) * 28.0
          const mx: f64 = wx + (h - 0.11) * 40.0
          const my: f64 = wy - (h - 0.11) * 30.0
          if (this.projDepth(wx - lx, wy - ly) > 30.0 && this.projDepth(wx + lx, wy + ly) > 30.0) {
            const x0: f64 = this.isoX(wx - lx, wy - ly)
            const y0: f64 = this.isoY(wx - lx, wy - ly)
            const xm: f64 = this.isoX(mx, my)
            const ym: f64 = this.isoY(mx, my)
            const x1: f64 = this.isoX(wx + lx, wy + ly)
            const y1: f64 = this.isoY(wx + lx, wy + ly)
            this.dr.glowEllipse(xm, ym, 18.0 * ps, 6.0 * ps, 0xff4500, 0.24 * fade * lavaPulse)
            this.dr.lineA(x0, y0, xm, ym, 0xff5a14, fmax(1.2, 2.4 * ps), 0.78 * fade * lavaPulse)
            this.dr.lineA(xm, ym, x1, y1, 0xff5a14, fmax(1.2, 2.4 * ps), 0.78 * fade * lavaPulse)
            this.dr.lineA(x0, y0, xm, ym, 0xffd05a, fmax(0.7, 1.0 * ps), 0.85 * fade * lavaPulse)
            this.dr.lineA(xm, ym, x1, y1, 0xffd05a, fmax(0.7, 1.0 * ps), 0.85 * fade * lavaPulse)
          }
        } else if (h > 0.86) {
          // Dark basalt rock with volcanic rim highlight
          const r: f64 = (4.5 + (h - 0.86) * 50.0) * ps
          this.dr.ellipse(cx + r * 0.2, cy + r * 0.15, r * 1.35, r * 0.45, 0x06040a, 0.65 * fade)
          this.dr.ellipse(cx, cy - r * 0.35, r * 1.1, r * 0.75, 0x241d2b, fade)
          this.dr.ellipse(cx - r * 0.25, cy - r * 0.6, r * 0.45, r * 0.25, 0x473852, 0.8 * fade)
        }
      }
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
          this.spawnPart(rx, ry, 0.0, 0.0, 0.0, 0.0, 0.42, rr * 1.25, 0xff9a44, 2)
          this.spawnBurst(rx, ry, 6.0, 8, 95.0, 0xff6b35, 0, 3.2)
          const d: f64 = Math.sqrt((this.myX - rx) * (this.myX - rx) + (this.myY - ry) * (this.myY - ry))
          if (d < rr + 200.0 && this.shake < 0.35) {
            this.shake = 0.35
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
      this.drawIsoRing(rx, ry, rr, 0xff5266, 2.0)
      const d: f64 = Math.sqrt((this.myX - rx) * (this.myX - rx) + (this.myY - ry) * (this.myY - ry))
      if (d <= rr) {
        inside = true
      }
    }
    if (inside && this.myHp > 0) {
      this.dr.textCenter((this.isoX(this.myVX, this.myVY)), (this.isoY(this.myVX, this.myVY)) - 48, 2, "MOVE!", 0xff4d5e)
    }
  }

  drawPlayer(wx: f64, wy: f64, fl: i32, swing: f64, face: f64, walk: f64, speed: f64, isSelf: boolean): void {
    const depth: f64 = this.projDepth(wx, wy)
    if (depth < 28.0 || depth > 1400.0) {
      return
    }
    const sx: f64 = this.isoX(wx, wy)
    const sy: f64 = this.isoY(wx, wy)
    if (sx < -80.0 || sx > toF64(this.vw) + 80.0 || sy < -100.0 || sy > toF64(this.vh) + 80.0) {
      return
    }
    const ps: f64 = this.projScale(depth)
    const s: f64 = ps * (isSelf ? 0.92 : 0.85)
    const cls: i32 = fl & 3
    const ghost: boolean = (fl & 4) !== 0
    if (ghost) {
      const bob: f64 = Math.sin(this.nowTime / 240.0 + wx * 0.1) * 3.5
      const sway: f64 = Math.cos(this.nowTime / 320.0 + wy * 0.1) * 1.5
      this.dr.ellipse(sx, sy, 5.5 * s, 2.2 * s, 0x3a5299, isSelf ? 0.35 : 0.18)
      this.dr.glow(sx + sway, sy - 14.0 * s + bob, 11.0 * s, 0x8fb4ff, isSelf ? 0.38 : 0.2)
      this.dr.ellipse(sx + sway, sy - 11.0 * s + bob, 4.4 * s, 6.2 * s, 0xbcd0ff, isSelf ? 0.65 : 0.34)
      this.dr.disc(sx + sway, sy - 17.0 * s + bob, 4.5 * s, 0xd8e6ff, isSelf ? 0.78 : 0.42)
      if (isSelf) {
        this.dr.textCenter(sx, sy - 33.0 * s, 1, this.myName, 0xbcd0ff)
      }
      return
    }

    const act: i32 = fl >> 5
    const sw: f64 = swing > 0.05 ? swing : act > 0 ? 0.55 : 0.0
    const swSin: f64 = sw > 0.0 ? Math.sin(sw * 3.14159) : 0.0
    const fxCol: i32 = act === 3 ? 0xff4dff : act === 2 ? 0xffcf5a : cls === 1 ? 0xb48eff : cls === 2 ? 0x4dff88 : cls === 3 ? 0xffbb33 : 0xff5a5a

    // Walk cycle bounce, stride, and lean
    const runAmt: f64 = fmin(1.0, speed / 75.0)
    const stride: f64 = Math.sin(walk) * runAmt
    const bounce: f64 = Math.abs(Math.sin(walk)) * 2.4 * runAmt * s * 0.55
    const idleBob: f64 = (1.0 - runAmt) * Math.sin(this.nowTime / 340.0 + wx * 0.05) * 0.6 * s
    const by: f64 = sy - bounce - idleBob
    const swingLean: f64 = swing > 0.0 ? Math.sin(swing * 3.14159) * 3.2 * s : 0.0
    const lean: f64 = swingLean * face + runAmt * 1.1 * s * face

    // Soft elliptical shadow + class ground aura (Mage purple rune / self green-gold ring)
    const shScale: f64 = 1.0 - fmin(0.25, bounce * 0.02)
    if (cls === 1) {
      // Mage: glowing purple arcane rune ring on the ground (like the reference!)
      const mp: f64 = 0.6 + 0.4 * Math.sin(this.nowTime / 240.0 + wx)
      this.dr.glowEllipse(sx, sy, (11.0 + swSin * 4.0) * s, (4.4 + swSin * 1.6) * s, 0x9b4dff, (0.32 + swSin * 0.35) * mp)
      this.dr.ellipse(sx, sy, (8.8 + swSin * 2.5) * s, (3.4 + swSin * 1.0) * s, 0xd99eff, 0.48)
    } else if (isSelf) {
      const pulse: f64 = 0.5 + 0.5 * Math.sin(this.nowTime / 220.0)
      this.dr.ellipse(sx, sy, (9.2 + pulse * 1.0) * s, (3.8 + pulse * 0.4) * s, 0x4dff88, 0.32 + pulse * 0.14)
      this.dr.glowEllipse(sx, sy, 11.5 * s, 4.8 * s, 0xffcf5a, 0.2)
    }
    this.dr.ellipse(sx, sy, 6.5 * s * shScale, 2.6 * s * shScale, 0x050308, 0.62)

    const bodyCol: i32 = isSelf ? 0x3b3545 : cls === 0 ? 0x453b4a : cls === 1 ? 0x36244f : cls === 2 ? 0x1d3b2b : 0x4a3d2a
    const trimCol: i32 = isSelf ? 0xd9383a : classColor(cls)
    const darkOut: i32 = 0x09060d

    // Animated alternating legs (with dark outlines)
    const legA: f64 = stride * 2.8 * s
    const legLiftA: f64 = fmax(0.0, stride) * 2.0 * s
    const legLiftB: f64 = fmax(0.0, -stride) * 2.0 * s
    this.dr.line(sx - 1.8 * s, by - 4.5 * s, sx - 1.8 * s - legA * face, sy - legLiftB, darkOut, 3.4 * s)
    this.dr.line(sx + 1.8 * s, by - 4.5 * s, sx + 1.8 * s + legA * face, sy - legLiftA, darkOut, 3.4 * s)
    this.dr.line(sx - 1.8 * s, by - 4.5 * s, sx - 1.8 * s - legA * face, sy - legLiftB, 0x2a2433, 2.0 * s)
    this.dr.line(sx + 1.8 * s, by - 4.5 * s, sx + 1.8 * s + legA * face, sy - legLiftA, 0x2a2433, 2.0 * s)

    // Armored torso (dark-outlined pixel-ARPG style)
    const tx: f64 = sx + lean * 0.3
    this.dr.ellipse(tx, by - 9.0 * s, 5.2 * s, 6.6 * s, darkOut, 1.0)
    this.dr.ellipse(tx, by - 9.0 * s, 4.3 * s, 5.7 * s, bodyCol, 1.0)
    // Shoulder pauldrons
    this.dr.ellipse(tx - 4.2 * s, by - 12.2 * s, 2.5 * s, 2.0 * s, darkOut, 1.0)
    this.dr.ellipse(tx + 4.2 * s, by - 12.2 * s, 2.5 * s, 2.0 * s, darkOut, 1.0)
    this.dr.ellipse(tx - 4.2 * s, by - 12.2 * s, 1.9 * s, 1.4 * s, trimCol, 1.0)
    this.dr.ellipse(tx + 4.2 * s, by - 12.2 * s, 1.9 * s, 1.4 * s, trimCol, 1.0)

    // Seen-from-behind flowing cape (over the back for self & Warriors/Rangers!)
    const capeWag: f64 = Math.sin(walk * 1.4) * 1.4 * runAmt * s
    const capeCol: i32 = isSelf ? 0x8f1d24 : cls === 0 ? 0x7d1c24 : cls === 1 ? 0x512687 : cls === 2 ? 0x1b5c3b : 0xa67c2e
    this.dr.ellipseRot(tx + capeWag * 0.4, by - 7.8 * s, 4.3 * s, 6.2 * s, capeWag * 0.03, darkOut, 0.95)
    this.dr.ellipseRot(tx + capeWag * 0.4, by - 7.8 * s, 3.6 * s, 5.5 * s, capeWag * 0.03, capeCol, 0.98)

    // Head (dark-outlined helmet/hood seen from behind!)
    const hx: f64 = sx + lean * 0.45
    const hy: f64 = by - 16.5 * s
    this.dr.disc(hx, hy, 4.1 * s, darkOut, 1.0)
    this.dr.disc(hx, hy, 3.3 * s, isSelf ? 0x6c6878 : 0x544e60, 1.0)

    // Class headgear & matching weapons (animated on attack swing)
    if (cls === 1) {
      // Mage: pointed wizard hat + glowing Arcane Orb Staff
      this.dr.ellipse(hx, hy - 2.4 * s, 5.2 * s, 1.7 * s, darkOut, 1.0)
      this.dr.ellipse(hx, hy - 2.4 * s, 4.5 * s, 1.2 * s, 0x5c34a8, 1.0)
      this.dr.ellipseRot(hx - face * 0.5 * s, hy - 5.8 * s, 2.3 * s, 4.0 * s, -face * 0.18, 0x7a44d9, 1.0)
      const stX: f64 = tx + face * (5.0 + swSin * 2.5) * s
      const tipX: f64 = stX + face * (1.8 + swSin * 3.5) * s
      const tipY: f64 = by - (18.0 + swSin * 3.0) * s
      this.dr.line(stX, by - 2.0 * s, tipX, tipY, darkOut, 2.4 * s)
      this.dr.line(stX, by - 2.0 * s, tipX, tipY, 0x7b5638, 1.4 * s)
      this.dr.glow(tipX, tipY - 0.5 * s, (5.5 + swSin * 9.0) * s, sw > 0.0 ? fxCol : 0xb48eff, 0.8)
      this.dr.disc(tipX, tipY - 0.5 * s, (1.8 + swSin * 1.4) * s, 0xf2e0ff, 1.0)
    } else if (cls === 2) {
      // Ranger: emerald hood + Recurve Longbow
      this.dr.ellipse(hx, hy - 2.2 * s, 4.2 * s, 2.4 * s, 0x1e6642, 1.0)
      const bx: f64 = tx + face * (5.2 + swSin * 2.2) * s
      const byBow: f64 = by - 10.0 * s
      this.dr.ellipseRot(bx, byBow, 1.6 * s, 5.8 * s, face * 0.16, 0x3b8c5a, 1.0)
      const pull: f64 = swSin * 3.2 * s
      this.dr.lineA(bx - face * 0.7 * s, byBow - 5.0 * s, bx - face * (0.7 * s + pull), byBow, 0xa8ffbe, 1.1, 0.9)
      this.dr.lineA(bx - face * (0.7 * s + pull), byBow, bx - face * 0.7 * s, byBow + 5.0 * s, 0xa8ffbe, 1.1, 0.9)
      if (sw > 0.0) {
        this.dr.lineA(bx - face * pull, byBow, bx + face * 8.5 * s, byBow, 0x4dff88, 2.0 * s, 0.95)
        this.dr.glow(bx + face * 8.5 * s, byBow, 6.0 * s, 0x4dff88, 0.7 * sw)
      }
    } else if (cls === 3) {
      // Cleric: floating golden halo + Radiant Sun Mace + GOLDEN PROTECTIVE DOME on cast!
      const haloBob: f64 = Math.sin(this.nowTime / 260.0 + wx) * 0.9 * s
      this.dr.glowEllipse(hx, hy - 5.5 * s + haloBob, (5.5 + swSin * 4.5) * s, (2.2 + swSin * 1.6) * s, 0xffcc44, 0.7)
      this.dr.ellipse(hx, hy - 5.5 * s + haloBob, 3.8 * s, 1.1 * s, 0xfff0a0, 0.95)
      const mx: f64 = tx + face * (4.8 + swSin * 1.2) * s
      const myTop: f64 = by - (15.0 + swSin * 7.5) * s
      this.dr.line(mx, by - (6.0 + swSin * 4.0) * s, mx + face * 1.5 * s, myTop, 0xd6b060, 1.8 * s)
      this.dr.glow(mx + face * 1.6 * s, myTop - 0.5 * s, (4.5 + swSin * 8.0) * s, 0xffaa22, 0.8)
      this.dr.disc(mx + face * 1.6 * s, myTop - 0.5 * s, (2.2 + swSin * 0.8) * s, 0xfff5c2, 1.0)
      if (sw > 0.0) {
        // Golden translucent protective dome bubble (straight from the reference!)
        this.dr.glow(sx, by - 10.0 * s, 21.0 * s, 0xff9911, 0.42 * sw)
        this.dr.disc(sx, by - 10.0 * s, 16.5 * s, 0xffbb33, 0.22 * sw)
        this.dr.ellipse(sx, by - 16.0 * s, 10.5 * s, 5.0 * s, 0xffe899, 0.25 * sw)
      }
    } else {
      // Warrior: crested iron helm + shield + glowing Broadsword / Chainsword
      this.dr.ellipse(hx, hy - 2.0 * s, 3.9 * s, 2.2 * s, 0x7a7e8f, 1.0)
      this.dr.ellipseRot(hx, hy - 4.8 * s, 1.2 * s, 2.8 * s, 0.0, 0xd9383a, 1.0)
      this.dr.ellipse(tx - face * 4.8 * s, by - 8.5 * s, 2.6 * s, 4.2 * s, darkOut, 1.0)
      this.dr.ellipse(tx - face * 4.8 * s, by - 8.5 * s, 2.0 * s, 3.4 * s, 0x8e96a8, 1.0)
      this.dr.ellipse(tx - face * 4.8 * s, by - 8.5 * s, 1.0 * s, 2.0 * s, 0xc9302c, 1.0)
      const swAng: f64 = sw > 0.0 ? (-1.35 + (1.0 - sw) * 2.55) * face : -0.45 * face
      const sx0: f64 = tx + face * 4.2 * s
      const sy0: f64 = by - 9.0 * s
      const sx1: f64 = sx0 + Math.cos(swAng - 1.57) * face * 13.5 * s
      const sy1: f64 = sy0 + Math.sin(swAng - 1.57) * 13.5 * s
      const swThick: f64 = sw > 0.0 ? 3.0 : 2.1
      this.dr.line(sx0, sy0, sx1, sy1, darkOut, (swThick + 1.4) * s)
      this.dr.line(sx0, sy0, sx1, sy1, sw > 0.0 ? fxCol : 0xe2e8f5, swThick * s)
      if (sw > 0.0) {
        const prevAng: f64 = swAng - 0.55 * face
        const sxP: f64 = sx0 + Math.cos(prevAng - 1.57) * face * 12.5 * s
        const syP: f64 = sy0 + Math.sin(prevAng - 1.57) * 12.5 * s
        const arcThick: f64 = act >= 2 ? 6.0 : 3.8
        this.dr.lineA(sxP, syP, sx1, sy1, fxCol, arcThick * s, 0.78 * sw)
        const gr: f64 = act >= 3 ? 12.0 : 7.0
        this.dr.glow(sx1, sy1, gr * s, fxCol, 0.65 * sw)
      }
    }

    // Overhead HP bar for hurt allies
    const q: i32 = (fl >> 3) & 3
    if (!isSelf && q < 3 && depth < 700.0) {
      const bx: f64 = sx - 7.0 * s
      const byBar: f64 = by - 25.0 * s
      const bw: f64 = 14.0 * s
      this.dr.rect(bx, byBar, bx + bw, byBar + 3.0, 0x000000, RASTER_SOLID)
      this.dr.rect(bx, byBar, bx + bw * toF64(q + 1) / 4.0, byBar + 3.0, q === 0 ? 0xe0452b : 0xffb347, RASTER_SOLID)
    }
    if (isSelf) {
      this.dr.textCenter(sx, by - 31.0 * s, 1, this.myName, 0xffffff)
      if (this.nowTime < this.myCastUntil && this.myCastText.length > 0) {
        const ca: f64 = fmin(1.0, (this.myCastUntil - this.nowTime) / 220.0)
        this.dr.textCenterA(sx, by - 40.0 * s - (1.0 - ca) * 8.0, 1.0, this.myCastText, fxCol, ca)
      }
    }
  }

  drawBoss(): void {
    if (this.bossId === toU32(0)) {
      return
    }
    const depth: f64 = this.projDepth(this.bossX, this.bossY)
    if (depth < 40.0 || depth > 2200.0) {
      return
    }
    const sx: f64 = this.isoX(this.bossX, this.bossY)
    const sy: f64 = this.isoY(this.bossX, this.bossY)
    if (sx < -280.0 || sx > toF64(this.vw) + 280.0 || sy < -300.0 || sy > toF64(this.vh) + 200.0) {
      return
    }
    const ps: f64 = this.projScale(depth)
    const s: f64 = ps * 2.1
    const dead: boolean = !this.bossAlive
    if (dead && this.bossOver === 1) {
      return
    }
    const phase: i32 = this.bossFlags & 3
    const rage: boolean = (this.bossFlags & 4) !== 0 && !dead

    // Sky-drop landing offset + death collapse
    const dropZ: f64 = this.bossDrop > 0.0 ? this.bossDrop * this.bossDrop * 240.0 * ps * 0.85 : 0.0
    const collapse: f64 = dead ? fmin(1.0, this.bossDeathT) : 0.0
    const alpha: f64 = dead ? fmax(0.22, 1.0 - collapse * 0.72) : 1.0

    // Pulsing molten danger aura on the ground
    if (!dead) {
      const auraPulse: f64 = 0.5 + 0.5 * Math.sin(this.nowTime / (rage ? 110.0 : phase >= 2 ? 170.0 : 280.0))
      const auraCol: i32 = rage ? 0xff4500 : phase >= 2 ? 0xff3b1f : 0xff6a1a
      const auraR: f64 = (44.0 + auraPulse * 9.0 + toF64(phase) * 5.0) * s
      this.dr.glowEllipse(sx, sy, auraR * 1.4, auraR * 0.55, auraCol, rage ? 0.45 : 0.28)
    }

    // Ground shadow
    const shK: f64 = 1.0 - fmin(0.65, dropZ / 300.0)
    this.dr.ellipse(sx, sy, 34.0 * s * shK, 12.0 * s * shK, 0x050308, 0.7)

    // Breathing squash-and-stretch + hit flash recoil
    const breath: f64 = dead ? 0.0 : Math.sin(this.nowTime / (rage ? 160.0 : 280.0))
    const bob: f64 = dead ? collapse * 22.0 * s : breath * 3.0 * s * 0.5 - dropZ
    const hitSquash: f64 = this.bossHitFlash * 0.14
    const sqX: f64 = 1.0 + breath * 0.04 + hitSquash + collapse * 0.25
    const sqY: f64 = 1.0 - breath * 0.04 - hitSquash - collapse * 0.45

    let armorCol: i32 = dead ? 0x3b3842 : rage ? 0x5c2b26 : rasterMix(0x3a3644, bossColor(this.bossKind), 0.32)
    let coreCol: i32 = dead ? 0x4c4855 : rage ? 0xff4500 : bossColor(this.bossKind)
    if (this.bossHitFlash > 0.02 && !dead) {
      armorCol = rasterMix(armorCol, 0xffffff, this.bossHitFlash * 0.65)
      coreCol = rasterMix(coreCol, 0xffffff, this.bossHitFlash * 0.8)
    }
    const darkOut: i32 = 0x08050c
    const trimCol: i32 = dead ? 0x4c4855 : rasterMix(armorCol, 0xffffff, 0.24)
    const arch: i32 = this.bossKind % 6
    const by: f64 = sy + bob
    const armWag: f64 = dead ? 0.0 : Math.sin(this.nowTime / (rage ? 130.0 : 240.0)) * 5.0 * s

    if (arch === 2) {
      // Armored Mega Crab: dark-outlined shell, glowing vents, snapping dual pincers, stalk eyes
      for (let leg: i32 = 0; leg < 3; leg++) {
        const ly: f64 = sy - toF64(leg) * 4.5 * s
        const lw: f64 = dead ? 0.0 : Math.sin(this.nowTime / 140.0 + toF64(leg) * 1.8) * 3.0 * s
        this.dr.lineA(sx - 18.0 * s, by - 18.0 * s, sx - (34.0 + toF64(leg) * 3.0) * s, ly - lw, darkOut, 5.2 * s, alpha)
        this.dr.lineA(sx + 18.0 * s, by - 18.0 * s, sx + (34.0 + toF64(leg) * 3.0) * s, ly + lw, darkOut, 5.2 * s, alpha)
        this.dr.lineA(sx - 18.0 * s, by - 18.0 * s, sx - (34.0 + toF64(leg) * 3.0) * s, ly - lw, armorCol, 3.0 * s, alpha)
        this.dr.lineA(sx + 18.0 * s, by - 18.0 * s, sx + (34.0 + toF64(leg) * 3.0) * s, ly + lw, armorCol, 3.0 * s, alpha)
      }
      this.dr.ellipse(sx, by - 26.0 * s, 30.0 * s * sqX, 20.0 * s * sqY, darkOut, alpha)
      this.dr.ellipse(sx, by - 26.0 * s, 27.5 * s * sqX, 17.5 * s * sqY, armorCol, alpha)
      this.dr.ellipse(sx - 5.0 * s, by - 32.0 * s, 14.0 * s * sqX, 7.0 * s * sqY, trimCol, alpha * 0.7)
      this.dr.ellipseRot(sx - 32.0 * s, by - 38.0 * s + armWag, 11.5 * s, 7.5 * s, -0.4, darkOut, alpha)
      this.dr.ellipseRot(sx + 32.0 * s, by - 38.0 * s - armWag, 11.5 * s, 7.5 * s, 0.4, darkOut, alpha)
      this.dr.ellipseRot(sx - 32.0 * s, by - 38.0 * s + armWag, 9.5 * s, 5.8 * s, -0.4, coreCol, alpha)
      this.dr.ellipseRot(sx + 32.0 * s, by - 38.0 * s - armWag, 9.5 * s, 5.8 * s, 0.4, coreCol, alpha)
      if (!dead) {
        this.dr.glow(sx - 11.0 * s, by - 52.0 * s, 8.0 * s, 0xffaa22, 0.85)
        this.dr.glow(sx + 11.0 * s, by - 52.0 * s, 8.0 * s, 0xffaa22, 0.85)
        this.dr.disc(sx - 11.0 * s, by - 52.0 * s, 3.0 * s, 0xffffff, 1.0)
        this.dr.disc(sx + 11.0 * s, by - 52.0 * s, 3.0 * s, 0xffffff, 1.0)
      }
    } else if (arch === 3) {
      // Spectral Void Phantom: dark-outlined hooded cloak, orbiting void orbs, glowing eyes
      const floatY: f64 = by - 12.0 * s
      this.dr.glow(sx, floatY - 36.0 * s, 38.0 * s, coreCol, dead ? 0.1 : 0.38)
      this.dr.ellipse(sx, floatY - 28.0 * s, 22.0 * s * sqX, 28.0 * s * sqY, darkOut, alpha * 0.92)
      this.dr.ellipse(sx, floatY - 28.0 * s, 19.0 * s * sqX, 25.0 * s * sqY, armorCol, alpha * 0.92)
      this.dr.ellipse(sx, floatY - 46.0 * s, 16.0 * s * sqX, 16.0 * s * sqY, darkOut, alpha)
      this.dr.ellipse(sx, floatY - 46.0 * s, 13.5 * s * sqX, 13.5 * s * sqY, coreCol, alpha * 0.9)
      if (!dead) {
        for (let k: i32 = 0; k < 3; k++) {
          const oa: f64 = this.nowTime / 420.0 + toF64(k) * 2.094
          const ox: f64 = sx + Math.cos(oa) * 34.0 * s
          const oy: f64 = floatY - 32.0 * s + Math.sin(oa) * 12.0 * s
          this.dr.glow(ox, oy, 8.0 * s, 0xc864ff, 0.8)
          this.dr.disc(ox, oy, 3.0 * s, 0xffffff, 0.98)
        }
        this.dr.glow(sx - 5.0 * s, floatY - 48.0 * s, 8.0 * s, 0xff66ff, 0.9)
        this.dr.glow(sx + 5.0 * s, floatY - 48.0 * s, 8.0 * s, 0xff66ff, 0.9)
        this.dr.disc(sx - 5.0 * s, floatY - 48.0 * s, 2.6 * s, 0xffffff, 1.0)
        this.dr.disc(sx + 5.0 * s, floatY - 48.0 * s, 2.6 * s, 0xffffff, 1.0)
      }
    } else if (arch === 5) {
      // Void Dragon: dark-outlined flapping wings, glowing molten chest, horned crest
      const flap: f64 = dead ? -14.0 * s : Math.sin(this.nowTime / (rage ? 120.0 : 210.0)) * 16.0 * s
      this.dr.ellipseRot(sx - 30.0 * s, by - 46.0 * s + flap * 0.5, 22.0 * s, 10.5 * s, -0.35 + flap * 0.015, darkOut, alpha)
      this.dr.ellipseRot(sx + 30.0 * s, by - 46.0 * s + flap * 0.5, 22.0 * s, 10.5 * s, 0.35 - flap * 0.015, darkOut, alpha)
      this.dr.ellipseRot(sx - 30.0 * s, by - 46.0 * s + flap * 0.5, 19.0 * s, 8.5 * s, -0.35 + flap * 0.015, armorCol, alpha)
      this.dr.ellipseRot(sx + 30.0 * s, by - 46.0 * s + flap * 0.5, 19.0 * s, 8.5 * s, 0.35 - flap * 0.015, armorCol, alpha)
      this.dr.ellipse(sx, by - 34.0 * s, 21.0 * s * sqX, 24.0 * s * sqY, darkOut, alpha)
      this.dr.ellipse(sx, by - 34.0 * s, 18.5 * s * sqX, 21.5 * s * sqY, armorCol, alpha)
      this.dr.disc(sx, by - 58.0 * s, 14.0 * s * sqX, darkOut, alpha)
      this.dr.disc(sx, by - 58.0 * s, 12.0 * s * sqX, trimCol, alpha)
      this.dr.lineA(sx - 7.0 * s, by - 66.0 * s, sx - 21.0 * s, by - 84.0 * s, 0xf4ead2, 3.8 * s, alpha)
      this.dr.lineA(sx + 7.0 * s, by - 66.0 * s, sx + 21.0 * s, by - 84.0 * s, 0xf4ead2, 3.8 * s, alpha)
      if (!dead) {
        this.dr.glow(sx, by - 35.0 * s, 14.0 * s, 0xff6a1a, 0.8)
        this.dr.glow(sx - 4.5 * s, by - 59.0 * s, 7.5 * s, 0xffaa22, 0.85)
        this.dr.glow(sx + 4.5 * s, by - 59.0 * s, 7.5 * s, 0xffaa22, 0.85)
        this.dr.disc(sx - 4.5 * s, by - 59.0 * s, 2.5 * s, 0xffffff, 1.0)
        this.dr.disc(sx + 4.5 * s, by - 59.0 * s, 2.5 * s, 0xffffff, 1.0)
      }
    } else {
      // Void-Breaker Titan (0, 1, 4): massive armored colossus, back flame vents, glowing molten chest core, giant warhammer!
      if (!dead) {
        // Back exhaust flame vents
        const flH: f64 = (10.0 + 4.0 * Math.sin(this.nowTime / 85.0)) * s
        this.dr.glow(sx - 12.0 * s, by - 72.0 * s, flH, 0xff5a14, 0.78)
        this.dr.glow(sx + 12.0 * s, by - 72.0 * s, flH, 0xff5a14, 0.78)
        this.dr.lineA(sx - 11.0 * s, by - 58.0 * s, sx - 15.0 * s, by - 72.0 * s, darkOut, 5.0 * s, alpha)
        this.dr.lineA(sx + 11.0 * s, by - 58.0 * s, sx + 15.0 * s, by - 72.0 * s, darkOut, 5.0 * s, alpha)
      }
      // Heavy armored legs
      this.dr.ellipse(sx - 13.0 * s, sy - 11.0 * s, 8.5 * s, 13.0 * s, darkOut, alpha)
      this.dr.ellipse(sx + 13.0 * s, sy - 11.0 * s, 8.5 * s, 13.0 * s, darkOut, alpha)
      this.dr.ellipse(sx - 13.0 * s, sy - 11.0 * s, 6.5 * s, 11.0 * s, armorCol, alpha)
      this.dr.ellipse(sx + 13.0 * s, sy - 11.0 * s, 6.5 * s, 11.0 * s, armorCol, alpha)
      // Massive torso + glowing molten furnace core
      this.dr.ellipse(sx, by - 40.0 * s, 26.0 * s * sqX, 24.0 * s * sqY, darkOut, alpha)
      this.dr.ellipse(sx, by - 40.0 * s, 23.0 * s * sqX, 21.0 * s * sqY, armorCol, alpha)
      if (!dead) {
        this.dr.glow(sx, by - 38.0 * s, 15.0 * s, 0xff6a14, 0.85)
        this.dr.ellipse(sx, by - 38.0 * s, 6.0 * s, 9.0 * s, 0xffcf5a, 0.95)
      }
      // Huge armored shoulder pauldrons (right shoulder has a glowing purple void portal!)
      this.dr.disc(sx - 25.0 * s, by - 52.0 * s, 13.5 * s, darkOut, alpha)
      this.dr.disc(sx + 25.0 * s, by - 52.0 * s, 13.5 * s, darkOut, alpha)
      this.dr.disc(sx - 25.0 * s, by - 52.0 * s, 11.2 * s, trimCol, alpha)
      this.dr.disc(sx + 25.0 * s, by - 52.0 * s, 11.2 * s, trimCol, alpha)
      if (!dead) {
        this.dr.glow(sx + 25.0 * s, by - 52.0 * s, 9.5 * s, 0x9b4dff, 0.85)
        this.dr.disc(sx + 25.0 * s, by - 52.0 * s, 4.5 * s, 0x2a0f4d, 0.95)
      }
      // Armored arms + GIANT MOLTEN WARHAMMER on left hand!
      this.dr.ellipseRot(sx + 29.0 * s, by - 32.0 * s - armWag, 8.5 * s, 13.5 * s, -0.2, darkOut, alpha)
      this.dr.ellipseRot(sx + 29.0 * s, by - 32.0 * s - armWag, 6.8 * s, 11.5 * s, -0.2, armorCol, alpha)
      // Warhammer shaft & massive head slamming down
      const hxW: f64 = sx - 36.0 * s
      const hyW: f64 = sy - 14.0 * s + armWag * 0.6
      this.dr.lineA(sx - 24.0 * s, by - 36.0 * s, hxW, hyW, darkOut, 5.5 * s, alpha)
      this.dr.lineA(sx - 24.0 * s, by - 36.0 * s, hxW, hyW, 0x6c6578, 3.0 * s, alpha)
      this.dr.ellipse(hxW, hyW, 13.5 * s, 15.5 * s, darkOut, alpha)
      this.dr.ellipse(hxW, hyW, 11.0 * s, 13.0 * s, armorCol, alpha)
      if (!dead) {
        this.dr.glow(hxW, hyW + 8.0 * s, 14.0 * s, 0xff5a14, 0.72)
        this.dr.rect(hxW - 8.0 * s, hyW + 6.0 * s, hxW + 8.0 * s, hyW + 10.0 * s, 0xffaa22, RASTER_SOLID)
      }
      // Horned Titan helmet + glowing molten eyes
      this.dr.disc(sx, by - 62.0 * s, 12.5 * s * sqX, darkOut, alpha)
      this.dr.disc(sx, by - 62.0 * s, 10.5 * s * sqX, trimCol, alpha)
      this.dr.lineA(sx - 7.0 * s, by - 69.0 * s, sx - 16.0 * s, by - 82.0 * s, 0xd8d0c5, 3.8 * s, alpha)
      this.dr.lineA(sx + 7.0 * s, by - 69.0 * s, sx + 16.0 * s, by - 82.0 * s, 0xd8d0c5, 3.8 * s, alpha)
      if (!dead) {
        this.dr.glow(sx - 4.0 * s, by - 63.0 * s, 6.5 * s, 0xff7a14, 0.9)
        this.dr.glow(sx + 4.0 * s, by - 63.0 * s, 6.5 * s, 0xff7a14, 0.9)
        this.dr.disc(sx - 4.0 * s, by - 63.0 * s, 2.2 * s, 0xfff0b0, 1.0)
        this.dr.disc(sx + 4.0 * s, by - 63.0 * s, 2.2 * s, 0xfff0b0, 1.0)
      }
    }
  }

  drawProjectiles(): void {
    for (let i: i32 = 0; i < MAX_PROJ; i++) {
      if (projActive[i] === 0) {
        continue
      }
      const p: f64 = fmin(1.0, projAge[i] / projDur[i])
      const x: f64 = projX0[i] + (projX1[i] - projX0[i]) * p
      const y: f64 = projY0[i] + (projY1[i] - projY0[i]) * p
      const depth: f64 = this.projDepth(x, y)
      if (depth < 28.0) {
        continue
      }
      const ps: f64 = this.projScale(depth)
      const cls: i32 = projCls[i]
      const col: i32 = projCol[i]
      const big: i32 = projBig[i]
      const wz: f64 = 20.0 + Math.sin(p * 3.14159) * (cls === 2 ? 26.0 : 14.0)
      const sx: f64 = this.isoX(x, y)
      const sy: f64 = this.isoYZ(x, y, wz)
      if (cls === 3) {
        // Cleric (Holy Smite / Judgment): golden pillar of light from the sky
        if (this.projDepth(projX1[i], projY1[i]) < 30.0) {
          continue
        }
        const bx: f64 = this.isoX(projX1[i], projY1[i])
        const by: f64 = this.isoYZ(projX1[i], projY1[i], 28.0)
        const ba: f64 = (1.0 - p) * 0.92
        const bw1: f64 = big >= 2 ? 11.0 : 5.0
        const bw2: f64 = big >= 2 ? 4.0 : 2.0
        const bgr: f64 = big >= 2 ? 26.0 : 14.0
        this.dr.lineA(bx, by - 160.0 * ps, bx, by + 12.0 * ps, col, bw1 * ps, ba)
        this.dr.lineA(bx, by - 160.0 * ps, bx, by + 12.0 * ps, 0xffffff, bw2 * ps, ba)
        this.dr.glow(bx, by + 6.0 * ps, bgr * ps, col, ba)
      } else if (cls === 0) {
        // Warrior (Cleave / Execution): wide curved energy slash wave
        const baseSz: f64 = big >= 2 ? 15.0 : big >= 1 ? 10.5 : 7.5
        const sz: f64 = baseSz * ps
        this.dr.glow(sx, sy, sz * 1.4, col, (1.0 - p * 0.6) * 0.65)
        this.dr.ellipse(sx, sy, sz * 1.1, sz * 0.32, col, 0.95 - p * 0.4)
        this.dr.ellipse(sx, sy, sz * 0.85, sz * 0.16, 0xffffff, 0.9 - p * 0.4)
      } else if (cls === 2) {
        // Ranger (Piercing Shot / Starfall Volley): emerald-green glowing arrow streak
        const tp: f64 = fmax(0.0, p - 0.24)
        const txW: f64 = projX0[i] + (projX1[i] - projX0[i]) * tp
        const tyW: f64 = projY0[i] + (projY1[i] - projY0[i]) * tp
        if (this.projDepth(txW, tyW) < 28.0) {
          continue
        }
        const tx: f64 = this.isoX(txW, tyW)
        const ty: f64 = this.isoYZ(txW, tyW, 20.0 + Math.sin(tp * 3.14159) * 26.0)
        const rw: f64 = big >= 2 ? 3.5 : 2.0
        const rg: f64 = big >= 2 ? 9.0 : 5.0
        const rd: f64 = big >= 2 ? 2.6 : 1.5
        this.dr.lineA(tx, ty, sx, sy, 0x4dff88, rw * ps, 0.95)
        this.dr.glow(sx, sy, rg * ps, 0x4dff88, 0.7)
        this.dr.disc(sx, sy, rd * ps, 0xffffff, 1.0)
      } else {
        // Mage (Arcane Bolt / Meteor Nova): swirling purple void vortex orb
        const tp: f64 = fmax(0.0, p - 0.22)
        const txW: f64 = projX0[i] + (projX1[i] - projX0[i]) * tp
        const tyW: f64 = projY0[i] + (projY1[i] - projY0[i]) * tp
        if (this.projDepth(txW, tyW) < 28.0) {
          continue
        }
        const tx: f64 = this.isoX(txW, tyW)
        const ty: f64 = this.isoYZ(txW, tyW, 20.0 + Math.sin(tp * 3.14159) * 14.0)
        const mw: f64 = big >= 2 ? 5.0 : 2.8
        const mg: f64 = big >= 2 ? 16.0 : 9.0
        const md: f64 = big >= 2 ? 4.4 : 2.5
        this.dr.lineA(tx, ty, sx, sy, col, mw * ps, 0.78)
        this.dr.glow(sx, sy, mg * ps, 0xb44dff, 0.9)
        this.dr.disc(sx, sy, md * ps, 0xffffff, 0.98)
      }
    }
  }

  drawParticles(): void {
    for (let i: i32 = 0; i < MAX_PART; i++) {
      if (partActive[i] === 0) {
        continue
      }
      const p: f64 = fmin(1.0, partAge[i] / partLife[i])
      const a: f64 = 1.0 - p
      const kind: i32 = partKind[i]
      const col: i32 = partCol[i]
      if (kind === 2) {
        const r: f64 = partSize[i] * (0.15 + 0.85 * (1.0 - (1.0 - p) * (1.0 - p)))
        this.drawIsoRingA(partX[i], partY[i], r, col, 3.0 * a + 1.0, a * 0.85)
      } else {
        const depth: f64 = this.projDepth(partX[i], partY[i])
        if (depth < 28.0) {
          continue
        }
        const ps: f64 = this.projScale(depth)
        const sx: f64 = this.isoX(partX[i], partY[i])
        const sy: f64 = this.isoYZ(partX[i], partY[i], partZ[i])
        const sz: f64 = partSize[i] * (0.4 + 0.6 * a) * ps * 0.75
        if (kind === 0) {
          this.dr.glow(sx, sy, sz * 2.4, col, a * 0.78)
          this.dr.disc(sx, sy, sz * 0.7, 0xffffff, a * 0.9)
        } else {
          this.dr.disc(sx, sy, sz, col, a * 0.78)
        }
      }
    }
  }

  drawArrow(tx: f64, ty: f64, col: i32, label: string): void {
    const depth: f64 = this.projDepth(tx, ty)
    const sx: f64 = this.isoX(tx, ty)
    const sy: f64 = this.isoY(tx, ty)
    if (depth > 40.0 && sx > 40.0 && sx < toF64(this.vw - 40) && sy > 70.0 && sy < toF64(this.vh - 60)) {
      return
    }
    const lat: f64 = (tx - this.camPosX) * this.camRightX + (ty - this.camPosY) * this.camRightY
    const cx: f64 = toF64(this.vw) * 0.5
    const cy: f64 = this.horizonY() + 14.0
    const dx: f64 = depth > 0.0 ? sx - cx : lat >= 0.0 ? 200.0 : -200.0
    const ax: f64 = fmax(56.0, fmin(toF64(this.vw - 56), cx + fmax(-260.0, fmin(260.0, dx))))
    const ay: f64 = cy
    this.dr.disc(ax, ay, 11.0, 0x08060c, 0.9)
    this.dr.disc(ax, ay, 8.5, col, 1.0)
    this.dr.textCenter(ax, ay + 14.0, 1, label, 0xffffff)
  }

  drawHud(): void {
    // 1. Ornate Top-Center Boss HP Bar (dark iron frame, phase notches at 66% and 33%)
    if (this.bossId !== toU32(0)) {
      const bw: i32 = 420
      const bx: i32 = this.vw / 2 - bw / 2
      const rage: boolean = (this.bossFlags & 4) !== 0 && this.bossAlive
      this.dr.textCenterI(this.vw / 2, 8, 2, bossName(this.bossKind), rage ? 0xff9a3c : 0xf2e8ff)
      this.dr.textCenterI(this.vw / 2, 26, 1, bossTitle(this.bossKind), 0x9a93b5)
      // Ornate dark-iron outer frame + bevel
      this.dr.rectI(bx - 6, 37, bx + bw + 6, 57, 0x09070d, RASTER_SOLID)
      this.dr.rectI(bx - 4, 39, bx + bw + 4, 55, 0x3b3545, RASTER_SOLID)
      this.dr.rectI(bx - 2, 41, bx + bw + 2, 53, 0x16111c, RASTER_SOLID)
      const fillW: i32 = this.bossAlive ? bw * this.bossHpPm / 1000 : 0
      const barCol: i32 = rage ? 0xff5a14 : 0xc92a38
      const hiCol: i32 = rage ? 0xffaa33 : 0xff5a66
      this.dr.rectI(bx, 42, bx + fillW, 52, barCol, RASTER_SOLID)
      this.dr.rectI(bx, 42, bx + fillW, 45, hiCol, 150)
      // Phase notches at 33% and 66%
      this.dr.rectI(bx + bw / 3, 41, bx + bw / 3 + 2, 53, 0x09070d, RASTER_SOLID)
      this.dr.rectI(bx + (bw * 2) / 3, 41, bx + (bw * 2) / 3 + 2, 53, 0x09070d, RASTER_SOLID)
      const secsLeft: i32 = this.bossEnd > this.tick ? (this.bossEnd - this.tick) / 20 : 0
      const pct: i32 = this.bossAlive ? this.bossHpPm / 10 : 0
      this.dr.textI(bx, 60, 1, this.bossAlive ? `${pct}% HP` : this.bossOver === 0 ? "DEFEATED" : "ESCAPED", 0xc8c0dc)
      const tStr: string = `${secsLeft}S`
      this.dr.textI(bx + bw - this.dr.textWidth(tStr, 1), 60, 1, tStr, 0xc8c0dc)
    }

    // 2. Top-Right Framed Minimap (matching dark-fantasy ARPG layout, with view cone!)
    const ms: i32 = 104
    const mx: i32 = this.vw - ms - 12
    const my: i32 = 12
    this.dr.rectI(mx - 4, my - 4, mx + ms + 4, my + ms + 4, 0x09070d, RASTER_SOLID)
    this.dr.rectI(mx - 2, my - 2, mx + ms + 2, my + ms + 2, 0x4a4058, RASTER_SOLID)
    this.dr.rectI(mx, my, mx + ms, my + ms, 0x100c16, 235)
    const sc: f64 = toF64(ms) / 10000.0
    if (this.hasHot) {
      this.dr.disc(toF64(mx) + this.hotX * sc, toF64(my) + this.hotY * sc, 4.0, 0xffcf5a, 0.45)
    }
    if (this.hasRumble) {
      this.dr.disc(toF64(mx) + this.rumbleX * sc, toF64(my) + this.rumbleY * sc, 3.8, 0xff3d00, 0.95)
    }
    if (this.bossId !== toU32(0)) {
      const bxM: i32 = mx + rasterPixel(this.bossX * sc)
      const byM: i32 = my + rasterPixel(this.bossY * sc)
      this.dr.rectI(bxM - 3, byM - 3, bxM + 3, byM + 3, this.bossAlive ? 0xff4d5e : 0x666666, RASTER_SOLID)
    }
    const pmx: f64 = toF64(mx) + this.myVX * sc
    const pmy: f64 = toF64(my) + this.myVY * sc
    // Camera facing direction indicator on minimap
    this.dr.lineA(pmx, pmy, pmx + this.camFwdX * 10.0, pmy + this.camFwdY * 10.0, 0x4dff88, 1.5, 0.85)
    this.dr.disc(pmx, pmy, 2.5, 0xffcf5a, 1.0)

    // 3. Bottom-Center Ornate Action Bar (HP + Class Skill Slot + Rush + Stats)
    const abW: i32 = 340
    const abX: i32 = this.vw / 2 - abW / 2
    const abY: i32 = this.vh - 54
    this.dr.rectI(abX - 4, abY - 4, abX + abW + 4, this.vh - 6, 0x09070d, 230)
    this.dr.rectI(abX - 2, abY - 2, abX + abW + 2, this.vh - 8, 0x3b3545, 220)
    this.dr.rectI(abX, abY, abX + abW, this.vh - 10, 0x14101a, 240)

    // HP Bar (left half of action bar)
    const hpW: i32 = 158
    const hpX: i32 = abX + 6
    const hpY: i32 = abY + 6
    const ghostSecs: i32 = this.myReviveAt > this.tick ? (this.myReviveAt - this.tick) / 20 : 0
    this.dr.rectI(hpX - 1, hpY - 1, hpX + hpW + 1, hpY + 13, 0x08060c, RASTER_SOLID)
    this.dr.rectI(hpX, hpY, hpX + hpW, hpY + 12, 0x261a24, RASTER_SOLID)
    this.dr.rectI(hpX, hpY, hpX + hpW * this.myHp / HP_MAX, hpY + 12, this.myHp <= 35 ? 0xd93829 : 0xc92a38, RASTER_SOLID)
    this.dr.textCenterI(hpX + hpW / 2, hpY + 2, 1, this.myHp > 0 ? `HP ${this.myHp}/${HP_MAX}` : `GHOST ${ghostSecs}S`, 0xffffff)

    // Cooldown / Glory Bar (right half of action bar)
    const cdW: i32 = 158
    const cdX: i32 = abX + abW - cdW - 6
    const cdFrac: f64 = fmin(1.0, (this.nowTime - this.lastUseMs) / 1000.0)
    this.dr.rectI(cdX - 1, hpY - 1, cdX + cdW + 1, hpY + 13, 0x08060c, RASTER_SOLID)
    this.dr.rectI(cdX, hpY, cdX + cdW, hpY + 12, 0x1a1e2e, RASTER_SOLID)
    this.dr.rectI(cdX, hpY, cdX + toI32(toF64(cdW) * cdFrac), hpY + 12, cdFrac >= 1.0 ? classColor(this.myCls) : 0x3b4a6e, RASTER_SOLID)
    this.dr.textCenterI(cdX + cdW / 2, hpY + 2, 1, `[SPACE] ${classAttackName(this.myCls)}`, 0xffffff)

    // Bottom row of action bar: Glory, DMG, Kills, Class, Rush status
    this.dr.textI(hpX, abY + 24, 1, `GLORY ${this.myGlory}  DMG ${this.myFightDmg}  KILLS ${this.myKills}`, 0xffcf5a)
    const rushStr: string = this.autoRun ? "[F: RUSH ON]" : "[F: RUSH] [ENTER: CHAT]"
    this.dr.textI(abX + abW - 6 - this.dr.textWidth(rushStr, 1), abY + 24, 1, rushStr, this.autoRun ? 0x4dff88 : 0x9a93b5)

    // 4. Bottom-Left Dark Translucent Chat Panel
    const hasChat: boolean = (this.nowTime < this.chatUntil0 && this.chat0.length > 0) || (this.nowTime < this.chatUntil1 && this.chat1.length > 0)
    if (hasChat) {
      const chW: i32 = 240
      const chH: i32 = 58
      const chX: i32 = 12
      const chY: i32 = this.vh - chH - 12
      this.dr.rectI(chX - 2, chY - 2, chX + chW + 2, chY + chH + 2, 0x3b3545, 180)
      this.dr.rectI(chX, chY, chX + chW, chY + chH, 0x0d0a14, 210)
      let cy: i32 = chY + chH - 14
      if (this.nowTime < this.chatUntil0 && this.chat0.length > 0) {
        this.dr.textI(chX + 6, cy, 1, this.chat0, 0xf2ecff)
        cy = cy - 12
      }
      if (this.nowTime < this.chatUntil1 && this.chat1.length > 0) {
        this.dr.textI(chX + 6, cy, 1, this.chat1, 0xc8c0dc)
        cy = cy - 12
      }
      if (this.nowTime < this.chatUntil2 && this.chat2.length > 0) {
        this.dr.textI(chX + 6, cy, 1, this.chat2, 0xa8a0bc)
        cy = cy - 12
      }
      if (this.nowTime < this.chatUntil3 && this.chat3.length > 0) {
        this.dr.textI(chX + 6, cy, 1, this.chat3, 0x8a829e)
      }
    }

    if (this.joined) {
      if (this.hasRumble) {
        this.drawArrow(this.rumbleX, this.rumbleY, 0xff3d00, bossName(this.rumbleKind))
      } else if (this.bossId !== toU32(0) && this.bossAlive) {
        const dist: i32 = toI32(Math.sqrt((this.myVX - this.bossX) * (this.myVX - this.bossX) + (this.myVY - this.bossY) * (this.myVY - this.bossY)))
        this.drawArrow(this.bossX, this.bossY, 0xff4d5e, `${dist}`)
      }
    }

    if (this.nowTime < this.bannerUntil) {
      this.dr.rectI(120, 86, this.vw - 120, 152, 0x0c0916, 170)
      this.dr.textCenterI(this.vw / 2, 94, 2, this.bannerBig, 0xffffff)
      if (this.bannerSub.length > 0) {
        this.dr.textCenterI(this.vw / 2, 114, 1, this.bannerSub, 0x9a93b5)
      }
      if (this.bannerLine.length > 0) {
        this.dr.textCenterI(this.vw / 2, 130, 1, this.bannerLine, 0xffcf5a)
      }
    }

    if (this.nowTime < this.mvpUntil && this.mvpN > 0) {
      const cw: i32 = 280
      const cx: i32 = this.vw / 2 - cw / 2
      const cy: i32 = 210
      const ch: i32 = 34 + this.mvpN * 18
      this.dr.rectI(cx - 2, cy - 2, cx + cw + 2, cy + ch + 2, 0xffcf5a, RASTER_SOLID)
      this.dr.rectI(cx, cy, cx + cw, cy + ch, 0x100c1c, 235)
      this.dr.textCenterI(this.vw / 2, cy + 8, 1, "TOP DAMAGE", 0xffcf5a)
      for (let i: i32 = 0; i < this.mvpN; i++) {
        const rowCol: i32 = toU32(mvpId[i]) === this.myId ? 0xffcf5a : 0xe8e4f4
        const label: string = `#${i + 1} ${this.getMvpName(i)}`
        const dmgStr: string = `${toU32(mvpDmg[i])}`
        this.dr.textI(cx + 14, cy + 26 + i * 18, 1, label, rowCol)
        this.dr.textI(cx + cw - 14 - this.dr.textWidth(dmgStr, 1), cy + 26 + i * 18, 1, dmgStr, rowCol)
      }
    }

    if (this.hurtFlash > 0.01) {
      const a: i32 = toI32(this.hurtFlash * 180.0)
      this.dr.rectI(0, 0, this.vw, 14, 0xff1e32, a)
      this.dr.rectI(0, this.vh - 14, this.vw, this.vh, 0xff1e32, a)
      this.dr.rectI(0, 0, 14, this.vh, 0xff1e32, a)
      this.dr.rectI(this.vw - 14, 0, this.vw, this.vh, 0xff1e32, a)
    }
    if (this.joined && this.myHp === 0) {
      this.dr.rectI(0, 0, this.vw, this.vh, 0x78a0ff, 36)
    }
  }

  onStep(): void {
    const dt: f64 = STEP_MS / 1000.0
    this.nowTime = this.nowTime + STEP_MS

    this.pumpSocket()
    this.stepInput()

    const f: f64 = 1.0 - Math.exp(-dt * 18.0)
    const prevMyX: f64 = this.myVX
    const prevMyY: f64 = this.myVY
    this.myVX = this.myVX + (this.myX - this.myVX) * f
    this.myVY = this.myVY + (this.myY - this.myVY) * f
    const myDx: f64 = (this.myVX - prevMyX) / dt
    const myDy: f64 = (this.myVY - prevMyY) / dt
    const mySp: f64 = Math.sqrt(myDx * myDx + myDy * myDy)
    this.mySpeed = this.mySpeed + (mySp - this.mySpeed) * fmin(1.0, dt * 14.0)
    if (mySp > 8.0) {
      this.myWalk = this.myWalk + dt * (5.0 + mySp * 0.085)
      const isoDx: f64 = myDx - myDy
      if (isoDx < -4.0) {
        this.myFace = -1.0
      } else if (isoDx > 4.0) {
        this.myFace = 1.0
      }
      this.myDustCd = this.myDustCd - dt
      if (this.myDustCd <= 0.0 && this.myHp > 0) {
        this.myDustCd = 0.14
        this.spawnPart(this.myVX + this.nextRand() * 6.0, this.myVY + this.nextRand() * 6.0, 2.0, -myDx * 0.15 + this.nextRand() * 14.0, -myDy * 0.15 + this.nextRand() * 14.0, 14.0, 0.34, 3.0, 0x5d5478, 1)
      }
    }
    if (this.mySwing > 0.0) {
      this.mySwing = fmax(0.0, this.mySwing - dt * 3.4)
    }

    for (let i: i32 = 0; i < this.entN; i++) {
      const px: f64 = entVX[i]
      const py: f64 = entVY[i]
      entVX[i] = entVX[i] + (entX[i] - entVX[i]) * f
      entVY[i] = entVY[i] + (entY[i] - entVY[i]) * f
      const edx: f64 = (entVX[i] - px) / dt
      const edy: f64 = (entVY[i] - py) / dt
      const esp: f64 = Math.sqrt(edx * edx + edy * edy)
      entSpeed[i] = entSpeed[i] + (esp - entSpeed[i]) * fmin(1.0, dt * 14.0)
      if (esp > 8.0) {
        entWalk[i] = entWalk[i] + dt * (5.0 + esp * 0.085)
        const isoDx: f64 = edx - edy
        if (isoDx < -4.0) {
          entFace[i] = -1.0
        } else if (isoDx > 4.0) {
          entFace[i] = 1.0
        }
      }
      if (entSwing[i] > 0.0) {
        entSwing[i] = fmax(0.0, entSwing[i] - dt * 3.2)
      }
    }

    if (this.bossDrop > 0.0) {
      this.bossDrop = fmax(0.0, this.bossDrop - dt * 2.4)
    }
    if (this.bossHitFlash > 0.0) {
      this.bossHitFlash = fmax(0.0, this.bossHitFlash - dt * 6.5)
    }
    if (!this.bossAlive && this.bossDeathT > 0.0 && this.bossDeathT < 1.0) {
      this.bossDeathT = fmin(1.0, this.bossDeathT + dt * 1.4)
    }
    // Ambient arena embers around a live boss
    if (this.bossId !== toU32(0) && this.bossAlive) {
      const rage: boolean = (this.bossFlags & 4) !== 0
      const phase: i32 = this.bossFlags & 3
      this.emberCd = this.emberCd - dt
      if (this.emberCd <= 0.0) {
        this.emberCd = rage ? 0.045 : phase >= 2 ? 0.08 : 0.14
        const ea: f64 = this.nextRand() * 6.2831853
        const er: f64 = (this.nextRand() + 0.5) * 240.0
        const ec: i32 = rage ? 0xff4500 : phase >= 2 ? 0xff6b35 : bossColor(this.bossKind)
        this.spawnPart(this.bossX + Math.cos(ea) * er, this.bossY + Math.sin(ea) * er, 4.0, this.nextRand() * 20.0, this.nextRand() * 20.0, 48.0 + (this.nextRand() + 0.5) * 40.0, 0.9, 2.4, ec, 0)
      }
    }

    // Update projectiles
    for (let i: i32 = 0; i < MAX_PROJ; i++) {
      if (projActive[i] !== 0) {
        projAge[i] = projAge[i] + dt
        if (projAge[i] >= projDur[i]) {
          projActive[i] = 0
          if (projBig[i] >= 1) {
            this.spawnPart(projX1[i], projY1[i], 38.0, this.nextRand() * 55.0, this.nextRand() * 55.0, 45.0, 0.25, projBig[i] >= 2 ? 4.2 : 2.6, projCol[i], 0)
          }
        }
      }
    }

    // Update particles
    for (let i: i32 = 0; i < MAX_PART; i++) {
      if (partActive[i] !== 0) {
        partAge[i] = partAge[i] + dt
        if (partAge[i] >= partLife[i]) {
          partActive[i] = 0
          continue
        }
        if (partKind[i] !== 2) {
          partX[i] = partX[i] + partVX[i] * dt
          partY[i] = partY[i] + partVY[i] * dt
          partZ[i] = fmax(0.0, partZ[i] + partVZ[i] * dt)
          if (partKind[i] === 1) {
            partVZ[i] = partVZ[i] - 180.0 * dt
          }
        }
      }
    }
    // Smoothly aim the third-person WoW camera behind the player toward the boss (or rumble site)
    let wantYaw: f64 = this.camYaw
    if (this.hasRumble) {
      const rdx: f64 = this.rumbleX - this.myVX
      const rdy: f64 = this.rumbleY - this.myVY
      if (rdx * rdx + rdy * rdy > 900.0) {
        wantYaw = Math.atan2(rdy, rdx)
      }
    } else if (this.bossId !== toU32(0)) {
      const bdx: f64 = this.bossX - this.myVX
      const bdy: f64 = this.bossY - this.myVY
      if (bdx * bdx + bdy * bdy > 900.0) {
        wantYaw = Math.atan2(bdy, bdx)
      }
    }
    let dyaw: f64 = wantYaw - this.camYaw
    while (dyaw > 3.14159265) {
      dyaw = dyaw - 6.2831853
    }
    while (dyaw < -3.14159265) {
      dyaw = dyaw + 6.2831853
    }
    this.camYaw = this.camYaw + dyaw * fmin(1.0, dt * 4.5)
    this.camFwdX = Math.cos(this.camYaw)
    this.camFwdY = Math.sin(this.camYaw)
    this.camRightX = -this.camFwdY
    this.camRightY = this.camFwdX
    this.camPosX = this.myVX - this.camFwdX * 175.0
    this.camPosY = this.myVY - this.camFwdY * 175.0
    this.camX = this.myVX
    this.camY = this.myVY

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
    this.dr = new Draw(this.winW, this.winH, toF64(this.vw), toF64(this.vh))
    if (this.shake > 0.0) {
      this.shakeOffX = this.nextRand() * this.shake * 14.0
      this.shakeOffY = this.nextRand() * this.shake * 14.0
    } else {
      this.shakeOffX = 0.0
      this.shakeOffY = 0.0
    }

    this.drawGround()
    if (this.hasHot) {
      this.drawIsoRing(this.hotX, this.hotY, this.hotR, 0x5c4c28, 1.0)
    }
    if (this.bossId !== toU32(0) && this.bossAlive) {
      this.drawIsoRing(this.bossX, this.bossY, REACH, 0x6e2430, 1.0)
    }
    if (this.hasRumble) {
      const pulse: f64 = 0.5 + 0.5 * Math.sin(this.nowTime / 120.0)
      this.drawIsoRing(this.rumbleX, this.rumbleY, 60.0 + 30.0 * pulse, 0xff3d00, 3.0)
      // Glowing ground cracks leading toward the next boss's landing site
      if (this.joined) {
        const dx: f64 = this.rumbleX - this.myVX
        const dy: f64 = this.rumbleY - this.myVY
        const d: f64 = Math.sqrt(dx * dx + dy * dy)
        if (d > 80.0) {
          const ux: f64 = dx / d
          const uy: f64 = dy / d
          const px: f64 = -uy
          const py: f64 = ux
          let cx0: f64 = this.myVX + ux * 28.0
          let cy0: f64 = this.myVY + uy * 28.0
          for (let seg: i32 = 1; seg <= 5; seg++) {
            const zig: f64 = (seg & 1) === 0 ? 14.0 : -14.0
            const cx1: f64 = this.myVX + ux * (28.0 + toF64(seg) * 34.0) + px * zig
            const cy1: f64 = this.myVY + uy * (28.0 + toF64(seg) * 34.0) + py * zig
            const ca: f64 = (0.35 + 0.45 * pulse) * (1.0 - toF64(seg) * 0.14)
            this.dr.lineA(this.isoX(cx0, cy0), this.isoY(cx0, cy0), this.isoX(cx1, cy1), this.isoY(cx1, cy1), 0xff4500, 3.0, ca)
            this.dr.lineA(this.isoX(cx0, cy0), this.isoY(cx0, cy0), this.isoX(cx1, cy1), this.isoY(cx1, cy1), 0xffcf5a, 1.2, ca)
            cx0 = cx1
            cy0 = cy1
          }
        }
      }
    }
    this.drawRings()

    let dn: i32 = 0
    for (let i: i32 = 0; i < this.entN; i++) {
      sortIdx[dn] = i
      sortDepth[dn] = this.projDepth(entVX[i], entVY[i])
      dn = dn + 1
    }
    if (this.joined) {
      sortIdx[dn] = -1
      sortDepth[dn] = this.projDepth(this.myVX, this.myVY)
      dn = dn + 1
    }
    if (this.bossId !== toU32(0)) {
      sortIdx[dn] = -2
      sortDepth[dn] = this.projDepth(this.bossX, this.bossY)
      dn = dn + 1
    }
    // Sort farthest first (largest depth first) so closer entities paint over distant ones
    for (let i: i32 = 1; i < dn; i++) {
      const keyIdx: i32 = sortIdx[i]
      const keyD: f64 = sortDepth[i]
      let j: i32 = i - 1
      while (j >= 0 && sortDepth[j] < keyD) {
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
        this.drawPlayer(this.myVX, this.myVY, this.myFlags, this.mySwing, this.myFace, this.myWalk, this.mySpeed, true)
      } else if (k === -2) {
        this.drawBoss()
      } else {
        this.drawPlayer(entVX[k], entVY[k], entFlags[k], entSwing[k], entFace[k], entWalk[k], entSpeed[k], false)
      }
    }

    this.drawProjectiles()
    this.drawParticles()

    for (let i: i32 = 0; i < MAX_POP; i++) {
      if (popActive[i] === 0) {
        continue
      }
      const p: f64 = fmin(1.0, popAge[i] / 1.2)
      const ease: f64 = 1.0 - (1.0 - p) * (1.0 - p)
      const fade: f64 = p < 0.7 ? 1.0 : fmax(0.0, (1.0 - p) / 0.3)
      const popBump: f64 = p < 0.14 ? 0.65 + (p / 0.14) * 0.55 : 1.2 - fmin(0.2, (p - 0.14) * 1.2)
      const sx: f64 = this.isoX(popX[i], popY[i])
      const sy: f64 = this.isoY(popX[i], popY[i])
      const d: i32 = popDmg[i]
      const isSelf: boolean = popSelf[i] !== 0
      const y: f64 = isSelf ? sy - 42.0 - ease * 46.0 : sy - 105.0 - ease * 58.0
      const baseSc: f64 = isSelf ? 2.0 : d >= 150 ? 2.8 : d >= 40 ? 2.0 : 1.25
      const col: i32 = isSelf ? 0xff3b4e : d >= 150 ? 0xff4dff : d >= 40 ? 0xff9f1a : d >= 5 ? 0xffcf5a : 0xffffff
      const txt: string = isSelf ? `${d}` : d >= 150 ? `MYTHIC ${classCritName(this.myCls)} ${d}!` : d >= 40 ? `${classCritName(this.myCls)} ${d}!` : `${d}`
      this.dr.textCenterA(sx, y, baseSc * popBump, txt, col, fade)
    }

    if (this.joined) {
      const cd: f64 = fmin(1.0, (this.nowTime - this.lastUseMs) / 1000.0)
      if (cd < 1.0) {
        const sx: f64 = (this.isoX(this.myVX, this.myVY))
        const sy: f64 = (this.isoY(this.myVX, this.myVY)) + 6
        this.dr.rect(sx - 12, sy, sx + 12, sy + 3, 0x000000, 180)
        this.dr.rect(sx - 12.0, sy, sx - 12.0 + 24.0 * cd, sy + 3.0, 0xffffff, RASTER_SOLID)
      }
    }

    this.drawHud()
    this.drawTouch()
    this.dr.end()
  }

  // The touch controls, once a touch has been seen: the stick where it
  // floats, and the attack button above the minimap.
  attackX(): f64 {
    return toF64(this.vw) - 70.0
  }

  attackY(): f64 {
    return toF64(this.vh) - 190.0
  }

  runY(): f64 {
    return this.attackY() - 78.0
  }

  // Whether a touch at window pixel (px, py) lands on the button at
  // (attackX, y) of radius r, in view pixels.
  onButton(px: f64, py: f64, y: f64, r: f64): boolean {
    const k: f64 = toF64(this.vh) / this.winH
    const dx: f64 = px * k - this.attackX()
    const dy: f64 = py * k - y
    return dx * dx + dy * dy < r * r
  }

  drawTouch(): void {
    if (CLIENT_UI[4] === 0 || !this.joined) {
      return
    }
    const ready: boolean = this.nowTime - this.lastUseMs >= 1000.0
    this.dr.disc(this.attackX(), this.attackY(), 40.0, 0x000000, 0.6)
    this.dr.disc(this.attackX(), this.attackY(), 36.0, ready ? 0xc0283a : 0x5a2430, 0.95)
    this.dr.textCenter(this.attackX(), this.attackY() - 5.0, 2, "HIT", 0xffffff)
    this.dr.disc(this.attackX(), this.runY(), 27.0, 0x000000, 0.6)
    this.dr.disc(this.attackX(), this.runY(), 24.0, this.autoRun ? 0xffcf5a : 0x3a2d58, 0.95)
    this.dr.textCenter(this.attackX(), this.runY() - 4.0, 1, "RUN", this.autoRun ? 0x1a1022 : 0xffffff)
    if (this.stick.held) {
      const k: f64 = toF64(this.vh) / this.winH
      this.dr.disc(this.stick.ringX * k, this.stick.ringY * k, this.stick.radius * k, 0xffffff, 0.18)
      this.dr.disc(this.stick.knobX * k, this.stick.knobY * k, this.stick.radius * k * 0.45, 0xffcf5a, 0.7)
    }
  }
}

const ROOT = new Array<GameState | null>(1)
const SOUND_RATE: i32 = 22050

// Sound `id`'s samples, or an empty array past the last.
const makeSound = (id: i32): f64[] => {
  const sr: i32 = SOUND_RATE
  if (id === SND_SWING) {
    const buf = synthSilence(0.08, sr)
    synthTone(buf, sr, 0.0, 0.08, 320.0, 180.0, SYNTH_SQUARE, 0.18, 18.0)
    return buf
  }
  if (id === SND_CRIT) {
    const buf = synthSilence(0.16, sr)
    synthTone(buf, sr, 0.0, 0.08, 520.0, 880.0, SYNTH_SQUARE, 0.24, 14.0)
    synthTone(buf, sr, 0.06, 0.10, 880.0, 1180.0, SYNTH_SQUARE, 0.20, 16.0)
    return buf
  }
  if (id === SND_ROAR) {
    const buf = synthSilence(0.45, sr)
    synthTone(buf, sr, 0.0, 0.45, 110.0, 52.0, SYNTH_SQUARE, 0.30, 5.0)
    synthTone(buf, sr, 0.0, 0.35, 90.0, 45.0, SYNTH_NOISE, 0.18, 7.0)
    return buf
  }
  if (id === SND_HURT) {
    const buf = synthSilence(0.18, sr)
    synthTone(buf, sr, 0.0, 0.18, 190.0, 75.0, SYNTH_NOISE, 0.28, 12.0)
    return buf
  }
  if (id === SND_WIN) {
    const buf = synthSilence(0.42, sr)
    synthTone(buf, sr, 0.0, 0.14, 440.0, 440.0, SYNTH_TRIANGLE, 0.25, 8.0)
    synthTone(buf, sr, 0.12, 0.14, 554.0, 554.0, SYNTH_TRIANGLE, 0.25, 8.0)
    synthTone(buf, sr, 0.24, 0.18, 659.0, 880.0, SYNTH_SQUARE, 0.22, 10.0)
    return buf
  }
  return []
}

// Every sound, added once for gfxPlaySound.
const addSounds = (): void => {
  for (let n: i32 = 0; n < 8; n++) {
    const buf = makeSound(n)
    SOUND_ID[n] = buf.length === 0 ? GFX_NO_SOUND : gfxAddSound(buf, SOUND_RATE)
  }
}

// ------------------------------------------------------------ nish/gfx hooks
export const step = (): void => {
  const g: GameState | null = ROOT[0]
  if (g !== null) {
    g.onStep()
  }
}

export const draw = (_alpha: f64): void => {
  const g: GameState | null = ROOT[0]
  if (g !== null) {
    g.onDraw()
  }
}

export const start = (): i32 => {
  // The page writes a random seed into CLIENT_UI[5] before start runs.
  ROOT[0] = new GameState(CLIENT_UI[5])
  drawSetup()
  addSounds()
  const app = new App(draw)
  app.step = step
  app.title = "Ping of Doom"
  app.width = 1280
  app.height = 720
  return runApp(app)
}

export const main = (): number => start()
