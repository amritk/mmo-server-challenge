// The client's drawing layer over nish/gfx: one atlas texture, made at start
// with nish/raster (a white block, a disc, a glow and the 5×7 font, each a
// white alpha mask), and a `Draw` that stages tinted sprites of it into the
// frame's SpriteBatch. Every sprite is of the one texture and the batch keeps
// the order they are drawn in, so painter's order (ground, y-sorted crowd,
// HUD) is one draw call.
import { Camera2D, Sprite, SpriteBatch } from "nish/gfx/sprite"
import { gfxAddTexture } from "nish/gfx/texture"
import { RASTER_SOLID, rasterDisc, rasterGlow, rasterRect, rasterText, rasterTextWidth } from "nish/raster"
import { ATLAS_H, ATLAS_W, DOME_X, paintAllArt, RING_X, VORTEX_X } from "./art"

const AW: i32 = ATLAS_W
const AH: i32 = ATLAS_H
// Regions of the atlas, in texels.
const WHITE_X: i32 = 0
const DISC_X: i32 = 8
const GLOW_X: i32 = 80
const BLOB: i32 = 64
const DISC_R: f64 = 31.0
// Glyphs: drawn at raster scale 2 into 14 × 18 cells (a 10 × 14 glyph, padded
// so linear sampling never reaches a neighbour), 36 to a row from FONT_Y.
const GLYPH_S: i32 = 2
const CELL_W: i32 = 14
const CELL_H: i32 = 18
const PAD: i32 = 2
const PER_ROW: i32 = 36
const FONT_Y: i32 = 72

// The procedural atlas's texture id, and the external 1024x768 world atlas metadata.
const ATLAS = new Int32Array(1)
export const WORLD_W: i32 = 1024
export const WORLD_H: i32 = 768
/** [0] worldTexId, [1] worldReady, [2] spritesReady, [3] unused, [4] hero3dReady. */
export const WORLD_META = new Int32Array(5)
/** [0..7] = (vStart, vCount) for classes 0..3, [8] = total u32 words, [9] = mesh ready, [10] = tex ready. */
export const HERO3D_META = new Int32Array(12)
/** Packed KayKit 3D hero vertices (4 u32 words per vertex, up to 64,000 verts). */
export const HERO3D_DATA = new Int32Array(256000)
/** 512x512 RGBA8 KayKit texture atlas (4 x 256x256 class textures). */
export const HERO3D_TEX = new Int32Array(512 * 512)
/** [0..15] = (vStart, vCount) for 4 nature + 4 medieval building meshes, [16] = total u32 words, [17] = ready. */
export const PROP3D_META = new Int32Array(18)
/** Packed KayKit 3D nature & building vertices (4 u32 words per vertex, up to 40,000 verts). */
export const PROP3D_DATA = new Int32Array(160000)
/** [0..7] = (vStart, vCount) for 4 KayKit 3D bosses, [8] = total u32 words, [9] = mesh ready, [10] = tex ready. */
export const BOSS3D_META = new Int32Array(12)
/** Packed KayKit 3D boss vertices (4 u32 words per vertex, up to 80,000 verts). */
export const BOSS3D_DATA = new Int32Array(320000)
/** 256x256 RGBA8 KayKit Skeleton boss texture. */
export const BOSS3D_TEX = new Int32Array(256 * 256)

/** Makes the 512x512 RGBA8 atlas texture: call once in `start`, before `runApp`. */
export const drawSetup = (): void => {
  const maskH: i32 = 128
  const pix = new Int32Array(AW * maskH)
  rasterRect(pix, AW, maskH, WHITE_X, 0, WHITE_X + 6, 6, 0xffffff, RASTER_SOLID)
  rasterDisc(pix, AW, maskH, toF64(DISC_X + BLOB / 2), toF64(BLOB / 2), DISC_R, 0xffffff, 1.0)
  rasterGlow(pix, AW, maskH, toF64(GLOW_X + BLOB / 2), toF64(BLOB / 2), toF64(BLOB / 2) - 1.0, 0xffffff, 1.0)
  for (let c: i32 = 32; c < 127; c++) {
    const i: i32 = c - 32
    const cx: i32 = (i % PER_ROW) * CELL_W + PAD
    const cy: i32 = FONT_Y + (i / PER_ROW) * CELL_H + PAD
    rasterText(pix, AW, maskH, cx, cy, GLYPH_S, String.fromCharCode(c), 0xffffff)
  }
  const argb = new Int32Array(AW * AH)
  // Copy white-mask primitives & font into rows 0..127 as 0xAAFFFFFF
  for (let i: i32 = 0; i < AW * maskH; i++) {
    const v: i32 = (pix[i] >> 8) & 0xff
    if (v > 0) {
      argb[i] = (v << 24) | 0xffffff
    }
  }
  // Paint custom VFX masks (ring, hex dome, void vortex) + full-color pixel-art sprites
  paintAllArt(argb)
  const total: i32 = AW * AH
  const rgba: u8[] = new Array<u8>(total * 4)
  for (let i: i32 = 0; i < total; i++) {
    const c: i32 = argb[i]
    const o: i32 = i * 4
    rgba[o] = toU8((c >> 16) & 0xff)
    rgba[o + 1] = toU8((c >> 8) & 0xff)
    rgba[o + 2] = toU8(c & 0xff)
    rgba[o + 3] = toU8((c >>> 24) & 0xff)
  }
  ATLAS[0] = gfxAddTexture(rgba, AW, AH)
  // Reserve the 1024x768 slot for web/world-atlas.png (populated asynchronously by web/index.html)
  const worldBlank: u8[] = new Array<u8>(WORLD_W * WORLD_H * 4)
  WORLD_META[0] = gfxAddTexture(worldBlank, WORLD_W, WORLD_H)
  WORLD_META[1] = 0
  WORLD_META[4] = 0
}

const chan = (col: i32, shift: i32): f64 => toF64((col >> shift) & 0xff) / 255.0

/** One frame's drawing, in virtual pixels: the view is `vh` = 540 tall and as wide as the window's shape. */
export class Draw {
  batch: SpriteBatch
  tex: i32
  worldTex: i32
  advance1: i32

  /**
   * @param winW the window's width in pixels
   * @param winH the window's height in pixels
   * @param vw the view's width in virtual pixels
   * @param vh the view's height in virtual pixels
   */
  constructor(winW: f64, winH: f64, vw: f64, vh: f64) {
    const cam = new Camera2D(winW, winH)
    cam.zoom = winH / vh
    cam.x = vw * 0.5
    cam.y = vh * 0.5
    this.batch = new SpriteBatch(cam)
    this.batch.sortByTexture = false
    this.tex = ATLAS[0]
    this.worldTex = WORLD_META[0]
    this.advance1 = 6
  }

  clear(col: i32): void {
    this.batch.clear(chan(col, 16), chan(col, 8), chan(col, 0))
  }

  end(): void {
    this.batch.end()
  }

  /** Stages a region of the atlas with its origin at (ox, oy) of its size. */
  quad(tx: i32, ty: i32, tw: i32, th: i32, x: f64, y: f64, w: f64, h: f64, ox: f64, oy: f64, rot: f64, col: i32, a: f64): void {
    if (!(a > 0.0)) {
      return
    }
    const s = new Sprite(this.tex, w, h)
    s.u0 = toF64(tx) / toF64(AW)
    s.v0 = toF64(ty) / toF64(AH)
    s.u1 = toF64(tx + tw) / toF64(AW)
    s.v1 = toF64(ty + th) / toF64(AH)
    s.x = x
    s.y = y
    s.originX = ox
    s.originY = oy
    s.rotation = rot
    s.r = chan(col, 16)
    s.g = chan(col, 8)
    s.b = chan(col, 0)
    s.a = a > 1.0 ? 1.0 : a
    this.batch.draw(s)
  }

  /** A filled rectangle from (x0, y0) to (x1, y1); `alpha` out of 256, as nish/raster's. */
  rect(x0: f64, y0: f64, x1: f64, y1: f64, col: i32, alpha: i32): void {
    if (x1 <= x0 || y1 <= y0) {
      return
    }
    this.quad(WHITE_X + 2, 2, 2, 2, x0, y0, x1 - x0, y1 - y0, 0.0, 0.0, 0.0, col, toF64(alpha) / 256.0)
  }

  /** An anti-aliased disc. */
  disc(x: f64, y: f64, r: f64, col: i32, a: f64): void {
    this.ellipse(x, y, r, r, col, a)
  }

  /** An anti-aliased ellipse with radii rx, ry. */
  ellipse(x: f64, y: f64, rx: f64, ry: f64, col: i32, a: f64): void {
    const k: f64 = toF64(BLOB) / (2.0 * DISC_R)
    this.quad(DISC_X, 0, BLOB, BLOB, x, y, 2.0 * rx * k, 2.0 * ry * k, 0.5, 0.5, 0.0, col, a)
  }

  /** A rotated anti-aliased ellipse. */
  ellipseRot(x: f64, y: f64, rx: f64, ry: f64, rot: f64, col: i32, a: f64): void {
    const k: f64 = toF64(BLOB) / (2.0 * DISC_R)
    this.quad(DISC_X, 0, BLOB, BLOB, x, y, 2.0 * rx * k, 2.0 * ry * k, 0.5, 0.5, rot, col, a)
  }

  /** A soft halo of radius r. */
  glow(x: f64, y: f64, r: f64, col: i32, a: f64): void {
    this.quad(GLOW_X, 0, BLOB, BLOB, x, y, 2.0 * r, 2.0 * r, 0.5, 0.5, 0.0, col, a)
  }

  /** A soft elliptical halo. */
  glowEllipse(x: f64, y: f64, rx: f64, ry: f64, col: i32, a: f64): void {
    this.quad(GLOW_X, 0, BLOB, BLOB, x, y, 2.0 * rx, 2.0 * ry, 0.5, 0.5, 0.0, col, a)
  }

  /** A crisp glowing elliptical ring (for rune halos, shockwaves, telegraph rims). */
  ring(x: f64, y: f64, rx: f64, ry: f64, col: i32, a: f64): void {
    this.quad(RING_X, 0, BLOB, BLOB, x, y, 2.0 * rx, 2.0 * ry, 0.5, 0.5, 0.0, col, a)
  }

  /** A translucent hexagonal honeycomb energy shield dome. */
  dome(x: f64, y: f64, r: f64, col: i32, a: f64): void {
    this.quad(DOME_X, 0, BLOB, BLOB, x, y, 2.0 * r, 2.0 * r, 0.5, 0.5, 0.0, col, a)
  }

  /** A rotating swirling arcane void vortex. */
  vortex(x: f64, y: f64, r: f64, rot: f64, col: i32, a: f64): void {
    this.quad(VORTEX_X, 0, BLOB, BLOB, x, y, 2.0 * r, 2.0 * r, 0.5, 0.5, rot, col, a)
  }

  /** Draws a full-color RGBA pixel-art sprite region from the atlas. */
  sprite(tx: i32, ty: i32, tw: i32, th: i32, x: f64, y: f64, w: f64, h: f64, ox: f64, oy: f64, rot: f64, tint: i32, a: f64): void {
    this.quad(tx, ty, tw, th, x, y, w, h, ox, oy, rot, tint, a)
  }

  /** Draws a sprite with optional horizontal flip (for directional turning/strafing). */
  spriteFlip(tx: i32, ty: i32, tw: i32, th: i32, x: f64, y: f64, w: f64, h: f64, ox: f64, oy: f64, rot: f64, flipX: boolean, tint: i32, a: f64): void {
    if (!(a > 0.0)) {
      return
    }
    const s = new Sprite(this.tex, w, h)
    const u0: f64 = toF64(tx) / toF64(AW)
    const u1: f64 = toF64(tx + tw) / toF64(AW)
    s.u0 = flipX ? u1 : u0
    s.u1 = flipX ? u0 : u1
    s.v0 = toF64(ty) / toF64(AH)
    s.v1 = toF64(ty + th) / toF64(AH)
    s.x = x
    s.y = y
    s.originX = ox
    s.originY = oy
    s.rotation = rot
    s.r = chan(tint, 16)
    s.g = chan(tint, 8)
    s.b = chan(tint, 0)
    s.a = a > 1.0 ? 1.0 : a
    this.batch.draw(s)
  }

  /** True once web/world-atlas.png has been uploaded into WebGPU. */
  hasWorld(): boolean {
    return WORLD_META[1] !== 0
  }

  /** True once web/sprites-atlas.png has been uploaded into rows 128..383 of Texture 0. */
  hasSprites(): boolean {
    return WORLD_META[2] !== 0
  }

  /** Draws a region of the 1024x768 Nano Banana world-atlas.png texture. */
  worldQuad(tx: i32, ty: i32, tw: i32, th: i32, x: f64, y: f64, w: f64, h: f64, ox: f64, oy: f64, rot: f64, tint: i32, a: f64): void {
    if (WORLD_META[1] === 0 || !(a > 0.0)) {
      return
    }
    const s = new Sprite(this.worldTex, w, h)
    s.u0 = toF64(tx) / toF64(WORLD_W)
    s.v0 = toF64(ty) / toF64(WORLD_H)
    s.u1 = toF64(tx + tw) / toF64(WORLD_W)
    s.v1 = toF64(ty + th) / toF64(WORLD_H)
    s.x = x
    s.y = y
    s.originX = ox
    s.originY = oy
    s.rotation = rot
    s.r = chan(tint, 16)
    s.g = chan(tint, 8)
    s.b = chan(tint, 0)
    s.a = a > 1.0 ? 1.0 : a
    this.batch.draw(s)
  }

  /** Draws a sub-texel continuous region of world-atlas.png (zero integer-snap seams on perspective floor strips). */
  worldQuadF(tx0: f64, ty0: f64, tx1: f64, ty1: f64, x: f64, y: f64, w: f64, h: f64, tint: i32, a: f64): void {
    if (WORLD_META[1] === 0 || !(a > 0.0)) {
      return
    }
    const s = new Sprite(this.worldTex, w, h)
    s.u0 = tx0 / toF64(WORLD_W)
    s.v0 = ty0 / toF64(WORLD_H)
    s.u1 = tx1 / toF64(WORLD_W)
    s.v1 = ty1 / toF64(WORLD_H)
    s.x = x
    s.y = y
    s.originX = 0.0
    s.originY = 0.0
    s.rotation = 0.0
    s.r = chan(tint, 16)
    s.g = chan(tint, 8)
    s.b = chan(tint, 0)
    s.a = a > 1.0 ? 1.0 : a
    this.batch.draw(s)
  }

  /** A line `thick` pixels wide. */
  line(x0: f64, y0: f64, x1: f64, y1: f64, col: i32, thick: f64): void {
    this.lineA(x0, y0, x1, y1, col, thick, 1.0)
  }

  /** A line `thick` pixels wide with alpha `a` (0..1). */
  lineA(x0: f64, y0: f64, x1: f64, y1: f64, col: i32, thick: f64, a: f64): void {
    const dx: f64 = x1 - x0
    const dy: f64 = y1 - y0
    const len: f64 = Math.sqrt(dx * dx + dy * dy)
    if (len < 0.01) {
      return
    }
    this.quad(WHITE_X + 2, 2, 2, 2, (x0 + x1) * 0.5, (y0 + y1) * 0.5, len, thick, 0.5, 0.5, Math.atan2(dy, dx), col, a)
  }

  /** Text in the 5×7 font, each font pixel `scale` virtual pixels, its top-left at (x, y). */
  text(x: f64, y: f64, scale: i32, s: string, col: i32): void {
    this.textA(x, y, toF64(scale), s, col, 1.0)
  }

  /** Text with fractional scale and alpha `a` (0..1). */
  textA(x: f64, y: f64, scale: f64, s: string, col: i32, a: f64): void {
    if (!(a > 0.01)) {
      return
    }
    const n: i32 = toI32(s.length)
    const k: f64 = scale / toF64(GLYPH_S)
    for (let i: i32 = 0; i < n; i++) {
      let c: i32 = toI32(s.charCodeAt(i))
      if (c === 32) {
        continue
      }
      if (c < 32 || c > 126) {
        c = 63
      }
      const g: i32 = c - 32
      const tx: i32 = (g % PER_ROW) * CELL_W
      const ty: i32 = FONT_Y + (g / PER_ROW) * CELL_H
      const gx: f64 = x + toF64(i) * 6.0 * scale - toF64(PAD) * k
      const gy: f64 = y - toF64(PAD) * k
      this.quad(tx, ty, CELL_W, CELL_H, gx, gy, toF64(CELL_W) * k, toF64(CELL_H) * k, 0.0, 0.0, 0.0, col, a)
    }
  }

  // i32 forms, for the HUD's whole-pixel layout.
  rectI(x0: i32, y0: i32, x1: i32, y1: i32, col: i32, alpha: i32): void {
    this.rect(toF64(x0), toF64(y0), toF64(x1), toF64(y1), col, alpha)
  }

  textI(x: i32, y: i32, scale: i32, s: string, col: i32): void {
    this.text(toF64(x), toF64(y), scale, s, col)
  }

  textCenterI(cx: i32, y: i32, scale: i32, s: string, col: i32): void {
    this.textCenter(toF64(cx), toF64(y), scale, s, col)
  }

  textWidth(s: string, scale: i32): i32 {
    return rasterTextWidth(s, scale)
  }

  /** Text centred on cx, with a dark drop shadow. */
  textCenter(cx: f64, y: f64, scale: i32, s: string, col: i32): void {
    const x: f64 = cx - toF64(rasterTextWidth(s, scale)) * 0.5
    this.text(x + 1.0, y + 1.0, scale, s, 0x050408)
    this.text(x, y, scale, s, col)
  }

  /** Text centred on cx with fractional scale and alpha `a`, with a dark drop shadow. */
  textCenterA(cx: f64, y: f64, scale: f64, s: string, col: i32, a: f64): void {
    const x: f64 = cx - toF64(rasterTextWidth(s, 1)) * scale * 0.5
    this.textA(x + 1.0, y + 1.0, scale, s, 0x050408, a * 0.85)
    this.textA(x, y, scale, s, col, a)
  }
}
