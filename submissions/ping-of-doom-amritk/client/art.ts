// Procedural dark-fantasy pixel-art sprite painter for the 512x512 RGBA8 atlas.
// All sprites are painted into a single Int32Array (0xAARRGGBB) at startup in <5ms,
// giving crisp dark-outlined pixel art in one single WebGPU draw call.

export const ATLAS_W: i32 = 512
export const ATLAS_H: i32 = 448

// Special white-mask VFX regions in rows 0..71
export const RING_X: i32 = 152
export const DOME_X: i32 = 224
export const VORTEX_X: i32 = 296

// Full-color RGBA sprite regions (rows 128..511)
export const SPR_TITAN_X: i32 = 0
export const SPR_TITAN_Y: i32 = 128
export const SPR_HAMMER_X: i32 = 128
export const SPR_HAMMER_Y: i32 = 128
export const SPR_CLASS_X: i32 = 192 // 4 classes, each 48x64: 192, 240, 288, 336
export const SPR_CLASS_Y: i32 = 128
export const SPR_LAVA_X: i32 = 384
export const SPR_LAVA_Y: i32 = 128 // 96x48
export const SPR_ROCK_X: i32 = 384
export const SPR_ROCK_Y: i32 = 176 // 64x64

export const SPR_CRAB_X: i32 = 0
export const SPR_CRAB_Y: i32 = 256 // 128x128
export const SPR_DRAGON_X: i32 = 128
export const SPR_DRAGON_Y: i32 = 256 // 128x128
export const SPR_LICH_X: i32 = 256
export const SPR_LICH_Y: i32 = 256 // 128x128
export const SPR_PILLAR_X: i32 = 384
export const SPR_PILLAR_Y: i32 = 256 // 96x128

export const SPR_ICON_X: i32 = 0 // 4 skill icons, each 32x32: 0, 32, 64, 96
export const SPR_ICON_Y: i32 = 392

const pack = (rgb: i32, a: i32): i32 => ((a & 0xff) << 24) | (rgb & 0xffffff)

const blendPx = (buf: Int32Array, x: i32, y: i32, rgb: i32, a: i32): void => {
  if (x < 0 || x >= ATLAS_W || y < 0 || y >= ATLAS_H || a <= 0) {
    return
  }
  const idx: i32 = y * ATLAS_W + x
  if (a >= 255) {
    buf[idx] = pack(rgb, 255)
    return
  }
  const dst: i32 = buf[idx]
  const da: i32 = (dst >>> 24) & 0xff
  if (da === 0) {
    buf[idx] = pack(rgb, a)
    return
  }
  const inv: i32 = 255 - a
  const sr: i32 = (rgb >> 16) & 0xff
  const sg: i32 = (rgb >> 8) & 0xff
  const sb: i32 = rgb & 0xff
  const dr: i32 = (dst >> 16) & 0xff
  const dg: i32 = (dst >> 8) & 0xff
  const db: i32 = dst & 0xff
  const rr: i32 = (sr * a + dr * inv) / 255
  const rg: i32 = (sg * a + dg * inv) / 255
  const rb: i32 = (sb * a + db * inv) / 255
  let oa: i32 = a + (da * inv) / 255
  if (oa > 255) {
    oa = 255
  }
  buf[idx] = pack((rr << 16) | (rg << 8) | rb, oa)
}

/** Paint a 2x2 pixel-art texel block at logical coordinates (lx, ly) inside tile (ox, oy). */
const px2 = (buf: Int32Array, ox: i32, oy: i32, lx: i32, ly: i32, rgb: i32, a: i32): void => {
  const x: i32 = ox + lx * 2
  const y: i32 = oy + ly * 2
  blendPx(buf, x, y, rgb, a)
  blendPx(buf, x + 1, y, rgb, a)
  blendPx(buf, x, y + 1, rgb, a)
  blendPx(buf, x + 1, y + 1, rgb, a)
}

/** Filled pixel-art rectangle in logical 2x2 coordinates. */
const box2 = (buf: Int32Array, ox: i32, oy: i32, x0: i32, y0: i32, x1: i32, y1: i32, rgb: i32, a: i32): void => {
  for (let y: i32 = y0; y < y1; y++) {
    for (let x: i32 = x0; x < x1; x++) {
      px2(buf, ox, oy, x, y, rgb, a)
    }
  }
}

/** Filled pixel-art ellipse in logical 2x2 coordinates. */
const oval2 = (buf: Int32Array, ox: i32, oy: i32, cx: f64, cy: f64, rx: f64, ry: f64, rgb: i32, a: i32): void => {
  const x0: i32 = toI32(Math.floor(cx - rx - 1.0))
  const x1: i32 = toI32(Math.ceil(cx + rx + 1.0))
  const y0: i32 = toI32(Math.floor(cy - ry - 1.0))
  const y1: i32 = toI32(Math.ceil(cy + ry + 1.0))
  for (let y: i32 = y0; y <= y1; y++) {
    const dy: f64 = (toF64(y) - cy) / ry
    for (let x: i32 = x0; x <= x1; x++) {
      const dx: f64 = (toF64(x) - cx) / rx
      if (dx * dx + dy * dy <= 1.0) {
        px2(buf, ox, oy, x, y, rgb, a)
      }
    }
  }
}

/** Thick pixel-art segment in logical 2x2 coordinates. */
const seg2 = (buf: Int32Array, ox: i32, oy: i32, x0: f64, y0: f64, x1: f64, y1: f64, rad: f64, rgb: i32, a: i32): void => {
  const dx: f64 = x1 - x0
  const dy: f64 = y1 - y0
  const steps: i32 = toI32(Math.ceil(Math.sqrt(dx * dx + dy * dy) * 2.0)) + 1
  for (let i: i32 = 0; i <= steps; i++) {
    const t: f64 = toF64(i) / toF64(steps)
    const cx: f64 = x0 + dx * t
    const cy: f64 = y0 + dy * t
    if (rad <= 0.65) {
      px2(buf, ox, oy, toI32(Math.round(cx)), toI32(Math.round(cy)), rgb, a)
    } else {
      oval2(buf, ox, oy, cx, cy, rad, rad, rgb, a)
    }
  }
}

/** Soft radial glow in logical 2x2 coordinates. */
const glow2 = (buf: Int32Array, ox: i32, oy: i32, cx: f64, cy: f64, r: f64, rgb: i32, peakA: i32): void => {
  const x0: i32 = toI32(Math.floor(cx - r))
  const x1: i32 = toI32(Math.ceil(cx + r))
  const y0: i32 = toI32(Math.floor(cy - r))
  const y1: i32 = toI32(Math.ceil(cy + r))
  for (let y: i32 = y0; y <= y1; y++) {
    for (let x: i32 = x0; x <= x1; x++) {
      const d: f64 = Math.sqrt((toF64(x) - cx) * (toF64(x) - cx) + (toF64(y) - cy) * (toF64(y) - cy))
      if (d < r) {
        const k: f64 = 1.0 - d / r
        const a: i32 = toI32(toF64(peakA) * k * k)
        px2(buf, ox, oy, x, y, rgb, a)
      }
    }
  }
}

/** Add a crisp 2px dark pixel-art outline around opaque pixels inside tile (ox, oy, w, h). */
const outlineTile = (buf: Int32Array, ox: i32, oy: i32, w: i32, h: i32, outCol: i32): void => {
  const lw: i32 = w / 2
  const lh: i32 = h / 2
  const mask = new Int32Array(lw * lh)
  for (let ly: i32 = 0; ly < lh; ly++) {
    for (let lx: i32 = 0; lx < lw; lx++) {
      const a: i32 = (buf[(oy + ly * 2) * ATLAS_W + (ox + lx * 2)] >>> 24) & 0xff
      if (a > 180) {
        mask[ly * lw + lx] = 1
      }
    }
  }
  for (let ly: i32 = 1; ly < lh - 1; ly++) {
    for (let lx: i32 = 1; lx < lw - 1; lx++) {
      if (mask[ly * lw + lx] !== 0) {
        continue
      }
      if (
        mask[(ly - 1) * lw + lx] !== 0 ||
        mask[(ly + 1) * lw + lx] !== 0 ||
        mask[ly * lw + (lx - 1)] !== 0 ||
        mask[ly * lw + (lx + 1)] !== 0
      ) {
        px2(buf, ox, oy, lx, ly, outCol, 255)
      }
    }
  }
}

/** White-mask VFX sprites in row 0: crisp ring, hexagonal energy dome, swirling void vortex. */
const paintVfxMasks = (buf: Int32Array): void => {
  // 1. Crisp glowing ring (64x64 at RING_X, 0)
  for (let y: i32 = 0; y < 64; y++) {
    for (let x: i32 = 0; x < 64; x++) {
      const dx: f64 = toF64(x) - 31.5
      const dy: f64 = toF64(y) - 31.5
      const d: f64 = Math.sqrt(dx * dx + dy * dy)
      const dist: f64 = Math.abs(d - 26.0)
      if (dist < 4.5) {
        const k: f64 = 1.0 - dist / 4.5
        const a: i32 = toI32(255.0 * k * k)
        buf[y * ATLAS_W + RING_X + x] = pack(0xffffff, a)
      }
    }
  }

  // 2. Hexagonal energy shield dome (64x64 at DOME_X, 0)
  for (let y: i32 = 0; y < 64; y++) {
    for (let x: i32 = 0; x < 64; x++) {
      const dx: f64 = toF64(x) - 31.5
      const dy: f64 = toF64(y) - 31.5
      const d: f64 = Math.sqrt(dx * dx + dy * dy)
      if (d <= 30.5) {
        const nd: f64 = d / 30.5
        // Fresnel rim glow + subtle dome fill
        let alpha: f64 = 0.14 + 0.72 * nd * nd * nd
        // Hexagonal honeycomb lattice pattern
        const hx: f64 = (toF64(x) + 4.0) * 0.16
        const hy: f64 = (toF64(y) + 4.0) * 0.16
        const row: i32 = toI32(Math.floor(hy))
        const rowShift: f64 = (row & 1) !== 0 ? 0.5 : 0.0
        const fx: f64 = hx + rowShift - Math.floor(hx + rowShift) - 0.5
        const fy: f64 = hy - Math.floor(hy) - 0.5
        const edge: f64 = Math.abs(Math.abs(fx) * 1.15 + Math.abs(fy) * 0.66 - 0.48)
        if (edge < 0.085) {
          alpha = alpha + (1.0 - edge / 0.085) * 0.42
        }
        if (d > 28.5) {
          alpha = alpha * ((30.5 - d) / 2.0)
        }
        let ia: i32 = toI32(alpha * 255.0)
        if (ia > 255) {
          ia = 255
        }
        if (ia > 0) {
          buf[y * ATLAS_W + DOME_X + x] = pack(0xffffff, ia)
        }
      }
    }
  }

  // 3. Swirling arcane void vortex (64x64 at VORTEX_X, 0)
  for (let y: i32 = 0; y < 64; y++) {
    for (let x: i32 = 0; x < 64; x++) {
      const dx: f64 = toF64(x) - 31.5
      const dy: f64 = toF64(y) - 31.5
      const d: f64 = Math.sqrt(dx * dx + dy * dy)
      if (d > 2.0 && d < 30.0) {
        const ang: f64 = Math.atan2(dy, dx)
        const spiral: f64 = Math.sin(ang * 3.0 + d * 0.42)
        const fall: f64 = (1.0 - d / 30.0) * (d / 8.0 > 1.0 ? 1.0 : d / 8.0)
        if (spiral > -0.1) {
          const k: f64 = (spiral + 0.1) / 1.1
          const a: i32 = toI32(255.0 * k * k * fall)
          buf[y * ATLAS_W + VORTEX_X + x] = pack(0xffffff, a)
        }
      }
    }
  }
}

/** Paint the Void-Breaker Titan (128x128 -> 64x64 art pixels) at (SPR_TITAN_X, SPR_TITAN_Y). */
const paintTitan = (buf: Int32Array): void => {
  const ox: i32 = SPR_TITAN_X
  const oy: i32 = SPR_TITAN_Y
  const steelD: i32 = 0x26242f
  const steelM: i32 = 0x454354
  const steelL: i32 = 0x737085
  const steelH: i32 = 0xa8a6bc
  const lavaD: i32 = 0xc9300a
  const lavaM: i32 = 0xff6b14
  const lavaH: i32 = 0xffe478

  // Back twin furnace exhaust pipes + flames
  seg2(buf, ox, oy, 23.0, 18.0, 17.0, 5.0, 2.2, steelD, 255)
  seg2(buf, ox, oy, 23.0, 18.0, 18.0, 6.0, 1.3, steelM, 255)
  seg2(buf, ox, oy, 41.0, 18.0, 47.0, 5.0, 2.2, steelD, 255)
  seg2(buf, ox, oy, 41.0, 18.0, 46.0, 6.0, 1.3, steelM, 255)
  glow2(buf, ox, oy, 16.0, 4.0, 5.5, lavaM, 210)
  glow2(buf, ox, oy, 48.0, 4.0, 5.5, lavaM, 210)
  oval2(buf, ox, oy, 16.0, 4.0, 2.2, 3.0, lavaH, 240)
  oval2(buf, ox, oy, 48.0, 4.0, 2.2, 3.0, lavaH, 240)

  // Heavy armored legs & greaves
  box2(buf, ox, oy, 19, 44, 29, 60, steelD, 255)
  box2(buf, ox, oy, 21, 45, 27, 58, steelM, 255)
  box2(buf, ox, oy, 22, 46, 24, 54, steelL, 255)
  box2(buf, ox, oy, 35, 44, 45, 60, steelD, 255)
  box2(buf, ox, oy, 37, 45, 43, 58, steelM, 255)
  box2(buf, ox, oy, 38, 46, 40, 54, steelL, 255)
  // Knee magma vents
  box2(buf, ox, oy, 22, 51, 26, 53, lavaM, 255)
  box2(buf, ox, oy, 38, 51, 42, 53, lavaM, 255)
  // Heavy iron sabatons
  box2(buf, ox, oy, 17, 58, 30, 62, steelD, 255)
  box2(buf, ox, oy, 18, 58, 28, 60, steelL, 255)
  box2(buf, ox, oy, 34, 58, 47, 62, steelD, 255)
  box2(buf, ox, oy, 36, 58, 46, 60, steelL, 255)

  // Massive armored torso & pelvic plate
  oval2(buf, ox, oy, 32.0, 34.0, 14.5, 13.5, steelD, 255)
  oval2(buf, ox, oy, 32.0, 32.0, 12.5, 11.0, steelM, 255)
  // Layered chest plates with bevel highlights
  box2(buf, ox, oy, 21, 23, 30, 33, steelM, 255)
  box2(buf, ox, oy, 22, 24, 28, 27, steelL, 255)
  box2(buf, ox, oy, 34, 23, 43, 33, steelM, 255)
  box2(buf, ox, oy, 35, 24, 41, 27, steelL, 255)
  // Waist armor belt
  box2(buf, ox, oy, 23, 41, 41, 46, steelD, 255)
  box2(buf, ox, oy, 26, 42, 38, 44, steelL, 255)
  px2(buf, ox, oy, 32, 43, lavaM, 255)

  // Molten furnace chest core + glowing veins
  glow2(buf, ox, oy, 32.0, 33.0, 8.5, lavaM, 200)
  oval2(buf, ox, oy, 32.0, 33.0, 4.2, 5.5, lavaD, 255)
  oval2(buf, ox, oy, 32.0, 33.0, 2.8, 4.0, lavaM, 255)
  oval2(buf, ox, oy, 32.0, 32.5, 1.5, 2.4, lavaH, 255)
  seg2(buf, ox, oy, 28.0, 32.0, 22.0, 29.0, 0.5, lavaM, 240)
  seg2(buf, ox, oy, 36.0, 32.0, 42.0, 29.0, 0.5, lavaM, 240)
  seg2(buf, ox, oy, 29.0, 37.0, 24.0, 40.0, 0.5, lavaM, 220)
  seg2(buf, ox, oy, 35.0, 37.0, 40.0, 40.0, 0.5, lavaM, 220)

  // Massive right arm (viewer's right: clenched armored gauntlet)
  oval2(buf, ox, oy, 50.0, 34.0, 5.5, 9.0, steelD, 255)
  oval2(buf, ox, oy, 49.5, 33.0, 4.0, 7.5, steelM, 255)
  box2(buf, ox, oy, 46, 40, 55, 48, steelD, 255)
  box2(buf, ox, oy, 47, 41, 53, 46, steelL, 255)
  box2(buf, ox, oy, 48, 36, 52, 38, lavaM, 255)

  // Left arm (viewer's left: reaches out to grip warhammer)
  oval2(buf, ox, oy, 14.0, 33.0, 5.5, 8.0, steelD, 255)
  oval2(buf, ox, oy, 14.5, 32.0, 4.0, 6.5, steelM, 255)
  box2(buf, ox, oy, 9, 36, 17, 43, steelL, 255)

  // Colossal Shoulder Pauldrons
  // Left pauldron (forged steel + lava slit + rivets)
  oval2(buf, ox, oy, 16.0, 22.0, 8.5, 8.0, steelD, 255)
  oval2(buf, ox, oy, 16.0, 21.0, 7.2, 6.6, steelM, 255)
  oval2(buf, ox, oy, 14.5, 18.5, 4.5, 2.8, steelL, 255)
  px2(buf, ox, oy, 13, 17, steelH, 255)
  px2(buf, ox, oy, 10, 22, steelH, 255)
  px2(buf, ox, oy, 20, 26, steelH, 255)
  seg2(buf, ox, oy, 12.0, 23.0, 19.0, 21.0, 0.6, lavaM, 255)

  // Right pauldron (with glowing PURPLE VOID PORTAL like the inspiration art!)
  oval2(buf, ox, oy, 48.0, 22.0, 8.5, 8.0, steelD, 255)
  oval2(buf, ox, oy, 48.0, 21.0, 7.2, 6.6, steelM, 255)
  oval2(buf, ox, oy, 47.0, 18.0, 4.5, 2.4, steelL, 255)
  glow2(buf, ox, oy, 49.0, 22.0, 6.0, 0x9b4dff, 220)
  oval2(buf, ox, oy, 49.0, 22.0, 3.8, 3.8, 0x240b42, 255)
  oval2(buf, ox, oy, 49.0, 22.0, 2.2, 2.2, 0xd48cff, 240)
  px2(buf, ox, oy, 49, 22, 0xffffff, 255)

  // Horned Skull-Visor Helmet
  oval2(buf, ox, oy, 32.0, 16.0, 6.8, 7.2, steelD, 255)
  oval2(buf, ox, oy, 32.0, 15.0, 5.5, 5.8, steelM, 255)
  oval2(buf, ox, oy, 31.0, 12.5, 3.5, 2.2, steelL, 255)
  // Curved horns
  seg2(buf, ox, oy, 27.0, 12.0, 21.0, 5.0, 1.3, 0x8a8296, 255)
  seg2(buf, ox, oy, 26.5, 11.5, 21.5, 5.5, 0.6, 0xe8e0d5, 255)
  seg2(buf, ox, oy, 37.0, 12.0, 43.0, 5.0, 1.3, 0x8a8296, 255)
  seg2(buf, ox, oy, 37.5, 11.5, 42.5, 5.5, 0.6, 0xe8e0d5, 255)
  // Dark visor slit + blazing ember eyes
  box2(buf, ox, oy, 27, 15, 37, 19, 0x110c17, 255)
  px2(buf, ox, oy, 29, 16, lavaM, 255)
  px2(buf, ox, oy, 30, 16, lavaH, 255)
  px2(buf, ox, oy, 34, 16, lavaM, 255)
  px2(buf, ox, oy, 35, 16, lavaH, 255)

  outlineTile(buf, ox, oy, 128, 128, 0x07040b)
}

/** Paint the Giant Molten Warhammer (64x96 -> 32x48 art pixels) at (SPR_HAMMER_X, SPR_HAMMER_Y). */
const paintHammer = (buf: Int32Array): void => {
  const ox: i32 = SPR_HAMMER_X
  const oy: i32 = SPR_HAMMER_Y
  // Iron haft
  box2(buf, ox, oy, 14, 3, 18, 25, 0x2a2634, 255)
  box2(buf, ox, oy, 15, 3, 17, 25, 0x5c576e, 255)
  // Pommel
  box2(buf, ox, oy, 13, 2, 19, 5, 0x8a869c, 255)
  // Massive anvil warhammer head
  box2(buf, ox, oy, 5, 21, 27, 43, 0x24202e, 255)
  box2(buf, ox, oy, 7, 22, 25, 41, 0x454154, 255)
  box2(buf, ox, oy, 8, 23, 20, 27, 0x7a768e, 255)
  // Vertical iron reinforcement bands & rivets
  box2(buf, ox, oy, 12, 21, 20, 43, 0x322e3d, 255)
  box2(buf, ox, oy, 13, 22, 19, 41, 0x5c586e, 255)
  px2(buf, ox, oy, 8, 25, 0xb0acc4, 255)
  px2(buf, ox, oy, 23, 25, 0xb0acc4, 255)
  px2(buf, ox, oy, 8, 38, 0xb0acc4, 255)
  px2(buf, ox, oy, 23, 38, 0xb0acc4, 255)
  // Molten lava fissures & glowing impact face
  box2(buf, ox, oy, 6, 39, 26, 43, 0xff5a14, 255)
  box2(buf, ox, oy, 8, 40, 24, 42, 0xffe070, 255)
  box2(buf, ox, oy, 9, 30, 23, 33, 0xff6b14, 255)
  box2(buf, ox, oy, 11, 31, 21, 32, 0xffdc66, 255)

  outlineTile(buf, ox, oy, 64, 96, 0x07040b)
}

/** Paint 4 distinct dark-fantasy class character sprites (each 48x64 -> 24x32 art pixels). */
const paintClasses = (buf: Int32Array): void => {
  // Class 0: Ironbound Warrior (crimson cape, steel plate, visored helm, glowing molten broadsword)
  {
    const ox: i32 = SPR_CLASS_X
    const oy: i32 = SPR_CLASS_Y
    // Flowing crimson cape behind body
    box2(buf, ox, oy, 6, 13, 17, 27, 0x6e141c, 255)
    box2(buf, ox, oy, 8, 14, 15, 25, 0xa8202c, 255)
    box2(buf, ox, oy, 9, 15, 12, 22, 0xd4353f, 255)
    // Armored legs
    box2(buf, ox, oy, 8, 24, 11, 30, 0x353240, 255)
    box2(buf, ox, oy, 13, 24, 16, 30, 0x353240, 255)
    // Steel breastplate + shoulders
    box2(buf, ox, oy, 7, 13, 17, 23, 0x4b485c, 255)
    box2(buf, ox, oy, 8, 14, 14, 18, 0x7c7991, 255)
    oval2(buf, ox, oy, 7.0, 14.0, 2.5, 2.2, 0x68647a, 255)
    oval2(buf, ox, oy, 17.0, 14.0, 2.5, 2.2, 0x68647a, 255)
    // Knight helm + crimson crest
    oval2(buf, ox, oy, 12.0, 9.0, 3.6, 3.8, 0x5c596e, 255)
    oval2(buf, ox, oy, 11.5, 7.5, 2.2, 1.8, 0x9995ad, 255)
    box2(buf, ox, oy, 11, 4, 13, 7, 0xd93038, 255)
    // Ember-edged broadsword held at right side
    seg2(buf, ox, oy, 18.0, 21.0, 22.0, 7.0, 1.0, 0xd8dce8, 255)
    seg2(buf, ox, oy, 19.0, 20.0, 22.0, 8.0, 0.5, 0xff7024, 255)
    box2(buf, ox, oy, 16, 20, 20, 22, 0xc49a45, 255)
    outlineTile(buf, ox, oy, 48, 64, 0x07040b)
  }

  // Class 1: Voidcaster Mage (dark hooded robes, glowing violet rune trim, arcane orb staff)
  {
    const ox: i32 = SPR_CLASS_X + 48
    const oy: i32 = SPR_CLASS_Y
    // Flowing dark indigo robes
    box2(buf, ox, oy, 7, 14, 17, 29, 0x24143b, 255)
    box2(buf, ox, oy, 9, 14, 15, 28, 0x3b1f63, 255)
    // Violet rune trim along hem & shoulders
    box2(buf, ox, oy, 7, 27, 17, 29, 0x9b4dff, 255)
    box2(buf, ox, oy, 11, 15, 13, 27, 0x7232c9, 255)
    // Pointed arcane hood + glowing eyes
    oval2(buf, ox, oy, 12.0, 10.0, 4.0, 4.0, 0x301952, 255)
    seg2(buf, ox, oy, 12.0, 7.0, 12.0, 3.0, 1.5, 0x4b2680, 255)
    box2(buf, ox, oy, 10, 9, 14, 12, 0x10071c, 255)
    px2(buf, ox, oy, 11, 10, 0xe89eff, 255)
    px2(buf, ox, oy, 13, 10, 0xe89eff, 255)
    // Arcane Orb Staff
    seg2(buf, ox, oy, 19.0, 29.0, 19.0, 9.0, 0.7, 0x6b4c8a, 255)
    glow2(buf, ox, oy, 19.0, 7.5, 3.8, 0xb85cff, 230)
    oval2(buf, ox, oy, 19.0, 7.5, 1.8, 1.8, 0xf2d9ff, 255)
    outlineTile(buf, ox, oy, 48, 64, 0x07040b)
  }

  // Class 2: Sylvan Ranger (emerald hood & cloak, quiver, drawn recurve longbow with emerald arrow)
  {
    const ox: i32 = SPR_CLASS_X + 96
    const oy: i32 = SPR_CLASS_Y
    // Quiver on back
    seg2(buf, ox, oy, 8.0, 12.0, 14.0, 20.0, 1.1, 0x5c3c24, 255)
    px2(buf, ox, oy, 7, 10, 0xd8e8d0, 255)
    px2(buf, ox, oy, 9, 10, 0xd8e8d0, 255)
    // Legs
    box2(buf, ox, oy, 8, 24, 11, 30, 0x26211e, 255)
    box2(buf, ox, oy, 13, 24, 16, 30, 0x26211e, 255)
    // Forest-emerald cloak & tunic
    box2(buf, ox, oy, 7, 13, 16, 25, 0x133825, 255)
    box2(buf, ox, oy, 8, 14, 15, 23, 0x1f5c3a, 255)
    box2(buf, ox, oy, 9, 15, 13, 19, 0x328a56, 255)
    // Hooded head
    oval2(buf, ox, oy, 11.5, 9.5, 3.6, 3.6, 0x1f5c3a, 255)
    oval2(buf, ox, oy, 11.0, 8.0, 2.2, 1.8, 0x3ba866, 255)
    // Drawn recurve longbow + glowing emerald arrow
    seg2(buf, ox, oy, 18.0, 7.0, 21.0, 16.0, 0.7, 0x8c5e35, 255)
    seg2(buf, ox, oy, 21.0, 16.0, 18.0, 25.0, 0.7, 0x8c5e35, 255)
    seg2(buf, ox, oy, 18.0, 7.0, 18.0, 25.0, 0.4, 0xc8ffd8, 180)
    seg2(buf, ox, oy, 14.0, 16.0, 22.0, 16.0, 0.6, 0x4dff88, 255)
    px2(buf, ox, oy, 22, 16, 0xffffff, 255)
    outlineTile(buf, ox, oy, 48, 64, 0x07040b)
  }

  // Class 3: Sun-Paladin Cleric (gilded bronze-gold heavy armor, sun halo, molten sun warhammer)
  {
    const ox: i32 = SPR_CLASS_X + 144
    const oy: i32 = SPR_CLASS_Y
    // Heavy bronze-gold legs
    box2(buf, ox, oy, 7, 24, 11, 30, 0x4a3820, 255)
    box2(buf, ox, oy, 13, 24, 17, 30, 0x4a3820, 255)
    // Broad gilded plate torso + pauldrons
    box2(buf, ox, oy, 6, 13, 18, 24, 0x6b5028, 255)
    box2(buf, ox, oy, 8, 14, 16, 22, 0xa87e34, 255)
    box2(buf, ox, oy, 9, 15, 14, 18, 0xe8c05a, 255)
    oval2(buf, ox, oy, 6.5, 14.5, 2.8, 2.5, 0xc4953b, 255)
    oval2(buf, ox, oy, 17.5, 14.5, 2.8, 2.5, 0xc4953b, 255)
    // Gilded helm + radiant halo
    oval2(buf, ox, oy, 12.0, 9.5, 3.6, 3.6, 0x9e7730, 255)
    oval2(buf, ox, oy, 11.5, 8.0, 2.0, 1.6, 0xffdf7a, 255)
    oval2(buf, ox, oy, 12.0, 4.5, 3.5, 1.0, 0xffd24d, 255)
    // Sun Warhammer
    seg2(buf, ox, oy, 19.0, 26.0, 19.0, 10.0, 0.7, 0x7a5c32, 255)
    box2(buf, ox, oy, 16, 7, 22, 12, 0xffaa22, 255)
    box2(buf, ox, oy, 17, 8, 21, 11, 0xfff0a8, 255)
    outlineTile(buf, ox, oy, 48, 64, 0x07040b)
  }
}

/** Paint alternate bosses: Lava Leviathan Crab, Void Dragon, Spectral Void Lich (each 128x128). */
const paintAltBosses = (buf: Int32Array): void => {
  // 1. Armored Lava Leviathan Crab at (SPR_CRAB_X, SPR_CRAB_Y)
  {
    const ox: i32 = SPR_CRAB_X
    const oy: i32 = SPR_CRAB_Y
    for (let leg: i32 = 0; leg < 3; leg++) {
      const ly: f64 = 42.0 + toF64(leg) * 5.5
      seg2(buf, ox, oy, 18.0, 38.0, 6.0, ly, 2.0, 0x3b222a, 255)
      seg2(buf, ox, oy, 46.0, 38.0, 58.0, ly, 2.0, 0x3b222a, 255)
    }
    // Armored shell
    oval2(buf, ox, oy, 32.0, 34.0, 20.0, 14.0, 0x3b1f26, 255)
    oval2(buf, ox, oy, 32.0, 32.0, 17.5, 11.5, 0x6b2c32, 255)
    oval2(buf, ox, oy, 29.0, 27.0, 11.0, 5.5, 0x9c4044, 255)
    // Molten cracks on shell
    seg2(buf, ox, oy, 22.0, 34.0, 32.0, 30.0, 0.7, 0xff7014, 255)
    seg2(buf, ox, oy, 32.0, 30.0, 42.0, 34.0, 0.7, 0xff7014, 255)
    // Giant pincers
    oval2(buf, ox, oy, 12.0, 22.0, 8.5, 6.5, 0x8a2c24, 255)
    oval2(buf, ox, oy, 12.0, 21.0, 6.0, 4.0, 0xd44a2a, 255)
    oval2(buf, ox, oy, 52.0, 22.0, 8.5, 6.5, 0x8a2c24, 255)
    oval2(buf, ox, oy, 52.0, 21.0, 6.0, 4.0, 0xd44a2a, 255)
    // Glowing amber eyes
    oval2(buf, ox, oy, 24.0, 22.0, 2.5, 2.5, 0xffaa22, 255)
    oval2(buf, ox, oy, 40.0, 22.0, 2.5, 2.5, 0xffaa22, 255)
    px2(buf, ox, oy, 24, 22, 0xffffff, 255)
    px2(buf, ox, oy, 40, 22, 0xffffff, 255)
    outlineTile(buf, ox, oy, 128, 128, 0x07040b)
  }

  // 2. Void Dragon at (SPR_DRAGON_X, SPR_DRAGON_Y)
  {
    const ox: i32 = SPR_DRAGON_X
    const oy: i32 = SPR_DRAGON_Y
    // Swept volcanic wings
    seg2(buf, ox, oy, 24.0, 28.0, 4.0, 12.0, 3.0, 0x2a1f36, 255)
    seg2(buf, ox, oy, 40.0, 28.0, 60.0, 12.0, 3.0, 0x2a1f36, 255)
    oval2(buf, ox, oy, 14.0, 24.0, 11.0, 7.0, 0x3b264a, 255)
    oval2(buf, ox, oy, 50.0, 24.0, 11.0, 7.0, 0x3b264a, 255)
    seg2(buf, ox, oy, 8.0, 20.0, 20.0, 27.0, 0.7, 0xff5a14, 220)
    seg2(buf, ox, oy, 56.0, 20.0, 44.0, 27.0, 0.7, 0xff5a14, 220)
    // Scaled torso & molten chest
    oval2(buf, ox, oy, 32.0, 38.0, 12.0, 16.0, 0x2d243b, 255)
    oval2(buf, ox, oy, 32.0, 37.0, 9.5, 13.0, 0x47385c, 255)
    glow2(buf, ox, oy, 32.0, 36.0, 7.5, 0xff6a14, 220)
    oval2(buf, ox, oy, 32.0, 36.0, 3.5, 5.5, 0xffcf5a, 255)
    // Horned draconic head
    oval2(buf, ox, oy, 32.0, 17.0, 8.0, 7.5, 0x3e3252, 255)
    seg2(buf, ox, oy, 26.0, 13.0, 18.0, 4.0, 1.5, 0xd8cfc2, 255)
    seg2(buf, ox, oy, 38.0, 13.0, 46.0, 4.0, 1.5, 0xd8cfc2, 255)
    px2(buf, ox, oy, 29, 17, 0xffaa22, 255)
    px2(buf, ox, oy, 35, 17, 0xffaa22, 255)
    outlineTile(buf, ox, oy, 128, 128, 0x07040b)
  }

  // 3. Spectral Void Lich at (SPR_LICH_X, SPR_LICH_Y)
  {
    const ox: i32 = SPR_LICH_X
    const oy: i32 = SPR_LICH_Y
    // Floating tattered void mantle
    oval2(buf, ox, oy, 32.0, 38.0, 14.0, 18.0, 0x201038, 240)
    oval2(buf, ox, oy, 32.0, 36.0, 10.5, 15.0, 0x3c1c6b, 240)
    // Glowing arcane ribcage core
    glow2(buf, ox, oy, 32.0, 34.0, 8.5, 0xb452ff, 220)
    oval2(buf, ox, oy, 32.0, 34.0, 3.5, 5.0, 0xf0c2ff, 255)
    // Crowned skull hood
    oval2(buf, ox, oy, 32.0, 17.0, 8.5, 9.0, 0x2d164f, 255)
    oval2(buf, ox, oy, 32.0, 18.0, 5.5, 6.0, 0x10061c, 255)
    // Iron crown spikes
    seg2(buf, ox, oy, 25.0, 11.0, 23.0, 5.0, 1.0, 0xa892cc, 255)
    seg2(buf, ox, oy, 32.0, 9.0, 32.0, 3.0, 1.1, 0xd8c8f5, 255)
    seg2(buf, ox, oy, 39.0, 11.0, 41.0, 5.0, 1.0, 0xa892cc, 255)
    // Blazing magenta eyes
    px2(buf, ox, oy, 29, 18, 0xff66ff, 255)
    px2(buf, ox, oy, 30, 18, 0xffffff, 255)
    px2(buf, ox, oy, 34, 18, 0xff66ff, 255)
    px2(buf, ox, oy, 35, 18, 0xffffff, 255)
    outlineTile(buf, ox, oy, 128, 128, 0x07040b)
  }
}

/** Paint environment sprites: jagged lava fissure, basalt rock outcrop, gothic cavern pillar. */
const paintEnvironment = (buf: Int32Array): void => {
  // 1. Jagged branching molten lava fissure (96x48 -> 48x24 art pixels) at (SPR_LAVA_X, SPR_LAVA_Y)
  {
    const ox: i32 = SPR_LAVA_X
    const oy: i32 = SPR_LAVA_Y
    // Scorched dark basalt rim
    seg2(buf, ox, oy, 3.0, 13.0, 15.0, 10.0, 2.5, 0x12090e, 230)
    seg2(buf, ox, oy, 15.0, 10.0, 27.0, 14.0, 2.8, 0x12090e, 230)
    seg2(buf, ox, oy, 27.0, 14.0, 44.0, 11.0, 2.4, 0x12090e, 230)
    seg2(buf, ox, oy, 20.0, 11.0, 26.0, 5.0, 1.8, 0x12090e, 210)
    seg2(buf, ox, oy, 29.0, 14.0, 35.0, 20.0, 1.8, 0x12090e, 210)
    // Fiery orange lava body
    seg2(buf, ox, oy, 4.0, 13.0, 15.0, 10.0, 1.3, 0xff4e0a, 255)
    seg2(buf, ox, oy, 15.0, 10.0, 27.0, 14.0, 1.5, 0xff5a12, 255)
    seg2(buf, ox, oy, 27.0, 14.0, 43.0, 11.0, 1.2, 0xff4e0a, 255)
    seg2(buf, ox, oy, 20.0, 11.0, 26.0, 5.5, 0.8, 0xff5a12, 240)
    seg2(buf, ox, oy, 29.0, 14.0, 34.5, 19.5, 0.8, 0xff5a12, 240)
    // White-gold molten core
    seg2(buf, ox, oy, 7.0, 12.2, 15.0, 10.0, 0.55, 0xffe478, 255)
    seg2(buf, ox, oy, 15.0, 10.0, 27.0, 14.0, 0.65, 0xfff2a8, 255)
    seg2(buf, ox, oy, 27.0, 14.0, 40.0, 11.5, 0.55, 0xffe478, 255)
  }

  // 2. Jagged volcanic basalt rock outcrop (64x64 -> 32x32 art pixels) at (SPR_ROCK_X, SPR_ROCK_Y)
  {
    const ox: i32 = SPR_ROCK_X
    const oy: i32 = SPR_ROCK_Y
    oval2(buf, ox, oy, 16.0, 22.0, 12.0, 7.5, 0x1a1421, 255)
    oval2(buf, ox, oy, 13.0, 17.0, 7.5, 9.0, 0x241c2e, 255)
    oval2(buf, ox, oy, 21.0, 19.0, 6.5, 7.0, 0x1e1726, 255)
    // Cool upper stone ridge + warm magma under-glow
    seg2(buf, ox, oy, 8.0, 12.0, 15.0, 9.0, 1.3, 0x4b3d5c, 255)
    seg2(buf, ox, oy, 19.0, 13.0, 24.0, 15.0, 1.0, 0x3e324d, 255)
    seg2(buf, ox, oy, 6.0, 25.0, 26.0, 25.0, 0.7, 0x6b2816, 200)
    outlineTile(buf, ox, oy, 64, 64, 0x07040b)
  }

  // 3. Gothic Ruined Cavern Pillar & Arch (96x128 -> 48x64 art pixels) at (SPR_PILLAR_X, SPR_PILLAR_Y)
  {
    const ox: i32 = SPR_PILLAR_X
    const oy: i32 = SPR_PILLAR_Y
    // Tall dark obsidian stone column with ruined capital & hanging stalactites
    box2(buf, ox, oy, 14, 4, 34, 64, 0x15101c, 255)
    box2(buf, ox, oy, 16, 6, 24, 64, 0x221a2d, 255)
    box2(buf, ox, oy, 17, 8, 19, 60, 0x332742, 220)
    // Gothic horizontal cornices
    box2(buf, ox, oy, 10, 16, 38, 21, 0x1c1526, 255)
    box2(buf, ox, oy, 11, 16, 37, 18, 0x382a47, 255)
    box2(buf, ox, oy, 11, 42, 37, 46, 0x1c1526, 255)
    // Warm volcanic lava reflection up the right edge
    box2(buf, ox, oy, 31, 22, 34, 64, 0x451c16, 170)
    // Hanging cavern stalactites on the sides
    seg2(buf, ox, oy, 6.0, 0.0, 7.0, 14.0, 2.0, 0x140f1a, 255)
    seg2(buf, ox, oy, 42.0, 0.0, 41.0, 18.0, 2.2, 0x140f1a, 255)
  }
}

/** Paint 4 crisp 32x32 (16x16 art pixels) class skill icons for the ARPG action bar. */
const paintSkillIcons = (buf: Int32Array): void => {
  for (let c: i32 = 0; c < 4; c++) {
    const ox: i32 = SPR_ICON_X + c * 32
    const oy: i32 = SPR_ICON_Y
    // Dark beveled icon background
    box2(buf, ox, oy, 0, 0, 16, 16, 0x120d19, 255)
    box2(buf, ox, oy, 1, 1, 15, 15, 0x1e1629, 255)
    if (c === 0) {
      // Warrior: Blazing Crimson Broadsword Cleave
      glow2(buf, ox, oy, 8.0, 8.0, 6.5, 0xff3b24, 150)
      seg2(buf, ox, oy, 3.0, 12.0, 13.0, 2.0, 1.0, 0xf2f4ff, 255)
      seg2(buf, ox, oy, 4.0, 12.0, 13.0, 3.0, 0.5, 0xff7024, 255)
      seg2(buf, ox, oy, 3.0, 9.0, 7.0, 13.0, 0.7, 0xd4a64a, 255)
    } else if (c === 1) {
      // Mage: Purple Arcane Nova
      glow2(buf, ox, oy, 8.0, 8.0, 6.5, 0x9b4dff, 220)
      oval2(buf, ox, oy, 8.0, 8.0, 3.5, 3.5, 0xe0aaff, 255)
      oval2(buf, ox, oy, 8.0, 8.0, 1.6, 1.6, 0xffffff, 255)
    } else if (c === 2) {
      // Ranger: Emerald Arrow Volley
      glow2(buf, ox, oy, 8.0, 8.0, 6.0, 0x24d466, 140)
      seg2(buf, ox, oy, 2.0, 11.0, 13.0, 3.0, 0.7, 0x5eff9a, 255)
      seg2(buf, ox, oy, 3.0, 13.0, 14.0, 6.0, 0.7, 0x5eff9a, 255)
      px2(buf, ox, oy, 13, 3, 0xffffff, 255)
      px2(buf, ox, oy, 14, 6, 0xffffff, 255)
    } else {
      // Cleric: Golden Sun Hammer & Dome
      glow2(buf, ox, oy, 8.0, 8.0, 6.5, 0xffaa22, 180)
      seg2(buf, ox, oy, 4.0, 13.0, 11.0, 6.0, 0.7, 0x9e7438, 255)
      box2(buf, ox, oy, 8, 2, 14, 7, 0xffd04d, 255)
      box2(buf, ox, oy, 9, 3, 13, 6, 0xfff5c0, 255)
    }
  }
}

/** Paint all custom VFX masks and full-color dark-fantasy pixel-art sprites into `buf`. */
export const paintAllArt = (buf: Int32Array): void => {
  paintVfxMasks(buf)
  paintTitan(buf)
  paintHammer(buf)
  paintClasses(buf)
  paintAltBosses(buf)
  paintEnvironment(buf)
  paintSkillIcons(buf)
}
