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
import { ACTION_MOVE, ACTION_PRESS, ACTION_RELEASE, EVENT_KEY, EVENT_MOUSE, KEY_CHAR, KEY_DOWN, KEY_LEFT, KEY_RIGHT, KEY_SPACE, KEY_UP, MOUSE_LEFT, MOUSE_RIGHT } from "nish/term"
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
const C_SPRINT: i32 = 0xb4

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

// 4 Hub Towns across the 10,000x10,000 continent (client-side 3D KayKit architecture & NPCs: zero server bandwidth!)
const TOWN_COUNT: i32 = 4
const townX = (t: i32): f64 => (t === 0 ? 5000.0 : t === 1 ? 7400.0 : t === 2 ? 2600.0 : 5000.0)
const townY = (t: i32): f64 => (t === 0 ? 7400.0 : t === 1 ? 2800.0 : t === 2 ? 2800.0 : 5000.0)
const townBiome = (t: i32): i32 => (t === 0 ? 1 : t === 1 ? 0 : t === 2 ? 2 : 1)
const townName = (t: i32): string =>
  t === 0 ? "LOCALHOST KEEP" : t === 1 ? "PORT 8080 CITADEL" : t === 2 ? "DNS SANCTUM" : "GATEWAY CROSSROADS"

// 8 Interactive 3D Town NPCs (rendered via HERO_WGSL + gold nameplates + proximity speech bubbles)
const NPC_COUNT: i32 = 8
const npcX = (i: i32): f64 =>
  i === 0 ? 5000.0 : i === 1 ? 4920.0 : i === 2 ? 5085.0 : i === 3 ? 7400.0 : i === 4 ? 7320.0 : i === 5 ? 2600.0 : i === 6 ? 2680.0 : 5000.0
const npcY = (i: i32): f64 =>
  i === 0 ? 7380.0 : i === 1 ? 7440.0 : i === 2 ? 7430.0 : i === 3 ? 2780.0 : i === 4 ? 2845.0 : i === 5 ? 2780.0 : i === 6 ? 2845.0 : 5020.0
const npcCls = (i: i32): i32 =>
  i === 0 ? 0 : i === 1 ? 3 : i === 2 ? 2 : i === 3 ? 0 : i === 4 ? 3 : i === 5 ? 1 : i === 6 ? 1 : 2
const npcName = (i: i32): string =>
  i === 0
    ? "Mayor 127.0.0.1"
    : i === 1
      ? "Innkeeper Cache"
      : i === 2
        ? "Scout Traceroute"
        : i === 3
          ? "Warden Firewall"
          : i === 4
            ? "Forgemaster Socket"
            : i === 5
              ? "Archmage Resolver"
              : i === 6
                ? "Oracle TTL"
                : "Herald Sync"
const npcLine = (i: i32): string =>
  i === 0
    ? "Welcome to Localhost! Zero latency guaranteed."
    : i === 1
      ? "Rest by the 200 OK Inn! Press F to rush the Boss."
      : i === 2
        ? "Three hops north to the Caldera -- watch for Lagspike!"
        : i === 3
          ? "Hide behind Aegis Monoliths when the Shockwave hits!"
          : i === 4
            ? "Boss kills stack a 5-min Slayer buff up to 5x DMG!"
            : i === 5
              ? "Hold RMB to turn like WoW, Shift to Sprint!"
              : i === 6
                ? "A new World Boss drops every 60s. Follow the Beacon!"
                : "Gateway Crossroads: all 3 realms meet right here!"

const nearAnyTown = (wx: f64, wy: f64, rad: f64): boolean => {
  const r2: f64 = rad * rad
  for (let t: i32 = 0; t < TOWN_COUNT; t++) {
    const dx: f64 = wx - townX(t)
    const dy: f64 = wy - townY(t)
    if (dx * dx + dy * dy < r2) {
      return true
    }
  }
  return false
}

const MAX_PROJ: i32 = 160
const MAX_AOE: i32 = 8
const aoeActive: Int32Array = new Int32Array(MAX_AOE)
const aoeX: Float64Array = new Float64Array(MAX_AOE)
const aoeY: Float64Array = new Float64Array(MAX_AOE)
const aoeR: Float64Array = new Float64Array(MAX_AOE)
const aoeCol: Int32Array = new Int32Array(MAX_AOE)
const aoeAge: Float64Array = new Float64Array(MAX_AOE)
const aoeLife: Float64Array = new Float64Array(MAX_AOE)

// Sounds
const SND_SWING: i32 = 0
const SND_CRIT: i32 = 1
const SND_ROAR: i32 = 2
const SND_HURT: i32 = 3
const SND_WIN: i32 = 4
const SND_JUMP: i32 = 5
const SND_DASH: i32 = 6
const SND_ERR: i32 = 7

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
const entYaw: Float64Array = new Float64Array(MAX_ENT)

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
    return "SOCKET MAGE"
  }
  if (cls === 2) {
    return "PACKET RANGER"
  }
  if (cls === 3) {
    return "PROXY CLERIC"
  }
  return "TCP KNIGHT"
}

const classAttackName = (cls: i32): string => {
  if (cls === 1) {
    return "UDP BOLT"
  }
  if (cls === 2) {
    return "PING SHOT"
  }
  if (cls === 3) {
    return "200 OK SMITE"
  }
  return "SYN SLASH"
}

const classCritName = (cls: i32): string => {
  if (cls === 1) {
    return "ZERO-DAY"
  }
  if (cls === 2) {
    return "0MS HEADSHOT"
  }
  if (cls === 3) {
    return "TLS HANDSHAKE"
  }
  return "SYN-ACK CRIT"
}

const classSkillName = (cls: i32, slot: i32): string => {
  if (slot === 2) {
    if (cls === 1) {
      return "DDOS NOVA"
    }
    if (cls === 2) {
      return "MULTICAST"
    }
    if (cls === 3) {
      return "LOAD BALANCE"
    }
    return "404 CLEAVE"
  }
  if (slot === 3) {
    if (cls === 1) {
      return "WARP TUNNEL"
    }
    if (cls === 2) {
      return "JITTER ROLL"
    }
    if (cls === 3) {
      return "CACHE BLINK"
    }
    return "302 REDIRECT"
  }
  if (slot === 4) {
    if (cls === 1) {
      return "504 TIMEOUT"
    }
    if (cls === 2) {
      return "FLOOD VOLLEY"
    }
    if (cls === 3) {
      return "99.99% WRATH"
    }
    return "500 OVERFLOW"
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
  castSlot: i32 = 0
  castStartMs: f64 = 0.0
  castDurMs: f64 = 0.0
  castName: string = ""
  errText: string = ""
  errUntil: f64 = 0.0
  slotFlash: i32 = 0
  slotFlashUntil: f64 = 0.0
  aoeCursor: i32 = 0
  myFace: f64 = 1.0
  myYaw: f64 = 0.0
  myWalk: f64 = 0.0
  mySpeed: f64 = 0.0
  myStamina: f64 = 100.0
  mySprinting: boolean = false
  sentSprint: boolean = false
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
  camPitch: f64 = 0.27
  camDist: f64 = 94.0
  camManual: boolean = false
  rmbDown: boolean = false
  lmbDown: boolean = false
  lastMouseX: i32 = 0
  lastMouseY: i32 = 0
  lmbDragDist: f64 = 0.0
  propGridX: f64 = -99999.0
  propGridY: f64 = -99999.0
  propGridBossX: f64 = -99999.0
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

  sendSprint(on: boolean): void {
    putU16(txBuf, 0, 2)
    setB(txBuf, 2, C_SPRINT)
    setB(txBuf, 3, on ? 1 : 0)
    socketSend(txBuf, 0, 4)
  }

  showErr(msg: string): void {
    this.errText = msg
    this.errUntil = this.nowTime + 1500.0
    playSound(SND_ERR)
  }

  spawnAoe(x: f64, y: f64, r: f64, col: i32, life: f64): void {
    const i: i32 = this.aoeCursor
    this.aoeCursor = (i + 1) % MAX_AOE
    aoeActive[i] = 1
    aoeX[i] = x
    aoeY[i] = y
    aoeR[i] = r
    aoeCol[i] = col
    aoeAge[i] = 0.0
    aoeLife[i] = life
  }

  bossDist(): f64 {
    if (this.bossId === toU32(0) || !this.bossAlive) {
      return 99999.0
    }
    const dx: f64 = this.bossX - this.myVX
    const dy: f64 = this.bossY - this.myVY
    return Math.sqrt(dx * dx + dy * dy)
  }

  sendUse(): void {
    if (!this.joined) {
      return
    }
    if (this.myHp <= 0) {
      this.showErr("CANNOT ATTACK WHILE DEAD")
      return
    }
    if (this.nowTime - this.lastUseMs < 1000.0) {
      this.showErr("ABILITY NOT READY")
      return
    }
    if (this.castSlot !== 0) {
      this.showErr("ALREADY CASTING")
      return
    }
    const hasBoss: boolean = this.bossId !== toU32(0) && this.bossAlive
    const dist: f64 = hasBoss ? this.bossDist() : 0.0
    if (hasBoss && dist > REACH + 10.0) {
      this.showErr(`OUT OF RANGE (${toI32(dist)}/${toI32(REACH)}M)`)
      return
    }
    this.lastUseMs = this.nowTime
    this.slotFlash = 1
    this.slotFlashUntil = this.nowTime + 220.0
    this.useSeq = this.useSeq + toU32(1)
    putU16(txBuf, 0, 5)
    setB(txBuf, 2, C_USE)
    putU32(txBuf, 3, this.useSeq)
    socketSend(txBuf, 0, 7)
    this.mySwing = 1.0
    this.myCastText = `${classAttackName(this.myCls)}!`
    this.myCastUntil = this.nowTime + 650.0
    if (hasBoss) {
      const bdx: f64 = (this.bossX - this.myVX) * this.camRightX + (this.bossY - this.myVY) * this.camRightY
      if (bdx < -1.0) {
        this.myFace = -1.0
      } else if (bdx > 1.0) {
        this.myFace = 1.0
      }
      this.spawnAttackFx(this.myVX, this.myVY, this.myCls, 1, true)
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
    if (!this.joined || slot < 2 || slot > 4) {
      return
    }
    if (this.myHp <= 0) {
      this.showErr("CANNOT CAST WHILE DEAD")
      return
    }
    const cdMs: f64 = slot === 2 ? 4000.0 : slot === 3 ? 5000.0 : 10000.0
    const lastMs: f64 = slot === 2 ? this.lastSkill2Ms : slot === 3 ? this.lastSkill3Ms : this.lastSkill4Ms
    if (this.nowTime - lastMs < cdMs) {
      const rem: i32 = toI32(Math.ceil((cdMs - (this.nowTime - lastMs)) / 100.0))
      this.showErr(`ON COOLDOWN (${rem / 10}.${rem % 10}S)`)
      return
    }
    // Skill 3 (Hades Dash) is ALWAYS instant and cancels any active cast so you can reactively dodge!
    if (slot === 3) {
      this.castSlot = 0
      this.fireSkillNow(3)
      return
    }
    if (this.castSlot !== 0) {
      this.showErr("ALREADY CASTING")
      return
    }
    // Range check before starting cast (max range = 345u for skills 2 & 4)
    const maxR: f64 = REACH * 1.15
    if (this.bossId !== toU32(0) && this.bossAlive) {
      const dist: f64 = this.bossDist()
      if (dist > maxR) {
        this.showErr(`OUT OF RANGE (${toI32(dist)}/${toI32(maxR)}M)`)
        return
      }
    }
    // Start WoW-style cast bar: Skill 2 = 0.45s AoE, Skill 4 = 1.10s Ultimate!
    this.castSlot = slot
    this.castStartMs = this.nowTime
    this.castDurMs = slot === 2 ? 450.0 : 1100.0
    this.castName = classSkillName(this.myCls, slot)
    this.spawnPart(this.myVX, this.myVY, 0.0, 0.0, 0.0, 0.0, this.castDurMs / 1000.0, slot === 4 ? 72.0 : 48.0, slot === 4 ? 0xffcf5a : classColor(this.myCls), 2)
  }

  fireSkillNow(slot: i32): void {
    if (slot === 2) {
      this.lastSkill2Ms = this.nowTime
    } else if (slot === 3) {
      this.lastSkill3Ms = this.nowTime
    } else {
      this.lastSkill4Ms = this.nowTime
    }
    this.slotFlash = slot
    this.slotFlashUntil = this.nowTime + 240.0
    putU16(txBuf, 0, 2)
    setB(txBuf, 2, C_SKILL)
    setB(txBuf, 3, slot)
    socketSend(txBuf, 0, 4)
    this.mySwing = 1.0
    this.myCastText = `${classSkillName(this.myCls, slot)}!`
    this.myCastUntil = this.nowTime + 900.0
    const col: i32 = classColor(this.myCls)
    if (slot === 3) {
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
      this.spawnPart(this.myVX, this.myVY, 0.0, 0.0, 0.0, 0.0, 0.32, 46.0, 0x38e8ff, 2)
      this.spawnBurst(this.myVX, this.myVY, 10.0, 12, 95.0, 0x38e8ff, 0, 3.8)
      playSound(SND_DASH)
    } else {
      const actLvl: i32 = slot === 4 ? 3 : 2
      const hasLiveBoss: boolean = this.bossId !== toU32(0) && this.bossAlive && this.bossDist() <= REACH * 1.18
      const aoeTargetX: f64 = hasLiveBoss ? this.bossX : this.myVX
      const aoeTargetY: f64 = hasLiveBoss ? this.bossY : this.myVY
      const aoeRad: f64 = slot === 4 ? 165.0 : 115.0
      const aoeColUse: i32 = slot === 4 ? 0xffcf5a : col
      // Visible persistent AoE ground zone + shockwave + multi-projectile burst!
      this.spawnAoe(aoeTargetX, aoeTargetY, aoeRad, aoeColUse, slot === 4 ? 1.4 : 0.95)
      this.spawnPart(aoeTargetX, aoeTargetY, 0.0, 0.0, 0.0, 0.0, slot === 4 ? 0.65 : 0.42, aoeRad, aoeColUse, 2)
      this.spawnBurst(aoeTargetX, aoeTargetY, 16.0, slot === 4 ? 26 : 14, slot === 4 ? 150.0 : 95.0, aoeColUse, 0, slot === 4 ? 5.0 : 3.6)
      if (hasLiveBoss) {
        this.spawnAttackFx(this.myVX, this.myVY, this.myCls, actLvl, true)
        if (slot === 4) {
          this.spawnAttackFx(this.myVX, this.myVY, this.myCls, actLvl, true)
        }
      }
      if (slot === 4 && this.shake < 0.55) {
        this.shake = 0.55
      } else if (slot === 2 && this.shake < 0.25) {
        this.shake = 0.25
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
      entYaw[i] = entYaw[last]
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
          entYaw[idx] = 0.0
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
      this.rmbDown = false
      this.lmbDown = false
      return
    }
    if (!input.focused) {
      this.rmbDown = false
      this.lmbDown = false
    }
    // WoW-style Scroll Wheel Zoom (52u close hero cam .. 240u wide raid cam)
    if (input.wheelY !== 0.0) {
      this.camDist = fmax(52.0, fmin(240.0, this.camDist + input.wheelY * 0.16))
    }
    // Q / E keyboard camera turning (for trackpads or one-hand play)
    const dtTurn: f64 = STEP_MS / 1000.0
    if (input.isDown(KEY_CHAR, 113)) {
      this.camYaw = this.camYaw - 2.35 * dtTurn
      this.camManual = true
    }
    if (input.isDown(KEY_CHAR, 101)) {
      this.camYaw = this.camYaw + 2.35 * dtTurn
      this.camManual = true
    }
    // WoW Pointer Lock raw mouse turning (cursor hidden while turning, ZERO screen-edge limit!)
    const plRmb: boolean = CLIENT_UI[13] !== 0
    const plLmb: boolean = CLIENT_UI[14] !== 0
    this.rmbDown = plRmb
    this.lmbDown = plLmb
    const rawDX: i32 = CLIENT_UI[11]
    const rawDY: i32 = CLIENT_UI[12]
    if (rawDX !== 0 || rawDY !== 0) {
      CLIENT_UI[11] = 0
      CLIENT_UI[12] = 0
      this.camYaw = this.camYaw + toF64(rawDX) * 0.0052
      this.camPitch = fmax(0.08, fmin(0.88, this.camPitch + toF64(rawDY) * 0.0040))
      this.camManual = true
      if (plLmb) {
        this.lmbDragDist = this.lmbDragDist + Math.abs(toF64(rawDX)) + Math.abs(toF64(rawDY))
      }
    }
    // GfxActionMap samples whether a key is held once a step, so a press and
    // release inside one step never reads as pressed: the step's key & mouse events
    // catch those taps + quick left-click basic attack!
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
      } else if (ev.type === EVENT_MOUSE) {
        if (ev.action === ACTION_PRESS && ev.button === MOUSE_LEFT) {
          this.lmbDragDist = 0.0
        } else if (ev.action === ACTION_RELEASE && ev.button === MOUSE_LEFT) {
          if (this.lmbDragDist < 8.0) {
            keyAttack = true
          }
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
      if (this.autoRun) {
        this.camManual = false
      }
    }
    let sx: f64 = this.map.x(this.aMove)
    let sy: f64 = this.map.y(this.aMove)
    // Classic WoW: holding BOTH left + right mouse buttons runs forward!
    if (this.lmbDown && this.rmbDown && sx === 0.0 && sy === 0.0) {
      sy = -1.0
    }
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

    if (dx !== 0.0 || dy !== 0.0) {
      // Solid collision against 3D trees, boulders & 4 Runic Cover Monoliths (smooth tangent slide!)
      const hasA: boolean = this.bossAlive || this.hasRumble || this.bossId !== toU32(0)
      const ax: f64 = this.bossAlive ? this.bossX : this.hasRumble ? this.rumbleX : this.bossX
      const ay: f64 = this.bossAlive ? this.bossY : this.hasRumble ? this.rumbleY : this.bossY
      const lookAhead: f64 = this.mySprinting ? 18.0 : 12.0
      const nx: f64 = this.myVX + dx * lookAhead
      const ny: f64 = this.myVY + dy * lookAhead
      const cell3: f64 = 200.0
      const gx0: i32 = toI32(Math.floor(this.myVX / cell3))
      const gy0: i32 = toI32(Math.floor(this.myVY / cell3))
      for (let gx: i32 = gx0 - 1; gx <= gx0 + 1; gx++) {
        for (let gy: i32 = gy0 - 1; gy <= gy0 + 1; gy++) {
          const h: f64 = tileHash(gx, gy)
          if (h < 0.62) {
            continue
          }
          const jx: f64 = (tileHash(gx * 13 + 7, gy * 17 + 3) - 0.5) * 115.0
          const jy: f64 = (tileHash(gy * 19 + 5, gx * 11 + 9) - 0.5) * 115.0
          const ox: f64 = (toF64(gx) + 0.5) * cell3 + jx
          const oy: f64 = (toF64(gy) + 0.5) * cell3 + jy
          if (hasA && (ox - ax) * (ox - ax) + (oy - ay) * (oy - ay) < 385.0 * 385.0) {
            continue
          }
          const kind: i32 = h > 0.85 ? 1 : 0
          const sc3: f64 = kind === 0 ? 0.85 + (h - 0.62) * 1.85 : 0.85 + (h - 0.85) * 2.2
          const baseColR: f64 = kind === 0 ? 15.0 : 25.0
          const colR: f64 = baseColR * sc3 + 6.0
          const vx: f64 = nx - ox
          const vy: f64 = ny - oy
          const d2: f64 = vx * vx + vy * vy
          if (d2 < colR * colR && d2 > 0.01) {
            const dl: f64 = Math.sqrt(d2)
            const ux: f64 = vx / dl
            const uy: f64 = vy / dl
            const into: f64 = dx * ux + dy * uy
            if (into < 0.0) {
              dx = dx - ux * into
              dy = dy - uy * into
            }
          }
        }
      }
      if (hasA) {
        for (let k: i32 = 0; k < 4; k++) {
          const ang: f64 = 0.78539816 + toF64(k) * 1.57079633
          const px: f64 = ax + Math.cos(ang) * 215.0
          const py: f64 = ay + Math.sin(ang) * 215.0
          const colR: f64 = 34.0
          const vx: f64 = nx - px
          const vy: f64 = ny - py
          const d2: f64 = vx * vx + vy * vy
          if (d2 < colR * colR && d2 > 0.01) {
            const dl: f64 = Math.sqrt(d2)
            const ux: f64 = vx / dl
            const uy: f64 = vy / dl
            const into: f64 = dx * ux + dy * uy
            if (into < 0.0) {
              dx = dx - ux * into
              dy = dy - uy * into
            }
          }
        }
      }
      const sl: f64 = Math.sqrt(dx * dx + dy * dy)
      if (sl > 0.08) {
        dx = Math.round(dx / sl * 1000.0) / 1000.0
        dy = Math.round(dy / sl * 1000.0) / 1000.0
      } else {
        dx = 0.0
        dy = 0.0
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
    // Soft feathered directional shadow cast across the 3D ground (no harsh opaque black disk!)
    this.dr.ellipseRot(mx, my, slen * 0.55 + rad * 0.45, rad * 0.40, ang, 0x05030a, alpha * 0.24)
    this.dr.ellipse(sx0, sy0, rad * 1.15, rad * 0.40, 0x05030a, alpha * 0.20)
    this.dr.ellipse(sx0, sy0, rad * 0.72, rad * 0.24, 0x030206, alpha * 0.34)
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
    // Track zone changes for WoW-style "ENTERING: ..." banner.
    // All world geometry (sky, mountains, textured 3D terrain, colossal 3D trees/spires,
    // 4 LoS Cover Monoliths, Sky Beacon, and 3D Heroes) is rendered in world3d.ts!
    const myB: i32 = biomeAt(this.myVX, this.myVY)
    if (this.joined && myB !== this.curBiome) {
      if (this.curBiome >= 0) {
        this.zoneBannerUntil = this.nowTime + 3200.0
      }
      this.curBiome = myB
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

    // Subtle Max-Range indicator lives on the HUD (RNG X/300M + red skill tint) — zero distracting floor rings!

    // Persistent Player AoE Ground Zones (Skill 2 AoE Burst & Skill 4 Class Ultimate)
    for (let i: i32 = 0; i < MAX_AOE; i++) {
      if (aoeActive[i] === 0) {
        continue
      }
      const p: f64 = fmin(1.0, aoeAge[i] / aoeLife[i])
      const fade: f64 = p < 0.7 ? 1.0 : fmax(0.0, (1.0 - p) / 0.3)
      const pulse: f64 = 0.75 + 0.25 * Math.sin(aoeAge[i] * 18.0)
      const r: f64 = aoeR[i] * (0.82 + 0.18 * fmin(1.0, p * 4.0))
      const col: i32 = aoeCol[i]
      this.drawIsoFill(aoeX[i], aoeY[i], r, col, toI32(58.0 * fade * pulse))
      this.drawIsoRingA(aoeX[i], aoeY[i], r, col, 3.0, 0.92 * fade)
      this.drawIsoRingA(aoeX[i], aoeY[i], r * 0.62, 0xffffff, 1.6, 0.55 * fade * pulse)
    }

    // Hero Cast-Time Ground Charging Circle while casting Skill 2 or Ultimate 4
    if (this.joined && this.castSlot !== 0 && this.castDurMs > 0.0) {
      const cp: f64 = fmax(0.0, fmin(1.0, (this.nowTime - this.castStartMs) / this.castDurMs))
      const cCol: i32 = this.castSlot === 4 ? 0xffcf5a : classColor(this.myCls)
      const baseR: f64 = this.castSlot === 4 ? 54.0 : 38.0
      const cRad: f64 = baseR * (1.25 - 0.55 * cp)
      this.drawIsoFill(this.myVX, this.myVY, cRad, cCol, toI32(40.0 + 45.0 * cp))
      this.drawIsoRingA(this.myVX, this.myVY, cRad, cCol, 2.8, 0.85)
      this.drawIsoRingA(this.myVX, this.myVY, cRad * (1.0 - cp * 0.5), 0xffffff, 1.5, 0.65)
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

    // Walk cycle bounce for overhead nameplate/VFX alignment
    const runAmt: f64 = jumping ? 0.0 : fmin(1.0, speed / 75.0)
    const bounce: f64 = Math.abs(Math.sin(walk)) * 2.4 * runAmt * s * 0.55
    const idleBob: f64 = (1.0 - runAmt) * Math.sin(this.nowTime / 340.0 + wx * 0.05) * 0.6 * s
    const by: f64 = sy - bounce - idleBob - jumpZ

    // Clean grounded 3D directional shadow only (ZERO ground rings or idle glow bubbles!)
    const shScale: f64 = fmax(0.42, 1.0 - fmin(0.25, bounce * 0.02) - jumpArc * 0.45)
    this.drawCastShadow(wx, wy, 7.5 * s * shScale, 18.0 * shScale, 0.72)

    // Full 3D Sculpted Heroes are always rendered in world3d.ts (zero 2D fallback!).
    let atkLungeX: f64 = 0.0
    let atkLungeY: f64 = 0.0
    if (sw > 0.32 && sw <= 0.78) {
      const k: f64 = Math.sin(((sw - 0.32) / 0.46) * 3.14159)
      atkLungeX = 8.5 * k * s * face
      atkLungeY = -4.5 * k * s
    }

    // Dynamic class attack & aura VFX over the animated hero sprite
    if (cls === 1) {
      if (sw > 0.05) {
        this.dr.vortex(sx + face * 12.0 * s, by - 22.0 * s, (11.0 + swSin * 6.0) * s, this.nowTime / 150.0, 0xc864ff, 0.85 * sw)
      }
    } else if (cls === 2) {
      if (sw > 0.05) {
        const bx: f64 = sx + face * 10.0 * s + atkLungeX * 0.5
        const byBow: f64 = by - 18.0 * s
        this.dr.lineA(bx, byBow, bx + face * 15.0 * s, byBow - 2.0 * s, 0x4dff88, 2.2 * s, 0.9 * sw)
      }
    } else if (cls === 3) {
      if (sw > 0.05) {
        this.dr.ring(sx, sy, (11.0 + (1.0 - sw) * 14.0) * s, (4.5 + (1.0 - sw) * 5.5) * s, 0xffe070, 0.75 * sw)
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
      this.dr.textCenter(sx, by - 34.0 * s, 1, this.myName, 0xffffff)
      if (this.nowTime < this.myCastUntil && this.myCastText.length > 0) {
        const ca: f64 = fmin(1.0, (this.myCastUntil - this.nowTime) / 220.0)
        this.dr.textCenterA(sx, by - 44.0 * s - (1.0 - ca) * 8.0, 1.0, this.myCastText, fxCol, ca)
      }
    }
  }

  drawBoss(): void {
    if (this.bossId === toU32(0)) {
      return
    }
    const dead: boolean = !this.bossAlive
    if (dead && this.bossOver === 1) {
      return
    }
    // Never draw 2D boss ground shadows or overlays through hills/ridges!
    const bGroundY: f64 = terrainHeight(this.bossX, this.bossY, this.bossX, this.bossY, true)
    if (this.w3d.isOccludedByTerrain(this.bossX, bGroundY + 42.0, this.bossY, this.bossX, this.bossY, true)) {
      return
    }
    // Once the depth-tested 3D KayKit Skeleton Raid Boss mesh is ready, skip the legacy 2D billboard sprite!
    if (this.w3d.bossMeshReady) {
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
    // Current biome or town name tucked neatly below the minimap
    const curB: i32 = biomeAt(this.myVX, this.myVY)
    let inTown: i32 = -1
    for (let t: i32 = 0; t < TOWN_COUNT; t++) {
      const tdx: f64 = this.myVX - townX(t)
      const tdy: f64 = this.myVY - townY(t)
      if (tdx * tdx + tdy * tdy < 320.0 * 320.0) {
        inTown = t
        break
      }
    }
    this.dr.textCenterI(
      mx + ms / 2,
      my + ms + 8,
      1,
      inTown >= 0 ? townName(inTown) : biomeName(curB),
      inTown >= 0 ? 0xffdf7a : biomeAccent(curB)
    )

    // WoW-style Zone Entry Toast when crossing into a new realm
    if (this.nowTime < this.zoneBannerUntil && this.nowTime >= this.bannerUntil) {
      const rem: f64 = (this.zoneBannerUntil - this.nowTime) / 3200.0
      const za: f64 = rem > 0.82 ? (1.0 - rem) / 0.18 : rem < 0.25 ? rem / 0.25 : 1.0
      this.dr.textCenterA(toF64(this.vw) * 0.5, 92.0, 2.0, biomeName(curB), biomeAccent(curB), za)
    }
    const sc: f64 = toF64(ms) / 10000.0
    // Minimap gold markers for all 4 continent towns
    for (let t: i32 = 0; t < TOWN_COUNT; t++) {
      const txM: i32 = mx + rasterPixel(townX(t) * sc)
      const tyM: i32 = my + rasterPixel(townY(t) * sc)
      this.dr.rectI(txM - 2, tyM - 2, txM + 2, tyM + 2, 0xffdf7a, RASTER_SOLID)
    }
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

    // 3. Bottom-Center Forged 4-Skill Action Bar + Cast Bar + Error Toast + Range + HP + Slayer Buff
    const hasLiveBossHud: boolean = this.bossId !== toU32(0) && this.bossAlive
    const hudBossDist: f64 = hasLiveBossHud ? this.bossDist() : 0.0

    // WoW-style Red Error Toast (out of range, cooldown, interrupted, dead)
    if (this.nowTime < this.errUntil && this.errText.length > 0) {
      const ea: f64 = fmin(1.0, (this.errUntil - this.nowTime) / 350.0)
      this.dr.textCenterA(toF64(this.vw) * 0.5 + 1.0, toF64(this.vh - 125), 1.35, this.errText, 0x09070d, ea * 0.9)
      this.dr.textCenterA(toF64(this.vw) * 0.5, toF64(this.vh - 126), 1.35, this.errText, 0xff4d5e, ea)
    }

    // WoW-style Cast Bar (above action bar when casting Skill 2 or Ultimate 4)
    if (this.castSlot !== 0 && this.castDurMs > 0.0) {
      const cp: f64 = fmax(0.0, fmin(1.0, (this.nowTime - this.castStartMs) / this.castDurMs))
      const cbW: i32 = 240
      const cbX: i32 = this.vw / 2 - cbW / 2
      const cbY: i32 = this.vh - 104
      const cCol: i32 = this.castSlot === 4 ? 0xffcf5a : classColor(this.myCls)
      const remT: i32 = toI32(Math.ceil(fmax(0.0, this.castDurMs - (this.nowTime - this.castStartMs)) / 100.0))
      this.dr.rectI(cbX - 3, cbY - 3, cbX + cbW + 3, cbY + 19, 0x09070d, 240)
      this.dr.rectI(cbX - 1, cbY - 1, cbX + cbW + 1, cbY + 17, cCol, 210)
      this.dr.rectI(cbX, cbY, cbX + cbW, cbY + 16, 0x161022, 245)
      const fillC: i32 = toI32(toF64(cbW) * cp)
      this.dr.rectI(cbX, cbY, cbX + fillC, cbY + 16, cCol, 225)
      if (fillC > 2) {
        this.dr.rectI(cbX + fillC - 2, cbY, cbX + fillC + 1, cbY + 16, 0xffffff, 240)
      }
      this.dr.textI(cbX + 6, cbY + 4, 1, this.castName, 0xffffff)
      const remStr: string = `${remT / 10}.${remT % 10}S`
      this.dr.textI(cbX + cbW - 6 - this.dr.textWidth(remStr, 1), cbY + 4, 1, remStr, 0xffffff)
    } else if (this.buffStacks > 0 && this.buffUntil > this.tick) {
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

    // 4 Forged Class Skill Slots [1] [2] [3] [4] with cast glow, flash confirm, out-of-range tint & CD timer!
    const clsCol: i32 = classColor(this.myCls)
    for (let sl: i32 = 1; sl <= 4; sl++) {
      const cdMax: f64 = sl === 1 ? 1000.0 : sl === 2 ? 4000.0 : sl === 3 ? 5000.0 : 10000.0
      const lastT: f64 = sl === 1 ? this.lastUseMs : sl === 2 ? this.lastSkill2Ms : sl === 3 ? this.lastSkill3Ms : this.lastSkill4Ms
      const remMs: f64 = fmax(0.0, cdMax - (this.nowTime - lastT))
      const frac: f64 = fmin(1.0, (this.nowTime - lastT) / cdMax)
      const sxSlot: i32 = abX + 6 + (sl - 1) * 38
      const sySlot: i32 = abY + 7
      const slotMaxR: f64 = sl === 1 ? REACH + 10.0 : sl === 3 ? 99999.0 : REACH * 1.15
      const outOfRange: boolean = hasLiveBossHud && sl !== 3 && hudBossDist > slotMaxR
      const flashing: boolean = this.slotFlash === sl && this.nowTime < this.slotFlashUntil
      const castingThis: boolean = this.castSlot === sl
      const borderCol: i32 = flashing ? 0xffffff : castingThis ? 0xffcf5a : outOfRange ? 0xc92a38 : frac >= 1.0 ? (sl === 4 ? 0xffcf5a : sl === 3 ? 0x38e8ff : clsCol) : 0x3b3545
      this.dr.rectI(sxSlot - 2, sySlot - 2, sxSlot + 32, sySlot + 34, borderCol, RASTER_SOLID)
      this.dr.rectI(sxSlot, sySlot, sxSlot + 30, sySlot + 32, flashing ? 0x3a2e4d : 0x120e1a, RASTER_SOLID)
      const icIdx: i32 = (this.myCls + sl - 1) & 3
      const icTint: i32 = outOfRange ? 0xff6666 : sl === 4 ? 0xffe080 : sl === 3 ? 0x90f4ff : 0xffffff
      this.dr.sprite(SPR_ICON_X + icIdx * 32, SPR_ICON_Y, 32, 32, toF64(sxSlot + 1), toF64(sySlot + 1), 28.0, 28.0, 0.0, 0.0, 0.0, icTint, frac >= 1.0 ? (outOfRange ? 0.55 : 1.0) : 0.35)
      if (frac < 1.0) {
        const covH: i32 = toI32(32.0 * (1.0 - frac))
        this.dr.rectI(sxSlot, sySlot, sxSlot + 30, sySlot + covH, 0x05030a, 185)
        const cdSec: i32 = toI32(Math.ceil(remMs / 1000.0))
        this.dr.textCenterI(sxSlot + 15, sySlot + 12, 1, `${cdSec}`, 0xffcf5a)
      }
      this.dr.textI(sxSlot + 2, sySlot + 2, 1, `${sl}`, outOfRange ? 0xff4d5e : 0xffffff)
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
    const halfJ: i32 = (jmpW - 4) / 2
    this.dr.rectI(jmpX - 1, hpY - 1, jmpX + halfJ + 1, hpY + 13, 0x08060c, RASTER_SOLID)
    this.dr.rectI(jmpX, hpY, jmpX + halfJ, hpY + 12, 0x162230, RASTER_SOLID)
    this.dr.rectI(jmpX, hpY, jmpX + toI32(toF64(halfJ) * jmpFrac), hpY + 12, jmpFrac >= 1.0 ? 0x29b6d8 : 0x2c4b5c, RASTER_SOLID)
    this.dr.textCenterI(jmpX + halfJ / 2, hpY + 2, 1, "JUMP", 0xffffff)

    const sprX: i32 = jmpX + halfJ + 4
    const sprW: i32 = abX + abW - sprX - 6
    const stFrac: f64 = fmax(0.0, fmin(1.0, this.myStamina / 100.0))
    this.dr.rectI(sprX - 1, hpY - 1, sprX + sprW + 1, hpY + 13, 0x08060c, RASTER_SOLID)
    this.dr.rectI(sprX, hpY, sprX + sprW, hpY + 12, 0x241d12, RASTER_SOLID)
    this.dr.rectI(sprX, hpY, sprX + toI32(toF64(sprW) * stFrac), hpY + 12, this.mySprinting ? 0x4dff88 : 0xe8a832, RASTER_SOLID)
    this.dr.textCenterI(sprX + sprW / 2, hpY + 2, 1, "SHIFT", 0xffffff)

    // Bottom row of action bar: Live Range Readout + DMG + Kills + Rush
    if (hasLiveBossHud) {
      const inRng: boolean = hudBossDist <= REACH + 10.0
      const rngStr: string = inRng ? `RNG ${toI32(hudBossDist)}/${toI32(REACH)}M` : `FAR ${toI32(hudBossDist)}/${toI32(REACH)}M`
      this.dr.textI(hpX, abY + 26, 1, rngStr, inRng ? 0x4dff88 : 0xff4d5e)
      this.dr.textI(hpX + 94, abY + 26, 1, `DMG ${this.myFightDmg}  K ${this.myKills}`, 0xffcf5a)
    } else {
      this.dr.textI(hpX, abY + 26, 1, `GLORY ${this.myGlory}  DMG ${this.myFightDmg}  KILLS ${this.myKills}`, 0xffcf5a)
    }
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
    // Hades 2-style silky movement + Shift Sprint (1.65x speed with stamina bar!)
    if (this.joined) {
      const moving: boolean = this.curDx !== 0.0 || this.curDy !== 0.0
      const wantSprint: boolean = CLIENT_UI[10] !== 0 && moving && this.myHp > 0 && this.castSlot === 0
      if (wantSprint && (this.mySprinting ? this.myStamina > 0.0 : this.myStamina >= 8.0)) {
        this.mySprinting = true
        this.myStamina = fmax(0.0, this.myStamina - 22.0 * dt)
        if (this.myStamina <= 0.0) {
          this.mySprinting = false
        }
      } else {
        this.mySprinting = false
        this.myStamina = fmin(100.0, this.myStamina + 16.0 * dt)
      }
      if (this.mySprinting !== this.sentSprint) {
        this.sentSprint = this.mySprinting
        this.sendSprint(this.mySprinting)
      }
      const moveSpd: f64 = this.mySprinting ? 165.0 : 100.0
      const targetVX: f64 = this.curDx * moveSpd
      const targetVY: f64 = this.curDy * moveSpd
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
        this.myDustCd = this.mySprinting ? 0.065 : 0.13
        const dCol: i32 = this.mySprinting ? 0xffcf5a : 0x5d5478
        this.spawnPart(this.myVX + this.nextRand() * 6.0, this.myVY + this.nextRand() * 6.0, 2.0, -myDx * 0.15 + this.nextRand() * 14.0, -myDy * 0.15 + this.nextRand() * 14.0, 14.0, 0.34, this.mySprinting ? 3.8 : 3.0, dCol, this.mySprinting ? 0 : 1)
      }
    }
    // Smooth 3D hero facing yaw: face boss on attack/cast, movement dir when running, or camera forward on RMB steer!
    let wantHeroYaw: f64 = this.myYaw
    if ((this.mySwing > 0.05 || this.castSlot !== 0) && this.bossId !== toU32(0) && this.bossAlive) {
      wantHeroYaw = Math.atan2(this.bossY - this.myVY, this.bossX - this.myVX)
    } else if (mySp > 12.0) {
      wantHeroYaw = Math.atan2(myDy, myDx)
    } else if (this.rmbDown) {
      wantHeroYaw = this.camYaw
    }
    let hdy: f64 = wantHeroYaw - this.myYaw
    while (hdy > 3.14159265) {
      hdy = hdy - 6.2831853
    }
    while (hdy < -3.14159265) {
      hdy = hdy + 6.2831853
    }
    this.myYaw = this.myYaw + hdy * fmin(1.0, dt * 14.0)
    if (this.mySwing > 0.0) {
      this.mySwing = fmax(0.0, this.mySwing - dt * 3.4)
    }

    // Tick active WoW-style cast bar (interrupt on movement or death; fire when complete!)
    if (this.castSlot !== 0) {
      if (this.myHp <= 0) {
        this.castSlot = 0
      } else if (this.curDx !== 0.0 || this.curDy !== 0.0) {
        this.castSlot = 0
        this.showErr("CAST INTERRUPTED")
      } else {
        if (this.nextRand() > 0.15) {
          const ca: f64 = this.nextRand() * 6.2831853 + 3.1415926
          const cr: f64 = 18.0 + (this.nextRand() + 0.5) * 16.0
          this.spawnPart(this.myVX + Math.cos(ca) * cr, this.myVY + Math.sin(ca) * cr, 6.0, -Math.cos(ca) * 28.0, -Math.sin(ca) * 28.0, 52.0, 0.28, 3.0, this.castSlot === 4 ? 0xffcf5a : classColor(this.myCls), 0)
        }
        if (this.nowTime - this.castStartMs >= this.castDurMs) {
          const fired: i32 = this.castSlot
          this.castSlot = 0
          this.fireSkillNow(fired)
        }
      }
    }

    // Tick persistent player AoE ground zones
    for (let i: i32 = 0; i < MAX_AOE; i++) {
      if (aoeActive[i] !== 0) {
        aoeAge[i] = aoeAge[i] + dt
        if (aoeAge[i] >= aoeLife[i]) {
          aoeActive[i] = 0
        }
      }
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
        const ty: f64 = Math.atan2(edy, edx)
        let dty: f64 = ty - entYaw[i]
        while (dty > 3.14159265) {
          dty = dty - 6.2831853
        }
        while (dty < -3.14159265) {
          dty = dty + 6.2831853
        }
        entYaw[i] = entYaw[i] + dty * fmin(1.0, dt * 10.0)
      } else if (entSwing[i] > 0.05 && this.bossId !== toU32(0) && this.bossAlive) {
        entYaw[i] = Math.atan2(this.bossY - entVY[i], this.bossX - entVX[i])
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
    // Auto-aim toward boss only before manual mouse turn or while [F: RUSH] is active!
    if (this.autoRun || !this.camManual) {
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
    }
    this.camFwdX = Math.cos(this.camYaw)
    this.camFwdY = Math.sin(this.camYaw)
    this.camRightX = -this.camFwdY
    this.camRightY = this.camFwdX
    this.camPosX = this.myVX - this.camFwdX * this.camDist
    this.camPosY = this.myVY - this.camFwdY * this.camDist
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
    // Cached 3D Biome Trees & Landmarks: only rebuild when player moves > 35u (ZERO CPU cost when orbiting camera!)
    const pdxC: f64 = this.myVX - this.propGridX
    const pdyC: f64 = this.myVY - this.propGridY
    if (pdxC * pdxC + pdyC * pdyC > 1225.0 || ax !== this.propGridBossX) {
      this.propGridX = this.myVX
      this.propGridY = this.myVY
      this.propGridBossX = ax
      this.w3d.clearProps()
      // 1. Place themed 3D KayKit Medieval Buildings for any nearby Hub Towns!
      for (let t: i32 = 0; t < TOWN_COUNT; t++) {
        const cx: f64 = townX(t)
        const cy: f64 = townY(t)
        const tdx: f64 = cx - this.myVX
        const tdy: f64 = cy - this.myVY
        if (tdx * tdx + tdy * tdy > 1650.0 * 1650.0) {
          continue
        }
        const tb: i32 = townBiome(t)
        if (t < 3) {
          // Major Biome Hub: Grand Keep, Cozy Tavern, 2 Watchtowers & 2 Cottages around the village square
          const kx: f64 = cx
          const ky: f64 = cy - 125.0
          this.w3d.pushProp(kx, terrainHeight(kx, ky, ax, ay, hasA) - 2.0, ky, 1.0, 0.0, 4, tb, 0.0)
          const tx1: f64 = cx - 135.0
          const ty1: f64 = cy + 20.0
          this.w3d.pushProp(tx1, terrainHeight(tx1, ty1, ax, ay, hasA) - 2.0, ty1, 1.0, 1.15, 5, tb, 0.0)
          const tw1x: f64 = cx - 160.0
          const tw1y: f64 = cy - 115.0
          this.w3d.pushProp(tw1x, terrainHeight(tw1x, tw1y, ax, ay, hasA) - 2.0, tw1y, 1.0, 0.4, 7, tb, 0.0)
          const tw2x: f64 = cx + 160.0
          const tw2y: f64 = cy - 115.0
          this.w3d.pushProp(tw2x, terrainHeight(tw2x, tw2y, ax, ay, hasA) - 2.0, tw2y, 1.0, -0.4, 7, tb, 0.0)
          const h1x: f64 = cx + 135.0
          const h1y: f64 = cy + 25.0
          this.w3d.pushProp(h1x, terrainHeight(h1x, h1y, ax, ay, hasA) - 2.0, h1y, 1.0, -1.25, 6, tb, 0.0)
          const h2x: f64 = cx + 65.0
          const h2y: f64 = cy + 135.0
          this.w3d.pushProp(h2x, terrainHeight(h2x, h2y, ax, ay, hasA) - 2.0, h2y, 1.0, 2.75, 6, tb, 0.0)
        } else {
          // Gateway Crossroads (center of continent): Watchtower, Tavern & Cottage waystation
          const twx: f64 = cx
          const twy: f64 = cy - 95.0
          this.w3d.pushProp(twx, terrainHeight(twx, twy, ax, ay, hasA) - 2.0, twy, 1.0, 0.0, 7, tb, 0.0)
          const tvx: f64 = cx - 110.0
          const tvy: f64 = cy + 45.0
          this.w3d.pushProp(tvx, terrainHeight(tvx, tvy, ax, ay, hasA) - 2.0, tvy, 1.0, 0.9, 5, tb, 0.0)
          const hmx: f64 = cx + 105.0
          const hmy: f64 = cy + 45.0
          this.w3d.pushProp(hmx, terrainHeight(hmx, hmy, ax, ay, hasA) - 2.0, hmy, 1.0, -0.9, 6, tb, 0.0)
        }
      }
      const cell3: f64 = 200.0
      const gx0: i32 = toI32(Math.floor(this.myVX / cell3))
      const gy0: i32 = toI32(Math.floor(this.myVY / cell3))
      for (let gx: i32 = gx0 - 5; gx <= gx0 + 5; gx++) {
        for (let gy: i32 = gy0 - 5; gy <= gy0 + 5; gy++) {
          const h: f64 = tileHash(gx, gy)
          if (h < 0.62) {
            continue
          }
          const jx: f64 = (tileHash(gx * 13 + 7, gy * 17 + 3) - 0.5) * 115.0
          const jy: f64 = (tileHash(gy * 19 + 5, gx * 11 + 9) - 0.5) * 115.0
          const wx: f64 = (toF64(gx) + 0.5) * cell3 + jx
          const wy: f64 = (toF64(gy) + 0.5) * cell3 + jy
          if (wx < 40.0 || wx >= 9960.0 || wy < 40.0 || wy >= 9960.0) {
            continue
          }
          if (nearAnyTown(wx, wy, 255.0)) {
            continue
          }
          if (hasA) {
            const adx: f64 = wx - ax
            const ady: f64 = wy - ay
            if (adx * adx + ady * ady < 385.0 * 385.0) {
              continue
            }
          }
          const pdx: f64 = wx - this.myVX
          const pdy: f64 = wy - this.myVY
          if (pdx * pdx + pdy * pdy > 1350.0 * 1350.0) {
            continue
          }
          const py: f64 = terrainHeight(wx, wy, ax, ay, hasA)
          const tb: i32 = biomeAt(wx, wy)
          const kind: i32 = h > 0.85 ? 1 : 0
          const sc3: f64 = kind === 0 ? 0.85 + (h - 0.62) * 1.85 : 0.85 + (h - 0.85) * 2.2
          const yaw3: f64 = tileHash(gx * 29 + 1, gy * 31 + 3) * 6.2831853
          this.w3d.pushProp(wx, py, wy, sc3, yaw3, kind, tb, h)
        }
      }
    }

    // Populate depth-tested 3D articulated WoW heroes (self + nearby players)
    this.w3d.clearHeroes()
    if (this.joined) {
      const myJumpArc: f64 = this.myJumpT > 0.0 ? Math.sin((this.myJumpT / 0.55) * 3.14159) : 0.0
      const myY3: f64 = terrainHeight(this.myVX, this.myVY, ax, ay, hasA) + myJumpArc * 28.0
      const myCastA: f64 = this.castSlot !== 0 && this.castDurMs > 0.0 ? fmax(0.15, fmin(1.0, (this.nowTime - this.castStartMs) / this.castDurMs)) : 0.0
      const myRunA: f64 = this.myJumpT > 0.0 ? -fmax(0.2, myJumpArc) : fmin(1.0, this.mySpeed / 80.0)
      this.w3d.pushHero(
        this.myVX,
        myY3,
        this.myVY,
        this.myYaw,
        this.myCls,
        this.myWalk,
        this.mySwing,
        myCastA,
        myRunA,
        this.mySprinting ? 1.0 : 0.0,
        this.myHp <= 0,
        true
      )
    }
    for (let i: i32 = 0; i < this.entN; i++) {
      const ex: f64 = entVX[i]
      const ez: f64 = entVY[i]
      const ddx: f64 = ex - this.myVX
      const ddz: f64 = ez - this.myVY
      if (ddx * ddx + ddz * ddz > 1400.0 * 1400.0) {
        continue
      }
      const fl: i32 = entFlags[i]
      const act: i32 = fl >> 5
      const jZ: f64 = act === 4 ? 22.0 : 0.0
      const ey3: f64 = terrainHeight(ex, ez, ax, ay, hasA) + jZ
      const eRunA: f64 = act === 4 ? -0.85 : fmin(1.0, entSpeed[i] / 80.0)
      const eSw: f64 = act === 4 ? 0.0 : entSwing[i] > 0.05 ? entSwing[i] : act > 0 ? 0.55 : 0.0
      this.w3d.pushHero(
        ex,
        ey3,
        ez,
        entYaw[i],
        fl & 3,
        entWalk[i],
        eSw,
        0.0,
        eRunA,
        entSpeed[i] > 125.0 ? 1.0 : 0.0,
        (fl & 4) !== 0,
        false
      )
    }
    // Populate 3D Friendly Town NPCs (real KayKit 3D models turning to greet nearby players!)
    for (let ni: i32 = 0; ni < NPC_COUNT; ni++) {
      const nx: f64 = npcX(ni)
      const nz: f64 = npcY(ni)
      const ndx: f64 = nx - this.myVX
      const ndz: f64 = nz - this.myVY
      if (ndx * ndx + ndz * ndz > 1400.0 * 1400.0) {
        continue
      }
      const ny: f64 = terrainHeight(nx, nz, ax, ay, hasA)
      const nyaw: f64 = ndx * ndx + ndz * ndz < 260.0 * 260.0 ? Math.atan2(this.myVY - nz, this.myVX - nx) : 1.57
      this.w3d.pushHero(nx, ny, nz, nyaw, npcCls(ni), 0.0, 0.0, 0.0, 0.0, 0.0, false, true)
    }

    // Populate depth-tested 3D KayKit Skeleton Raid Boss (Pass 1, hardware depth-tested against hills/trees/monoliths!)
    const showBoss3d: boolean = this.bossId !== toU32(0) && (this.bossAlive || this.bossOver !== 1)
    if (showBoss3d) {
      const bGround: f64 = terrainHeight(this.bossX, this.bossY, ax, ay, hasA)
      const bDropY: f64 = this.bossDrop > 0.0 ? this.bossDrop * this.bossDrop * 260.0 : 0.0
      const bYaw: f64 = Math.atan2(this.myVY - this.bossY, this.myVX - this.bossX)
      const bPhase: i32 = this.bossFlags & 3
      const bRage: f64 = (this.bossFlags & 4) !== 0 && this.bossAlive ? 1.0 : 0.0
      const bSlamCyc: f64 = (this.nowTime % 2600.0) / 2600.0
      const bSlam: f64 = this.bossAlive && bSlamCyc < 0.34 ? bSlamCyc / 0.34 : 0.0
      const bCollapse: f64 = this.bossAlive ? 0.0 : fmin(1.0, this.bossDeathT)
      this.w3d.setBoss(
        true,
        this.bossX,
        bGround + bDropY,
        this.bossY,
        bYaw,
        this.bossKind & 3,
        toF64(bPhase),
        bRage,
        bSlam,
        this.bossHitFlash,
        bCollapse
      )
    } else {
      this.w3d.setBoss(false, 0.0, 0.0, 0.0, 0.0, 0, 0.0, 0.0, 0.0, 0.0, 0.0)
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
      this.camPitch,
      this.camDist,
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

    // Friendly Town NPC gold nameplates & proximity speech bubbles (occluded behind hills!)
    for (let ni: i32 = 0; ni < NPC_COUNT; ni++) {
      const nx: f64 = npcX(ni)
      const nz: f64 = npcY(ni)
      const ndx: f64 = nx - this.myVX
      const ndz: f64 = nz - this.myVY
      const d2: f64 = ndx * ndx + ndz * ndz
      if (d2 > 850.0 * 850.0) {
        continue
      }
      const depth: f64 = this.projDepth(nx, nz)
      if (depth < 25.0 || depth > 950.0) {
        continue
      }
      const ny: f64 = terrainHeight(nx, nz, ax, ay, hasA)
      if (this.w3d.isOccludedByTerrain(nx, ny + 18.0, nz, ax, ay, hasA)) {
        continue
      }
      const sx: f64 = this.isoX(nx, nz)
      const sy: f64 = this.isoY(nx, nz)
      if (sx < -120.0 || sx > toF64(this.vw) + 120.0 || sy < -60.0 || sy > toF64(this.vh) + 60.0) {
        continue
      }
      const ps: f64 = this.projScale(depth)
      const headY: f64 = sy - 34.0 * ps
      this.dr.textCenterA(sx, headY, 1.0, `[NPC] ${npcName(ni)}`, 0xffdf7a, 0.96)
      if (d2 < 210.0 * 210.0) {
        const line: string = npcLine(ni)
        const tw: f64 = toF64(this.dr.textWidth(line, 1)) + 16.0
        const bx0: f64 = sx - tw * 0.5
        const by0: f64 = headY - 24.0
        this.dr.rect(bx0, by0, bx0 + tw, by0 + 18.0, 0x0b0a14, 215)
        this.dr.rect(bx0, by0, bx0 + tw, by0 + 1.0, 0xffdf7a, 200)
        this.dr.rect(bx0, by0 + 17.0, bx0 + tw, by0 + 18.0, 0xffdf7a, 200)
        this.dr.textCenterA(sx, by0 + 4.0, 1.0, line, 0xfff6dc, 0.98)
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
  if (id === SND_ERR) {
    const buf = synthSilence(0.10, sr)
    synthTone(buf, sr, 0.0, 0.10, 145.0, 92.0, SYNTH_SQUARE, 0.15, 20.0)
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
