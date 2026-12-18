// Ping of Doom — 2.5D isometric browser client on nish/gfx (wasm32 in a page
// under nish/page/gfx). Sprites of one atlas (./draw.ts) on the GPU, input
// through a GfxActionMap (keys, mouse, gamepads and a GfxStick on touch),
// sounds made with nish/synth and played through nish/gfx/audio.
// Shares ../src/bosses.ts and ../src/core.ts with the server; talks to
// tide-bridge at /ws through ./socket.ts.
import { App, runApp } from "nish/gfx"
import { gfxPassesReady } from "nish/gfx/pass"
import { GfxActionMap } from "nish/gfx/actions"
import { GFX_AXIS_LEFT_X, GFX_AXIS_LEFT_Y, GFX_PAD_NORTH, GFX_PAD_SOUTH, GfxInput, gfxReadInput } from "nish/gfx/input"
import { GfxStick } from "nish/gfx/touch"
import { GFX_NO_SOUND, gfxAddSound, gfxPlaySound } from "nish/gfx/audio"
import { RASTER_SOLID, rasterMix, rasterPixel } from "nish/raster"
import { SYNTH_NOISE, SYNTH_SQUARE, SYNTH_TRIANGLE, synthSilence, synthTone } from "nish/synth"
import { ACTION_PRESS, EVENT_KEY, KEY_CHAR, KEY_DOWN, KEY_LEFT, KEY_RIGHT, KEY_SPACE, KEY_UP, MOUSE_LEFT } from "nish/term"
import { bossEscapeLine, bossName, bossSpawnLine, bossTitle } from "../src/bosses"
import { HOT_RADIUS } from "../src/core"
import { SPR_CLASS_X, SPR_CLASS_Y, SPR_CRAB_X, SPR_CRAB_Y, SPR_DRAGON_X, SPR_DRAGON_Y, SPR_HAMMER_X, SPR_HAMMER_Y, SPR_ICON_X, SPR_ICON_Y, SPR_LAVA_X, SPR_LAVA_Y, SPR_LICH_X, SPR_LICH_Y, SPR_PILLAR_X, SPR_PILLAR_Y, SPR_ROCK_X, SPR_ROCK_Y, SPR_TITAN_X, SPR_TITAN_Y } from "./art"
import { Draw, drawSetup } from "./draw"
import { World3D, terrainHeight } from "./world3d"
import { SOCKET_CLOSED, SOCKET_IDLE, SOCKET_OPEN, socketConnect, socketReceive, socketSend, socketState } from "nish/host/socket"

// ------------------------------------------------------------ protocol
const C_HELLO: i32 = 0x01
const C_MOVE: i32 = 0x02
const C_USE: i32 = 0x03
const C_CLASS: i32 = 0xb0
const C_JUMP: i32 = 0xb2
const C_SKILL: i32 = 0xb3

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
const X_WAVE: i32 = 0xa9
const X_BUFF: i32 = 0xaa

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
const MAX_PROPS: i32 = 64
const propDepth: Float64Array = new Float64Array(MAX_PROPS)
const propX: Float64Array = new Float64Array(MAX_PROPS)
const propY: Float64Array = new Float64Array(MAX_PROPS)
const propScale: Float64Array = new Float64Array(MAX_PROPS)
const propFade: Float64Array = new Float64Array(MAX_PROPS)
const propKind: Int32Array = new Int32Array(MAX_PROPS)
const propBiome: Int32Array = new Int32Array(MAX_PROPS)

// 3-Biome Continent Map across [0, 10000]^2 with organic sine-warped borders:
//   0 = Volcanic Caldera  (Northeast, center 7600, 2600)
//   1 = Emerald Plains    (South,     center 5000, 7800)
//   2 = Twilight Voidwood (Northwest, center 2400, 2600)
const biomeScore = (wx: f64, wy: f64, b: i32): f64 => {
  const x: f64 = wx + Math.sin(wy / 850.0) * 480.0
  const y: f64 = wy + Math.cos(wx / 850.0) * 480.0
  const cx: f64 = b === 0 ? 7600.0 : b === 1 ? 5000.0 : 2400.0
  const cy: f64 = b === 0 ? 2600.0 : b === 1 ? 7800.0 : 2600.0
  const dx: f64 = x - cx
  const dy: f64 = y - cy
  return -Math.sqrt(dx * dx + dy * dy) / 380.0
}

const biomeWeight = (wx: f64, wy: f64, b: i32): f64 => {
  const s0: f64 = biomeScore(wx, wy, 0)
  const s1: f64 = biomeScore(wx, wy, 1)
  const s2: f64 = biomeScore(wx, wy, 2)
  const sm: f64 = fmax(s0, fmax(s1, s2))
  const e0: f64 = Math.exp(s0 - sm)
  const e1: f64 = Math.exp(s1 - sm)
  const e2: f64 = Math.exp(s2 - sm)
  const sum: f64 = e0 + e1 + e2
  const num: f64 = b === 0 ? e0 : b === 1 ? e1 : e2
  return num / sum
}

const biomeAt = (wx: f64, wy: f64): i32 => {
  const s0: f64 = biomeScore(wx, wy, 0)
  const s1: f64 = biomeScore(wx, wy, 1)
  const s2: f64 = biomeScore(wx, wy, 2)
  if (s1 >= s0 && s1 >= s2) {
    return 1
  }
  if (s2 >= s0 && s2 >= s1) {
    return 2
  }
  return 0
}

const biomeName = (b: i32): string => {
  if (b === 1) {
    return "EMERALD PLAINS"
  }
  if (b === 2) {
    return "TWILIGHT VOIDWOOD"
  }
  return "VOLCANIC CALDERA"
}

const biomeAccent = (b: i32): i32 => {
  if (b === 1) {
    return 0x6dff88
  }
  if (b === 2) {
    return 0xc878ff
  }
  return 0xff7a33
}

const biomeMapCol = (b: i32): i32 => {
  if (b === 1) {
    return 0x162b1c
  }
  if (b === 2) {
    return 0x1c142e
  }
  return 0x261419
}

const MAX_PROJ: i32 = 160

// Sounds
const SND_SWING: i32 = 0
const SND_CRIT: i32 = 1
const SND_ROAR: i32 = 2
const SND_HURT: i32 = 3
const SND_WIN: i32 = 4
const SND_JUMP: i32 = 5
const SND_DASH: i32 = 6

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

const classSkillName = (cls: i32, slot: i32): string => {
  if (slot === 2) {
    if (cls === 1) {
      return "FROST NOVA"
    }
    if (cls === 2) {
      return "MULTI-SHOT"
    }
    if (cls === 3) {
      return "CONSECRATE"
    }
    return "WHIRLWIND"
  }
  if (slot === 3) {
    if (cls === 1) {
      return "BLINK STEP"
    }
    if (cls === 2) {
      return "SHADOW ROLL"
    }
    if (cls === 3) {
      return "AEGIS DASH"
    }
    return "HEROIC DASH"
  }
  if (slot === 4) {
    if (cls === 1) {
      return "CATACLYSM"
    }
    if (cls === 2) {
      return "PHOENIX RAIN"
    }
    if (cls === 3) {
      return "DIVINE WRATH"
    }
    return "TITAN BREAKER"
  }
  return classAttackName(cls)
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
  w3d: World3D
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
  lastSkill2Ms: f64 = -10000.0
  lastSkill3Ms: f64 = -10000.0
  lastSkill4Ms: f64 = -10000.0
  lastJumpMs: f64 = -10000.0
  myJumpT: f64 = 0.0
  myVelX: f64 = 0.0
  myVelY: f64 = 0.0
  myDashT: f64 = 0.0
  myDashX: f64 = 0.0
  myDashY: f64 = 0.0
  waveSeq: i32 = 0
  waveX: f64 = 5000.0
  waveY: f64 = 5000.0
  waveStart: i32 = 0
  waveSpeed: f64 = 6.5
  waveDodgedSeq: i32 = 0
  dodgeUntil: f64 = 0.0
  buffStacks: i32 = 0
  buffUntil: i32 = 0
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
  curBiome: i32 = -1
  zoneBannerUntil: f64 = 0.0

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
    this.w3d = new World3D()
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
    m.bindKey(this.aAttack, KEY_CHAR, 49, 0.0, 0.0)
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

  sendJump(): void {
    if (!this.joined || this.myHp <= 0 || this.nowTime - this.lastJumpMs < 800.0) {
      return
    }
    this.lastJumpMs = this.nowTime
    this.myJumpT = 0.55
    putU16(txBuf, 0, 1)
    setB(txBuf, 2, C_JUMP)
    socketSend(txBuf, 0, 3)
    this.spawnBurst(this.myVX, this.myVY, 2.0, 7, 55.0, 0x9aa4c8, 1, 2.8)
    playSound(SND_JUMP)
  }

  sendSkill(slot: i32): void {
    if (!this.joined || this.myHp <= 0 || slot < 2 || slot > 4) {
      return
    }
    const cdMs: f64 = slot === 2 ? 4000.0 : slot === 3 ? 5000.0 : 10000.0
    const lastMs: f64 = slot === 2 ? this.lastSkill2Ms : slot === 3 ? this.lastSkill3Ms : this.lastSkill4Ms
    if (this.nowTime - lastMs < cdMs) {
      return
    }
    if (slot === 2) {
      this.lastSkill2Ms = this.nowTime
    } else if (slot === 3) {
      this.lastSkill3Ms = this.nowTime
    } else {
      this.lastSkill4Ms = this.nowTime
    }
    putU16(txBuf, 0, 2)
    setB(txBuf, 2, C_SKILL)
    setB(txBuf, 3, slot)
    socketSend(txBuf, 0, 4)
    this.mySwing = 1.0
    this.myCastText = `${classSkillName(this.myCls, slot)}!`
    this.myCastUntil = this.nowTime + 750.0
    const col: i32 = classColor(this.myCls)
    if (slot === 3) {
      // Hades-style snappy Dash + brief wave invulnerability hop
      let ddx: f64 = this.curDx
      let ddy: f64 = this.curDy
      const dl: f64 = Math.sqrt(ddx * ddx + ddy * ddy)
      if (dl > 0.05) {
        ddx = ddx / dl
        ddy = ddy / dl
      } else {
        ddx = this.camFwdX
        ddy = this.camFwdY
      }
      this.myDashX = ddx
      this.myDashY = ddy
      this.myDashT = 0.16
      if (this.myJumpT < 0.35) {
        this.myJumpT = 0.35
      }
      this.spawnPart(this.myVX, this.myVY, 0.0, 0.0, 0.0, 0.0, 0.32, 42.0, col, 2)
      this.spawnBurst(this.myVX, this.myVY, 10.0, 10, 95.0, col, 0, 3.6)
      playSound(SND_DASH)
    } else {
      const actLvl: i32 = slot === 4 ? 3 : 2
      this.spawnPart(this.myVX, this.myVY, 0.0, 0.0, 0.0, 0.0, slot === 4 ? 0.55 : 0.38, slot === 4 ? 110.0 : 64.0, slot === 4 ? 0xffcf5a : col, 2)
      this.spawnBurst(this.myVX, this.myVY, 14.0, slot === 4 ? 18 : 10, slot === 4 ? 130.0 : 85.0, slot === 4 ? 0xffcf5a : col, 0, slot === 4 ? 4.5 : 3.4)
      if (this.bossId !== toU32(0) && this.bossAlive) {
        const d2: f64 = (this.bossX - this.myVX) * (this.bossX - this.myVX) + (this.bossY - this.myVY) * (this.bossY - this.myVY)
        if (d2 <= (REACH * 1.2) * (REACH * 1.2)) {
          this.spawnAttackFx(this.myVX, this.myVY, this.myCls, actLvl, true)
        }
      }
      if (slot === 4 && this.shake < 0.45) {
        this.shake = 0.45
      }
      playSound(slot === 4 ? SND_CRIT : SND_SWING)
    }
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
      this.myVelX = 0.0
      this.myVelY = 0.0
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
    } else if (op === X_WAVE) {
      if (p + 18 > end) {
        return
      }
      this.waveSeq = getU16(rxBuf, p)
      this.waveX = getF32(rxBuf, p + 2)
      this.waveY = getF32(rxBuf, p + 6)
      this.waveStart = toI32(getU32(rxBuf, p + 10))
      this.waveSpeed = getF32(rxBuf, p + 14)
    } else if (op === X_BUFF) {
      if (p + 5 > end) {
        return
      }
      const prevSt: i32 = this.buffStacks
      this.buffStacks = getB(rxBuf, p)
      this.buffUntil = toI32(getU32(rxBuf, p + 1))
      if (this.buffStacks > 0 && this.buffStacks >= prevSt) {
        this.spawnPart(this.myVX, this.myVY, 0.0, 0.0, 0.0, 0.0, 0.55, 80.0, 0xffcf5a, 2)
        this.spawnBurst(this.myVX, this.myVY, 18.0, 14, 90.0, 0xffcf5a, 0, 4.0)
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
    let keyJump: boolean = false
    let keySkill: i32 = 0
    let keyRun: boolean = false
    for (let i: i32 = 0; i < toI32(input.step.events.length); i++) {
      const ev = input.step.events[i]
      if (ev.type === EVENT_KEY && ev.action === ACTION_PRESS) {
        if (ev.key === KEY_SPACE) {
          keyJump = true
        } else if (ev.key === KEY_CHAR && ev.code === 49) {
          keyAttack = true
        } else if (ev.key === KEY_CHAR && ev.code === 50) {
          keySkill = 2
        } else if (ev.key === KEY_CHAR && ev.code === 51) {
          keySkill = 3
        } else if (ev.key === KEY_CHAR && ev.code === 52) {
          keySkill = 4
        } else if (ev.key === KEY_CHAR && ev.code === 102) {
          keyRun = true
        }
      }
    }
    if (keyJump) {
      this.sendJump()
    }
    if (this.map.pressed(this.aAttack) || keyAttack || tapAttack) {
      this.sendUse()
    }
    if (keySkill >= 2) {
      this.sendSkill(keySkill)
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

  // True 3D WebGPU camera projection (exact mat4Perspective * mat4LookAt shared with world3d.ts!)
  horizonY(): f64 {
    return 0.0
  }

  groundY(wx: f64, wy: f64): f64 {
    const hasA: boolean = this.bossAlive || this.hasRumble || this.bossId !== toU32(0)
    const ax: f64 = this.bossAlive ? this.bossX : this.hasRumble ? this.rumbleX : this.bossX
    const ay: f64 = this.bossAlive ? this.bossY : this.hasRumble ? this.rumbleY : this.bossY
    return terrainHeight(wx, wy, ax, ay, hasA)
  }

  fogColorAt(wx: f64, wy: f64): i32 {
    const b: i32 = biomeAt(wx, wy)
    if (b === 1) {
      return 0x1c3630
    }
    if (b === 2) {
      return 0x1a0f2e
    }
    return 0x291316
  }

  fogFactor(depth: f64): f64 {
    const x: f64 = fmax(0.0, depth - 160.0) * 0.00078
    return fmin(0.68, 1.0 - Math.exp(-(x * x)))
  }

  /** Projects a directional sun-cast shadow + grounded contact AO shadow onto the 3D terrain plane. */
  drawCastShadow(wx: f64, wy: f64, rad: f64, stretch: f64, alpha: f64): void {
    const sx0: f64 = this.isoX(wx, wy)
    const sy0: f64 = this.isoY(wx, wy)
    // Cast away from sunDir (0.42, 0.78, -0.46) -> ground shadow extends along (-0.67, +0.74)
    const sx1: f64 = this.isoX(wx - stretch * 0.67, wy + stretch * 0.74)
    const sy1: f64 = this.isoY(wx - stretch * 0.67, wy + stretch * 0.74)
    const mx: f64 = (sx0 + sx1) * 0.5
    const my: f64 = (sy0 + sy1) * 0.5
    const ddx: f64 = sx1 - sx0
    const ddy: f64 = sy1 - sy0
    const slen: f64 = Math.sqrt(ddx * ddx + ddy * ddy)
    const ang: f64 = Math.atan2(ddy, ddx)
    // Soft elongated directional shadow cast across the 3D ground
    this.dr.ellipseRot(mx, my, slen * 0.55 + rad * 0.45, rad * 0.42, ang, 0x05030a, alpha * 0.48)
    // Tight contact AO shadow directly under the feet so the character feels physically planted
    this.dr.ellipse(sx0, sy0, rad * 0.95, rad * 0.34, 0x030206, alpha * 0.78)
  }

  projDepth(wx: f64, wy: f64): f64 {
    if (this.w3d.vpReady) {
      return this.w3d.clipW(wx, this.groundY(wx, wy), wy)
    }
    return (wx - this.myVX) * this.camFwdX + (wy - this.myVY) * this.camFwdY + 240.0
  }

  projScale(depth: f64): f64 {
    const d: f64 = depth < 50.0 ? 50.0 : depth
    return 185.0 / d
  }

  isoX(wx: f64, wy: f64): f64 {
    if (this.w3d.vpReady) {
      return this.w3d.screenX(wx, this.groundY(wx, wy), wy, toF64(this.vw)) + this.shakeOffX
    }
    const depth: f64 = this.projDepth(wx, wy)
    const lat: f64 = (wx - this.myVX) * this.camRightX + (wy - this.myVY) * this.camRightY
    return toF64(this.vw) * 0.5 + lat * 2.35 * this.projScale(depth) + this.shakeOffX
  }

  isoY(wx: f64, wy: f64): f64 {
    return this.isoYZ(wx, wy, 0.0)
  }

  isoYZ(wx: f64, wy: f64, wz: f64): f64 {
    if (this.w3d.vpReady) {
      return this.w3d.screenY(wx, this.groundY(wx, wy) + wz, wy, toF64(this.vh)) + this.shakeOffY
    }
    const depth: f64 = this.projDepth(wx, wy)
    const ps: f64 = this.projScale(depth)
    return toF64(this.vh) * 0.78 - (depth - 240.0) * 1.88 * ps - wz * 1.95 * ps + this.shakeOffY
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
      if (this.projDepth(x0, y0) < 95.0 || this.projDepth(x1, y1) < 95.0) {
        continue
      }
      this.dr.lineA(this.isoX(x0, y0), this.isoY(x0, y0), this.isoX(x1, y1), this.isoY(x1, y1), col, thick, alpha)
    }
  }

  drawIsoFill(wx: f64, wy: f64, rad: f64, col: i32, alpha: i32): void {
    const depth: f64 = this.projDepth(wx, wy)
    if (depth < 90.0 || depth > 2200.0) {
      return
    }
    const cx: f64 = this.isoX(wx, wy)
    const cy: f64 = this.isoY(wx, wy)
    const ps: f64 = this.projScale(depth)
    const rx: f64 = rad * 2.35 * ps
    const ry: f64 = rad * 1.88 * ps * 0.58
    if (cx + rx < -40.0 || cx - rx > toF64(this.vw) + 40.0 || cy + ry < -40.0 || cy - ry > toF64(this.vh) + 40.0) {
      return
    }
    this.dr.ellipse(cx, cy, rx, ry > 2.0 ? ry : 2.0, col, toF64(alpha) / 256.0)
  }

  // 3-Biome Nano Banana Continent: smooth horizon crossfade, perspective-depth floor blending & dithered 3D props.
  drawGround(): void {
    const vw: f64 = toF64(this.vw)
    const vh: f64 = toF64(this.vh)
    const hasW: boolean = this.dr.hasWorld()

    // Track zone changes for WoW-style "ENTERING: ..." banner
    const myB: i32 = biomeAt(this.myVX, this.myVY)
    if (this.joined && myB !== this.curBiome) {
      if (this.curBiome >= 0) {
        this.zoneBannerUntil = this.nowTime + 3200.0
      }
      this.curBiome = myB
    }

    // When the real 3D WebGPU pass (world3d.ts) is active, it already rendered the 3D sky,
    // distant mountain silhouettes, 3D rolling terrain, boss corruption, and 4 functional LoS
    // Cover Monoliths — here we only layer crisp painted biome flora & outer grove landmarks
    // outside the clean boss clearing (R > 360u) so the painted art style glues into the 3D hills!
    if (this.w3d.ready && gfxPassesReady()) {
      if (hasW) {
        const hasA: boolean = this.bossAlive || this.hasRumble || this.bossId !== toU32(0)
        const ax: f64 = this.bossAlive ? this.bossX : this.hasRumble ? this.rumbleX : this.bossX
        const ay: f64 = this.bossAlive ? this.bossY : this.hasRumble ? this.rumbleY : this.bossY
        const cell: f64 = 150.0
        const cxW: f64 = this.myVX + this.camFwdX * 360.0
        const cyW: f64 = this.myVY + this.camFwdY * 360.0
        const gx0: i32 = toI32(Math.floor(cxW / cell))
        const gy0: i32 = toI32(Math.floor(cyW / cell))
        let propN: i32 = 0
        for (let gx: i32 = gx0 - 5; gx <= gx0 + 5; gx++) {
          for (let gy: i32 = gy0 - 5; gy <= gy0 + 5; gy++) {
            const jx: f64 = (tileHash(gx * 13 + 7, gy * 17 + 3) - 0.5) * 60.0
            const jy: f64 = (tileHash(gy * 19 + 5, gx * 11 + 9) - 0.5) * 60.0
            const wx: f64 = (toF64(gx) + 0.5) * cell + jx
            const wy: f64 = (toF64(gy) + 0.5) * cell + jy
            if (wx < 20.0 || wx >= 9980.0 || wy < 20.0 || wy >= 9980.0) {
              continue
            }
            // Keep the boss combat clearing (R < 365u) 100% clean for mechanical readability!
            if (hasA) {
              const adx: f64 = wx - ax
              const ady: f64 = wy - ay
              if (adx * adx + ady * ady < 365.0 * 365.0) {
                continue
              }
            }
            const d: f64 = this.projDepth(wx, wy)
            if (d < 85.0 || d > 1350.0) {
              continue
            }
            const sx: f64 = this.isoX(wx, wy)
            const sy: f64 = this.isoY(wx, wy)
            if (sx < -120.0 || sx > vw + 120.0 || sy < -40.0 || sy > vh + 100.0) {
              continue
            }
            const ps: f64 = this.projScale(d)
            const h: f64 = tileHash(gx, gy)
            const tb: i32 = biomeAt(wx, wy)
            const fogK: f64 = this.fogFactor(d)
            const tint: i32 = fogK > 0.02 ? rasterMix(0xffffff, this.fogColorAt(wx, wy), fogK) : 0xffffff
            const fade: f64 = fmax(0.0, 1.0 - fmax(0.0, d - 160.0) / 1190.0)
            if (h < 0.24) {
              // Crisp painted ground flora/decal (wildflowers in Emerald Plains, magma cracks, arcane rifts)
              const fw: f64 = (82.0 + h * 110.0) * ps
              const tx: i32 = tb === 1 ? 512 : 0
              const ty: i32 = tb === 2 ? 640 : 512
              this.dr.worldQuad(tx, ty, 128, 128, sx, sy, fw, fw * 0.42, 0.5, 0.5, 0.0, tint, 0.85 * fade)
            } else if (h > 0.78 && propN < MAX_PROPS) {
              // Outer biome groves/boulders framing the open-world clearing
              propDepth[propN] = d
              propX[propN] = sx
              propY[propN] = sy
              propScale[propN] = ps * (1.25 + (h - 0.78) * 2.5)
              propFade[propN] = fade
              propKind[propN] = h > 0.90 ? 3 : 1
              propBiome[propN] = tb
              propN = propN + 1
            }
          }
        }
        // Depth-sort outer grove props farthest -> nearest
        for (let i: i32 = 1; i < propN; i++) {
          const kd: f64 = propDepth[i]
          const kx: f64 = propX[i]
          const ky: f64 = propY[i]
          const ks: f64 = propScale[i]
          const kf: f64 = propFade[i]
          const kk: i32 = propKind[i]
          const kb: i32 = propBiome[i]
          let j: i32 = i - 1
          while (j >= 0 && propDepth[j] < kd) {
            propDepth[j + 1] = propDepth[j]
            propX[j + 1] = propX[j]
            propY[j + 1] = propY[j]
            propScale[j + 1] = propScale[j]
            propFade[j + 1] = propFade[j]
            propKind[j + 1] = propKind[j]
            propBiome[j + 1] = propBiome[j]
            j = j - 1
          }
          propDepth[j + 1] = kd
          propX[j + 1] = kx
          propY[j + 1] = ky
          propScale[j + 1] = ks
          propFade[j + 1] = kf
          propKind[j + 1] = kk
          propBiome[j + 1] = kb
        }
        for (let i: i32 = 0; i < propN; i++) {
          const sx: f64 = propX[i]
          const sy: f64 = propY[i]
          const ps: f64 = propScale[i]
          const fade: f64 = propFade[i]
          const kind: i32 = propKind[i]
          const tb: i32 = propBiome[i]
          const baseSz: f64 = kind === 3 && tb >= 1 ? 92.0 : 68.0
          const pw: f64 = baseSz * ps
          const fogK: f64 = this.fogFactor(propDepth[i])
          const fogCol: i32 = tb === 1 ? 0x1c3630 : tb === 2 ? 0x1a0f2e : 0x291316
          const tint: i32 = fogK > 0.02 ? rasterMix(0xffffff, fogCol, fogK) : 0xffffff
          this.dr.ellipse(sx, sy + 2.0 * ps, pw * 0.36, pw * 0.11, 0x050308, 0.58 * fade)
          const tx: i32 = (tb === 1 ? 512 : 0) + kind * 128
          const ty: i32 = tb === 2 ? 640 : 512
          this.dr.worldQuad(tx, ty, 128, 128, sx, sy + 3.0 * ps, pw, pw, 0.5, 0.94, 0.0, tint, fade)
        }
      }
      return
    }

    // Horizon biome weights (evaluated slightly ahead of camera so the sky shifts as you approach a border)
    const hLookX: f64 = this.myVX + this.camFwdX * 350.0
    const hLookY: f64 = this.myVY + this.camFwdY * 350.0
    const hw0: f64 = biomeWeight(hLookX, hLookY, 0)
    const hw1: f64 = biomeWeight(hLookX, hLookY, 1)
    const hw2: f64 = biomeWeight(hLookX, hLookY, 2)
    const domB: i32 = hw1 >= hw0 && hw1 >= hw2 ? 1 : hw2 >= hw0 && hw2 >= hw1 ? 2 : 0

    // Full-screen tilted-down WoW Raid Terrain Floor (y = 0..vh, ZERO fake skybox wallpaper!)
    // Uses 256x256 organic low-frequency seamless terrain textures at (bm*256, 256) in world-atlas.png.
    const floorBgCol: i32 = domB === 1 ? 0x101c14 : domB === 2 ? 0x100c1b : 0x18100c
    this.dr.clear(floorBgCol)
    if (hasW) {
      const bands: i32 = 44
      const tileWorld: f64 = 210.0
      const fwdMe: f64 = this.myVX * this.camFwdX + this.myVY * this.camFwdY
      const sideMe: f64 = this.myVX * this.camRightX + this.myVY * this.camRightY
      const baseY: f64 = vh * 0.78
      for (let b: i32 = 0; b < bands; b++) {
        const y0: f64 = vh * toF64(b) / toF64(bands)
        const y1: f64 = vh * toF64(b + 1) / toF64(bands)
        // Invert isoY: sy = baseY - (d - 240) * 1.88 * (240 / d) -> d = 240 * 451.2 / (451.2 - (baseY - sy))
        const denom0: f64 = fmax(22.0, 451.2 - (baseY - y0))
        const denom1: f64 = fmax(22.0, 451.2 - (baseY - y1))
        const perspNum: f64 = 108288.0
        const d0: f64 = perspNum / denom0
        const d1: f64 = perspNum / denom1
        const dm: f64 = (d0 + d1) * 0.5
        const fwd0: f64 = d0 - 240.0
        const fwd1: f64 = d1 - 240.0
        const fwdM: f64 = dm - 240.0
        const ps: f64 = 240.0 / dm
        const tw: f64 = tileWorld * 2.35 * ps
        if (tw < 12.0) {
          continue
        }
        const halfTiles: f64 = (vw * 0.5) / tw
        const uWorld: f64 = (sideMe / tileWorld) - halfTiles
        const firstCol: i32 = toI32(Math.floor(uWorld))
        const uShift: f64 = uWorld - Math.floor(uWorld)
        const startX: f64 = -uShift * tw
        const vFar: f64 = (((fwdMe + fwd0) / tileWorld) % 1.0 + 1.0) % 1.0
        const vNear: f64 = (((fwdMe + fwd1) / tileWorld) % 1.0 + 1.0) % 1.0
        const tyFar: f64 = 256.5 + vFar * 255.0
        const tyNear: f64 = 256.5 + vNear * 255.0
        const bh: f64 = y1 - y0 + 0.6

        const bwx: f64 = this.myVX + this.camFwdX * fwdM
        const bwy: f64 = this.myVY + this.camFwdY * fwdM
        const fw0: f64 = biomeWeight(bwx, bwy, 0)
        const fw1: f64 = biomeWeight(bwx, bwy, 1)
        const fw2: f64 = biomeWeight(bwx, bwy, 2)
        const bDom: i32 = fw1 >= fw0 && fw1 >= fw2 ? 1 : fw2 >= fw0 && fw2 >= fw1 ? 2 : 0

        for (let pass: i32 = 0; pass < 3; pass++) {
          const bm: i32 = pass === 0 ? bDom : pass === 1 ? (bDom + 1) % 3 : (bDom + 2) % 3
          const bw: f64 = bm === 0 ? fw0 : bm === 1 ? fw1 : fw2
          if (pass > 0 && bw <= 0.04) {
            continue
          }
          const a: f64 = pass === 0 ? 1.0 : bw
          const ftx0: f64 = 0.5 + toF64(bm) * 256.0
          const ftx1: f64 = ftx0 + 255.0
          // Mirror alternating columns (edge R meets edge R -> 100% seamless AND breaks up repeating silhouettes!)
          if (vFar >= vNear) {
            let fx: f64 = startX
            let col: i32 = firstCol
            while (fx < vw + tw) {
              const uA: f64 = (col & 1) === 0 ? ftx0 : ftx1
              const uB: f64 = (col & 1) === 0 ? ftx1 : ftx0
              this.dr.worldQuadF(uA, tyFar, uB, tyNear, fx, y0, tw + 0.5, bh, 0xffffff, a)
              fx = fx + tw
              col = col + 1
            }
          } else {
            const spanV: f64 = (1.0 - vNear) + vFar
            const frac: f64 = spanV > 0.0001 ? vFar / spanV : 0.5
            const yMid: f64 = y0 + (y1 - y0) * frac
            let fx: f64 = startX
            let col: i32 = firstCol
            while (fx < vw + tw) {
              const uA: f64 = (col & 1) === 0 ? ftx0 : ftx1
              const uB: f64 = (col & 1) === 0 ? ftx1 : ftx0
              this.dr.worldQuadF(uA, tyFar, uB, 256.5, fx, y0, tw + 0.5, yMid - y0 + 0.5, 0xffffff, a)
              this.dr.worldQuadF(uA, 256.5 + 255.0, uB, tyNear, fx, yMid, tw + 0.5, y1 - yMid + 0.6, 0xffffff, a)
              fx = fx + tw
              col = col + 1
            }
          }
        }
      }
      // Subtle atmospheric cavern depth vignette along the top edge (replaces hard skybox cut!)
      this.dr.rect(0.0, 0.0, vw, 44.0, 0x090608, 120)
      this.dr.rect(0.0, 44.0, vw, 96.0, 0x090608, 55)
    }

    // 2.5. Sculpted WoW-Style Raid Boss Arena Platform (concentric carved stone sanctum, radial conduits & boss dais!)
    const hasArena: boolean = this.bossId !== toU32(0) || this.hasRumble
    const arenaX: f64 = this.hasRumble ? this.rumbleX : this.bossX
    const arenaY: f64 = this.hasRumble ? this.rumbleY : this.bossY
    const arenaBiome: i32 = hasArena ? biomeAt(arenaX, arenaY) : domB
    const pulse: f64 = 0.74 + 0.26 * Math.sin(this.nowTime / 420.0)
    if (hasArena) {
      const aDist: f64 = this.projDepth(arenaX, arenaY)
      if (aDist > -340.0 && aDist < 1900.0) {
        const rimCol: i32 = arenaBiome === 1 ? 0x62806e : arenaBiome === 2 ? 0x5c4a82 : 0x5c4842
        const runeCol: i32 = arenaBiome === 1 ? 0x4dff99 : arenaBiome === 2 ? 0xb45cff : 0xff6a1a
        const daisCol: i32 = arenaBiome === 1 ? 0x22382c : arenaBiome === 2 ? 0x22183a : 0x261a1e
        // Subtle grounded boss combat perimeter + warm boss uplighting (lets the painted rocky terrain shine!)
        this.drawIsoRingA(arenaX, arenaY, 300.0, runeCol, 1.8, 0.28 + 0.12 * pulse)
        this.drawIsoRingA(arenaX, arenaY, 304.0, rimCol, 1.2, 0.22)
        // Central Boss Summoning Dais
        this.drawIsoFill(arenaX, arenaY, 76.0, daisCol, 95)
        this.drawIsoRingA(arenaX, arenaY, 74.0, runeCol, 1.8, 0.42 + 0.2 * pulse)
        if (hasW && aDist > 90.0) {
          const aps: f64 = this.projScale(aDist)
          const acx: f64 = this.isoX(arenaX, arenaY)
          const acy: f64 = this.isoY(arenaX, arenaY)
          const dw: f64 = 185.0 * aps
          const dh: f64 = dw * 0.55
          const dtx: i32 = arenaBiome === 1 ? 512 : 0
          const dty: i32 = arenaBiome === 2 ? 640 : 512
          this.dr.glowEllipse(acx, acy, dw * 0.9, dh * 0.75, runeCol, 0.32 * pulse)
          this.dr.worldQuad(dtx, dty, 128, 128, acx, acy, dw, dh, 0.5, 0.5, 0.0, 0xffffff, 0.72)
        }
      }
    }

    // 3. Structured Raid Arena Colonnade + Clustered Biome Landmarks (zero random clutter inside boss arena!)
    const tile: f64 = 110.0
    const cxWorld: f64 = this.myVX + this.camFwdX * 290.0
    const cyWorld: f64 = this.myVY + this.camFwdY * 290.0
    const gx0: i32 = toI32(Math.floor(cxWorld / tile))
    const gy0: i32 = toI32(Math.floor(cyWorld / tile))
    const span: i32 = 7
    let propN: i32 = 0

    // 12 monumental pillars & burning braziers ringing the boss raid sanctum (R = 318u)
    if (hasArena) {
      for (let k: i32 = 0; k < 12; k++) {
        if (propN >= MAX_PROPS) {
          break
        }
        const ang: f64 = toF64(k) * 0.52359878
        const pxW: f64 = arenaX + Math.cos(ang) * 318.0
        const pyW: f64 = arenaY + Math.sin(ang) * 318.0
        const pd: f64 = this.projDepth(pxW, pyW)
        if (pd < 110.0 || pd > 1600.0) {
          continue
        }
        const pcx: f64 = this.isoX(pxW, pyW)
        const pcy: f64 = this.isoY(pxW, pyW)
        if (pcx < -160.0 || pcx > vw + 160.0 || pcy < -40.0 || pcy > vh + 120.0) {
          continue
        }
        const pps: f64 = this.projScale(pd)
        const pfade: f64 = fmax(0.0, 1.0 - fmax(0.0, pd - 240.0) / 1350.0)
        propDepth[propN] = pd
        propX[propN] = pcx
        propY[propN] = pcy
        propScale[propN] = pps * ((k & 1) === 0 ? 2.1 : 1.75)
        propFade[propN] = pfade
        propKind[propN] = (k & 1) === 0 ? 2 : 3
        propBiome[propN] = arenaBiome
        propN = propN + 1
      }
    }

    for (let gx: i32 = gx0 - span; gx <= gx0 + span; gx++) {
      for (let gy: i32 = gy0 - span; gy <= gy0 + span; gy++) {
        const jx: f64 = (tileHash(gx * 13 + 7, gy * 17 + 3) - 0.5) * 48.0
        const jy: f64 = (tileHash(gy * 19 + 5, gx * 11 + 9) - 0.5) * 48.0
        const wx: f64 = (toF64(gx) + 0.5) * tile + jx
        const wy: f64 = (toF64(gy) + 0.5) * tile + jy
        if (wx < 20.0 || wx >= 9980.0 || wy < 20.0 || wy >= 9980.0) {
          continue
        }
        // Keep the entire Boss Raid Arena clean & monumental (framed by the 12-pillar colonnade!)
        if (hasArena) {
          const adx: f64 = wx - arenaX
          const ady: f64 = wy - arenaY
          if (adx * adx + ady * ady < 360.0 * 360.0) {
            continue
          }
        }
        const d: f64 = this.projDepth(wx, wy)
        if (d < 110.0 || d > 1500.0) {
          continue
        }
        const cx: f64 = this.isoX(wx, wy)
        const cy: f64 = this.isoY(wx, wy)
        if (cx < -140.0 || cx > vw + 140.0 || cy < -40.0 || cy > vh + 110.0) {
          continue
        }
        const ps: f64 = this.projScale(d)
        const fade: f64 = fmax(0.0, 1.0 - fmax(0.0, d - 240.0) / 1250.0)
        const h: f64 = tileHash(gx, gy)
        // Organic macro-clustering so props form groves/ruins separated by open vistas
        const cluster: f64 = 0.5 + 0.5 * Math.sin(toF64(gx) * 0.42 + Math.cos(toF64(gy) * 0.38) * 1.4)
        // Dithered biome pick at borders so props intermix naturally across zone lines
        const pick: f64 = tileHash(gx * 5 + 11, gy * 7 + 13)
        const tw0: f64 = biomeWeight(wx, wy, 0)
        const tw1: f64 = biomeWeight(wx, wy, 1)
        const tb: i32 = pick < tw0 ? 0 : pick < tw0 + tw1 ? 1 : 2

        if (h < 0.16 && cluster > 0.35) {
          // Flat ground feature (prop 0 for each biome: lava crater / wildflowers / arcane rift)
          if (hasW) {
            const fw: f64 = (72.0 + h * 140.0) * ps
            const fh: f64 = fw * 0.62
            if (tb === 0) {
              this.dr.glowEllipse(cx, cy, fw * 0.52, fh * 0.42, 0xff4500, 0.28 * fade * pulse)
            } else if (tb === 2) {
              this.dr.glowEllipse(cx, cy, fw * 0.52, fh * 0.42, 0x9b4dff, 0.26 * fade * pulse)
            }
            const tx: i32 = tb === 1 ? 512 : 0
            const ty: i32 = tb === 2 ? 640 : 512
            const ga: f64 = tb === 1 ? 0.92 * fade : (0.82 + 0.18 * pulse) * fade
            this.dr.worldQuad(tx, ty, 128, 128, cx, cy, fw, fh, 0.5, 0.5, 0.0, 0xffffff, ga)
          } else {
            const fw: f64 = (66.0 + h * 110.0) * ps
            this.dr.sprite(SPR_LAVA_X, SPR_LAVA_Y, 96, 48, cx, cy, fw, fw * 0.34, 0.5, 0.5, 0.0, 0xffffff, fade)
          }
        } else if (h > 0.84 - cluster * 0.14 && propN < MAX_PROPS) {
          propDepth[propN] = d
          propX[propN] = cx
          propY[propN] = cy
          propScale[propN] = ps * (1.45 + (h - 0.7) * 2.8)
          propFade[propN] = fade
          propKind[propN] = h > 0.93 ? 3 : h > 0.85 ? 2 : 1
          propBiome[propN] = tb
          propN = propN + 1
        }
      }
    }

    // Insertion-sort upright props farthest -> nearest
    for (let i: i32 = 1; i < propN; i++) {
      const kd: f64 = propDepth[i]
      const kx: f64 = propX[i]
      const ky: f64 = propY[i]
      const ks: f64 = propScale[i]
      const kf: f64 = propFade[i]
      const kk: i32 = propKind[i]
      const kb: i32 = propBiome[i]
      let j: i32 = i - 1
      while (j >= 0 && propDepth[j] < kd) {
        propDepth[j + 1] = propDepth[j]
        propX[j + 1] = propX[j]
        propY[j + 1] = propY[j]
        propScale[j + 1] = propScale[j]
        propFade[j + 1] = propFade[j]
        propKind[j + 1] = propKind[j]
        propBiome[j + 1] = propBiome[j]
        j = j - 1
      }
      propDepth[j + 1] = kd
      propX[j + 1] = kx
      propY[j + 1] = ky
      propScale[j + 1] = ks
      propFade[j + 1] = kf
      propKind[j + 1] = kk
      propBiome[j + 1] = kb
    }

    for (let i: i32 = 0; i < propN; i++) {
      const cx: f64 = propX[i]
      const cy: f64 = propY[i]
      const ps: f64 = propScale[i]
      const fade: f64 = propFade[i]
      const kind: i32 = propKind[i]
      const tb: i32 = propBiome[i]
      const baseSz: f64 = kind === 3 && tb >= 1 ? 82.0 : 66.0
      const pw: f64 = baseSz * ps
      this.dr.ellipse(cx, cy + 2.0 * ps, pw * 0.4, pw * 0.13, 0x050308, 0.65 * fade)
      if (hasW) {
        if (tb === 0 && kind === 3) {
          this.dr.glow(cx, cy - pw * 0.35, pw * 0.5, 0xff6a14, 0.24 * fade * pulse)
        } else if (tb === 2 && kind === 1) {
          this.dr.glow(cx, cy - pw * 0.35, pw * 0.5, 0x9b4dff, 0.24 * fade * pulse)
        }
        const tx: i32 = (tb === 1 ? 512 : 0) + kind * 128
        const ty: i32 = tb === 2 ? 640 : 512
        this.dr.worldQuad(tx, ty, 128, 128, cx, cy + 4.0 * ps, pw, pw, 0.5, 0.94, 0.0, 0xffffff, fade)
      } else {
        this.dr.sprite(SPR_ROCK_X, SPR_ROCK_Y, 64, 64, cx, cy, pw * 0.6, pw * 0.6, 0.5, 0.88, 0.0, 0xffffff, fade)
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

    // Stadium Wave expanding shockwave ring (Spacebar to jump over OR tuck behind a Runic Aegis Cover Monolith!)
    if (this.waveStart > 0) {
      const age: f64 = ft - toF64(this.waveStart)
      const wr: f64 = age * this.waveSpeed
      if (age >= 0.0 && wr <= 270.0) {
        const wa: f64 = wr > 210.0 ? fmax(0.0, (270.0 - wr) / 60.0) : 1.0
        if (!(this.w3d.ready && gfxPassesReady())) {
          this.drawIsoRingA(this.waveX, this.waveY, wr, 0x38e8ff, 4.5, 0.9 * wa)
          this.drawIsoRingA(this.waveX, this.waveY, wr > 4.0 ? wr - 4.0 : 1.0, 0xffcf5a, 2.0, 0.85 * wa)
        }
        const exW: f64 = this.myVX - this.waveX
        const eyW: f64 = this.myVY - this.waveY
        const myDist: f64 = Math.sqrt(exW * exW + eyW * eyW)
        const axW: f64 = Math.abs(exW)
        const ayW: f64 = Math.abs(eyW)
        const inCover: boolean = myDist > 205.0 && Math.abs(axW - ayW) <= 39.6
        if (this.myHp > 0) {
          if (myDist > wr - 14.0 && myDist < wr + 52.0 && this.myJumpT <= 0.0 && !inCover) {
            this.dr.textCenter(this.isoX(this.myVX, this.myVY), this.isoY(this.myVX, this.myVY) - 66.0, 2, "JUMP OR COVER!", 0x38e8ff)
          }
          if (Math.abs(myDist - wr) < 16.0 && (this.myJumpT > 0.0 || inCover) && this.waveDodgedSeq !== this.waveSeq) {
            this.waveDodgedSeq = this.waveSeq
            this.dodgeUntil = this.nowTime + 900.0
            this.spawnBurst(this.myVX, this.myVY, 24.0, 10, 80.0, inCover ? 0x4dffcc : 0x38e8ff, 0, 3.2)
          }
        }
      }
    }
    if (this.nowTime < this.dodgeUntil) {
      const da: f64 = fmin(1.0, (this.dodgeUntil - this.nowTime) / 300.0)
      this.dr.textCenterA(this.isoX(this.myVX, this.myVY), this.isoY(this.myVX, this.myVY) - 72.0 - (1.0 - da) * 14.0, 1.8, "DODGED!", 0x4dff88, da)
    }
  }

  drawPlayer(wx: f64, wy: f64, fl: i32, swing: f64, face: f64, walk: f64, speed: f64, isSelf: boolean): void {
    const depth: f64 = this.projDepth(wx, wy)
    if (depth < 90.0 || depth > 2000.0) {
      return
    }
    const sx: f64 = this.isoX(wx, wy)
    const sy: f64 = this.isoY(wx, wy)
    if (sx < -80.0 || sx > toF64(this.vw) + 80.0 || sy < -100.0 || sy > toF64(this.vh) + 80.0) {
      return
    }
    const ps: f64 = this.projScale(depth)
    const s: f64 = ps * (isSelf ? 1.85 : 1.65)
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
    const jumping: boolean = isSelf ? this.myJumpT > 0.0 : act === 4
    const jumpArc: f64 = isSelf ? (this.myJumpT > 0.0 ? Math.sin((this.myJumpT / 0.55) * 3.14159) : 0.0) : act === 4 ? 0.85 : 0.0
    const jumpZ: f64 = jumpArc * 36.0 * s
    const sw: f64 = act === 4 ? 0.0 : swing > 0.05 ? swing : act > 0 ? 0.55 : 0.0
    const swSin: f64 = sw > 0.0 ? Math.sin(sw * 3.14159) : 0.0
    const fxCol: i32 = act === 3 ? 0xff4dff : act === 2 ? 0xffcf5a : cls === 1 ? 0xb48eff : cls === 2 ? 0x4dff88 : cls === 3 ? 0xffbb33 : 0xff5a5a

    // Walk cycle bounce, stride, and lean
    const runAmt: f64 = jumping ? 0.0 : fmin(1.0, speed / 75.0)
    const stride: f64 = Math.sin(walk) * runAmt
    const bounce: f64 = Math.abs(Math.sin(walk)) * 2.4 * runAmt * s * 0.55
    const idleBob: f64 = (1.0 - runAmt) * Math.sin(this.nowTime / 340.0 + wx * 0.05) * 0.6 * s
    const by: f64 = sy - bounce - idleBob - jumpZ
    const swingLean: f64 = swing > 0.0 ? Math.sin(swing * 3.14159) * 3.2 * s : 0.0
    const lean: f64 = swingLean * face + runAmt * 1.1 * s * face

    // Grounded 3D directional cast shadow + tight contact AO shadow (shrinks while airborne!)
    const shScale: f64 = fmax(0.42, 1.0 - fmin(0.25, bounce * 0.02) - jumpArc * 0.45)
    this.drawCastShadow(wx, wy, 10.5 * s * shScale, 28.0 * shScale, 0.85)
    if (isSelf && this.buffStacks > 0 && this.buffUntil > this.tick) {
      const bp: f64 = 0.72 + 0.28 * Math.sin(this.nowTime / 180.0)
      const br: f64 = (15.0 + toF64(this.buffStacks) * 2.5) * s
      const bcol: i32 = this.buffStacks >= 5 ? 0xff4dff : 0xffcf5a
      this.dr.glowEllipse(sx, sy, br, br * 0.4, bcol, (0.32 + toF64(this.buffStacks) * 0.07) * bp)
      this.dr.ring(sx, sy, br * 0.9, br * 0.36, 0xfff0a0, 0.75 * bp)
    }
    if (cls === 1) {
      const mp: f64 = 0.68 + 0.32 * Math.sin(this.nowTime / 240.0 + wx)
      this.dr.glowEllipse(sx, sy, (14.0 + swSin * 5.0) * s, (5.5 + swSin * 2.0) * s, 0x9b4dff, (0.38 + swSin * 0.32) * mp)
      this.dr.ring(sx, sy, (12.5 + swSin * 3.0) * s, (4.8 + swSin * 1.2) * s, 0xe0aaff, 0.72 * mp)
    } else if (isSelf) {
      const pulse: f64 = 0.5 + 0.5 * Math.sin(this.nowTime / 220.0)
      this.dr.glowEllipse(sx, sy, 14.0 * s, 5.6 * s, 0xffcf5a, 0.28)
      this.dr.ring(sx, sy, (11.5 + pulse * 1.2) * s, (4.6 + pulse * 0.5) * s, 0x4dff88, 0.65 + pulse * 0.2)
    }

    // Nano Banana 128x128 3/4 rear-facing hero sprite with full procedural animation:
    // idle breathing, snappy run-cycle squash/stretch + stride rock, horizontal flip, and 3-stage attack lunge!
    const breath: f64 = Math.sin(this.nowTime / 340.0 + wx * 0.05) * (1.0 - runAmt)
    const stepLift: f64 = Math.abs(Math.sin(walk)) * runAmt
    let animSqX: f64 = 1.0 - breath * 0.025 + (1.0 - stepLift) * 0.05 * runAmt - stepLift * 0.04 * runAmt
    let animSqY: f64 = 1.0 + breath * 0.035 + stepLift * 0.09 * runAmt - (1.0 - stepLift) * 0.04 * runAmt
    let atkLungeX: f64 = 0.0
    let atkLungeY: f64 = 0.0
    let atkRot: f64 = 0.0
    if (sw > 0.02) {
      if (sw > 0.78) {
        // Stage 1: Anticipation coil (pull back & squash)
        const k: f64 = (1.0 - sw) / 0.22
        atkLungeX = -3.0 * k * s * face
        atkRot = -0.2 * k * face
        animSqX = animSqX + 0.09 * k
        animSqY = animSqY - 0.08 * k
      } else if (sw > 0.32) {
        // Stage 2: Explosive forward strike lunge & stretch
        const k: f64 = Math.sin(((sw - 0.32) / 0.46) * 3.14159)
        atkLungeX = 8.5 * k * s * face
        atkLungeY = -4.5 * k * s
        atkRot = 0.26 * k * face
        animSqX = animSqX - 0.05 * k
        animSqY = animSqY + 0.11 * k
      } else {
        // Stage 3: Elastic follow-through settle
        const k: f64 = sw / 0.32
        atkLungeX = 2.0 * k * s * face
        atkRot = 0.08 * k * face
      }
    }
    const tilt: f64 = stride * 0.11 * face + atkRot
    const fogK: f64 = isSelf ? 0.0 : this.fogFactor(depth)
    let sprTint: i32 = sw > 0.15 ? rasterMix(0xffffff, fxCol, swSin * 0.3) : 0xffffff
    if (fogK > 0.02) {
      sprTint = rasterMix(sprTint, this.fogColorAt(wx, wy), fogK)
    }
    const flipX: boolean = face < 0.0
    if (this.dr.hasSprites()) {
      const baseSz: f64 = isSelf ? 58.0 : 48.0
      const sprW: f64 = baseSz * s * animSqX
      const sprH: f64 = baseSz * s * animSqY
      this.dr.spriteFlip(cls * 128, 128, 128, 128, sx + lean * 0.3 + atkLungeX, by + 3.0 * s + atkLungeY, sprW, sprH, 0.5, 0.94, tilt, flipX, sprTint, 1.0)
    } else {
      const baseW: f64 = isSelf ? 34.0 : 28.0
      const sprW: f64 = baseW * s * animSqX
      const sprH: f64 = baseW * (64.0 / 48.0) * s * animSqY
      this.dr.spriteFlip(SPR_CLASS_X + cls * 48, SPR_CLASS_Y, 48, 64, sx + lean * 0.3 + atkLungeX, by + 2.0 * s + atkLungeY, sprW, sprH, 0.5, 0.94, tilt, flipX, sprTint, 1.0)
    }

    // Dynamic class attack & aura VFX over the animated hero sprite
    if (cls === 1) {
      // Mage: swirling purple arcane vortex on cast + staff orb glow
      const ox: f64 = sx + face * 11.0 * s + atkLungeX * 0.5
      const oy: f64 = by - 36.0 * s + atkLungeY
      this.dr.glow(ox, oy, (6.0 + swSin * 11.0) * s, sw > 0.0 ? fxCol : 0xb48eff, 0.78)
      if (sw > 0.05) {
        this.dr.vortex(sx + face * 16.0 * s, by - 34.0 * s, (15.0 + swSin * 9.0) * s, this.nowTime / 150.0, 0xc864ff, 0.9 * sw)
      }
    } else if (cls === 2) {
      // Ranger: glowing emerald arrow charge + twin streaks on shot
      if (sw > 0.05) {
        const bx: f64 = sx + face * 12.0 * s + atkLungeX * 0.5
        const byBow: f64 = by - 24.0 * s
        this.dr.lineA(bx, byBow, bx + face * 18.0 * s, byBow - 3.0 * s, 0x4dff88, 2.6 * s, 0.95 * sw)
        this.dr.lineA(bx, byBow + 3.0 * s, bx + face * 15.0 * s, byBow + 1.0 * s, 0xa8ffbe, 1.6 * s, 0.85 * sw)
        this.dr.glow(bx + face * 14.0 * s, byBow - 2.0 * s, 9.0 * s, 0x4dff88, 0.8 * sw)
      }
    } else if (cls === 3) {
      // Cleric / Sun-Paladin: translucent golden hexagonal honeycomb shield dome + sun shockwave on smite!
      const domeA: f64 = sw > 0.05 ? 0.92 * sw : 0.34 + 0.12 * Math.sin(this.nowTime / 360.0 + wx)
      const domeBase: f64 = sw > 0.05 ? 29.0 + swSin * 7.0 : 24.0
      const domeR: f64 = domeBase * s
      this.dr.glow(sx, by - 22.0 * s, domeR * 1.15, 0xff9911, domeA * 0.42)
      this.dr.dome(sx, by - 22.0 * s, domeR, 0xffc844, domeA)
      if (sw > 0.05) {
        this.dr.ring(sx, sy, (16.0 + (1.0 - sw) * 18.0) * s, (6.5 + (1.0 - sw) * 7.0) * s, 0xffe070, 0.8 * sw)
      }
    } else {
      // Warrior: wide multi-layer blazing crimson/gold cleave crescent on swing
      if (sw > 0.05) {
        const swAng: f64 = (-1.35 + (1.0 - sw) * 2.75) * face
        const sx0: f64 = sx + face * 8.0 * s + atkLungeX * 0.6
        const sy0: f64 = by - 24.0 * s + atkLungeY
        const sx1: f64 = sx0 + Math.cos(swAng - 1.57) * face * 24.0 * s
        const sy1: f64 = sy0 + Math.sin(swAng - 1.57) * 24.0 * s
        const prevAng: f64 = swAng - 0.72 * face
        const sxP: f64 = sx0 + Math.cos(prevAng - 1.57) * face * 21.0 * s
        const syP: f64 = sy0 + Math.sin(prevAng - 1.57) * 21.0 * s
        const arcThick: f64 = act >= 2 ? 8.5 : 5.5
        this.dr.lineA(sxP, syP, sx1, sy1, fxCol, arcThick * s, 0.9 * sw)
        this.dr.lineA(sxP, syP, sx1, sy1, 0xfff0b0, (arcThick * 0.42) * s, 0.85 * sw)
        const gr: f64 = act >= 3 ? 16.0 : 10.0
        this.dr.glow(sx1, sy1, gr * s, fxCol, 0.82 * sw)
      }
    }

    // Overhead HP bar for hurt allies
    const q: i32 = (fl >> 3) & 3
    if (!isSelf && q < 3 && depth < 700.0) {
      const bx: f64 = sx - 7.0 * s
      const byBar: f64 = by - 42.0 * s
      const bw: f64 = 14.0 * s
      this.dr.rect(bx, byBar, bx + bw, byBar + 3.0, 0x000000, RASTER_SOLID)
      this.dr.rect(bx, byBar, bx + bw * toF64(q + 1) / 4.0, byBar + 3.0, q === 0 ? 0xe0452b : 0xffb347, RASTER_SOLID)
    }
    if (isSelf) {
      this.dr.textCenter(sx, by - 50.0 * s, 1, this.myName, 0xffffff)
      if (this.nowTime < this.myCastUntil && this.myCastText.length > 0) {
        const ca: f64 = fmin(1.0, (this.myCastUntil - this.nowTime) / 220.0)
        this.dr.textCenterA(sx, by - 60.0 * s - (1.0 - ca) * 8.0, 1.0, this.myCastText, fxCol, ca)
      }
    }
  }

  drawBoss(): void {
    if (this.bossId === toU32(0)) {
      return
    }
    const depth: f64 = this.projDepth(this.bossX, this.bossY)
    if (depth < 90.0 || depth > 2400.0) {
      return
    }
    const sx: f64 = this.isoX(this.bossX, this.bossY)
    const sy: f64 = this.isoY(this.bossX, this.bossY)
    if (sx < -280.0 || sx > toF64(this.vw) + 280.0 || sy < -300.0 || sy > toF64(this.vh) + 200.0) {
      return
    }
    const ps: f64 = this.projScale(depth)
    const s: f64 = ps * 3.85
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

    // Grounded 3D directional cast shadow + deep contact AO shadow under the boss
    const shK: f64 = 1.0 - fmin(0.65, dropZ / 300.0)
    this.drawCastShadow(this.bossX, this.bossY, 36.0 * s * shK, 95.0 * shK, 0.88)

    // Breathing squash-and-stretch + hit flash recoil
    const breath: f64 = dead ? 0.0 : Math.sin(this.nowTime / (rage ? 160.0 : 280.0))
    const bob: f64 = dead ? collapse * 22.0 * s : breath * 3.0 * s * 0.5 - dropZ
    const hitSquash: f64 = this.bossHitFlash * 0.14
    const sqX: f64 = 1.0 + breath * 0.04 + hitSquash + collapse * 0.25
    const sqY: f64 = 1.0 - breath * 0.04 - hitSquash - collapse * 0.45

    // Tint for dead / enraged / hit-flash + atmospheric 3D aerial-perspective fog
    let tint: i32 = dead ? 0x6b6878 : rage ? 0xffb8a0 : 0xffffff
    if (this.bossHitFlash > 0.02 && !dead) {
      tint = rasterMix(tint, 0xffffff, this.bossHitFlash * 0.75)
    }
    const bossFog: f64 = this.fogFactor(depth) * 0.72
    if (bossFog > 0.02) {
      tint = rasterMix(tint, this.fogColorAt(this.bossX, this.bossY), bossFog)
    }
    const arch: i32 = this.bossKind % 6
    const by: f64 = sy + bob
    const hasSpr: boolean = this.dr.hasSprites()
    const baseBossSz: f64 = hasSpr ? 142.0 : 112.0
    const sprSize: f64 = baseBossSz * s
    const sprW: f64 = sprSize * sqX
    const sprH: f64 = sprSize * sqY

    if (hasSpr) {
      // Nano Banana 128x128 Raid Bosses (row y=256 of Texture 0): 0=Titan, 1=Crab, 2=Dragon, 3=Lich
      // Archetype-specific fluid animations: Titan hammer-slam cycle, Crab scuttle, Dragon wingbeat, Lich levitation!
      const slot: i32 = arch === 2 ? 1 : arch === 5 ? 2 : arch === 3 ? 3 : 0
      const rageJitter: f64 = rage ? Math.sin(this.nowTime / 28.0) * 1.6 * s : 0.0
      const hitJolt: f64 = this.bossHitFlash * -5.0 * s
      let bossRot: f64 = 0.0
      let bossOffX: f64 = rageJitter
      let bossOffY: f64 = hitJolt
      let bSqX: f64 = sqX
      let bSqY: f64 = sqY
      if (!dead) {
        if (slot === 0) {
          // Titan: periodic heavy warhammer slam cycle every ~2.4s (raise -> slam -> shockwave!)
          const cyc: f64 = (this.nowTime % 2400.0) / 2400.0
          if (cyc < 0.22) {
            const k: f64 = cyc / 0.22
            bossRot = -0.1 * k
            bossOffY = bossOffY - 7.0 * k * s
            bSqY = bSqY + 0.07 * k
            bSqX = bSqX - 0.04 * k
          } else if (cyc < 0.34) {
            const k: f64 = (cyc - 0.22) / 0.12
            bossRot = -0.1 + 0.18 * k
            bossOffY = bossOffY - 7.0 * (1.0 - k) * s + 4.0 * k * s
            bSqY = bSqY - 0.1 * k
            bSqX = bSqX + 0.1 * k
          } else if (cyc < 0.56) {
            const k: f64 = (cyc - 0.34) / 0.22
            bossRot = 0.08 * (1.0 - k)
            // Expanding molten shockwave ring on hammer impact
            this.dr.ring(sx + 6.0 * s, sy + 2.0 * s, (26.0 + k * 42.0) * s, (10.0 + k * 16.0) * s, 0xff7a1a, 0.72 * (1.0 - k))
          }
        } else if (slot === 1) {
          // Lava Leviathan Crab: menacing side-to-side scuttle & pincer snap squash
          const sc: f64 = Math.sin(this.nowTime / 210.0)
          bossOffX = bossOffX + sc * 5.0 * s
          bossRot = sc * 0.055
          bSqX = bSqX + Math.abs(sc) * 0.05
        } else if (slot === 2) {
          // Obsidian Void Dragon: rhythmic wingbeat hover & wingspan stretch
          const wb: f64 = Math.sin(this.nowTime / 240.0)
          bossOffY = bossOffY - 12.0 * s + wb * 8.0 * s
          bSqX = bSqX + wb * 0.08
          bSqY = bSqY - wb * 0.05
        } else {
          // Spectral Void Lich: smooth eerie levitation & sway
          const lv: f64 = Math.sin(this.nowTime / 360.0)
          bossOffY = bossOffY - 14.0 * s + lv * 6.0 * s
          bossRot = Math.cos(this.nowTime / 480.0) * 0.045
          this.dr.glow(sx + bossOffX, by + bossOffY - 50.0 * s, 48.0 * s, 0x9b4dff, 0.42)
        }
      }
      if (this.dr.hasWorld()) {
        // Crisp 256x256 HD Raid Boss from world-atlas.png row 0..255!
        this.dr.worldQuad(slot * 256, 0, 256, 256, sx + bossOffX, by + bossOffY + 10.0 * s, sprSize * bSqX, sprSize * bSqY, 0.5, 0.95, bossRot, tint, alpha)
      } else {
        this.dr.sprite(slot * 128, 256, 128, 128, sx + bossOffX, by + bossOffY + 8.0 * s, sprSize * bSqX, sprSize * bSqY, 0.5, 0.95, bossRot, tint, alpha)
      }
      if (!dead && slot === 0) {
        const cp: f64 = 0.72 + 0.28 * Math.sin(this.nowTime / 190.0)
        this.dr.glow(sx + bossOffX + 2.0 * s, by + bossOffY - 78.0 * s, 22.0 * s * cp, 0xff6a14, 0.45)
        this.dr.vortex(sx + bossOffX - 38.0 * s, by + bossOffY - 94.0 * s, 14.0 * s, this.nowTime / 240.0, 0xc864ff, 0.72)
      } else if (!dead && slot === 3) {
        for (let k: i32 = 0; k < 3; k++) {
          const oa: f64 = this.nowTime / 420.0 + toF64(k) * 2.094
          const ox: f64 = sx + bossOffX + Math.cos(oa) * 44.0 * s
          const oy: f64 = by + bossOffY - 46.0 * s + Math.sin(oa) * 14.0 * s
          this.dr.vortex(ox, oy, 11.0 * s, -this.nowTime / 200.0, 0xc864ff, 0.85)
        }
      }
      return
    }

    if (arch === 2) {
      // Armored Lava Leviathan Crab
      this.dr.sprite(SPR_CRAB_X, SPR_CRAB_Y, 128, 128, sx, by + 10.0 * s, sprW, sprH, 0.5, 0.94, 0.0, tint, alpha)
      if (!dead) {
        this.dr.glow(sx, by - 40.0 * s, 26.0 * s, 0xff5a14, 0.35)
      }
    } else if (arch === 3) {
      // Spectral Void Lich
      const floatY: f64 = by - 10.0 * s
      this.dr.glow(sx, floatY - 42.0 * s, 44.0 * s, 0x9b4dff, dead ? 0.1 : 0.4)
      this.dr.sprite(SPR_LICH_X, SPR_LICH_Y, 128, 128, sx, floatY + 6.0 * s, sprW, sprH, 0.5, 0.94, 0.0, tint, alpha)
      if (!dead) {
        for (let k: i32 = 0; k < 3; k++) {
          const oa: f64 = this.nowTime / 420.0 + toF64(k) * 2.094
          const ox: f64 = sx + Math.cos(oa) * 38.0 * s
          const oy: f64 = floatY - 40.0 * s + Math.sin(oa) * 14.0 * s
          this.dr.vortex(ox, oy, 11.0 * s, -this.nowTime / 200.0, 0xc864ff, 0.85)
        }
      }
    } else if (arch === 5) {
      // Void Dragon
      this.dr.sprite(SPR_DRAGON_X, SPR_DRAGON_Y, 128, 128, sx, by + 8.0 * s, sprW * 1.08, sprH * 1.08, 0.5, 0.94, 0.0, tint, alpha)
      if (!dead) {
        this.dr.glow(sx, by - 42.0 * s, 20.0 * s, 0xff6a14, 0.55)
      }
    } else {
      // Void-Breaker Titan (0, 1, 4): high-detail pixel-art colossus + articulated Giant Molten Warhammer!
      if (!dead) {
        // Dynamic exhaust flame pulse behind twin stacks
        const flH: f64 = (15.0 + 5.0 * Math.sin(this.nowTime / 80.0)) * s
        this.dr.glow(sx - 25.0 * s, by - 96.0 * s, flH, 0xff5a14, 0.72)
        this.dr.glow(sx + 25.0 * s, by - 96.0 * s, flH, 0xff5a14, 0.72)
      }
      this.dr.sprite(SPR_TITAN_X, SPR_TITAN_Y, 128, 128, sx, by + 8.0 * s, sprW, sprH, 0.5, 0.95, 0.0, tint, alpha)
      if (!dead) {
        // Live pulsing chest furnace glow + spinning void shoulder portal
        const cp: f64 = 0.72 + 0.28 * Math.sin(this.nowTime / 190.0)
        this.dr.glow(sx, by - 46.0 * s, 20.0 * s * cp, 0xff6a14, 0.65)
        this.dr.vortex(sx + 29.0 * s, by - 64.0 * s, 12.0 * s, this.nowTime / 240.0, 0xc864ff, 0.82)
      }
      // Articulated Giant Molten Warhammer slamming into the arena floor!
      const slamWave: f64 = dead ? 0.0 : Math.sin(this.nowTime / (rage ? 150.0 : 280.0))
      const hamX: f64 = sx - 38.0 * s
      const hamY: f64 = by - 2.0 * s + slamWave * 6.0 * s
      const hamRot: f64 = -0.18 + slamWave * 0.14
      if (!dead) {
        this.dr.glowEllipse(hamX - 4.0 * s, sy + 2.0 * s, 26.0 * s, 10.0 * s, 0xff5a14, 0.55)
        this.dr.ring(hamX - 4.0 * s, sy + 2.0 * s, 20.0 * s, 8.0 * s, 0xffaa22, 0.5)
      }
      this.dr.sprite(SPR_HAMMER_X, SPR_HAMMER_Y, 64, 96, hamX, hamY, 52.0 * s, 78.0 * s, 0.5, 0.92, hamRot, tint, alpha)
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
    const cy: f64 = 96.0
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
      // Ornate dark-iron outer frame + horned end-caps + metallic bevel
      this.dr.rectI(bx - 12, 41, bx - 4, 53, 0x09070d, RASTER_SOLID)
      this.dr.rectI(bx - 10, 43, bx - 4, 51, 0x5c546b, RASTER_SOLID)
      this.dr.rectI(bx + bw + 4, 41, bx + bw + 12, 53, 0x09070d, RASTER_SOLID)
      this.dr.rectI(bx + bw + 4, 43, bx + bw + 10, 51, 0x5c546b, RASTER_SOLID)
      this.dr.rectI(bx - 6, 37, bx + bw + 6, 57, 0x09070d, RASTER_SOLID)
      this.dr.rectI(bx - 4, 39, bx + bw + 4, 55, 0x453e52, RASTER_SOLID)
      this.dr.rectI(bx - 2, 41, bx + bw + 2, 53, 0x16111c, RASTER_SOLID)
      const fillW: i32 = this.bossAlive ? bw * this.bossHpPm / 1000 : 0
      const barCol: i32 = rage ? 0xff5a14 : 0xc92a38
      const hiCol: i32 = rage ? 0xffaa33 : 0xff5a66
      this.dr.rectI(bx, 42, bx + fillW, 52, barCol, RASTER_SOLID)
      this.dr.rectI(bx, 42, bx + fillW, 45, hiCol, 150)
      // Phase notches at 33% and 66%
      this.dr.rectI(bx + bw / 3, 41, bx + bw / 3 + 2, 53, 0x09070d, RASTER_SOLID)
      this.dr.rectI(bx + (bw * 2) / 3, 41, bx + (bw * 2) / 3 + 2, 53, 0x09070d, RASTER_SOLID)
      // Raid/boss status icon strip centered under HP bar
      for (let ic: i32 = 0; ic < 4; ic++) {
        const ix: i32 = this.vw / 2 - 42 + ic * 22
        this.dr.rectI(ix - 1, 59, ix + 17, 77, 0x09070d, RASTER_SOLID)
        this.dr.sprite(SPR_ICON_X + ic * 32, SPR_ICON_Y, 32, 32, toF64(ix), 60.0, 16.0, 16.0, 0.0, 0.0, 0.0, 0xffffff, 0.95)
      }
      const secsLeft: i32 = this.bossEnd > this.tick ? (this.bossEnd - this.tick) / 20 : 0
      const pct: i32 = this.bossAlive ? this.bossHpPm / 10 : 0
      this.dr.textI(bx, 61, 1, this.bossAlive ? `${pct}% HP` : this.bossOver === 0 ? "DEFEATED" : "ESCAPED", 0xc8c0dc)
      const tStr: string = `${secsLeft}S`
      this.dr.textI(bx + bw - this.dr.textWidth(tStr, 1), 61, 1, tStr, 0xc8c0dc)
    }

    // 2. Top-Right Framed Continent Minimap (biome-tinted 8x8 realm grid + boss + view cone!)
    const ms: i32 = 104
    const mx: i32 = this.vw - ms - 12
    const my: i32 = 12
    this.dr.rectI(mx - 4, my - 4, mx + ms + 4, my + ms + 4, 0x09070d, RASTER_SOLID)
    this.dr.rectI(mx - 2, my - 2, mx + ms + 2, my + ms + 2, 0x4a4058, RASTER_SOLID)
    const mcell: i32 = ms / 8
    for (let gy: i32 = 0; gy < 8; gy++) {
      for (let gx: i32 = 0; gx < 8; gx++) {
        const mb: i32 = biomeAt((toF64(gx) + 0.5) * 1250.0, (toF64(gy) + 0.5) * 1250.0)
        this.dr.rectI(mx + gx * mcell, my + gy * mcell, mx + (gx + 1) * mcell, my + (gy + 1) * mcell, biomeMapCol(mb), 240)
      }
    }
    // Current biome name tucked neatly below the minimap
    const curB: i32 = biomeAt(this.myVX, this.myVY)
    this.dr.textCenterI(mx + ms / 2, my + ms + 8, 1, biomeName(curB), biomeAccent(curB))

    // WoW-style Zone Entry Toast when crossing into a new realm
    if (this.nowTime < this.zoneBannerUntil && this.nowTime >= this.bannerUntil) {
      const rem: f64 = (this.zoneBannerUntil - this.nowTime) / 3200.0
      const za: f64 = rem > 0.82 ? (1.0 - rem) / 0.18 : rem < 0.25 ? rem / 0.25 : 1.0
      this.dr.textCenterA(toF64(this.vw) * 0.5, 92.0, 2.0, biomeName(curB), biomeAccent(curB), za)
    }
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

    // 3. Bottom-Center Forged 4-Skill Action Bar + Spacebar Jump + HP + Slayer Buff Badge
    if (this.buffStacks > 0 && this.buffUntil > this.tick) {
      const remS: i32 = (this.buffUntil - this.tick) / 20
      const mins: i32 = remS / 60
      const secs: i32 = remS % 60
      const secPad: string = secs < 10 ? `0${secs}` : `${secs}`
      const pctBonus: i32 = this.buffStacks * 15
      const buffTxt: string = `SLAYER x${this.buffStacks} (+${pctBonus}% DMG)  ${mins}:${secPad}`
      const bwB: i32 = this.dr.textWidth(buffTxt, 1) + 20
      const bxB: i32 = this.vw / 2 - bwB / 2
      const byB: i32 = this.vh - 82
      this.dr.rectI(bxB - 2, byB - 2, bxB + bwB + 2, byB + 16, this.buffStacks >= 5 ? 0xff4dff : 0xffcf5a, 220)
      this.dr.rectI(bxB, byB, bxB + bwB, byB + 14, 0x160f24, 240)
      this.dr.textCenterI(this.vw / 2, byB + 3, 1, buffTxt, this.buffStacks >= 5 ? 0xffb3ff : 0xffdf7a)
    }

    const abW: i32 = 434
    const abX: i32 = this.vw / 2 - abW / 2
    const abY: i32 = this.vh - 60
    this.dr.rectI(abX - 4, abY - 4, abX + abW + 4, this.vh - 6, 0x09070d, 235)
    this.dr.rectI(abX - 2, abY - 2, abX + abW + 2, this.vh - 8, 0x4a4259, 225)
    this.dr.rectI(abX, abY, abX + abW, this.vh - 10, 0x14101a, 245)

    // 4 Forged Class Skill Slots [1] [2] [3] [4] on the left
    const clsCol: i32 = classColor(this.myCls)
    for (let sl: i32 = 1; sl <= 4; sl++) {
      const cdMax: f64 = sl === 1 ? 1000.0 : sl === 2 ? 4000.0 : sl === 3 ? 5000.0 : 10000.0
      const lastT: f64 = sl === 1 ? this.lastUseMs : sl === 2 ? this.lastSkill2Ms : sl === 3 ? this.lastSkill3Ms : this.lastSkill4Ms
      const frac: f64 = fmin(1.0, (this.nowTime - lastT) / cdMax)
      const sxSlot: i32 = abX + 6 + (sl - 1) * 38
      const sySlot: i32 = abY + 7
      const borderCol: i32 = frac >= 1.0 ? (sl === 4 ? 0xffcf5a : sl === 3 ? 0x38e8ff : clsCol) : 0x3b3545
      this.dr.rectI(sxSlot - 2, sySlot - 2, sxSlot + 32, sySlot + 34, borderCol, RASTER_SOLID)
      this.dr.rectI(sxSlot, sySlot, sxSlot + 30, sySlot + 32, 0x120e1a, RASTER_SOLID)
      const icIdx: i32 = (this.myCls + sl - 1) & 3
      this.dr.sprite(SPR_ICON_X + icIdx * 32, SPR_ICON_Y, 32, 32, toF64(sxSlot + 1), toF64(sySlot + 1), 28.0, 28.0, 0.0, 0.0, 0.0, sl === 4 ? 0xffe080 : sl === 3 ? 0x90f4ff : 0xffffff, frac >= 1.0 ? 1.0 : 0.4)
      if (frac < 1.0) {
        const covH: i32 = toI32(32.0 * (1.0 - frac))
        this.dr.rectI(sxSlot, sySlot, sxSlot + 30, sySlot + covH, 0x05030a, 185)
      }
      this.dr.textI(sxSlot + 2, sySlot + 2, 1, `${sl}`, 0xffffff)
    }

    // HP Bar + [SPACE] Jump indicator
    const hpW: i32 = 160
    const hpX: i32 = abX + 162
    const hpY: i32 = abY + 7
    const ghostSecs: i32 = this.myReviveAt > this.tick ? (this.myReviveAt - this.tick) / 20 : 0
    this.dr.rectI(hpX - 1, hpY - 1, hpX + hpW + 1, hpY + 13, 0x08060c, RASTER_SOLID)
    this.dr.rectI(hpX, hpY, hpX + hpW, hpY + 12, 0x261a24, RASTER_SOLID)
    this.dr.rectI(hpX, hpY, hpX + hpW * this.myHp / HP_MAX, hpY + 12, this.myHp <= 35 ? 0xd93829 : 0xc92a38, RASTER_SOLID)
    this.dr.textCenterI(hpX + hpW / 2, hpY + 2, 1, this.myHp > 0 ? `HP ${this.myHp}/${HP_MAX}` : `GHOST ${ghostSecs}S`, 0xffffff)

    const jmpFrac: f64 = fmin(1.0, (this.nowTime - this.lastJumpMs) / 800.0)
    const jmpX: i32 = hpX + hpW + 8
    const jmpW: i32 = abX + abW - jmpX - 6
    this.dr.rectI(jmpX - 1, hpY - 1, jmpX + jmpW + 1, hpY + 13, 0x08060c, RASTER_SOLID)
    this.dr.rectI(jmpX, hpY, jmpX + jmpW, hpY + 12, 0x162230, RASTER_SOLID)
    this.dr.rectI(jmpX, hpY, jmpX + toI32(toF64(jmpW) * jmpFrac), hpY + 12, jmpFrac >= 1.0 ? 0x29b6d8 : 0x2c4b5c, RASTER_SOLID)
    this.dr.textCenterI(jmpX + jmpW / 2, hpY + 2, 1, "[SPACE] JUMP", 0xffffff)

    // Bottom row of action bar: Glory, DMG, Kills, Rush/Chat status
    this.dr.textI(hpX, abY + 26, 1, `GLORY ${this.myGlory}  DMG ${this.myFightDmg}  KILLS ${this.myKills}`, 0xffcf5a)
    const rushStr: string = this.autoRun ? "[F: RUSH ON]" : "[F: RUSH]"
    this.dr.textI(abX + abW - 6 - this.dr.textWidth(rushStr, 1), abY + 26, 1, rushStr, this.autoRun ? 0x4dff88 : 0x9a93b5)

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
    // Hades 2-style silky movement: instant client-side velocity + snappy accel/decel + dash burst + smooth spring reconciliation!
    if (this.joined) {
      const targetVX: f64 = this.curDx * 100.0
      const targetVY: f64 = this.curDy * 100.0
      const moving: boolean = this.curDx !== 0.0 || this.curDy !== 0.0
      const accelRate: f64 = moving ? 28.0 : 24.0
      const af: f64 = 1.0 - Math.exp(-dt * accelRate)
      this.myVelX = this.myVelX + (targetVX - this.myVelX) * af
      this.myVelY = this.myVelY + (targetVY - this.myVelY) * af
      let dashVX: f64 = 0.0
      let dashVY: f64 = 0.0
      if (this.myDashT > 0.0) {
        this.myDashT = fmax(0.0, this.myDashT - dt)
        dashVX = this.myDashX * 180.0
        dashVY = this.myDashY * 180.0
        this.spawnPart(this.myVX, this.myVY, 16.0, 0.0, 0.0, 10.0, 0.18, 4.2, classColor(this.myCls), 0)
      }
      this.myVX = fmax(0.0, fmin(10000.0, this.myVX + (this.myVelX + dashVX) * dt))
      this.myVY = fmax(0.0, fmin(10000.0, this.myVY + (this.myVelY + dashVY) * dt))
      const errX: f64 = this.myX - this.myVX
      const errY: f64 = this.myY - this.myVY
      const err2: f64 = errX * errX + errY * errY
      if (err2 > 6400.0) {
        this.myVX = this.myX
        this.myVY = this.myY
      } else {
        const pull: f64 = 1.0 - Math.exp(-dt * (moving ? 9.0 : 14.0))
        this.myVX = this.myVX + errX * pull
        this.myVY = this.myVY + errY * pull
      }
    } else {
      this.myVX = this.myVX + (this.myX - this.myVX) * f
      this.myVY = this.myVY + (this.myY - this.myVY) * f
    }
    if (this.myJumpT > 0.0) {
      const wasAir: boolean = this.myJumpT > 0.0
      this.myJumpT = fmax(0.0, this.myJumpT - dt)
      if (wasAir && this.myJumpT <= 0.0) {
        this.spawnBurst(this.myVX, this.myVY, 2.0, 5, 45.0, 0x8a82a4, 1, 2.4)
      }
    }
    const myDx: f64 = (this.myVX - prevMyX) / dt
    const myDy: f64 = (this.myVY - prevMyY) / dt
    const mySp: f64 = Math.sqrt(myDx * myDx + myDy * myDy)
    this.mySpeed = this.mySpeed + (mySp - this.mySpeed) * fmin(1.0, dt * 16.0)
    if (mySp > 8.0) {
      this.myWalk = this.myWalk + dt * (5.2 + mySp * 0.085)
      const camLat: f64 = myDx * this.camRightX + myDy * this.camRightY
      if (camLat < -6.0) {
        this.myFace = -1.0
      } else if (camLat > 6.0) {
        this.myFace = 1.0
      }
      this.myDustCd = this.myDustCd - dt
      if (this.myDustCd <= 0.0 && this.myHp > 0 && this.myJumpT <= 0.0) {
        this.myDustCd = 0.13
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

  onScene3D(): void {
    const hasA: boolean = this.bossAlive || this.hasRumble || this.bossId !== toU32(0)
    const ax: f64 = this.bossAlive ? this.bossX : this.hasRumble ? this.rumbleX : this.bossX
    const ay: f64 = this.bossAlive ? this.bossY : this.hasRumble ? this.rumbleY : this.bossY
    const aBiome: i32 = hasA ? biomeAt(ax, ay) : biomeAt(this.myVX, this.myVY)
    const hLookX: f64 = this.myVX + this.camFwdX * 350.0
    const hLookY: f64 = this.myVY + this.camFwdY * 350.0
    const b0: f64 = biomeWeight(hLookX, hLookY, 0)
    const b1: f64 = biomeWeight(hLookX, hLookY, 1)
    const b2: f64 = biomeWeight(hLookX, hLookY, 2)
    let wr: f64 = 0.0
    if (this.waveStart > 0) {
      const ft: f64 = toF64(this.tick) + fmin(1.0, (this.nowTime - this.tickAtMs) / 50.0)
      const age: f64 = ft - toF64(this.waveStart)
      if (age >= 0.0 && age * this.waveSpeed <= 270.0) {
        wr = age * this.waveSpeed
      }
    }
    this.w3d.renderScene(
      this.myVX,
      this.myVY,
      this.camFwdX,
      this.camFwdY,
      this.camYaw,
      this.nowTime / 1000.0,
      b0,
      b1,
      b2,
      ax,
      ay,
      hasA,
      aBiome,
      this.waveX,
      this.waveY,
      wr
    )
  }

  onDraw(): void {
    const hasA: boolean = this.bossAlive || this.hasRumble || this.bossId !== toU32(0)
    const ax: f64 = this.bossAlive ? this.bossX : this.hasRumble ? this.rumbleX : this.bossX
    const ay: f64 = this.bossAlive ? this.bossY : this.hasRumble ? this.rumbleY : this.bossY
    this.w3d.updateCamera(
      this.myVX,
      this.myVY,
      this.camFwdX,
      this.camFwdY,
      ax,
      ay,
      hasA,
      toF64(this.vw) / toF64(this.vh)
    )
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
    if (this.bossId !== toU32(0) && this.bossAlive && !(this.w3d.ready && gfxPassesReady())) {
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
  if (id === SND_JUMP) {
    const buf = synthSilence(0.11, sr)
    synthTone(buf, sr, 0.0, 0.11, 220.0, 540.0, SYNTH_TRIANGLE, 0.22, 14.0)
    return buf
  }
  if (id === SND_DASH) {
    const buf = synthSilence(0.14, sr)
    synthTone(buf, sr, 0.0, 0.14, 480.0, 180.0, SYNTH_NOISE, 0.20, 16.0)
    synthTone(buf, sr, 0.0, 0.09, 620.0, 920.0, SYNTH_TRIANGLE, 0.18, 18.0)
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

export const setup = (): void => {
  const g: GameState | null = ROOT[0]
  if (g !== null) {
    g.w3d.setup()
  }
}

export const scene = (_alpha: f64): void => {
  const g: GameState | null = ROOT[0]
  if (g !== null) {
    g.onScene3D()
  }
}

export const post = (_alpha: f64): void => {
  const g: GameState | null = ROOT[0]
  if (g !== null) {
    g.w3d.renderPost()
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
  app.setup = setup
  app.scene = scene
  app.post = post
  app.title = "Ping of Doom"
  app.width = 1280
  app.height = 720
  return runApp(app)
}

export const main = (): number => start()
