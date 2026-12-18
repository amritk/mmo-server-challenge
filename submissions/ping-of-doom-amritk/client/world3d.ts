// Real 3D WebGPU world renderer for Ping of Doom using nish/gfx/pass + nish/gfx/mat4:
//   1. Procedural 3D atmospheric sky dome (volcanic embers, emerald sunbeams, twilight nebula)
//   2. 3D rolling heightmap terrain mesh (80x80 grid = 38,400 verts, 1 gfxDraw, hardware depth buffer)
//      with real 3D hills, glowing molten lava rivers, carved raised 3D boss dais, analytical normals,
//      tri-biome shading, dynamic boss/wave point lights, and 3D distance fog.
//   3. 3D instanced raid architecture (monumental rune obelisks, burning braziers, crystal spires)
//      with hardware depth testing via gfxDrawInstanced + gfxStorage.
//   4. Half-res HDR RGBA16F bloom extract/blur + ACES filmic tone-map composite into GFX_TARGET_SCENE.
import { mat4LookAt, mat4Multiply, mat4Perspective } from "nish/gfx/mat4"
import {
  GFX_BLEND_NONE,
  GFX_DEPTH_OFF,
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

// Exact 3D height function shared between CPU (sprite placement) and WGSL (terrain + pillars).
// World coordinates: (wx, wz) in [0, 10000]^2 map to 3D (x = wx, y = height, z = wz).
export const terrainHeight = (wx: f64, wz: f64, bossX: f64, bossZ: f64, hasBoss: boolean): f64 => {
  // Smooth rolling hills + ridgelines
  let h: f64 =
    Math.sin(wx * 0.0042) * Math.cos(wz * 0.0042) * 28.0 +
    Math.sin(wx * 0.0105 + wz * 0.0068) * 12.0 +
    Math.cos(wx * 0.0021 - wz * 0.0026) * 20.0
  // Flatten & sculpt a monumental raised Boss Raid Arena around (bossX, bossZ)
  if (hasBoss) {
    const dx: f64 = wx - bossX
    const dz: f64 = wz - bossZ
    const d: f64 = Math.sqrt(dx * dx + dz * dz)
    // Smooth basin flatten inside R = 420u
    const flatT: f64 = d < 320.0 ? 1.0 : d > 480.0 ? 0.0 : 1.0 - (d - 320.0) / 160.0
    const flatS: f64 = flatT * flatT * (3.0 - 2.0 * flatT)
    // Raised central boss dais (R = 85u, +10u) + outer stepped platform (R = 310u, +4u)
    const plat: f64 = d < 305.0 ? 4.0 : d < 325.0 ? 4.0 * (1.0 - (d - 305.0) / 20.0) : 0.0
    const dais: f64 = d < 76.0 ? 8.0 : d < 94.0 ? 8.0 * (1.0 - (d - 76.0) / 18.0) : 0.0
    // Dramatic volcanic rim mountains just outside the raid arena (R = 450..720u)
    const rimDist: f64 = Math.abs(d - 560.0)
    const rim: f64 = rimDist < 170.0 ? (1.0 - rimDist / 170.0) * (1.0 - rimDist / 170.0) * 42.0 : 0.0
    h = h * (1.0 - flatS) + (plat + dais) * flatS + rim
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

fn hash2(p: vec2<f32>) -> f32 {
  let h = dot(p, vec2(127.1, 311.7));
  return fract(sin(h) * 43758.5453);
}

fn noise2(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash2(i), hash2(i + vec2(1.0, 0.0)), s.x),
    mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), s.x),
    s.y
  );
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  // u[4] = (camX, camY, camZ, time), u[5] = (camYaw, biome0, biome1, biome2)
  let t = u.v[4].w;
  let yaw = u.v[5].x;
  let b0 = u.v[5].y;
  let b1 = u.v[5].z;
  let b2 = u.v[5].w;
  let elev = clamp(in.uv.y, 0.0, 1.0);

  // 3-biome dramatic sky palettes
  let top0 = vec3(0.05, 0.02, 0.06);
  let hor0 = vec3(0.42, 0.12, 0.07);
  let top1 = vec3(0.04, 0.14, 0.22);
  let hor1 = vec3(0.28, 0.44, 0.36);
  let top2 = vec3(0.03, 0.02, 0.09);
  let hor2 = vec3(0.18, 0.08, 0.32);

  let skyTop = top0 * b0 + top1 * b1 + top2 * b2;
  let skyHor = hor0 * b0 + hor1 * b1 + hor2 * b2;
  var col = mix(skyHor, skyTop, pow(elev, 0.65));

  // Procedural volumetric clouds scrolling with camera yaw
  let cu = vec2(in.uv.x * 3.8 + yaw * 0.65 + t * 0.008, elev * 3.2);
  let cl = noise2(cu * 2.1) * 0.6 + noise2(cu * 4.5 + vec2(t * 0.02, 0.0)) * 0.4;
  let cloudMask = smoothstep(0.45, 0.85, cl) * smoothstep(0.05, 0.55, elev);
  let cloudCol = (vec3(0.85, 0.28, 0.12) * b0 + vec3(0.75, 0.92, 0.82) * b1 + vec3(0.55, 0.32, 0.88) * b2) * 0.55;
  col = mix(col, cloudCol, cloudMask * 0.42);

  // Glowing horizon atmospheric band (HDR > 1.0 for subtle bloom!)
  let glow = exp(-abs(elev - 0.12) * 7.0);
  let glowCol = vec3(1.15, 0.36, 0.10) * b0 + vec3(0.45, 0.85, 0.62) * b1 + vec3(0.62, 0.28, 1.10) * b2;
  col = col + glowCol * glow * 0.45;
  return vec4(col, 1.0);
}
`

const TERRAIN_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
}

fn terrain_h(p: vec2<f32>) -> f32 {
  var h = sin(p.x * 0.0042) * cos(p.y * 0.0042) * 28.0
        + sin(p.x * 0.0105 + p.y * 0.0068) * 12.0
        + cos(p.x * 0.0021 - p.y * 0.0026) * 20.0;
  let hasBoss = u.v[6].z;
  if (hasBoss > 0.5) {
    let bp = u.v[6].xy;
    let d = length(p - bp);
    let flatT = clamp(1.0 - (d - 320.0) / 160.0, 0.0, 1.0);
    let flatS = flatT * flatT * (3.0 - 2.0 * flatT);
    let plat = select(select(0.0, 4.0 * (1.0 - (d - 305.0) / 20.0), d < 325.0), 4.0, d < 305.0);
    let dais = select(select(0.0, 8.0 * (1.0 - (d - 76.0) / 18.0), d < 94.0), 8.0, d < 76.0);
    let rimDist = abs(d - 560.0);
    let rimT = clamp(1.0 - rimDist / 170.0, 0.0, 1.0);
    let rim = rimT * rimT * 42.0;
    h = h * (1.0 - flatS) + (plat + dais) * flatS + rim;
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
  return vnoise(p) * 0.52 + vnoise(p * 2.07 + vec2(13.1, 7.7)) * 0.28 + vnoise(p * 4.31 + vec2(5.2, 19.3)) * 0.20;
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
  // 80x80 grid = 6400 quads * 6 verts = 38400 verts, snapped to 24u world steps around player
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
  // Center grid ahead of player along camera forward so distant hills reach far into view
  let center = floor((u.v[5].xy + u.v[5].zw * 420.0) / stepSz) * stepSz;
  let wx = center.x - halfSpan + f32(gx + off[corner].x) * stepSz;
  let wz = center.y - halfSpan + f32(gz + off[corner].y) * stepSz;
  let wy = terrain_h(vec2(wx, wz));

  // Analytical 3D normal from heightfield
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

fn voronoi_edge(p: vec2<f32>) -> f32 {
  let n = floor(p);
  let f = fract(p);
  var d1: f32 = 8.0;
  var d2: f32 = 8.0;
  for (var j = -1; j <= 1; j = j + 1) {
    for (var i = -1; i <= 1; i = i + 1) {
      let g = vec2(f32(i), f32(j));
      let h = vec2(hash2(n + g), hash2(n + g + vec2(37.2, 17.9)));
      let r = g + h - f;
      let d = dot(r, r);
      if (d < d1) {
        d2 = d1;
        d1 = d;
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  return sqrt(d2) - sqrt(d1);
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let wp = in.worldPos;
  let camPos = u.v[4].xyz;
  let t = u.v[4].w;
  let bw = biome_weights(wp.xz);

  // Crisp stylized Voronoi fractured rock + multi-scale painterly brushwork (dark, grounded, high-contrast!)
  let nLarge = fbm(wp.xz * 0.011);
  let nMed = fbm(wp.xz * 0.045);
  let nFine = vnoise(wp.xz * 0.18);
  let vEdge = voronoi_edge(wp.xz * 0.032 + vec2(nMed * 0.35));
  let crack = 1.0 - smoothstep(0.02, 0.14, vEdge);
  let slope = 1.0 - clamp(in.normal.y, 0.0, 1.0);

  // Crisp rocky micro-normal + quantized cel-shading light steps
  let bump = vec3((nMed - 0.5) * 0.48, 0.0, (nFine - 0.5) * 0.48);
  let N = normalize(in.normal + bump);

  // Rich dark grounded biome palettes (matches the dark cel-shaded heroes & bosses!)
  let cVolc = mix(vec3(0.032, 0.020, 0.018), vec3(0.105, 0.064, 0.046), nLarge * 0.6 + nMed * 0.4);
  let cVolcCliff = vec3(0.055, 0.042, 0.045);
  let cEm = mix(vec3(0.018, 0.068, 0.030), vec3(0.065, 0.145, 0.055), nLarge * 0.6 + nMed * 0.4);
  let cEmCliff = vec3(0.095, 0.090, 0.075);
  let cVoid = mix(vec3(0.022, 0.016, 0.058), vec3(0.072, 0.046, 0.135), nLarge * 0.6 + nMed * 0.4);
  let cVoidCliff = vec3(0.048, 0.035, 0.090);

  var albedo = mix(cVolc, cVolcCliff, smoothstep(0.10, 0.36, slope)) * bw.x
             + mix(cEm, cEmCliff, smoothstep(0.10, 0.36, slope)) * bw.y
             + mix(cVoid, cVoidCliff, smoothstep(0.10, 0.36, slope)) * bw.z;
  // Darken rock cracks for crisp hand-painted ink crevices!
  albedo = albedo * (1.0 - crack * 0.58);

  // Directional key light with stylized soft-cel banding + rim contrast
  let sunDir = normalize(vec3(0.45, 0.72, -0.52));
  let ndlRaw = max(dot(N, sunDir), 0.0);
  let ndl = mix(ndlRaw, floor(ndlRaw * 4.0 + 0.35) / 4.0, 0.35);
  let sunCol = vec3(1.10, 0.72, 0.48) * bw.x + vec3(1.05, 1.02, 0.80) * bw.y + vec3(0.68, 0.58, 1.25) * bw.z;
  let ambCol = vec3(0.14, 0.07, 0.09) * bw.x + vec3(0.11, 0.18, 0.16) * bw.y + vec3(0.09, 0.06, 0.18) * bw.z;
  var col = albedo * (ambCol + sunCol * (0.22 + 0.92 * ndl));

  // Subtle glowing magma veins inside deep rock cracks + molten lava rivers in valleys!
  let valley = smoothstep(-6.0, -22.0, wp.y);
  let lavaFlow = fbm(wp.xz * 0.028 + vec2(t * 0.22, -t * 0.14));
  let lavaCore = valley * smoothstep(0.32, 0.68, lavaFlow);
  let crackEmber = crack * smoothstep(0.48, 0.78, nLarge) * (0.28 + 0.72 * valley);
  let emCol = vec3(2.8, 0.62, 0.08) * bw.x + vec3(0.12, 0.85, 0.95) * bw.y + vec3(1.25, 0.35, 2.5) * bw.z;
  col = col + emCol * (lavaCore * 0.95 + crackEmber * 0.32);

  // Sculpted Boss Raid Arena dark carved obsidian sanctum + glowing runes & dynamic boss point light!
  let hasBoss = u.v[6].z;
  if (hasBoss > 0.5) {
    let bp = u.v[6].xy;
    let d = length(wp.xz - bp);
    let ang = atan2(wp.z - bp.y, wp.x - bp.x);
    let runeCol = vec3(2.2, 0.62, 0.12) * bw.x + vec3(0.35, 1.9, 0.85) * bw.y + vec3(1.4, 0.45, 2.4) * bw.z;
    // Carved dark obsidian arena floor with concentric masonry seams
    if (d < 312.0) {
      let ringSeam = 1.0 - smoothstep(0.0, 2.2, abs(fract(d / 38.0) - 0.5) * 38.0);
      let stoneShade = (0.68 + 0.32 * nMed) * (1.0 - crack * 0.35 - ringSeam * 0.35);
      col = mix(col, vec3(0.045, 0.036, 0.052) * stoneShade * (0.45 + 0.85 * ndl), 0.72);
    }
    // Glowing outer combat ring (R = 300u), inner ring (R = 195u), boss dais rim (R = 78u)
    let rOuter = exp(-pow((d - 300.0) * 0.25, 2.0));
    let rMid = exp(-pow((d - 195.0) * 0.28, 2.0)) * 0.42;
    let rDais = exp(-pow((d - 78.0) * 0.26, 2.0)) * 0.95;
    // 8 radial glowing rune conduits
    let spokeAng = abs(fract((ang / 6.2831853) * 8.0 + 0.5) - 0.5);
    let spoke = smoothstep(0.032, 0.008, spokeAng) * smoothstep(78.0, 92.0, d) * smoothstep(306.0, 294.0, d) * 0.42;
    let pulse = 0.78 + 0.22 * sin(t * 2.8);
    col = col + runeCol * (rOuter * 0.58 + rMid + rDais + spoke) * pulse;
    // Warm dynamic point light from the towering boss
    let bossLight = exp(-d * 0.0046) * 0.55;
    col = col + runeCol * bossLight * 0.26;
  }

  // Stadium Wave expanding cyan/gold shockwave ring glowing directly across the 3D terrain!
  let waveR = u.v[7].z;
  if (waveR > 1.0) {
    let wd = length(wp.xz - u.v[7].xy);
    let wRing = exp(-pow((wd - waveR) * 0.16, 2.0));
    let wFade = clamp((270.0 - waveR) / 60.0, 0.0, 1.0);
    col = col + vec3(0.32, 2.5, 2.9) * wRing * wFade * 1.2;
  }

  // Smooth exponential 3D atmospheric distance fog blending seamlessly into the 3D sky!
  let camDist = length(wp - camPos);
  let fog = 1.0 - exp(-pow(camDist * 0.00098, 1.7));
  let fogCol = vec3(0.18, 0.06, 0.055) * bw.x + vec3(0.12, 0.22, 0.19) * bw.y + vec3(0.09, 0.045, 0.18) * bw.z;
  col = mix(col, fogCol, clamp(fog, 0.0, 0.96));
  return vec4(col, 1.0);
}
`

const PILLAR_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;
// Each instance is 2 vec4s: [0] = (wx, wy, wz, scale), [1] = (kind, biome, phase, 0)
@group(0) @binding(6) var<storage, read> inst: array<vec4<f32>>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) localY: f32,
  @location(3) kind: f32,
  @location(4) biome: f32,
  @location(5) isCrystal: f32,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VSOut {
  // Sculpted 3D Dark Obsidian Column / Brazier + Floating Rotating Faceted Crystal (96 verts):
  //   0..47:  8-sided carved stone shaft (flat beveled top, NOT a pencil!)
  //   48..71: Upper floating diamond crystal top pyramid (8 tris)
  //   72..95: Upper floating diamond crystal bottom pyramid (8 tris)
  let d0 = inst[iid * 2u];
  let d1 = inst[iid * 2u + 1u];
  let basePos = d0.xyz;
  let sc = d0.w;
  let kind = d1.x;
  let biome = d1.y;
  let phase = d1.z;
  let t = u.v[4].w;

  let hShaft = select(68.0, 32.0, kind > 0.5) * sc;
  let rBot = select(11.5, 13.5, kind > 0.5) * sc;
  let rTop = select(8.0, 15.5, kind > 0.5) * sc;

  var lp = vec3(0.0, 0.0, 0.0);
  var ln = vec3(0.0, 1.0, 0.0);
  var ly: f32 = 0.0;
  var isCryst: f32 = 0.0;

  if (vid < 48u) {
    let seg = vid / 6u;
    let c = vid % 6u;
    let a0 = f32(seg) * 0.78539816;
    let a1 = f32(seg + 1u) * 0.78539816;
    let a = select(a0, a1, c == 1u || c == 3u || c == 4u);
    let top = (c == 2u || c == 4u || c == 5u);
    let r = select(rBot, rTop, top);
    let y = select(0.0, hShaft, top);
    lp = vec3(cos(a) * r, y, sin(a) * r);
    ln = normalize(vec3(cos((a0 + a1) * 0.5), 0.12, sin((a0 + a1) * 0.5)));
    ly = select(0.0, 1.0, top);
  } else {
    // Floating rotating faceted crystal / flame gem hovering above the stone pillar!
    isCryst = 1.0;
    let upper = vid < 72u;
    let seg = select((vid - 72u) / 3u, (vid - 48u) / 3u, upper);
    let c = (vid - 48u) % 3u;
    let spin = t * 1.4 + phase;
    let bob = sin(t * 2.8 + phase) * 3.5 * sc;
    let midY = hShaft + select(20.0, 16.0, kind > 0.5) * sc + bob;
    let cr = select(7.5, 10.5, kind > 0.5) * sc;
    let ch = select(14.0, 15.0, kind > 0.5) * sc;
    let a0 = f32(seg) * 0.78539816 + spin;
    let a1 = f32(seg + 1u) * 0.78539816 + spin;
    if (c == 0u) {
      lp = vec3(0.0, select(midY - ch, midY + ch, upper), 0.0);
      ln = vec3(0.0, select(-1.0, 1.0, upper), 0.0);
      ly = 1.0;
    } else {
      let a = select(a0, a1, (c == 2u) == upper);
      lp = vec3(cos(a) * cr, midY, sin(a) * cr);
      ln = normalize(vec3(cos((a0 + a1) * 0.5), select(-0.45, 0.45, upper), sin((a0 + a1) * 0.5)));
      ly = 0.5;
    }
  }

  let wp = basePos + lp;
  let vp = mat4x4<f32>(u.v[0], u.v[1], u.v[2], u.v[3]);
  var o: VSOut;
  o.worldPos = wp;
  o.normal = ln;
  o.localY = ly;
  o.kind = kind;
  o.biome = biome;
  o.isCrystal = isCryst;
  o.pos = vp * vec4(wp, 1.0);
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let t = u.v[4].w;
  let camPos = u.v[4].xyz;
  let sunDir = normalize(vec3(0.45, 0.72, -0.52));
  let N = normalize(in.normal);
  let V = normalize(camPos - in.worldPos);
  let ndl = max(dot(N, sunDir), 0.0);
  let rim = pow(1.0 - max(dot(N, V), 0.0), 2.5);

  let isEm = in.biome > 0.5 && in.biome < 1.5;
  let isVoid = in.biome >= 1.5;
  let stoneCol = select(select(vec3(0.055, 0.048, 0.058), vec3(0.28, 0.30, 0.26), isEm), vec3(0.06, 0.045, 0.11), isVoid);
  let glowCol = select(select(vec3(2.8, 0.78, 0.14), vec3(0.30, 2.2, 1.3), isEm), vec3(1.6, 0.48, 2.8), isVoid);

  var col = stoneCol * (0.25 + 0.95 * ndl);
  if (in.isCrystal > 0.5) {
    let flick = 0.85 + 0.25 * sin(t * 7.5 + in.worldPos.x * 0.1);
    col = glowCol * (0.65 + 0.65 * ndl + rim * 0.8) * flick;
  } else {
    // Crisp dark ink silhouette rim + glowing carved rune trim at top & base
    let runeBand = smoothstep(0.84, 0.96, sin(in.localY * 18.0)) * smoothstep(0.15, 0.25, in.localY) * smoothstep(0.92, 0.82, in.localY);
    let topEdge = smoothstep(0.92, 0.99, in.localY);
    col = col * (1.0 - rim * 0.55) + glowCol * (runeBand * 0.65 + topEdge * 0.45);
  }

  let camDist = length(in.worldPos - camPos);
  let fog = 1.0 - exp(-pow(camDist * 0.00098, 1.7));
  let fogCol = select(select(vec3(0.18, 0.06, 0.055), vec3(0.12, 0.22, 0.19), isEm), vec3(0.09, 0.045, 0.18), isVoid);
  col = mix(col, fogCol, clamp(fog, 0.0, 0.96));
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
    let bright = max(c - vec3(0.78), vec3(0.0));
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
  let mapped = aces(hdr + bl * 0.65);
  let gamma = pow(mapped, vec3(1.0 / 2.2));
  return vec4(gamma, 1.0);
}
`

// ------------------------------------------------------------ 3D Renderer State

const MAX_PILLARS: i32 = 48

export class World3D {
  hdrTarget: i32 = -1
  bloomTarget: i32 = -1
  skyShader: i32 = -1
  terrainShader: i32 = -1
  pillarShader: i32 = -1
  bloomShader: i32 = -1
  compShader: i32 = -1
  pillarBuf: i32 = -1
  ready: boolean = false

  proj: Float32Array
  view: Float32Array
  vp: Float32Array
  instData: Float32Array

  eyeX: f64 = 5000.0
  eyeY: f64 = 150.0
  eyeZ: f64 = 5200.0
  vpReady: boolean = false

  constructor() {
    this.proj = new Float32Array(16)
    this.view = new Float32Array(16)
    this.vp = new Float32Array(16)
    this.instData = new Float32Array(MAX_PILLARS * 8)
  }

  setup(): void {
    this.hdrTarget = gfxTargetScaledDepth(1, GFX_FORMAT_RGBA16F)
    this.bloomTarget = gfxTargetScaled(2, GFX_FORMAT_RGBA16F)
    this.skyShader = gfxShaderDepth(SKY_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_OFF)
    this.terrainShader = gfxShaderDepth(TERRAIN_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_TEST_WRITE)
    this.pillarShader = gfxShaderDepth(PILLAR_WGSL, GFX_FORMAT_RGBA16F, GFX_BLEND_NONE, GFX_DEPTH_TEST_WRITE)
    this.bloomShader = gfxShader(BLOOM_WGSL, GFX_FORMAT_RGBA16F)
    this.compShader = gfxShader(COMP_WGSL, GFX_FORMAT_SCENE)
    this.pillarBuf = gfxStorage(MAX_PILLARS * 32)
    this.ready = this.hdrTarget >= 0 && this.terrainShader >= 0 && this.compShader >= 0
  }

  /** Builds the exact right-handed 3D WoW over-the-shoulder camera behind (myX, myZ) looking toward camFwd. */
  updateCamera(
    myX: f64,
    myZ: f64,
    fwdX: f64,
    fwdZ: f64,
    bossX: f64,
    bossZ: f64,
    hasBoss: boolean,
    aspect: f64
  ): void {
    const myH: f64 = terrainHeight(myX, myZ, bossX, bossZ, hasBoss)
    // True WoW 3rd-person camera: 175u behind hero, 125u above hero, looking 160u ahead!
    this.eyeX = myX - fwdX * 175.0
    this.eyeZ = myZ - fwdZ * 175.0
    const eyeGround: f64 = terrainHeight(this.eyeX, this.eyeZ, bossX, bossZ, hasBoss)
    const wantEyeY: f64 = myH + 128.0
    this.eyeY = wantEyeY > eyeGround + 45.0 ? wantEyeY : eyeGround + 45.0
    const atX: f64 = myX + fwdX * 170.0
    const atZ: f64 = myZ + fwdZ * 170.0
    const atY: f64 = myH + 26.0
    const asp: f64 = aspect > 0.2 ? aspect : 1.77
    mat4Perspective(this.proj, toF32(0.92), toF32(asp), toF32(8.0), toF32(3200.0))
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

  /** Projects a 3D world point (wx, wy, wz) into virtual screen coordinates; returns clip W (>0 means in front). */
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

  /** Records all 3D WebGPU passes into GFX_TARGET_SCENE before 2D sprites & HUD draw on top. */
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

    // Build 3D instanced pillars & burning braziers around the boss raid arena + distant landmarks
    let nInst: i32 = 0
    if (hasBoss) {
      for (let k: i32 = 0; k < 12; k++) {
        if (nInst >= MAX_PILLARS) {
          break
        }
        const ang: f64 = toF64(k) * 0.52359878
        const px: f64 = bossX + Math.cos(ang) * 318.0
        const pz: f64 = bossZ + Math.sin(ang) * 318.0
        const py: f64 = terrainHeight(px, pz, bossX, bossZ, true) - 2.0
        const o: i32 = nInst * 8
        this.instData[o] = toF32(px)
        this.instData[o + 1] = toF32(py)
        this.instData[o + 2] = toF32(pz)
        this.instData[o + 3] = toF32((k & 1) === 0 ? 1.25 : 0.95)
        this.instData[o + 4] = toF32((k & 1) === 0 ? 0.0 : 1.0)
        this.instData[o + 5] = toF32(arenaBiome)
        this.instData[o + 6] = toF32(k)
        this.instData[o + 7] = toF32(0.0)
        nInst = nInst + 1
      }
    }
    // Outer world 3D monoliths on surrounding hills
    const cell: f64 = 280.0
    const gx0: i32 = toI32(Math.floor((myX + fwdX * 360.0) / cell))
    const gz0: i32 = toI32(Math.floor((myZ + fwdZ * 360.0) / cell))
    for (let gx: i32 = gx0 - 3; gx <= gx0 + 3; gx++) {
      for (let gz: i32 = gz0 - 3; gz <= gz0 + 3; gz++) {
        if (nInst >= MAX_PILLARS) {
          break
        }
        const h: f64 = Math.sin(toF64(gx) * 12.9898 + toF64(gz) * 78.233) * 43758.5453
        const hf: f64 = h - Math.floor(h)
        if (hf < 0.55) {
          continue
        }
        const px: f64 = (toF64(gx) + 0.5) * cell + (hf - 0.75) * 120.0
        const pz: f64 = (toF64(gz) + 0.5) * cell + (Math.sin(hf * 19.0) * 60.0)
        if (hasBoss) {
          const adx: f64 = px - bossX
          const adz: f64 = pz - bossZ
          if (adx * adx + adz * adz < 370.0 * 370.0) {
            continue
          }
        }
        const py: f64 = terrainHeight(px, pz, bossX, bossZ, hasBoss) - 3.0
        const o: i32 = nInst * 8
        this.instData[o] = toF32(px)
        this.instData[o + 1] = toF32(py)
        this.instData[o + 2] = toF32(pz)
        this.instData[o + 3] = toF32(0.85 + (hf - 0.55) * 1.4)
        this.instData[o + 4] = toF32(hf > 0.78 ? 1.0 : 0.0)
        this.instData[o + 5] = toF32(b1 > b0 && b1 > b2 ? 1.0 : b2 > b0 && b2 > b1 ? 2.0 : 0.0)
        this.instData[o + 6] = toF32(hf * 6.28)
        this.instData[o + 7] = toF32(0.0)
        nInst = nInst + 1
      }
    }

    if (nInst > 0) {
      gfxStorageWrite(this.pillarBuf, 0, this.instData, nInst * 8)
    }

    // Pass 1: 3D HDR World (Sky Dome + 3D Heightmap Terrain + 3D Instanced Pillars)
    gfxPass(this.hdrTarget, GFX_LOAD_CLEAR, 0.04, 0.02, 0.05, 1.0)

    // 1a. 3D Atmospheric Sky Dome
    gfxUniform(16, this.eyeX)
    gfxUniform(17, this.eyeY)
    gfxUniform(18, this.eyeZ)
    gfxUniform(19, timeSec)
    gfxUniform(20, camYaw)
    gfxUniform(21, b0)
    gfxUniform(22, b1)
    gfxUniform(23, b2)
    gfxDraw(this.skyShader, 3)

    // 1b. 3D Rolling Heightmap Terrain Mesh (80x80 quads = 38,400 verts, hardware Z-buffer!)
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
    gfxUniform(27, 0.0)
    gfxUniform(28, waveX)
    gfxUniform(29, waveZ)
    gfxUniform(30, waveR)
    gfxUniform(31, 0.0)
    gfxDraw(this.terrainShader, 80 * 80 * 6)

    // 1c. 3D Instanced Pillars & Burning Braziers
    if (nInst > 0) {
      gfxStorageBind(this.pillarBuf)
      for (let i: i32 = 0; i < 16; i++) {
        gfxUniform(i, toF64(this.vp[i]))
      }
      gfxUniform(16, this.eyeX)
      gfxUniform(17, this.eyeY)
      gfxUniform(18, this.eyeZ)
      gfxUniform(19, timeSec)
      gfxDrawInstanced(this.pillarShader, 96, nInst)
    }

    // Pass 2: Half-res HDR Bloom Extract + Blur
    gfxPass(this.bloomTarget, GFX_LOAD_CLEAR, 0.0, 0.0, 0.0, 1.0)
    gfxBind(1, this.hdrTarget)
    gfxDraw(this.bloomShader, 3)

    // Pass 3: ACES Filmic Tone-Map + Bloom Composite into GFX_TARGET_SCENE (then 2D sprites & HUD paint on top!)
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
