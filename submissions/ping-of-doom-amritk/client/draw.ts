// The client's drawing layer over nish/gfx: one atlas texture, made at start
// with nish/raster (a white block, a disc, a glow and the 5×7 font, each a
// white alpha mask), and a `Draw` that stages tinted sprites of it into the
// frame's SpriteBatch. Every sprite is of the one texture and the batch keeps
// the order they are drawn in, so painter's order (ground, y-sorted crowd,
// HUD) is one draw call.
import { Camera2D, Sprite, SpriteBatch } from "nish/gfx/sprite"
import { gfxAddTexture } from "nish/gfx/texture"
import { RASTER_SOLID, rasterDisc, rasterGlow, rasterRect, rasterText, rasterTextWidth } from "nish/raster"

const AW: i32 = 512
const AH: i32 = 128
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

// The atlas's texture id, set by `drawSetup`.
const ATLAS = new Int32Array(1)

/** Makes the atlas texture: call once in `start`, before `runApp`. */
export const drawSetup = (): void => {
  const pix = new Int32Array(AW * AH)
  rasterRect(pix, AW, AH, WHITE_X, 0, WHITE_X + 6, 6, 0xffffff, RASTER_SOLID)
  rasterDisc(pix, AW, AH, toF64(DISC_X + BLOB / 2), toF64(BLOB / 2), DISC_R, 0xffffff, 1.0)
  rasterGlow(pix, AW, AH, toF64(GLOW_X + BLOB / 2), toF64(BLOB / 2), toF64(BLOB / 2) - 1.0, 0xffffff, 1.0)
  for (let c: i32 = 32; c < 127; c++) {
    const i: i32 = c - 32
    const cx: i32 = (i % PER_ROW) * CELL_W + PAD
    const cy: i32 = FONT_Y + (i / PER_ROW) * CELL_H + PAD
    rasterText(pix, AW, AH, cx, cy, GLYPH_S, String.fromCharCode(c), 0xffffff)
  }
  // White texels whose alpha is the mask's brightness.
  const rgba: u8[] = []
  for (let i: i32 = 0; i < AW * AH; i++) {
    const v: i32 = (pix[i] >> 8) & 0xff
    rgba.push(toU8(255))
    rgba.push(toU8(255))
    rgba.push(toU8(255))
    rgba.push(toU8(v))
  }
  ATLAS[0] = gfxAddTexture(rgba, AW, AH)
}

const chan = (col: i32, shift: i32): f64 => toF64((col >> shift) & 0xff) / 255.0

/** One frame's drawing, in virtual pixels: the view is `vh` = 540 tall and as wide as the window's shape. */
export class Draw {
  batch: SpriteBatch
  tex: i32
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
