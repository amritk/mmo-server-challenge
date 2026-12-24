// Fully Textured 3D WebGPU World-Boss Renderer (nish/gfx/pass + nish/gfx/mat4).
// Streams our 3 crisp 256x256 Nano Banana hand-painted terrain textures (Volcanic, Emerald, Voidwood)
// directly from GFX_TEXELS into a GPU storage buffer (3 frames at startup), then samples them in
// TERRAIN_WGSL with true bilinear filtering, dual-scale anti-tiling, luminance bump-mapping,
// boss land corruption, and 3-biome blending — paired with chiseled stone-masonry 3D Runic Aegis
// Cover Monoliths (4 functional LoS barriers) and HDR RGBA16F bloom!
import { mat4LookAt, mat4Multiply, mat4Perspective } from "nish/gfx/mat4"
import {
  GFX_BLEND_ADD,
  GFX_BLEND_NONE,
  GFX_DEPTH_OFF,
  GFX_DEPTH_TEST,
  GFX_DEPTH_TEST_WRITE,
  GFX_FORMAT_RGBA16F,
  GFX_FORMAT_SCENE,
  GFX_LOAD_CLEAR,
  GFX_TARGET_SCENE,
  gfxBind,
  gfxDraw,
  gfxDrawInstanced,
  gfxPass,
  gfxPassPresent,
  gfxPassesReady,
  gfxShader,
  gfxShaderDepth,
  gfxStorage,
  gfxStorageBind,
  gfxStorageWrite,
  gfxTargetScaled,
  gfxTargetScaledDepth,
  gfxUniform,
} from "nish/gfx/pass"
import { GFX_TEXELS, GFX_TEXTURES } from "nish/gfx/texture"
import { BOSS3D_DATA, BOSS3D_META, BOSS3D_TEX, HERO3D_DATA, HERO3D_META, HERO3D_TEX, PROP3D_DATA, PROP3D_META, WORLD_META, WORLD_W } from "./draw"

// Exact 3D height function shared between CPU (sprite placement) and WGSL (terrain + cover monoliths).
export const terrainHeight = (wx: f64, wz: f64, bossX: f64, bossZ: f64, hasBoss: boolean): f64 => {
  let h: f64 =
    Math.sin(wx * 0.0028) * Math.cos(wz * 0.0028) * 34.0 +
    Math.sin(wx * 0.0064 + wz * 0.0046) * 11.0 +
    Math.cos(wx * 0.0015 - wz * 0.0019) * 24.0
  if (hasBoss) {
    const dx: f64 = wx - bossX
    const dz: f64 = wz - bossZ
    const d: f64 = Math.sqrt(dx * dx + dz * dz)
    const flatT: f64 = d < 330.0 ? 1.0 : d > 500.0 ? 0.0 : 1.0 - (d - 330.0) / 170.0
    const flatS: f64 = flatT * flatT * (3.0 - 2.0 * flatT)
    const dais: f64 = d < 72.0 ? 7.0 : d < 92.0 ? 7.0 * (1.0 - (d - 72.0) / 20.0) : 0.0
    const rimDist: f64 = Math.abs(d - 620.0)
    const rimT: f64 = rimDist < 220.0 ? 1.0 - rimDist / 220.0 : 0.0
    const rim: f64 = rimT * rimT * 58.0
    h = h * (1.0 - flatS) + dais * flatS + rim
  }
  return h
}

// ------------------------------------------------------------ WGSL Shaders

const SKY_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VSOut;
  o.pos = vec4(p[vid], 0.9999, 1.0);
  o.uv = p[vid] * 0.5 + 0.5;
  return o;
}

fn hash1(x: f32) -> f32 {
  return fract(sin(x * 127.1) * 43758.5453);
}

fn ridge1(x: f32) -> f32 {
  let i = floor(x);
  let f = fract(x);
  let s = f * f * (3.0 - 2.0 * f);
  return mix(hash1(i), hash1(i + 1.0), s);
}

fn mountain_profile(ang: f32, freq: f32) -> f32 {
  let x = ang * freq;
  return ridge1(x) * 0.55 + ridge1(x * 2.3 + 4.1) * 0.30 + ridge1(x * 5.1 + 9.7) * 0.15;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let t = u.v[4].w;
  let yaw = u.v[5].x;
  let b0 = u.v[5].y;
  let b1 = u.v[5].z;
  let b2 = u.v[5].w;
  let elev = clamp(in.uv.y, 0.0, 1.0);
  let ang = in.uv.x * 1.45 + yaw * 0.85;

  let top0 = vec3(0.032, 0.025, 0.062);
  let mid0 = vec3(0.11, 0.058, 0.098);
  let hor0 = vec3(0.32, 0.115, 0.085);

  let top1 = vec3(0.045, 0.145, 0.285);
  let mid1 = vec3(0.13, 0.28, 0.36);
  let hor1 = vec3(0.36, 0.48, 0.42);

  let top2 = vec3(0.022, 0.018, 0.072);
  let mid2 = vec3(0.082, 0.048, 0.175);
  let hor2 = vec3(0.19, 0.095, 0.29);

  let skyTop = top0 * b0 + top1 * b1 + top2 * b2;
  let skyMid = mid0 * b0 + mid1 * b1 + mid2 * b2;
  let skyHor = hor0 * b0 + hor1 * b1 + hor2 * b2;

  var col = mix(skyHor, skyMid, smoothstep(0.0, 0.42, elev));
  col = mix(col, skyTop, smoothstep(0.35, 0.96, elev));

  // Sun / Blood-Moon / Void-Moon celestial disc + atmospheric halo + subtle volumetric god-rays!
  let sunAng = fract((ang * 0.16) + 0.35) - 0.5;
  let sunElev = 0.56 * b1 + 0.48 * b0 + 0.62 * b2;
  let sdx = sunAng * 3.8;
  let sdy = (elev - sunElev) * 2.2;
  let sdist = length(vec2(sdx, sdy));
  let sunCol = vec3(1.55, 0.48, 0.22) * b0 + vec3(1.55, 1.38, 0.98) * b1 + vec3(0.75, 0.55, 1.65) * b2;
  let disc = smoothstep(0.11, 0.06, sdist);
  let halo = exp(-sdist * 3.2) * 0.42 + exp(-sdist * 1.2) * 0.16;
  let rayAng = atan2(sdy, sdx);
  let rays = (0.5 + 0.5 * sin(rayAng * 10.0 + t * 0.15)) * exp(-sdist * 2.4) * 0.18;
  col = col + sunCol * (disc * 1.15 + halo + rays) * smoothstep(0.12, 0.28, elev);

  // Twinkling stars & shimmering violet aurora ribbons in Twilight Voidwood (b2) and high dusk sky (b0)
  if (b2 > 0.05 || b0 > 0.05) {
    let sp = vec2(ang * 42.0, elev * 38.0);
    let sg = floor(sp);
    let sf = fract(sp) - vec2(0.5);
    let sh = hash1(sg.x * 13.7 + sg.y * 57.3);
    let star = step(0.982, sh) * smoothstep(0.14, 0.03, length(sf)) * (0.55 + 0.45 * sin(t * 2.6 + sh * 40.0)) * smoothstep(0.32, 0.72, elev);
    col = col + vec3(0.85, 0.88, 1.0) * star * (b2 * 0.95 + b0 * 0.35);
    if (b2 > 0.05) {
      let aurW = sin(ang * 2.6 + t * 0.22 + sin(ang * 1.1 - t * 0.12)) * 0.12;
      let aurBand = exp(-pow((elev - 0.64 - aurW) * 11.0, 2.0));
      let aurShim = 0.6 + 0.4 * sin(ang * 9.0 - t * 0.7);
      col = col + mix(vec3(0.20, 0.85, 0.72), vec3(0.68, 0.28, 1.25), smoothstep(0.50, 0.80, elev)) * aurBand * aurShim * b2 * 0.42;
    }
  }

  // 2-layer drifting volumetric cloud banks with sunlit silver/gold rims
  let c1 = mountain_profile(ang + t * 0.005, 2.1);
  let c2 = mountain_profile(ang * 1.65 - t * 0.0035 + elev * 2.4, 3.6);
  let c3 = mountain_profile(ang * 2.8 + t * 0.008 - elev * 1.9, 5.2);
  let cloudBase = smoothstep(0.40, 0.76, c1 * 0.50 + c2 * 0.35 + c3 * 0.15) * smoothstep(0.16, 0.46, elev) * smoothstep(0.96, 0.50, elev);
  let cloudEdge = smoothstep(0.55, 0.84, c1 * 0.45 + c3 * 0.55) * cloudBase;
  let cloudDark = vec3(0.28, 0.12, 0.14) * b0 + vec3(0.52, 0.66, 0.74) * b1 + vec3(0.24, 0.14, 0.42) * b2;
  let cloudLit = vec3(0.85, 0.34, 0.18) * b0 + vec3(1.05, 1.02, 0.94) * b1 + vec3(0.62, 0.38, 0.95) * b2;
  let cloudCol = mix(cloudDark, cloudLit, clamp(cloudEdge * 0.85 + exp(-sdist * 2.0) * 0.55, 0.0, 1.0));
  col = mix(col, cloudCol, cloudBase * 0.48);

  let glow = exp(-pow((elev - 0.14) * 5.2, 2.0));
  let glowCol = vec3(0.72, 0.24, 0.10) * b0 + vec3(0.45, 0.62, 0.46) * b1 + vec3(0.42, 0.22, 0.72) * b2;
  col = col + glowCol * glow * 0.38;

  // Subtle biome ambient motes (rising volcanic embers, golden plains pollen, twilight void spores)
  let mg = floor(vec2(ang * 26.0, (elev - t * 0.025) * 22.0));
  let mh = hash1(mg.x * 31.1 + mg.y * 89.7);
  let mCell = fract(vec2(ang * 26.0, (elev - t * 0.025) * 22.0)) - vec2(0.5);
  let mote = step(0.965, mh) * smoothstep(0.22, 0.04, length(mCell)) * smoothstep(0.08, 0.24, elev) * smoothstep(0.68, 0.30, elev);
  let moteCol = vec3(1.6, 0.55, 0.12) * b0 + vec3(1.1, 1.05, 0.55) * b1 + vec3(0.75, 0.42, 1.5) * b2;
  col = col + moteCol * mote * 0.55;

  // 2 layered distant mountain range & citadel spire silhouettes
  let hFar = 0.22 + mountain_profile(ang + 1.3, 1.8) * 0.24;
  if (elev < hFar) {
    let farCol = vec3(0.14, 0.068, 0.092) * b0 + vec3(0.13, 0.24, 0.25) * b1 + vec3(0.095, 0.055, 0.18) * b2;
    let edge = smoothstep(hFar, hFar - 0.015, elev);
    col = mix(col, farCol, edge * 0.82);
  }
  let spire = smoothstep(0.92, 0.98, ridge1(ang * 3.4 + 2.7)) * 0.09;
  let hNear = 0.14 + mountain_profile(ang * 1.35 + 5.2, 2.6) * 0.17 + spire;
  if (elev < hNear) {
    let nearCol = vec3(0.085, 0.045, 0.068) * b0 + vec3(0.075, 0.155, 0.145) * b1 + vec3(0.058, 0.036, 0.125) * b2;
    let edge = smoothstep(hNear, hNear - 0.012, elev);
    col = mix(col, nearCol, edge * 0.92);
  }

  return vec4(col, 1.0);
}
`

const TERRAIN_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;
// 3 crisp 256x256 Nano Banana hand-painted terrain textures packed as RGBA8 u32s:
//   tile 0 = Volcanic Caldera, tile 1 = Emerald Plains, tile 2 = Twilight Voidwood
@group(0) @binding(6) var<storage, read> texBuf: array<u32>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
}

fn terrain_h(p: vec2<f32>) -> f32 {
  var h = sin(p.x * 0.0028) * cos(p.y * 0.0028) * 34.0
        + sin(p.x * 0.0064 + p.y * 0.0046) * 11.0
        + cos(p.x * 0.0015 - p.y * 0.0019) * 24.0;
  let hasBoss = u.v[6].z;
  if (hasBoss > 0.5) {
    let bp = u.v[6].xy;
    let d = length(p - bp);
    let flatT = clamp(1.0 - (d - 330.0) / 170.0, 0.0, 1.0);
    let flatS = flatT * flatT * (3.0 - 2.0 * flatT);
    let dais = select(select(0.0, 7.0 * (1.0 - (d - 72.0) / 20.0), d < 92.0), 7.0, d < 72.0);
    let rimDist = abs(d - 620.0);
    let rimT = clamp(1.0 - rimDist / 220.0, 0.0, 1.0);
    let rim = rimT * rimT * 58.0;
    h = h * (1.0 - flatS) + dais * flatS + rim;
  }
  return h;
}

fn biome_weights(p: vec2<f32>) -> vec3<f32> {
  let wx = p.x + sin(p.y / 850.0) * 480.0;
  let wy = p.y + cos(p.x / 850.0) * 480.0;
  let s0 = -length(vec2(wx - 7600.0, wy - 2600.0)) / 380.0;
  let s1 = -length(vec2(wx - 5000.0, wy - 7800.0)) / 380.0;
  let s2 = -length(vec2(wx - 2400.0, wy - 2600.0)) / 380.0;
  let sm = max(s0, max(s1, s2));
  let e = exp(vec3(s0 - sm, s1 - sm, s2 - sm));
  return e / (e.x + e.y + e.z);
}

fn hash2(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

fn vnoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash2(i), hash2(i + vec2(1.0, 0.0)), s.x),
    mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), s.x),
    s.y
  );
}

fn fbm(p: vec2<f32>) -> f32 {
  return vnoise(p) * 0.55 + vnoise(p * 2.13 + vec2(11.4, 5.9)) * 0.28 + vnoise(p * 4.41 + vec2(3.7, 17.2)) * 0.17;
}

// Bilinear sampler over a 256x256 Nano Banana painted terrain tile in texBuf (returns linear RGB!)
fn fetch_px(base: u32, x: u32, y: u32) -> vec3<f32> {
  let c = unpack4x8unorm(texBuf[base + ((y & 255u) << 8u) + (x & 255u)]).rgb;
  return c * c;
}

fn sample_tile(tile: u32, uv: vec2<f32>) -> vec3<f32> {
  let base = tile * 65536u;
  let p = fract(uv) * 256.0;
  let ix = u32(floor(p.x));
  let iy = u32(floor(p.y));
  let f = fract(p);
  let c00 = fetch_px(base, ix, iy);
  let c10 = fetch_px(base, ix + 1u, iy);
  let c01 = fetch_px(base, ix, iy + 1u);
  let c11 = fetch_px(base, ix + 1u, iy + 1u);
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}

// Dual-scale rotated anti-tiling sample (kills all tile repetition while keeping crisp painted detail!)
fn sample_biome(tile: u32, wp: vec2<f32>) -> vec3<f32> {
  let uv1 = wp * 0.0052;
  // Rotate second octave by 37 degrees & scale 0.41x so no repeating silhouette ever forms
  let uv2 = vec2(wp.x * 0.0017 - wp.y * 0.0013, wp.x * 0.0013 + wp.y * 0.0017);
  let t1 = sample_tile(tile, uv1);
  let t2 = sample_tile(tile, uv2);
  return mix(t1, t2, 0.36);
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
  let N: u32 = 80u;
  let quad = vid / 6u;
  let corner = vid % 6u;
  let gx = quad % N;
  let gz = quad / N;
  var off = array<vec2<u32>, 6>(
    vec2(0u, 0u), vec2(1u, 0u), vec2(0u, 1u),
    vec2(1u, 0u), vec2(1u, 1u), vec2(0u, 1u)
  );
  let stepSz: f32 = 24.0;
  let halfSpan: f32 = f32(N) * 0.5 * stepSz;
  let center = floor((u.v[5].xy + u.v[5].zw * 420.0) / stepSz) * stepSz;
  let wx = center.x - halfSpan + f32(gx + off[corner].x) * stepSz;
  let wz = center.y - halfSpan + f32(gz + off[corner].y) * stepSz;
  let wy = terrain_h(vec2(wx, wz));

  let eps: f32 = 6.0;
  let hx = terrain_h(vec2(wx + eps, wz)) - terrain_h(vec2(wx - eps, wz));
  let hz = terrain_h(vec2(wx, wz + eps)) - terrain_h(vec2(wx, wz - eps));
  let n = normalize(vec3(-hx, 2.0 * eps, -hz));

  let vp = mat4x4<f32>(u.v[0], u.v[1], u.v[2], u.v[3]);
  var o: VSOut;
  o.worldPos = vec3(wx, wy, wz);
  o.normal = n;
  o.pos = vp * vec4(wx, wy, wz, 1.0);
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let wp = in.worldPos;
  let camPos = u.v[4].xyz;
  let t = u.v[4].w;
  let bw = biome_weights(wp.xz);
  let hasTex = u.v[6].w > 0.5;
  let slope = 1.0 - clamp(in.normal.y, 0.0, 1.0);
  let nMacro = fbm(wp.xz * 0.0085);
  let nMid = fbm(wp.xz * 0.036);

  var albedo = vec3(0.05, 0.06, 0.07);
  var bumpN = in.normal;
  if (hasTex) {
    // Sample only biomes with meaningful weight (> 0.02) for fast GPU execution
    var tCol = vec3(0.0);
    if (bw.x > 0.02) { tCol = tCol + sample_biome(0u, wp.xz) * bw.x; }
    if (bw.y > 0.02) { tCol = tCol + sample_biome(1u, wp.xz) * bw.y; }
    if (bw.z > 0.02) { tCol = tCol + sample_biome(2u, wp.xz) * bw.z; }

    // Derive crisp 3D bump normal from the painted texture's micro-luminance gradient!
    let domTile = select(select(0u, 1u, bw.y >= bw.x && bw.y >= bw.z), 2u, bw.z >= bw.x && bw.z >= bw.y);
    let l0 = dot(tCol, vec3(0.3, 0.6, 0.1));
    let lx = dot(sample_tile(domTile, (wp.xz + vec2(2.5, 0.0)) * 0.0052), vec3(0.3, 0.6, 0.1));
    let lz = dot(sample_tile(domTile, (wp.xz + vec2(0.0, 2.5)) * 0.0052), vec3(0.3, 0.6, 0.1));
    bumpN = normalize(in.normal + vec3((l0 - lx) * 3.8, 0.0, (l0 - lz) * 3.8));

    // Blend rocky cliff strata on steeper slopes + subtle macro lighting variation
    let cliffCol = vec3(0.075, 0.070, 0.085) * bw.x + vec3(0.095, 0.105, 0.092) * bw.y + vec3(0.075, 0.062, 0.125) * bw.z;
    albedo = mix(tCol * (0.78 + 0.36 * nMacro), cliffCol * (0.7 + 0.5 * nMid), smoothstep(0.14, 0.38, slope));
  } else {
    let cVolc = mix(vec3(0.032, 0.034, 0.050), vec3(0.075, 0.070, 0.088), nMacro);
    let cEm = mix(vec3(0.028, 0.085, 0.042), vec3(0.075, 0.155, 0.068), nMacro);
    let cVoid = mix(vec3(0.026, 0.022, 0.064), vec3(0.072, 0.052, 0.135), nMacro);
    albedo = cVolc * bw.x + cEm * bw.y + cVoid * bw.z;
  }

  // Stylized three-point lighting on the bump-mapped painted terrain!
  let sunDir = normalize(vec3(0.42, 0.78, -0.46));
  let ndl = max(dot(bumpN, sunDir), 0.0);
  let ao = clamp(0.70 + wp.y * 0.007, 0.50, 1.12);
  let keyCol = vec3(1.18, 1.05, 1.15) * bw.x + vec3(1.25, 1.28, 1.05) * bw.y + vec3(1.02, 0.92, 1.35) * bw.z;
  let fillCol = vec3(0.24, 0.18, 0.30) * bw.x + vec3(0.22, 0.32, 0.32) * bw.y + vec3(0.20, 0.16, 0.34) * bw.z;
  var col = albedo * ao * (fillCol + keyCol * (0.35 + 0.95 * ndl));

  // Subtle glowing fissures ONLY in deep outer chasms (below y = -18u)
  let chasm = smoothstep(-16.0, -28.0, wp.y);
  let vein = smoothstep(0.56, 0.82, fbm(wp.xz * 0.022 + vec2(t * 0.12, -t * 0.08)));
  let emCol = vec3(1.9, 0.44, 0.08) * bw.x + vec3(0.16, 0.88, 0.95) * bw.y + vec3(1.0, 0.34, 1.95) * bw.z;
  col = col + emCol * chasm * vein * 0.55;

  // Boss Clearing: trampled stone + boss corruption radiating from dais + 4 LoS safe-shadow wedges!
  let hasBoss = u.v[6].z;
  let waveR = u.v[7].z;
  if (hasBoss > 0.5) {
    let bp = u.v[6].xy;
    let rel = wp.xz - bp;
    let d = length(rel);
    let pulse = 0.82 + 0.18 * sin(t * 2.4);

    if (d < 340.0) {
      let corrupt = smoothstep(255.0, 55.0, d + (nMid - 0.5) * 90.0);
      let scorchCol = vec3(0.048, 0.028, 0.035) * bw.x + vec3(0.062, 0.032, 0.095) * bw.y + vec3(0.055, 0.025, 0.105) * bw.z;
      // Preserve painted terrain texture underneath while darkening/corrupting around the boss!
      col = mix(col, col * 0.72 + scorchCol * 0.45, corrupt * 0.75);
      let crackGlow = smoothstep(0.65, 0.82, nMid) * corrupt * 0.48;
      let corrEm = vec3(2.2, 0.55, 0.12) * bw.x + vec3(1.25, 0.40, 2.3) * bw.y + vec3(1.4, 0.44, 2.5) * bw.z;
      col = col + corrEm * crackGlow * pulse;
    }

    let rOuter = exp(-pow((d - 300.0) * 0.30, 2.0)) * 0.38;
    let rDais = exp(-pow((d - 74.0) * 0.28, 2.0)) * 0.72;
    let accent = vec3(1.75, 0.50, 0.14) * bw.x + vec3(0.28, 1.50, 0.82) * bw.y + vec3(1.20, 0.44, 2.05) * bw.z;
    col = col + accent * (rOuter + rDais) * pulse;
    col = col + accent * exp(-d * 0.0085) * 0.18;

    // 4 Runic Aegis Monolith safe-shadow wedges (R = 215u at 45/135/225/315 deg)
    let ax = abs(rel.x);
    let ay = abs(rel.y);
    let diagDist = abs(ax - ay) * 0.70710678;
    let behindPillar = smoothstep(208.0, 222.0, d) * smoothstep(308.0, 292.0, d) * smoothstep(29.0, 22.0, diagDist);
    let shadowBoost = select(0.18, 0.78, waveR > 1.0);
    col = col + vec3(0.18, 0.98, 1.18) * behindPillar * shadowBoost * pulse;

    if (waveR > 1.0) {
      let wd = length(wp.xz - u.v[7].xy);
      let wRing = exp(-pow((wd - waveR) * 0.18, 2.0));
      let wFade = clamp((270.0 - waveR) / 60.0, 0.0, 1.0);
      col = col + vec3(0.32, 2.4, 2.8) * wRing * wFade * (1.0 - behindPillar) * 1.18;
    }
  } else if (waveR > 1.0) {
    let wd = length(wp.xz - u.v[7].xy);
    let wRing = exp(-pow((wd - waveR) * 0.18, 2.0));
    let wFade = clamp((270.0 - waveR) / 60.0, 0.0, 1.0);
    col = col + vec3(0.32, 2.4, 2.8) * wRing * wFade * 1.18;
  }

  let camDist = length(wp - camPos);
  let fog = 1.0 - exp(-pow(camDist * 0.00086, 1.65));
  let fogCol = vec3(0.16, 0.075, 0.088) * bw.x + vec3(0.12, 0.24, 0.23) * bw.y + vec3(0.10, 0.058, 0.18) * bw.z;
  col = mix(col, fogCol, clamp(fog, 0.0, 0.95));
  return vec4(col, 1.0);
}
`

const PILLAR_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;
// 4 Functional Runic Aegis Cover Monoliths: [0] = (wx, wy, wz, scale), [1] = (rotY, waveActive, biome, 0)
@group(0) @binding(6) var<storage, read> inst: array<vec4<f32>>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) part: f32,
  @location(4) waveOn: f32,
  @location(5) biome: f32,
}

fn hash2p(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

fn vnoisep(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash2p(i), hash2p(i + vec2(1.0, 0.0)), s.x),
    mix(hash2p(i + vec2(0.0, 1.0)), hash2p(i + vec2(1.0, 1.0)), s.x),
    s.y
  );
}

@vertex
fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VSOut {
  // Sculpted 3-tier Titan/Hellenic Runic Aegis Cover Monolith (3 boxes = 108 verts):
  //   part 0 (0..35):   Wide stepped stone plinth base (y = 0..10)
  //   part 1 (36..71):  Tapered chiseled ashlar stone monolith body (y = 10..50)
  //   part 2 (72..107): Beveled forged-iron & bronze crown cornice (y = 50..57)
  let d0 = inst[iid * 2u];
  let d1 = inst[iid * 2u + 1u];
  let basePos = d0.xyz;
  let sc = d0.w;
  let rot = d1.x;
  let waveOn = d1.y;
  let biome = d1.z;

  let part = vid / 36u;
  let v = vid % 36u;
  let face = v / 6u;
  let c = v % 6u;

  let hw = select(select(22.0, 17.5, part == 1u), 19.2, part == 2u) * sc;
  let hd = select(select(11.0, 7.2, part == 1u), 8.6, part == 2u) * sc;
  let y0 = select(select(0.0, 10.0, part == 1u), 50.0, part == 2u) * sc;
  let y1 = select(select(10.0, 50.0, part == 1u), 57.0, part == 2u) * sc;

  var quad = array<vec2<f32>, 6>(
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
    vec2(1.0, -1.0),  vec2(1.0, 1.0),  vec2(-1.0, 1.0)
  );
  let q = quad[c];
  let uv = q * 0.5 + 0.5;
  let taper = select(select(1.0, mix(1.0, 0.86, uv.y), part == 1u), mix(0.88, 1.0, uv.y), part == 2u);

  var lp = vec3(0.0, 0.0, 0.0);
  var ln = vec3(0.0, 1.0, 0.0);
  if (face == 0u) {
    lp = vec3(q.x * hw * taper, mix(y0, y1, uv.y), hd * taper);
    ln = vec3(0.0, 0.08, 1.0);
  } else if (face == 1u) {
    lp = vec3(-q.x * hw * taper, mix(y0, y1, uv.y), -hd * taper);
    ln = vec3(0.0, 0.08, -1.0);
  } else if (face == 2u) {
    lp = vec3(hw * taper, mix(y0, y1, uv.y), -q.x * hd * taper);
    ln = vec3(1.0, 0.08, 0.0);
  } else if (face == 3u) {
    lp = vec3(-hw * taper, mix(y0, y1, uv.y), q.x * hd * taper);
    ln = vec3(-1.0, 0.08, 0.0);
  } else if (face == 4u) {
    let capT = select(1.0, 0.86, part == 1u);
    lp = vec3(q.x * hw * capT, y1, q.y * hd * capT);
    ln = vec3(0.0, 1.0, 0.0);
  } else {
    lp = vec3(q.x * hw, y0, -q.y * hd);
    ln = vec3(0.0, -1.0, 0.0);
  }

  let cs = cos(rot);
  let sn = sin(rot);
  let rp = vec3(lp.x * cs - lp.z * sn, lp.y, lp.x * sn + lp.z * cs);
  let rn = normalize(vec3(ln.x * cs - ln.z * sn, ln.y, ln.x * sn + ln.z * cs));
  let wp = basePos + rp;

  let vp = mat4x4<f32>(u.v[0], u.v[1], u.v[2], u.v[3]);
  var o: VSOut;
  o.worldPos = wp;
  o.normal = rn;
  o.uv = uv;
  o.part = f32(part);
  o.waveOn = waveOn;
  o.biome = biome;
  o.pos = vp * vec4(wp, 1.0);
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let t = u.v[4].w;
  let camPos = u.v[4].xyz;
  let sunDir = normalize(vec3(0.42, 0.78, -0.46));

  // Crisp hand-painted ashlar stone masonry + weathered cracks + moss/soot base AO!
  let stoneN1 = vnoisep(in.uv * vec2(7.0, 11.0) + vec2(in.worldPos.x * 0.02));
  let stoneN2 = vnoisep(in.uv * vec2(19.0, 29.0));
  let row = floor(in.uv.y * 5.0);
  let bx = fract(in.uv.x * 2.0 + (row % 2.0) * 0.5);
  let by = fract(in.uv.y * 5.0);
  let mortar = 1.0 - (smoothstep(0.0, 0.06, bx) * smoothstep(0.0, 0.06, 1.0 - bx) * smoothstep(0.0, 0.08, by) * smoothstep(0.0, 0.08, 1.0 - by));
  let blockVar = 0.82 + 0.28 * hash2p(vec2(floor(in.uv.x * 2.0 + (row % 2.0) * 0.5), row));

  // Perturb normal across stone grain & bevels
  let N = normalize(in.normal + vec3((stoneN2 - 0.5) * 0.22, (stoneN1 - 0.5) * 0.18, 0.0));
  let V = normalize(camPos - in.worldPos);
  let ndl = max(dot(N, sunDir), 0.0);
  let rim = pow(1.0 - max(dot(N, V), 0.0), 2.4);

  let isEm = in.biome > 0.5 && in.biome < 1.5;
  let isVoid = in.biome >= 1.5;
  // Biome-matched weathered stone: obsidian-iron (Volcanic), weathered Hellenic marble (Emerald), twilight slate (Voidwood)
  let bodyStone = select(select(vec3(0.11, 0.11, 0.14), vec3(0.32, 0.34, 0.30), isEm), vec3(0.12, 0.10, 0.19), isVoid);
  let trimMetal = select(select(vec3(0.24, 0.17, 0.12), vec3(0.45, 0.38, 0.22), isEm), vec3(0.26, 0.20, 0.34), isVoid);

  var albedo = bodyStone * blockVar * (0.80 + 0.35 * stoneN1) * (1.0 - mortar * 0.55);
  // Metallic forged trim on plinth & crown cornice
  if (in.part < 0.5 || in.part > 1.5) {
    albedo = trimMetal * (0.75 + 0.45 * stoneN2);
  }
  // Edge wear highlight along stone bevels + dark contact AO at base
  let edgeBevel = smoothstep(0.42, 0.49, abs(in.uv.x - 0.5)) + smoothstep(0.42, 0.49, abs(in.uv.y - 0.5));
  albedo = albedo + vec3(0.05) * clamp(edgeBevel, 0.0, 1.0);
  // Subtle emerald moss creeping up the plinth in Emerald Plains
  if (isEm && in.part < 0.5) {
    albedo = mix(albedo, vec3(0.06, 0.18, 0.08), smoothstep(0.75, 0.15, in.uv.y) * stoneN1 * 0.75);
  }
  let baseAO = select(1.0, smoothstep(0.0, 0.45, in.uv.y) * 0.45 + 0.55, in.part < 0.5);

  var col = albedo * baseAO * (0.34 + 0.92 * ndl) + vec3(0.10, 0.26, 0.32) * rim * 0.48;

  // Recessed glowing teal Aegis shield runes carved into the main monolith stone slab
  if (in.part > 0.5 && in.part < 1.5) {
    let rx = abs(in.uv.x - 0.5);
    let ry = in.uv.y;
    let frame = smoothstep(0.39, 0.43, rx) * smoothstep(0.47, 0.43, rx) * smoothstep(0.08, 0.14, ry) * smoothstep(0.92, 0.86, ry);
    let chev1 = smoothstep(0.048, 0.012, abs(ry - 0.62 + rx * 0.72)) * smoothstep(0.30, 0.22, rx);
    let chev2 = smoothstep(0.042, 0.012, abs(ry - 0.44 + rx * 0.72)) * smoothstep(0.24, 0.16, rx);
    let pulse = 0.78 + 0.22 * sin(t * 3.5);
    let boost = select(0.65, 1.65, in.waveOn > 0.5);
    col = col + vec3(0.22, 1.70, 2.15) * (frame * 0.55 + chev1 * 1.15 + chev2 * 0.85) * pulse * boost;
  }

  let camDist = length(in.worldPos - camPos);
  let fog = 1.0 - exp(-pow(camDist * 0.00086, 1.65));
  let fogCol = select(select(vec3(0.16, 0.075, 0.088), vec3(0.12, 0.24, 0.23), isEm), vec3(0.10, 0.058, 0.18), isVoid);
  col = mix(col, fogCol, clamp(fog, 0.0, 0.92));
  return vec4(col, 1.0);
}
`

const BLOOM_WGSL: string = `
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var hdrTex: texture_2d<f32>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VSOut;
  o.pos = vec4(p[vid], 0.0, 1.0);
  o.uv = vec2(p[vid].x * 0.5 + 0.5, 0.5 - p[vid].y * 0.5);
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let d = vec2(0.0045, 0.0080);
  var sum = vec3(0.0);
  let offsets = array<vec2<f32>, 9>(
    vec2(-1.0, -1.0), vec2(0.0, -1.0), vec2(1.0, -1.0),
    vec2(-1.0,  0.0), vec2(0.0,  0.0), vec2(1.0,  0.0),
    vec2(-1.0,  1.0), vec2(0.0,  1.0), vec2(1.0,  1.0)
  );
  for (var i = 0; i < 9; i = i + 1) {
    let c = textureSample(hdrTex, samp, in.uv + offsets[i] * d).rgb;
    let bright = max(c - vec3(0.85), vec3(0.0));
    sum = sum + bright;
  }
  return vec4(sum / 9.0, 1.0);
}
`

const COMP_WGSL: string = `
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var hdrTex: texture_2d<f32>;
@group(0) @binding(2) var bloomTex: texture_2d<f32>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VSOut;
  o.pos = vec4(p[vid], 0.0, 1.0);
  o.uv = vec2(p[vid].x * 0.5 + 0.5, 0.5 - p[vid].y * 0.5);
  return o;
}

fn aces(x: vec3<f32>) -> vec3<f32> {
  let a = 2.51;
  let b = 0.03;
  let c = 2.43;
  let d = 0.59;
  let e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3(0.0), vec3(1.0));
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let hdr = textureSample(hdrTex, samp, in.uv).rgb;
  let bl = textureSample(bloomTex, samp, in.uv).rgb;
  let mapped = aces(hdr + bl * 0.55);
  let gamma = pow(mapped, vec3(1.0 / 2.2));
  return vec4(gamma, 1.0);
}
`

// ------------------------------------------------------------ 3D Volumetric Sky Beacon of Light
// Towering additive HDR pillar of light guiding players from across the 10,000x10,000 continent
// straight to the World Boss (or incoming Rumble site), fading smoothly once you arrive!
const BEACON_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) worldPos: vec3<f32>,
  @location(2) distFade: f32,
  @location(3) isRumble: f32,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
  let bx = u.v[5].x;
  let by = u.v[5].y;
  let bz = u.v[5].z;
  let distFade = u.v[5].w;
  let isRumble = u.v[6].x;

  // 12-sided tall tapering sky-beam cylinder (12 * 6 = 72 verts)
  let seg = vid / 6u;
  let fv = vid % 6u;
  var qx = array<f32, 6>(0.0, 1.0, 1.0, 0.0, 1.0, 0.0);
  var qy = array<f32, 6>(0.0, 0.0, 1.0, 0.0, 1.0, 1.0);
  let uq = qx[fv];
  let vq = qy[fv];

  let a = (f32(seg) + uq) * (6.2831853 / 12.0);
  let r = mix(24.0, 56.0, vq);
  let h = vq * 1150.0;
  let wp = vec3<f32>(bx + cos(a) * r, by - 12.0 + h, bz + sin(a) * r);

  let vp = mat4x4<f32>(u.v[0], u.v[1], u.v[2], u.v[3]);
  var o: VSOut;
  o.pos = vp * vec4(wp, 1.0);
  o.uv = vec2((f32(seg) + uq) / 12.0, vq);
  o.worldPos = wp;
  o.distFade = distFade;
  o.isRumble = isRumble;
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  if (in.distFade <= 0.005) {
    discard;
  }
  let t = u.v[4].w;
  // Swirling upward light ribbons + radiant inner core
  let swirl1 = 0.5 + 0.5 * sin(in.uv.x * 18.84955 + in.uv.y * 22.0 - t * 3.6);
  let swirl2 = 0.5 + 0.5 * sin(in.uv.x * 31.4159 - in.uv.y * 16.0 - t * 2.2);
  let vFade = smoothstep(0.0, 0.06, in.uv.y) * pow(1.0 - in.uv.y, 1.35);
  let pulse = 0.82 + 0.18 * sin(t * 2.8);
  let beamCol = mix(vec3(1.15, 0.52, 1.65), vec3(1.85, 0.58, 0.18), in.isRumble);
  let coreCol = vec3(1.9, 1.75, 1.35);
  let intensity = (0.32 + 0.45 * swirl1 + 0.25 * swirl2) * vFade * pulse * in.distFade;
  let c = mix(beamCol, coreCol, swirl1 * swirl2 * 0.65) * intensity;
  return vec4(c, 1.0);
}
`

// ------------------------------------------------------------ Real 3D KayKit Forest Nature Trees, Pines, Boulders & Crags
// Renders artist-sculpted CC0 KayKit 3D nature meshes (tree_single_A, tree_single_B, rock_single_A, mountain_A)
// with biome tinting (Emerald, Voidwood, Volcanic) and wind sway — up to 4 instanced GPU draw calls!
const PROP3D_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;
// [0..191] = up to 96 prop instances (2 vec4s each); [192..] = packed KayKit nature & building vertices (1 vec4/vert)!
@group(0) @binding(6) var<storage, read> props: array<vec4<f32>>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) col: vec3<f32>,
  @location(3) emissive: vec3<f32>,
  @location(4) pinfo: vec4<f32>, // x = bm, y = isLeaf, z = localY, w = kind
  @location(5) lpos: vec3<f32>,
}

fn hash3p(p: vec3<f32>) -> f32 {
  let q = fract(p * vec3(0.1031, 0.1030, 0.0973));
  let r = q + dot(q, q.yxz + vec3(33.33));
  return fract((r.x + r.y) * r.z);
}

fn vnoise3p(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let n000 = hash3p(i + vec3(0.0, 0.0, 0.0));
  let n100 = hash3p(i + vec3(1.0, 0.0, 0.0));
  let n010 = hash3p(i + vec3(0.0, 1.0, 0.0));
  let n110 = hash3p(i + vec3(1.0, 1.0, 0.0));
  let n001 = hash3p(i + vec3(0.0, 0.0, 1.0));
  let n101 = hash3p(i + vec3(1.0, 0.0, 1.0));
  let n011 = hash3p(i + vec3(0.0, 1.0, 1.0));
  let n111 = hash3p(i + vec3(1.0, 1.0, 1.0));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

@vertex
fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VSOut {
  let vBase = u32(u.v[5].y + 0.5);
  let instOff = u32(u.v[5].z + 0.5);

  let d0 = props[(instOff + iid) * 2u];      // wx, wy, wz, scale
  let d1 = props[(instOff + iid) * 2u + 1u]; // yaw, kind, biome, seed
  let basePos = d0.xyz;
  let sc = d0.w;
  let yaw = d1.x;
  let bm = i32(d1.z + 0.5);
  let t = u.v[4].w;

  let mv = props[192u + vBase + vid];
  let pxy = unpack2x16float(bitcast<u32>(mv.x));
  let pz0 = unpack2x16float(bitcast<u32>(mv.y));
  let np = bitcast<u32>(mv.z);
  let rgb = bitcast<u32>(mv.w);

  var lp = vec3<f32>(pxy.x, pxy.y, pz0.x) * sc;
  let ln = normalize(vec3<f32>(
    f32(np & 255u) / 127.5 - 1.0,
    f32((np >> 8u) & 255u) / 127.5 - 1.0,
    f32((np >> 16u) & 255u) / 127.5 - 1.0
  ));
  let tag = (np >> 24u) & 255u;
  let isLeaf = tag == 1u;
  let isBldg = tag == 2u;
  let rawRgb = vec3<f32>(
    f32(rgb & 255u) / 255.0,
    f32((rgb >> 8u) & 255u) / 255.0,
    f32((rgb >> 16u) & 255u) / 255.0
  );
  var col = pow(rawRgb, vec3(2.2));
  var em = vec3<f32>(0.0);

  // Subtle gentle wind sway on upper foliage (never on buildings!)
  if (isLeaf) {
    let sway = sin(t * 1.5 + basePos.x * 0.012 + basePos.z * 0.012) * max(lp.y - 30.0, 0.0) * 0.025;
    lp.x = lp.x + sway;
  }

  // Biome color grading: buildings get themed banners/roofs & warm lantern windows; nature gets biome foliage!
  if (isBldg) {
    let isRoofBanner = rawRgb.b > rawRgb.r + 0.10 && rawRgb.b > rawRgb.g + 0.04;
    let isWindow = rawRgb.r > 0.72 && rawRgb.g > 0.52 && rawRgb.b < 0.35;
    if (isWindow) {
      em = vec3(1.55, 0.95, 0.32);
    } else if (bm == 0) {
      // Port 8080 Citadel (Volcanic Caldera): obsidian fortress stone + crimson roofs/banners
      col = select(col * vec3(0.45, 0.40, 0.44), vec3(0.62, 0.09, 0.06), isRoofBanner);
    } else if (bm == 1) {
      // Localhost Keep (Emerald Plains): sunlit medieval sandstone + royal emerald-gold banners
      col = select(col * vec3(1.06, 1.02, 0.94), vec3(0.08, 0.44, 0.22), isRoofBanner);
    } else {
      // DNS Sanctum (Twilight Voidwood): moonlit slate + mystic violet roofs/banners
      col = select(col * vec3(0.72, 0.68, 0.88), vec3(0.42, 0.14, 0.78), isRoofBanner);
    }
  } else if (bm == 2) {
    if (isLeaf) {
      col = mix(vec3(0.18, 0.09, 0.42), vec3(0.55, 0.28, 0.90), clamp(lp.y / 140.0, 0.0, 1.0));
      em = vec3(0.22, 0.08, 0.45) * smoothstep(70.0, 150.0, lp.y);
    } else {
      col = col * vec3(0.62, 0.52, 0.85);
    }
  } else if (bm == 0) {
    col = col * vec3(0.32, 0.24, 0.28);
    if (!isLeaf && lp.y < 50.0) {
      em = vec3(0.85, 0.22, 0.04) * smoothstep(45.0, 4.0, lp.y) * 0.45;
    }
  } else if (isLeaf) {
    col = col * vec3(0.92, 1.12, 0.82);
  }

  let cy = cos(yaw);
  let sy = sin(yaw);
  let wp = vec3<f32>(
    basePos.x + lp.x * cy - lp.z * sy,
    basePos.y + lp.y,
    basePos.z + lp.x * sy + lp.z * cy
  );
  let wn = normalize(vec3<f32>(ln.x * cy - ln.z * sy, ln.y, ln.x * sy + ln.z * cy));

  let vp = mat4x4<f32>(u.v[0], u.v[1], u.v[2], u.v[3]);
  var o: VSOut;
  o.pos = vp * vec4(wp, 1.0);
  o.worldPos = wp;
  o.normal = wn;
  o.col = col;
  o.emissive = em;
  o.pinfo = vec4(f32(bm), f32(tag), lp.y, d1.y);
  o.lpos = lp;
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  if (u.v[5].x < 0.5) {
    discard;
  }
  let dist = length(in.worldPos - u.v[4].xyz);
  if (dist < 68.0) {
    discard;
  }

  let bm = i32(in.pinfo.x + 0.5);
  let tag = i32(in.pinfo.y + 0.5);
  let isLeaf = tag == 1;
  let isBldg = tag == 2;
  let ly = in.pinfo.z;
  let isRock = !isBldg && (in.pinfo.w > 0.5 || bm == 0);

  var n = normalize(in.normal);
  var alb = in.col;
  var em = in.emissive;

  if (isBldg) {
    // Crisp medieval stone masonry & timber grain + warm base contact AO!
    let m1 = vnoise3p(in.lpos * 0.14);
    let m2 = vnoise3p(in.lpos * 0.34);
    let baseAO = smoothstep(0.0, 16.0, ly) * 0.28 + 0.72;
    alb = alb * (0.82 + m1 * 0.22 + m2 * 0.14) * baseAO;
    n = normalize(n + vec3((m2 - 0.5) * 0.16, (m1 - 0.5) * 0.12, (m2 - 0.5) * 0.16));
  } else if (isLeaf) {
    // Painterly foliage clusters + sunlit crown tips + dappled underside AO
    let c1 = vnoise3p(in.lpos * 0.085);
    let c2 = vnoise3p(in.lpos * 0.21 + vec3(4.3, 1.7, 2.9));
    let tuft = c1 * 0.65 + c2 * 0.35;
    let tipLight = smoothstep(35.0, 145.0, ly);
    let underAO = smoothstep(-0.65, 0.35, n.y) * 0.38 + 0.62;
    alb = alb * (0.76 + tuft * 0.44) * underAO;
    alb = mix(alb, alb * vec3(1.18, 1.24, 0.85), tipLight * tuft * 0.55);
    n = normalize(n + vec3((c2 - 0.5) * 0.34, (c1 - 0.5) * 0.24, (c2 - 0.5) * 0.34));
  } else if (!isRock) {
    // Stylized vertical wood bark furrows + mossy root base
    let ang = atan2(in.lpos.z, in.lpos.x);
    let barkN = vnoise3p(vec3(ang * 3.5, ly * 0.14, in.lpos.x * 0.05));
    let groove = 0.5 + 0.5 * sin(ang * 14.0 + barkN * 5.0);
    let barkAO = smoothstep(0.0, 26.0, ly) * 0.35 + 0.65;
    alb = alb * (0.68 + groove * 0.34 + barkN * 0.22) * barkAO;
    if (bm == 1 && ly < 22.0) {
      alb = mix(alb, vec3(0.08, 0.24, 0.09), (1.0 - ly / 22.0) * barkN * 0.72);
    }
    n = normalize(n + vec3((groove - 0.5) * 0.25, 0.0, (barkN - 0.5) * 0.25));
  } else {
    // Chiseled boulder / volcanic crag rock strata + moss or magma fissures
    let r1 = vnoise3p(in.lpos * 0.065);
    let r2 = vnoise3p(vec3(in.lpos.x * 0.12, in.lpos.y * 0.24, in.lpos.z * 0.12));
    let strata = 0.5 + 0.5 * sin(in.lpos.y * 0.28 + r1 * 4.2);
    let baseAO = smoothstep(0.0, 18.0, ly) * 0.30 + 0.70;
    alb = alb * (0.72 + strata * 0.24 + r2 * 0.26) * baseAO;
    if (bm == 1 && n.y > 0.35) {
      alb = mix(alb, vec3(0.11, 0.28, 0.10), smoothstep(0.35, 0.75, n.y) * r1 * 0.68);
    } else if (bm == 0) {
      let crack = smoothstep(0.76, 0.90, r2) * smoothstep(75.0, 6.0, ly);
      em = em + vec3(1.55, 0.38, 0.06) * crack * 0.85;
    }
    n = normalize(n + vec3((r2 - 0.5) * 0.28, (strata - 0.5) * 0.18, (r1 - 0.5) * 0.28));
  }

  let sunDir = normalize(vec3(0.42, 0.78, -0.46));
  let viewDir = normalize(u.v[4].xyz - in.worldPos);
  let ndl = max(dot(n, sunDir), 0.0);
  let cel = smoothstep(0.08, 0.28, ndl) * 0.55 + smoothstep(0.48, 0.72, ndl) * 0.35 + ndl * 0.14;
  let hemi = mix(vec3(0.18, 0.22, 0.26), vec3(0.48, 0.52, 0.50), n.y * 0.5 + 0.5);
  let rim = pow(1.0 - max(dot(n, viewDir), 0.0), 2.8);
  let leafRim = select(vec3(0.0), vec3(0.16, 0.22, 0.08) * rim * 0.55, isLeaf && bm == 1);
  var c = min(alb * (hemi + vec3(1.06, 0.98, 0.82) * cel) + leafRim, vec3(0.92)) + em;

  let f = clamp(1.0 - exp(-pow(max(dist - 220.0, 0.0) * 0.00058, 2.0)), 0.0, 0.85);
  var fogCol = vec3(0.16, 0.075, 0.088);
  if (bm == 1) { fogCol = vec3(0.12, 0.24, 0.23); }
  else if (bm == 2) { fogCol = vec3(0.10, 0.058, 0.18); }
  c = mix(c, fogCol, f);
  return vec4(c, 1.0);
}
`

// ------------------------------------------------------------ 3D Smooth Sculpted WoW Heroes (Instanced, Depth-Tested, HDR)
// ------------------------------------------------------------ Real 3D KayKit Adventurers (.glb baked) Heroes
// Renders real artist-sculpted CC0 KayKit 3D meshes (Knight, Mage, Rogue_Hooded, Barbarian) with baked
// hand-painted textures & 6-part bone articulation (legs, arms/weapon, head, torso) in 4 instanced draw calls!
const HERO_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;
// [0..767] = up to 256 hero instances (3 vec4s each); [768..] = packed 3D KayKit vertices (1 vec4/vert)!
@group(0) @binding(6) var<storage, read> heroes: array<vec4<f32>>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) fx: vec3<f32>, // x = ghost, y = swingFlash, z = castA
  @location(4) gear: vec3<f32>, // x = isWeapon, y = localY, z = cls
}

fn fetchKayPx(px: u32, py: u32) -> vec3<f32> {
  let x = min(px, 511u);
  let y = min(py, 511u);
  let idx = y * 512u + x;
  // 512x512 KayKit atlas starts at vec4 index 64768u (768 inst + 64000 verts)!
  let v = heroes[64768u + (idx >> 2u)];
  let lane = idx & 3u;
  let fv = select(select(v.x, v.y, lane == 1u), select(v.z, v.w, lane == 3u), lane >= 2u);
  let p = bitcast<u32>(fv);
  return vec3<f32>(
    f32(p & 255u) / 255.0,
    f32((p >> 8u) & 255u) / 255.0,
    f32((p >> 16u) & 255u) / 255.0
  );
}

fn rotX(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3(v.x, v.y * c - v.z * s, v.y * s + v.z * c);
}

fn rotY(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}

fn rotZ(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3(v.x * c - v.y * s, v.x * s + v.y * c, v.z);
}

@vertex
fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VSOut {
  let vBase = u32(u.v[5].y + 0.5);
  let instOff = u32(u.v[5].z + 0.5);

  let d0 = heroes[(instOff + iid) * 3u];      // wx, wy (ground+jump), wz, yaw
  let d1 = heroes[(instOff + iid) * 3u + 1u]; // cls, walkPhase, swingAmt, castAmt
  let d2 = heroes[(instOff + iid) * 3u + 2u]; // runAmt, sprintAmt, ghost, isSelf

  let mv = heroes[768u + vBase + vid];
  let pxy = unpack2x16float(bitcast<u32>(mv.x));
  let pz0 = unpack2x16float(bitcast<u32>(mv.y));
  let np = bitcast<u32>(mv.z);
  let uv = unpack2x16float(bitcast<u32>(mv.w));

  var lp = vec3<f32>(pxy.x, pxy.y, pz0.x);
  var ln = normalize(vec3<f32>(
    f32(np & 255u) / 127.5 - 1.0,
    f32((np >> 8u) & 255u) / 127.5 - 1.0,
    f32((np >> 16u) & 255u) / 127.5 - 1.0
  ));
  let part = (np >> 24u) & 255u;

  let t = u.v[4].w;
  let cls = i32(d1.x + 0.5);
  let walk = d1.y;
  let sw = d1.z;
  let castA = d1.w;
  let jumpA = max(-d2.x, 0.0);
  let runA = max(d2.x, 0.0);
  let sprA = d2.y;
  let ghost = d2.z;
  let isSelf = d2.w;
  let sc = select(0.92, 1.04, isSelf > 0.5);

  let stride = sin(walk) * runA;
  let idleA = (1.0 - runA) * (1.0 - jumpA);
  let breath = sin(t * 2.5 + d0.x * 0.04 + d0.z * 0.04) * idleA;
  let mageFloat = select(0.0, castA * 2.6, cls == 1);
  let bob = abs(sin(walk)) * runA * (1.4 + sprA * 1.1) + mageFloat;
  let swSin = sin(sw * 3.14159);

  // Articulated 3D skeletal animation per bone group: run, jump tuck, idle sway & class-specific swings!
  if (part == 1u) {
    // Left leg: stride on run, athletic knee tuck on jump!
    let piv = vec3(0.0, 7.6, 0.0);
    let ang = stride * (0.62 + sprA * 0.25) - jumpA * 0.68;
    lp = rotX(lp - piv, ang) + piv;
    ln = rotX(ln, ang);
  } else if (part == 2u) {
    // Right leg: counter-stride on run, trailing tuck on jump!
    let piv = vec3(0.0, 7.6, 0.0);
    let ang = -stride * (0.62 + sprA * 0.25) + jumpA * 0.42;
    lp = rotX(lp - piv, ang) + piv;
    ln = rotX(ln, ang);
  } else if (part == 3u) {
    // Left arm + shield: drop naturally (-55 deg), lift on jump/cast, class-specific guard/bow aim!
    let piv = vec3(3.6, 13.4, 0.0);
    let dropZ = -0.96 * (1.0 - castA * 0.65 - jumpA * 0.52);
    var ang = -stride * 0.45 - castA * 1.05 - jumpA * 0.48 + breath * 0.06;
    if (cls == 1) {
      ang = ang - swSin * 1.10; // Socket Mage: two-handed spell thrust
    } else if (cls == 2) {
      ang = ang - swSin * 1.25; // Packet Ranger: bow-arm raise & aim
    } else {
      ang = ang - swSin * 0.35; // Knight/Cleric: shield brace
    }
    lp = rotX(rotZ(lp - piv, dropZ), ang) + piv;
    ln = rotX(rotZ(ln, dropZ), ang);
  } else if (part == 4u) {
    // Right arm + weapon: drop naturally (+55 deg), class-specific cleave / staff thrust / bow draw!
    let piv = vec3(-3.6, 13.4, 0.0);
    let dropZ = 0.96 * (1.0 - castA * 0.65 - swSin * 0.52 - jumpA * 0.52);
    var ang = stride * 0.45 - castA * 1.25 - jumpA * 0.42 - breath * 0.07;
    if (cls == 2) {
      // Packet Ranger: draw bowstring back then release
      ang = ang - swSin * 0.95;
    } else if (cls == 1) {
      // Socket Mage: crisp forward staff thrust
      ang = ang - swSin * 1.45;
    } else {
      // TCP Knight & Proxy Cleric: dramatic overhead-to-diagonal cleave!
      ang = ang - swSin * 1.80;
    }
    lp = rotX(rotZ(lp - piv, dropZ), ang) + piv;
    ln = rotX(rotZ(ln, dropZ), ang);
  }

  // Idle breathing chest lift + forward sprint lean + class-specific attack torso twist!
  if (lp.y > 7.0) {
    let piv = vec3(0.0, 7.0, 0.0);
    lp.y = lp.y + breath * 0.38;
    let lean = runA * (0.10 + sprA * 0.24) + swSin * 0.18 + jumpA * 0.14;
    if (lean > 0.01) {
      lp = rotX(lp - piv, lean) + piv;
      ln = rotX(ln, lean);
    }
    var twist = 0.0;
    if (swSin > 0.01) {
      if (cls == 0 || cls == 3) {
        // Knight / Cleric: sweeping diagonal cleave torso twist
        twist = (sw - 0.45) * 1.15 * swSin;
      } else if (cls == 2) {
        // Ranger: side-profile bow-draw stance
        twist = -0.45 * swSin;
      }
    }
    if (abs(twist) > 0.01) {
      lp = rotY(lp - piv, twist) + piv;
      ln = rotY(ln, twist);
    }
  }

  lp = (lp + vec3(0.0, bob, 0.0)) * sc;

  // Rotate into world space (+Z is KayKit forward -> yaw = (cos, sin) in XZ!)
  let yaw = d0.w;
  let fwd = vec2<f32>(cos(yaw), sin(yaw));
  let rgt = vec2<f32>(-fwd.y, fwd.x);
  let wp = vec3<f32>(
    d0.x + rgt.x * lp.x + fwd.x * lp.z,
    d0.y + lp.y,
    d0.z + rgt.y * lp.x + fwd.y * lp.z
  );
  let wn = normalize(vec3<f32>(
    rgt.x * ln.x + fwd.x * ln.z,
    ln.y,
    rgt.y * ln.x + fwd.y * ln.z
  ));

  let vp = mat4x4<f32>(u.v[0], u.v[1], u.v[2], u.v[3]);
  var o: VSOut;
  o.pos = vp * vec4(wp, 1.0);
  o.worldPos = wp;
  o.normal = wn;
  o.uv = uv;
  o.fx = vec3(ghost, swSin, castA);
  o.gear = vec3(select(0.0, 1.0, part == 4u), lp.y / max(sc, 0.1), d1.x);
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  if (u.v[5].x < 0.5) {
    discard;
  }
  let n = normalize(in.normal);
  let sunDir = normalize(vec3(0.42, 0.78, -0.46));
  let viewDir = normalize(u.v[4].xyz - in.worldPos);
  let halfDir = normalize(sunDir + viewDir);
  let ndl = max(dot(n, sunDir), 0.0);
  let ndv = max(dot(n, viewDir), 0.0);
  let ndh = max(dot(n, halfDir), 0.0);

  if (in.fx.x > 0.5) {
    let rim = pow(1.0 - ndv, 2.0);
    return vec4(vec3(0.40, 0.65, 1.05) * (0.45 + rim * 1.1), 1.0);
  }

  // Real per-pixel bilinear sampling of the 512x512 KayKit painted texture atlas!
  let fx = clamp(in.uv.x, 0.0, 0.998) * 511.0;
  let fy = clamp(in.uv.y, 0.0, 0.998) * 511.0;
  let x0 = u32(floor(fx));
  let y0 = u32(floor(fy));
  let tx = fract(fx);
  let ty = fract(fy);
  let texCol = mix(
    mix(fetchKayPx(x0, y0), fetchKayPx(x0 + 1u, y0), tx),
    mix(fetchKayPx(x0, y0 + 1u), fetchKayPx(x0 + 1u, y0 + 1u), tx),
    ty
  );
  var base = pow(texCol, vec3(2.2));

  // PBR-lite material detection: steel plate, gilded gold trim, and woven cloth capes/robes!
  let maxC = max(texCol.r, max(texCol.g, texCol.b));
  let minC = min(texCol.r, min(texCol.g, texCol.b));
  let chroma = maxC - minC;
  let isSteel = chroma < 0.14 && maxC > 0.30;
  let isGold = texCol.r > 0.55 && texCol.g > 0.35 && texCol.b < 0.28 && chroma > 0.22;
  let isCloth = chroma > 0.18 && !isGold;

  if (isCloth) {
    // Subtle woven fabric texture & velvet sheen on capes, hoods & wizard robes
    let weave = 0.92 + 0.08 * sin(in.uv.x * 420.0) * sin(in.uv.y * 420.0);
    base = base * weave;
  } else if (isSteel) {
    // Brushed steel plate micro-sheen
    let brush = 0.94 + 0.06 * sin(in.uv.y * 320.0 + in.uv.x * 80.0);
    base = base * brush;
  }

  // Ground contact & waist crease AO so armor plates & boots pop
  let footAO = smoothstep(0.0, 3.2, in.gear.y) * 0.24 + 0.76;
  let cel = smoothstep(0.06, 0.26, ndl) * 0.55 + smoothstep(0.46, 0.72, ndl) * 0.35 + ndl * 0.14;
  let rim = pow(1.0 - ndv, 2.6);
  let hemi = mix(vec3(0.20, 0.22, 0.28), vec3(0.50, 0.52, 0.56), n.y * 0.5 + 0.5);

  var specCol = vec3(1.0, 0.96, 0.88) * pow(ndh, 28.0) * 0.22;
  var rimCol = vec3(0.0);
  if (isSteel) {
    specCol = vec3(1.15, 1.22, 1.35) * pow(ndh, 42.0) * 0.68;
    rimCol = vec3(0.45, 0.58, 0.78) * rim * 0.42;
  } else if (isGold) {
    specCol = vec3(1.45, 1.15, 0.45) * pow(ndh, 36.0) * 0.72;
    rimCol = vec3(0.85, 0.62, 0.20) * rim * 0.35;
  } else if (isCloth) {
    specCol = vec3(0.0);
    rimCol = base * rim * 0.45;
  }

  // Subtle class weapon enchantment glow on right hand / weapon (part == 4), flaring on swings & casts!
  var weapGlow = vec3(0.0);
  if (in.gear.x > 0.5) {
    let cls = i32(in.gear.z + 0.5);
    var ench = vec3(0.35, 0.72, 1.35); // TCP Knight: frost-steel sheen
    if (cls == 1) { ench = vec3(0.85, 0.35, 1.55); }      // Socket Mage: arcane violet
    else if (cls == 2) { ench = vec3(0.28, 1.25, 0.62); } // Packet Ranger: emerald
    else if (cls == 3) { ench = vec3(1.45, 1.05, 0.30); } // Proxy Cleric: holy gold
    weapGlow = ench * rim * (0.35 + in.fx.y * 0.95 + in.fx.z * 0.85);
  }

  let lit = base * footAO * (hemi + vec3(1.06, 0.98, 0.86) * cel) + specCol + rimCol;
  var c = min(lit, vec3(0.96)) * (1.0 + in.fx.y * 0.22 + in.fx.z * 0.20) + weapGlow;

  let dist = length(in.worldPos - u.v[4].xyz);
  let f = clamp(1.0 - exp(-pow(max(dist - 200.0, 0.0) * 0.00062, 2.0)), 0.0, 0.72);
  c = mix(c, vec3(0.14, 0.22, 0.24), f);
  return vec4(c, 1.0);
}
`

// ------------------------------------------------------------ Real 3D KayKit Skeleton Raid Bosses (Depth-Tested, HDR)
// Renders towering 100u-tall CC0 KayKit Skeleton bosses (Warrior+Blade+Shield, Mage+Staff, Rogue+Blade, Minion+Axe+Shield)
// directly inside Pass 1 with real hardware depth-testing against hills, trees, boulders & Aegis cover monoliths!
const BOSS3D_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;
// [0..79999] = packed 3D boss vertices (1 vec4/vert); [80000..96383] = 256x256 RGBA8 boss texture!
@group(0) @binding(6) var<storage, read> bdata: array<vec4<f32>>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) bfx: vec3<f32>, // x = isEye, y = hitFlash, z = enraged
}

fn fetchBossPx(px: u32, py: u32) -> vec3<f32> {
  let x = min(px, 255u);
  let y = min(py, 255u);
  let idx = y * 256u + x;
  let v = bdata[80000u + (idx >> 2u)];
  let lane = idx & 3u;
  let fv = select(select(v.x, v.y, lane == 1u), select(v.z, v.w, lane == 3u), lane >= 2u);
  let p = bitcast<u32>(fv);
  return vec3<f32>(
    f32(p & 255u) / 255.0,
    f32((p >> 8u) & 255u) / 255.0,
    f32((p >> 16u) & 255u) / 255.0
  );
}

fn bRotX(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3(v.x, v.y * c - v.z * s, v.y * s + v.z * c);
}

fn bRotZ(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3(v.x * c - v.y * s, v.x * s + v.y * c, v.z);
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
  let t = u.v[4].w;
  let vBase = u32(u.v[6].x + 0.5);
  let enraged = u.v[6].z;
  let slam = u.v[6].w;
  let hitFlash = u.v[7].x;
  let collapse = u.v[7].y;

  let mv = bdata[vBase + vid];
  let pxy = unpack2x16float(bitcast<u32>(mv.x));
  let pz0 = unpack2x16float(bitcast<u32>(mv.y));
  let np = bitcast<u32>(mv.z);
  let uv = unpack2x16float(bitcast<u32>(mv.w));

  var lp = vec3<f32>(pxy.x, pxy.y, pz0.x);
  var ln = normalize(vec3<f32>(
    f32(np & 255u) / 127.5 - 1.0,
    f32((np >> 8u) & 255u) / 127.5 - 1.0,
    f32((np >> 16u) & 255u) / 127.5 - 1.0
  ));
  let part = (np >> 24u) & 255u;

  let alive = 1.0 - step(0.5, collapse);
  let breath = sin(t * (2.2 + enraged * 1.8)) * alive;
  let slamSin = sin(slam * 3.14159) * alive;

  // Drop arms naturally from T-pose, raise high on slam/cast!
  if (part == 3u) {
    let piv = vec3(15.5, 58.0, 0.0);
    let dropZ = -0.82 * (1.0 - slamSin * 0.72);
    let ang = -0.18 + breath * 0.08 - slamSin * 1.15;
    lp = bRotX(bRotZ(lp - piv, dropZ), ang) + piv;
    ln = bRotX(bRotZ(ln, dropZ), ang);
  } else if (part == 4u) {
    let piv = vec3(-15.5, 58.0, 0.0);
    let dropZ = 0.82 * (1.0 - slamSin * 0.78);
    let ang = -0.22 - breath * 0.08 - slamSin * 1.55;
    lp = bRotX(bRotZ(lp - piv, dropZ), ang) + piv;
    ln = bRotX(bRotZ(ln, dropZ), ang);
  }

  // Menacing breathing bob + death collapse forward
  if (lp.y > 32.0) {
    lp.y = lp.y + breath * 1.8;
  }
  if (collapse > 0.01) {
    let fallAng = collapse * 1.38;
    lp = bRotX(lp, fallAng);
    ln = bRotX(ln, fallAng);
    lp.y = max(lp.y - collapse * 12.0, 1.5);
  }

  let yaw = u.v[5].w;
  let fwd = vec2<f32>(cos(yaw), sin(yaw));
  let rgt = vec2<f32>(-fwd.y, fwd.x);
  let wp = vec3<f32>(
    u.v[5].x + rgt.x * lp.x + fwd.x * lp.z,
    u.v[5].y + lp.y,
    u.v[5].z + rgt.y * lp.x + fwd.y * lp.z
  );
  let wn = normalize(vec3<f32>(
    rgt.x * ln.x + fwd.x * ln.z,
    ln.y,
    rgt.y * ln.x + fwd.y * ln.z
  ));

  let vp = mat4x4<f32>(u.v[0], u.v[1], u.v[2], u.v[3]);
  var o: VSOut;
  o.pos = vp * vec4(wp, 1.0);
  o.worldPos = wp;
  o.normal = wn;
  o.uv = uv;
  o.bfx = vec3(select(0.0, 1.0, part == 5u), hitFlash, enraged);
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let arch = i32(u.v[6].y + 0.5);
  let phase = u.v[7].z;
  let collapse = u.v[7].y;
  let t = u.v[4].w;

  // Bilinear sample from 256x256 KayKit Skeleton texture
  let fu = clamp(in.uv.x, 0.0, 0.999) * 255.0;
  let fv = clamp(in.uv.y, 0.0, 0.999) * 255.0;
  let x0 = u32(floor(fu));
  let y0 = u32(floor(fv));
  let x1 = min(x0 + 1u, 255u);
  let y1 = min(y0 + 1u, 255u);
  let tx = fract(fu);
  let ty = fract(fv);
  let c00 = fetchBossPx(x0, y0);
  let c10 = fetchBossPx(x1, y0);
  let c01 = fetchBossPx(x0, y1);
  let c11 = fetchBossPx(x1, y1);
  var alb = mix(mix(c00, c10, tx), mix(c01, c11, tx), ty);
  alb = pow(alb, vec3(2.2));

  // Archetype elemental palette & HDR rim/eye glow
  var glowCol = vec3(1.8, 0.45, 0.12); // 0: Molten Magma Warlord
  if (arch == 1) {
    glowCol = vec3(0.85, 0.30, 1.95);  // 1: Spectral Void Lich
    alb = alb * vec3(0.85, 0.80, 1.15);
  } else if (arch == 2) {
    glowCol = vec3(0.25, 1.75, 0.85);  // 2: Shadow Packet Reaper
    alb = alb * vec3(0.75, 1.05, 0.88);
  } else if (arch == 3) {
    glowCol = vec3(1.95, 0.25, 0.35);  // 3: Iron Thundering Juggernaut
    alb = alb * vec3(1.12, 0.85, 0.80);
  }

  let n = normalize(in.normal);
  let sunDir = normalize(vec3(0.42, 0.78, -0.46));
  let viewDir = normalize(u.v[4].xyz - in.worldPos);
  let halfDir = normalize(sunDir + viewDir);
  let ndl = max(dot(n, sunDir), 0.0);
  let ndh = max(dot(n, halfDir), 0.0);
  let cel = smoothstep(0.08, 0.28, ndl) * 0.56 + smoothstep(0.50, 0.75, ndl) * 0.34 + ndl * 0.14;
  let hemi = mix(vec3(0.20, 0.16, 0.26), vec3(0.56, 0.52, 0.50), n.y * 0.5 + 0.5);
  let rim = pow(1.0 - max(dot(n, viewDir), 0.0), 2.8);

  // Add weathered bone/cloth weave & metallic specular on dark iron armor/blades
  let weave = 0.93 + 0.07 * sin(in.uv.x * 360.0) * sin(in.uv.y * 360.0);
  let spec = pow(ndh, 34.0) * 0.38;
  var c = alb * weave * (hemi + vec3(1.10, 0.98, 0.84) * cel) + vec3(1.05, 0.98, 0.92) * spec;
  let rageBoost = 1.0 + in.bfx.z * 0.85 + phase * 0.22;
  let pulse = 0.82 + 0.18 * sin(t * (3.5 + in.bfx.z * 3.0));
  c = c + glowCol * rim * 0.45 * rageBoost * pulse * (1.0 - collapse * 0.85);

  // Blazing HDR eyes!
  if (in.bfx.x > 0.5 && collapse < 0.5) {
    c = glowCol * (1.65 + in.bfx.z * 0.9) * pulse;
  }
  // Hit flash & death desaturation
  c = mix(c, vec3(1.6, 1.45, 1.35), clamp(in.bfx.y * 0.75, 0.0, 0.75));
  if (collapse > 0.01) {
    let g = dot(c, vec3(0.3, 0.59, 0.11));
    c = mix(c, vec3(g * 0.55), collapse * 0.75);
  }

  // Distance fog matching world terrain
  let dist = length(in.worldPos - u.v[4].xyz);
  let f = clamp(1.0 - exp(-pow(max(dist - 360.0, 0.0) * 0.00052, 1.85)), 0.0, 0.78);
  c = mix(c, vec3(0.14, 0.11, 0.19), f);
  return vec4(c, 1.0);
}
`

// ------------------------------------------------------------ 3D Renderer State

const MAX_PILLARS: i32 = 8
const MAX_HERO3D: i32 = 256
const MAX_PROP3D: i32 = 96
const TILE_PIXELS: i32 = 65536
const PROP_INST_BYTES: i32 = MAX_PROP3D * 32
const PROP_MESH_MAX_FLOATS: i32 = 160000
const HERO_INST_BYTES: i32 = MAX_HERO3D * 48
const HERO_MESH_MAX_FLOATS: i32 = 256000
const HERO_TEX_OFFSET_BYTES: i32 = HERO_INST_BYTES + HERO_MESH_MAX_FLOATS * 4
const BOSS_MESH_MAX_FLOATS: i32 = 320000
const BOSS_TEX_OFFSET_BYTES: i32 = BOSS_MESH_MAX_FLOATS * 4

export class World3D {
  hdrTarget: i32 = -1
  bloomTarget: i32 = -1
  skyShader: i32 = -1
  terrainShader: i32 = -1
  pillarShader: i32 = -1
  propShader: i32 = -1
  heroShader: i32 = -1
  bossShader: i32 = -1
  beaconShader: i32 = -1
  bloomShader: i32 = -1
  compShader: i32 = -1
  pillarBuf: i32 = -1
  propBuf: i32 = -1
  heroBuf: i32 = -1
  bossBuf: i32 = -1
  texBuf: i32 = -1
  texUploaded: i32 = 0
  heroMeshUploaded: i32 = 0
  heroTexUploaded: i32 = 0
  heroMeshReady: boolean = false
  propMeshUploaded: i32 = 0
  propMeshReady: boolean = false
  bossMeshUploaded: i32 = 0
  bossTexUploaded: boolean = false
  bossMeshReady: boolean = false
  bossActive: boolean = false
  bossWX: f64 = 0.0
  bossWY: f64 = 0.0
  bossWZ: f64 = 0.0
  bossYaw: f64 = 0.0
  bossArch: i32 = 0
  bossPhase: f64 = 0.0
  bossEnraged: f64 = 0.0
  bossSlam: f64 = 0.0
  bossHitFlash: f64 = 0.0
  bossCollapse: f64 = 0.0
  heroCount: i32 = 0
  propCount: i32 = 0
  propDirty: boolean = true
  ready: boolean = false

  proj: Float32Array
  view: Float32Array
  vp: Float32Array
  instData: Float32Array
  propData: Float32Array
  propSorted: Float32Array
  pOff: Int32Array
  pCnt: Int32Array
  heroData: Float32Array
  heroSorted: Float32Array
  clsOff: Int32Array
  clsCnt: Int32Array
  uploadChunk: Float32Array

  eyeX: f64 = 5000.0
  eyeY: f64 = 150.0
  eyeZ: f64 = 5200.0
  vpReady: boolean = false

  constructor() {
    this.proj = new Float32Array(16)
    this.view = new Float32Array(16)
    this.vp = new Float32Array(16)
    this.instData = new Float32Array(MAX_PILLARS * 8)
    this.propData = new Float32Array(MAX_PROP3D * 8)
    this.propSorted = new Float32Array(MAX_PROP3D * 8)
    this.pOff = new Int32Array(8)
    this.pCnt = new Int32Array(8)
    this.heroData = new Float32Array(MAX_HERO3D * 12)
    this.heroSorted = new Float32Array(MAX_HERO3D * 12)
    this.clsOff = new Int32Array(4)
    this.clsCnt = new Int32Array(4)
    this.uploadChunk = new Float32Array(TILE_PIXELS)
  }

  clearProps(): void {
    this.propCount = 0
    this.propDirty = true
  }

  pushProp(wx: f64, wy: f64, wz: f64, scale: f64, yaw: f64, kind: i32, biome: i32, seed: f64): void {
    if (this.propCount >= MAX_PROP3D) {
      return
    }
    const o: i32 = this.propCount * 8
    this.propData[o] = toF32(wx)
    this.propData[o + 1] = toF32(wy)
    this.propData[o + 2] = toF32(wz)
    this.propData[o + 3] = toF32(scale)
    this.propData[o + 4] = toF32(yaw)
    this.propData[o + 5] = toF32(kind)
    this.propData[o + 6] = toF32(biome)
    this.propData[o + 7] = toF32(seed)
    this.propCount = this.propCount + 1
  }

  clearHeroes(): void {
    this.heroCount = 0
  }

  pushHero(
    wx: f64,
    wy: f64,
    wz: f64,
    yaw: f64,
    cls: i32,
    walk: f64,
    swing: f64,
    castAmt: f64,
    runAmt: f64,
    sprintAmt: f64,
    ghost: boolean,
    isSelf: boolean
  ): void {
    if (this.heroCount >= MAX_HERO3D) {
      return
    }
    const o: i32 = this.heroCount * 12
    this.heroData[o] = toF32(wx)
    this.heroData[o + 1] = toF32(wy)
    this.heroData[o + 2] = toF32(wz)
    this.heroData[o + 3] = toF32(yaw)
    this.heroData[o + 4] = toF32(cls)
    this.heroData[o + 5] = toF32(walk)
    this.heroData[o + 6] = toF32(swing)
    this.heroData[o + 7] = toF32(castAmt)
    this.heroData[o + 8] = toF32(runAmt)
    this.heroData[o + 9] = toF32(sprintAmt)
    this.heroData[o + 10] = toF32(ghost ? 1.0 : 0.0)
    this.heroData[o + 11] = toF32(isSelf ? 1.0 : 0.0)
    this.heroCount = this.heroCount + 1
  }

  setBoss(
    active: boolean,
    wx: f64,
    wy: f64,
    wz: f64,
    yaw: f64,
    arch: i32,
    phase: f64,
    enraged: f64,
    slam: f64,
    hitFlash: f64,
    collapse: f64
  ): void {
    this.bossActive = active
    this.bossWX = wx
    this.bossWY = wy
    this.bossWZ = wz
    this.bossYaw = yaw
    this.bossArch = arch & 3
    this.bossPhase = phase
    this.bossEnraged = enraged
    this.bossSlam = slam
    this.bossHitFlash = hitFlash
    this.bossCollapse = collapse
  }

  /** True if a terrain hill/ridge blocks line-of-sight from the 3D camera to world point (tx, ty, tz). */
  isOccludedByTerrain(tx: f64, ty: f64, tz: f64, bossX: f64, bossZ: f64, hasBoss: boolean): boolean {
    if (!this.vpReady) {
      return false
    }
    const dx: f64 = tx - this.eyeX
    const dy: f64 = ty - this.eyeY
    const dz: f64 = tz - this.eyeZ
    const dist2: f64 = dx * dx + dz * dz
    if (dist2 < 120.0 * 120.0) {
      return false
    }
    for (let i: i32 = 1; i <= 11; i++) {
      const f: f64 = toF64(i) / 12.0
      const sx: f64 = this.eyeX + dx * f
      const sy: f64 = this.eyeY + dy * f
      const sz: f64 = this.eyeZ + dz * f
      if (terrainHeight(sx, sz, bossX, bossZ, hasBoss) > sy + 3.0) {
        return true
      }
    }
    return false
  }

  setup(): void {
    this.hdrTarget = gfxTargetScaledDepth(1, GFX_FORMAT_RGBA16F)
    this.bloomTarget = gfxTargetScaled(2, GFX_FORMAT_RGBA16F)
    this.skyShader = gfxShaderDepth(SKY_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_OFF)
    this.terrainShader = gfxShaderDepth(TERRAIN_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_TEST_WRITE)
    this.pillarShader = gfxShaderDepth(PILLAR_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_TEST_WRITE)
    this.propShader = gfxShaderDepth(PROP3D_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_TEST_WRITE)
    this.heroShader = gfxShaderDepth(HERO_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_TEST_WRITE)
    this.bossShader = gfxShaderDepth(BOSS3D_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_TEST_WRITE)
    this.beaconShader = gfxShaderDepth(BEACON_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_ADD, GFX_DEPTH_TEST)
    this.bloomShader = gfxShader(BLOOM_WGSL, GFX_FORMAT_RGBA16F)
    this.compShader = gfxShader(COMP_WGSL, GFX_FORMAT_SCENE)
    this.pillarBuf = gfxStorage(MAX_PILLARS * 32)
    this.propBuf = gfxStorage(PROP_INST_BYTES + PROP_MESH_MAX_FLOATS * 4)
    this.heroBuf = gfxStorage(HERO_TEX_OFFSET_BYTES + 512 * 512 * 4)
    this.bossBuf = gfxStorage(BOSS_TEX_OFFSET_BYTES + 256 * 256 * 4)
    this.texBuf = gfxStorage(3 * TILE_PIXELS * 4)
    this.ready = this.hdrTarget >= 0 && this.terrainShader >= 0 && this.propShader >= 0 && this.heroShader >= 0 && this.bossShader >= 0 && this.compShader >= 0 && this.texBuf >= 0
  }

  /** Streams 3 terrain tiles, then KayKit 3D meshes (~4 frames), then 512x512 KayKit texture atlas (4 frames). */
  pumpTerrainUpload(): boolean {
    if (this.texUploaded < 3 && WORLD_META[1] !== 0) {
      const worldTexId: i32 = WORLD_META[0]
      const first: i32 = GFX_TEXTURES[1 + 4 * worldTexId]
      const tile: i32 = this.texUploaded
      const xOff: i32 = tile * 256
      const chunk: Float32Array = this.uploadChunk
      let dst: i32 = 0
      for (let y: i32 = 0; y < 256; y++) {
        const rowBase: i32 = first + (256 + y) * WORLD_W + xOff
        for (let x: i32 = 0; x < 256; x++) {
          chunk[dst] = bitsToF32(GFX_TEXELS[rowBase + x])
          dst = dst + 1
        }
      }
      gfxStorageWrite(this.texBuf, tile * TILE_PIXELS * 4, chunk, TILE_PIXELS)
      this.texUploaded = tile + 1
      return true
    }
    if (!this.heroMeshReady && HERO3D_META[9] !== 0) {
      const totalWords: i32 = HERO3D_META[8]
      const startW: i32 = this.heroMeshUploaded
      if (startW < totalWords) {
        const rem: i32 = totalWords - startW
        const cnt: i32 = rem < TILE_PIXELS ? rem : TILE_PIXELS
        const chunk: Float32Array = this.uploadChunk
        for (let i: i32 = 0; i < cnt; i++) {
          chunk[i] = bitsToF32(HERO3D_DATA[startW + i])
        }
        gfxStorageWrite(this.heroBuf, HERO_INST_BYTES + startW * 4, chunk, cnt)
        this.heroMeshUploaded = startW + cnt
        return true
      }
      if (this.heroTexUploaded < 4 && HERO3D_META[10] !== 0) {
        const part: i32 = this.heroTexUploaded
        const startPx: i32 = part * TILE_PIXELS
        const chunk: Float32Array = this.uploadChunk
        for (let i: i32 = 0; i < TILE_PIXELS; i++) {
          chunk[i] = bitsToF32(HERO3D_TEX[startPx + i])
        }
        gfxStorageWrite(this.heroBuf, HERO_TEX_OFFSET_BYTES + startPx * 4, chunk, TILE_PIXELS)
        this.heroTexUploaded = part + 1
        if (this.heroTexUploaded >= 4) {
          this.heroMeshReady = true
        }
        return true
      }
    }
    if (!this.propMeshReady && PROP3D_META[17] !== 0) {
      const pw: i32 = PROP3D_META[16]
      const startW: i32 = this.propMeshUploaded
      if (startW < pw) {
        const rem: i32 = pw - startW
        const cnt: i32 = rem < TILE_PIXELS ? rem : TILE_PIXELS
        const chunk: Float32Array = this.uploadChunk
        for (let i: i32 = 0; i < cnt; i++) {
          chunk[i] = bitsToF32(PROP3D_DATA[startW + i])
        }
        gfxStorageWrite(this.propBuf, PROP_INST_BYTES + startW * 4, chunk, cnt)
        this.propMeshUploaded = startW + cnt
        if (this.propMeshUploaded >= pw) {
          this.propMeshReady = true
        }
        return true
      }
      this.propMeshReady = true
    }
    if (!this.bossMeshReady && BOSS3D_META[9] !== 0) {
      const totalWords: i32 = BOSS3D_META[8]
      const startW: i32 = this.bossMeshUploaded
      if (startW < totalWords) {
        const rem: i32 = totalWords - startW
        const cnt: i32 = rem < TILE_PIXELS ? rem : TILE_PIXELS
        const chunk: Float32Array = this.uploadChunk
        for (let i: i32 = 0; i < cnt; i++) {
          chunk[i] = bitsToF32(BOSS3D_DATA[startW + i])
        }
        gfxStorageWrite(this.bossBuf, startW * 4, chunk, cnt)
        this.bossMeshUploaded = startW + cnt
        return true
      }
      if (!this.bossTexUploaded && BOSS3D_META[10] !== 0) {
        const chunk: Float32Array = this.uploadChunk
        for (let i: i32 = 0; i < TILE_PIXELS; i++) {
          chunk[i] = bitsToF32(BOSS3D_TEX[i])
        }
        gfxStorageWrite(this.bossBuf, BOSS_TEX_OFFSET_BYTES, chunk, TILE_PIXELS)
        this.bossTexUploaded = true
        this.bossMeshReady = true
        return true
      }
    }
    return false
  }

  updateCamera(
    myX: f64,
    myZ: f64,
    fwdX: f64,
    fwdZ: f64,
    camPitch: f64,
    camDist: f64,
    bossX: f64,
    bossZ: f64,
    hasBoss: boolean,
    aspect: f64
  ): void {
    const myH: f64 = terrainHeight(myX, myZ, bossX, bossZ, hasBoss)
    const horiz: f64 = camDist * Math.cos(camPitch)
    const vert: f64 = camDist * Math.sin(camPitch) + 14.0
    this.eyeX = myX - fwdX * horiz
    this.eyeZ = myZ - fwdZ * horiz
    const eyeGround: f64 = terrainHeight(this.eyeX, this.eyeZ, bossX, bossZ, hasBoss)
    const wantEyeY: f64 = myH + vert
    this.eyeY = wantEyeY > eyeGround + 14.0 ? wantEyeY : eyeGround + 14.0
    const atX: f64 = myX + fwdX * 150.0
    const atZ: f64 = myZ + fwdZ * 150.0
    const atY: f64 = myH + 20.0 - (camPitch - 0.28) * 58.0
    const asp: f64 = aspect > 0.2 ? aspect : 1.77
    mat4Perspective(this.proj, toF32(0.95), toF32(asp), toF32(8.0), toF32(3200.0))
    mat4LookAt(
      this.view,
      toF32(this.eyeX),
      toF32(this.eyeY),
      toF32(this.eyeZ),
      toF32(atX),
      toF32(atY),
      toF32(atZ)
    )
    mat4Multiply(this.vp, this.proj, this.view)
    this.vpReady = true
  }

  clipW(wx: f64, wy: f64, wz: f64): f64 {
    const vp = this.vp
    return toF64(vp[3]) * wx + toF64(vp[7]) * wy + toF64(vp[11]) * wz + toF64(vp[15])
  }

  screenX(wx: f64, wy: f64, wz: f64, vw: f64): f64 {
    const vp = this.vp
    const cx: f64 = toF64(vp[0]) * wx + toF64(vp[4]) * wy + toF64(vp[8]) * wz + toF64(vp[12])
    const cw: f64 = this.clipW(wx, wy, wz)
    const w: f64 = cw > 1.0 ? cw : 1.0
    return (cx / w * 0.5 + 0.5) * vw
  }

  screenY(wx: f64, wy: f64, wz: f64, vh: f64): f64 {
    const vp = this.vp
    const cy: f64 = toF64(vp[1]) * wx + toF64(vp[5]) * wy + toF64(vp[9]) * wz + toF64(vp[13])
    const cw: f64 = this.clipW(wx, wy, wz)
    const w: f64 = cw > 1.0 ? cw : 1.0
    return (0.5 - cy / w * 0.5) * vh
  }

  renderScene(
    myX: f64,
    myZ: f64,
    fwdX: f64,
    fwdZ: f64,
    camYaw: f64,
    timeSec: f64,
    b0: f64,
    b1: f64,
    b2: f64,
    bossX: f64,
    bossZ: f64,
    hasBoss: boolean,
    arenaBiome: i32,
    waveX: f64,
    waveZ: f64,
    waveR: f64
  ): void {
    if (!this.ready || !this.vpReady || !gfxPassesReady()) {
      return
    }

    // Stream 1 of the 3 Nano Banana terrain textures per frame (3 frames total at startup).
    // Stay strictly within GFX_MAX_WRITE_FLOATS (65536) per frame!
    const uploadingTex: boolean = this.pumpTerrainUpload()

    let nInst: i32 = 0
    if (hasBoss && !uploadingTex) {
      const bdx: f64 = bossX - myX
      const bdz: f64 = bossZ - myZ
      if (bdx * bdx + bdz * bdz < 1150.0 * 1150.0) {
        for (let k: i32 = 0; k < 4; k++) {
          const ang: f64 = 0.78539816 + toF64(k) * 1.57079633
          const px: f64 = bossX + Math.cos(ang) * 215.0
          const pz: f64 = bossZ + Math.sin(ang) * 215.0
          const py: f64 = terrainHeight(px, pz, bossX, bossZ, true) - 1.5
          const o: i32 = nInst * 8
          this.instData[o] = toF32(px)
          this.instData[o + 1] = toF32(py)
          this.instData[o + 2] = toF32(pz)
          this.instData[o + 3] = toF32(1.75)
          this.instData[o + 4] = toF32(-ang + 1.57079633)
          this.instData[o + 5] = toF32(waveR > 1.0 ? 1.0 : 0.0)
          this.instData[o + 6] = toF32(arenaBiome)
          this.instData[o + 7] = toF32(0.0)
          nInst = nInst + 1
        }
        gfxStorageWrite(this.pillarBuf, 0, this.instData, nInst * 8)
      }
    }
    if (this.propCount > 0 && this.propDirty && !uploadingTex) {
      // Bucket 3D props into 8 KayKit mesh types: 0=Oak, 1=Pine, 2=Boulder, 3=Crag, 4=Castle, 5=Tavern, 6=Cottage, 7=Tower
      for (let k: i32 = 0; k < 8; k++) {
        this.pCnt[k] = 0
      }
      for (let i: i32 = 0; i < this.propCount; i++) {
        const o: i32 = i * 8
        const kind: i32 = toI32(this.propData[o + 5])
        const bm: i32 = toI32(this.propData[o + 6])
        const seed: f64 = toF64(this.propData[o + 7])
        const m: i32 = kind >= 4 && kind < 8 ? kind : kind === 1 ? 2 : bm === 0 ? 3 : seed > 0.74 ? 1 : 0
        this.pCnt[m] = this.pCnt[m] + 1
      }
      let pacc: i32 = 0
      for (let k: i32 = 0; k < 8; k++) {
        this.pOff[k] = pacc
        pacc = pacc + this.pCnt[k]
        this.pCnt[k] = 0
      }
      for (let i: i32 = 0; i < this.propCount; i++) {
        const o: i32 = i * 8
        const kind: i32 = toI32(this.propData[o + 5])
        const bm: i32 = toI32(this.propData[o + 6])
        const seed: f64 = toF64(this.propData[o + 7])
        const m: i32 = kind >= 4 && kind < 8 ? kind : kind === 1 ? 2 : bm === 0 ? 3 : seed > 0.74 ? 1 : 0
        const dst: i32 = (this.pOff[m] + this.pCnt[m]) * 8
        this.pCnt[m] = this.pCnt[m] + 1
        for (let j: i32 = 0; j < 8; j++) {
          this.propSorted[dst + j] = this.propData[o + j]
        }
      }
      gfxStorageWrite(this.propBuf, 0, this.propSorted, this.propCount * 8)
      this.propDirty = false
    }
    if (this.heroCount > 0 && !uploadingTex) {
      // Bucket heroes by class (0..3) so each KayKit 3D mesh renders in 1 instanced draw call!
      for (let c: i32 = 0; c < 4; c++) {
        this.clsCnt[c] = 0
      }
      for (let i: i32 = 0; i < this.heroCount; i++) {
        const c: i32 = toI32(this.heroData[i * 12 + 4]) & 3
        this.clsCnt[c] = this.clsCnt[c] + 1
      }
      let acc: i32 = 0
      for (let c: i32 = 0; c < 4; c++) {
        this.clsOff[c] = acc
        acc = acc + this.clsCnt[c]
        this.clsCnt[c] = 0
      }
      for (let i: i32 = 0; i < this.heroCount; i++) {
        const src: i32 = i * 12
        const c: i32 = toI32(this.heroData[src + 4]) & 3
        const dst: i32 = (this.clsOff[c] + this.clsCnt[c]) * 12
        this.clsCnt[c] = this.clsCnt[c] + 1
        for (let k: i32 = 0; k < 12; k++) {
          this.heroSorted[dst + k] = this.heroData[src + k]
        }
      }
      gfxStorageWrite(this.heroBuf, 0, this.heroSorted, this.heroCount * 12)
    }

    // Pass 1: 3D HDR World
    gfxPass(this.hdrTarget, GFX_LOAD_CLEAR, 0.025, 0.028, 0.05, 1.0)

    // 1a. Sky + Distant Mountain Silhouettes
    gfxUniform(16, this.eyeX)
    gfxUniform(17, this.eyeY)
    gfxUniform(18, this.eyeZ)
    gfxUniform(19, timeSec)
    gfxUniform(20, camYaw)
    gfxUniform(21, b0)
    gfxUniform(22, b1)
    gfxUniform(23, b2)
    gfxDraw(this.skyShader, 3)

    // 1b. Textured & Bump-Mapped 3D Heightmap Terrain (real Nano Banana painted textures!)
    gfxStorageBind(this.texBuf)
    for (let i: i32 = 0; i < 16; i++) {
      gfxUniform(i, toF64(this.vp[i]))
    }
    gfxUniform(16, this.eyeX)
    gfxUniform(17, this.eyeY)
    gfxUniform(18, this.eyeZ)
    gfxUniform(19, timeSec)
    gfxUniform(20, myX)
    gfxUniform(21, myZ)
    gfxUniform(22, fwdX)
    gfxUniform(23, fwdZ)
    gfxUniform(24, bossX)
    gfxUniform(25, bossZ)
    gfxUniform(26, hasBoss ? 1.0 : 0.0)
    gfxUniform(27, this.texUploaded >= 3 ? 1.0 : 0.0)
    gfxUniform(28, waveX)
    gfxUniform(29, waveZ)
    gfxUniform(30, waveR)
    gfxUniform(31, 0.0)
    gfxDraw(this.terrainShader, 80 * 80 * 6)

    // 1c. 4 Sculpted & Textured 3D Runic Aegis Cover Monoliths (108 verts each)
    if (nInst > 0) {
      gfxStorageBind(this.pillarBuf)
      for (let i: i32 = 0; i < 16; i++) {
        gfxUniform(i, toF64(this.vp[i]))
      }
      gfxUniform(16, this.eyeX)
      gfxUniform(17, this.eyeY)
      gfxUniform(18, this.eyeZ)
      gfxUniform(19, timeSec)
      gfxDrawInstanced(this.pillarShader, 108, nInst)
    }

    // 1c-2. Real CC0 KayKit 3D Trees, Pines, Boulders & Volcanic Crags (up to 4 instanced draw calls!)
    if (this.propCount > 0 && this.propMeshReady && !uploadingTex) {
      gfxStorageBind(this.propBuf)
      for (let i: i32 = 0; i < 16; i++) {
        gfxUniform(i, toF64(this.vp[i]))
      }
      gfxUniform(16, this.eyeX)
      gfxUniform(17, this.eyeY)
      gfxUniform(18, this.eyeZ)
      gfxUniform(19, timeSec)
      gfxUniform(20, 1.0)
      for (let m: i32 = 0; m < 8; m++) {
        const cnt: i32 = this.pCnt[m]
        const vCnt: i32 = PROP3D_META[m * 2 + 1]
        if (cnt > 0 && vCnt > 0) {
          gfxUniform(21, toF64(PROP3D_META[m * 2]))
          gfxUniform(22, toF64(this.pOff[m]))
          gfxDrawInstanced(this.propShader, vCnt, cnt)
        }
      }
    }

    // 1d. Real 3D KayKit Adventurers (.glb) Heroes — 1 instanced GPU draw call per class!
    if (this.heroCount > 0 && this.heroMeshReady && !uploadingTex) {
      gfxStorageBind(this.heroBuf)
      for (let i: i32 = 0; i < 16; i++) {
        gfxUniform(i, toF64(this.vp[i]))
      }
      gfxUniform(16, this.eyeX)
      gfxUniform(17, this.eyeY)
      gfxUniform(18, this.eyeZ)
      gfxUniform(19, timeSec)
      gfxUniform(20, 1.0)
      for (let c: i32 = 0; c < 4; c++) {
        const cnt: i32 = this.clsCnt[c]
        const vCnt: i32 = HERO3D_META[c * 2 + 1]
        if (cnt > 0 && vCnt > 0) {
          gfxUniform(21, toF64(HERO3D_META[c * 2]))
          gfxUniform(22, toF64(this.clsOff[c]))
          gfxDrawInstanced(this.heroShader, vCnt, cnt)
        }
      }
    }

    // 1d-2. Real CC0 KayKit 3D Skeleton Raid Boss — fully depth-tested behind hills, trees & Aegis monoliths!
    if (this.bossActive && this.bossMeshReady && !uploadingTex) {
      const vStart: i32 = BOSS3D_META[this.bossArch * 2]
      const vCnt: i32 = BOSS3D_META[this.bossArch * 2 + 1]
      if (vCnt > 0) {
        gfxStorageBind(this.bossBuf)
        for (let i: i32 = 0; i < 16; i++) {
          gfxUniform(i, toF64(this.vp[i]))
        }
        gfxUniform(16, this.eyeX)
        gfxUniform(17, this.eyeY)
        gfxUniform(18, this.eyeZ)
        gfxUniform(19, timeSec)
        gfxUniform(20, this.bossWX)
        gfxUniform(21, this.bossWY)
        gfxUniform(22, this.bossWZ)
        gfxUniform(23, this.bossYaw)
        gfxUniform(24, toF64(vStart))
        gfxUniform(25, toF64(this.bossArch))
        gfxUniform(26, this.bossEnraged)
        gfxUniform(27, this.bossSlam)
        gfxUniform(28, this.bossHitFlash)
        gfxUniform(29, this.bossCollapse)
        gfxUniform(30, this.bossPhase)
        gfxUniform(31, 0.0)
        gfxDraw(this.bossShader, vCnt)
      }
    }

    // 1e. Distant Volumetric 3D Sky Beacon of Light guiding players toward the Boss / Rumble!
    if (hasBoss && this.beaconShader >= 0) {
      const bdx: f64 = bossX - myX
      const bdz: f64 = bossZ - myZ
      const bDist: f64 = Math.sqrt(bdx * bdx + bdz * bdz)
      const fade: f64 = bDist <= 280.0 ? 0.0 : bDist >= 560.0 ? 1.0 : (bDist - 280.0) / 280.0
      if (fade > 0.01) {
        const by: f64 = terrainHeight(bossX, bossZ, bossX, bossZ, true)
        for (let i: i32 = 0; i < 16; i++) {
          gfxUniform(i, toF64(this.vp[i]))
        }
        gfxUniform(16, this.eyeX)
        gfxUniform(17, this.eyeY)
        gfxUniform(18, this.eyeZ)
        gfxUniform(19, timeSec)
        gfxUniform(20, bossX)
        gfxUniform(21, by)
        gfxUniform(22, bossZ)
        gfxUniform(23, fade)
        gfxUniform(24, arenaBiome === 0 ? 1.0 : 0.0)
        gfxDraw(this.beaconShader, 72)
      }
    }

    // Pass 2: Half-res HDR Bloom
    gfxPass(this.bloomTarget, GFX_LOAD_CLEAR, 0.0, 0.0, 0.0, 1.0)
    gfxBind(1, this.hdrTarget)
    gfxDraw(this.bloomShader, 3)

    // Pass 3: ACES Filmic Tone-Map + Bloom Composite into GFX_TARGET_SCENE
    gfxPass(GFX_TARGET_SCENE, GFX_LOAD_CLEAR, 0.0, 0.0, 0.0, 1.0)
    gfxBind(1, this.hdrTarget)
    gfxBind(2, this.bloomTarget)
    gfxDraw(this.compShader, 3)
  }

  renderPost(): void {
    if (!this.ready || !gfxPassesReady()) {
      return
    }
    gfxPassPresent(GFX_TARGET_SCENE)
  }
}
