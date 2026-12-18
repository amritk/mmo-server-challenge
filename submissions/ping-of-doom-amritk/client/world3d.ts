// Stylized 3D WebGPU Raid Arena Renderer (nish/gfx/pass + nish/gfx/mat4).
// Follows Blizzard / WoW raid level design principles:
//   - Three-Value Hierarchy & Cool-vs-Warm Color Scripting: deep cool slate/obsidian terrain &
//     atmospheric sky so the warm blazing boss, heroes, and telegraphs pop with instant readability.
//   - Zero decorative clutter: the ONLY 3D objects on the terrain are the 4 sculpted Runic Aegis
//     Cover Monoliths (R = 215u at 45/135/225/315 deg) that physically block the boss's expanding
//     Stadium Wave shockwave and cast glowing teal safe-shadow cones behind them!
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

// Exact 3D height function shared between CPU (sprite placement) and WGSL (terrain + cover monoliths).
export const terrainHeight = (wx: f64, wz: f64, bossX: f64, bossZ: f64, hasBoss: boolean): f64 => {
  // Broad, sweeping distant mountain ridges — calm & readable near player, dramatic in the distance
  let h: f64 =
    Math.sin(wx * 0.0028) * Math.cos(wz * 0.0028) * 34.0 +
    Math.sin(wx * 0.0064 + wz * 0.0046) * 11.0 +
    Math.cos(wx * 0.0015 - wz * 0.0019) * 24.0
  if (hasBoss) {
    const dx: f64 = wx - bossX
    const dz: f64 = wz - bossZ
    const d: f64 = Math.sqrt(dx * dx + dz * dz)
    // Clean flat crucible floor inside R = 340u, rising gently into an amphitheater rim at R = 520..760u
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
  // Dramatic WoW open-world sky: painterly clouds, brooding storm glow, and 2 layered distant mountain/spire silhouettes!
  let t = u.v[4].w;
  let yaw = u.v[5].x;
  let b0 = u.v[5].y;
  let b1 = u.v[5].z;
  let b2 = u.v[5].w;
  let elev = clamp(in.uv.y, 0.0, 1.0);
  let ang = in.uv.x * 1.45 + yaw * 0.85;

  // Brighter Nagrand/Elwynn sunlit sky for Emerald Plains, brooding twilight-volcanic for Caldera, mystic indigo for Voidwood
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

  // Soft painterly streaked high-altitude clouds
  let c1 = mountain_profile(ang + t * 0.004, 2.2);
  let c2 = mountain_profile(ang * 1.6 - t * 0.003 + elev * 2.5, 3.8);
  let cloud = smoothstep(0.42, 0.78, c1 * 0.55 + c2 * 0.45) * smoothstep(0.16, 0.48, elev) * smoothstep(0.95, 0.52, elev);
  let cloudCol = vec3(0.42, 0.18, 0.18) * b0 + vec3(0.75, 0.86, 0.88) * b1 + vec3(0.38, 0.22, 0.58) * b2;
  col = mix(col, cloudCol, cloud * 0.32);

  // Subtle horizon sun/ember glow
  let glow = exp(-pow((elev - 0.14) * 5.2, 2.0));
  let glowCol = vec3(0.72, 0.24, 0.10) * b0 + vec3(0.45, 0.62, 0.46) * b1 + vec3(0.42, 0.22, 0.72) * b2;
  col = col + glowCol * glow * 0.38;

  // Far-distance mountain range silhouette (layer 1: misty distant peaks)
  let hFar = 0.22 + mountain_profile(ang + 1.3, 1.8) * 0.24;
  if (elev < hFar) {
    let farCol = vec3(0.14, 0.068, 0.092) * b0 + vec3(0.13, 0.24, 0.25) * b1 + vec3(0.095, 0.055, 0.18) * b2;
    let edge = smoothstep(hFar, hFar - 0.015, elev);
    col = mix(col, farCol, edge * 0.82);
  }
  // Mid-distance mountain ridge & occasional jagged citadel spire silhouette (layer 2)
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

  // Value 3 (Floor & Mountains): Cool, low-contrast, painterly obsidian-slate & twilight stone
  // so warm boss armor, heroes, and spell telegraphs own the contrast budget!
  let nMacro = fbm(wp.xz * 0.0085);
  let nMid = fbm(wp.xz * 0.036);
  let nGrain = vnoise(wp.xz * 0.14);
  let slope = 1.0 - clamp(in.normal.y, 0.0, 1.0);

  let bump = vec3((nMid - 0.5) * 0.28, 0.0, (nGrain - 0.5) * 0.22);
  let N = normalize(in.normal + bump);

  // Multi-layer open-world WoW terrain splatting: lush grass / volcanic stone + worn dirt trails + rocky ridges!
  let cVolc = mix(vec3(0.032, 0.034, 0.050), vec3(0.075, 0.070, 0.088), nMacro * 0.6 + nMid * 0.4);
  let cVolcDirt = vec3(0.068, 0.048, 0.042);
  let cVolcRidge = vec3(0.098, 0.088, 0.102);

  let cEm = mix(vec3(0.028, 0.085, 0.042), vec3(0.075, 0.155, 0.068), nMacro * 0.6 + nMid * 0.4);
  let cEmDirt = vec3(0.105, 0.082, 0.055);
  let cEmRidge = vec3(0.115, 0.125, 0.108);

  let cVoid = mix(vec3(0.026, 0.022, 0.064), vec3(0.072, 0.052, 0.135), nMacro * 0.6 + nMid * 0.4);
  let cVoidDirt = vec3(0.055, 0.042, 0.082);
  let cVoidRidge = vec3(0.095, 0.078, 0.155);

  let trailMask = smoothstep(0.46, 0.68, nMacro) * (1.0 - smoothstep(0.12, 0.30, slope));
  var albedo = mix(mix(cVolc, cVolcDirt, trailMask * 0.55), cVolcRidge, smoothstep(0.08, 0.32, slope)) * bw.x
             + mix(mix(cEm, cEmDirt, trailMask * 0.65), cEmRidge, smoothstep(0.08, 0.32, slope)) * bw.y
             + mix(mix(cVoid, cVoidDirt, trailMask * 0.55), cVoidRidge, smoothstep(0.08, 0.32, slope)) * bw.z;

  // Stylized three-point lighting: crisp key light + tinted shadow fill + height AO + micro grit
  let sunDir = normalize(vec3(0.42, 0.78, -0.46));
  let ndl = max(dot(N, sunDir), 0.0);
  let ao = clamp(0.66 + wp.y * 0.008, 0.45, 1.12);
  let keyCol = vec3(0.92, 0.84, 1.02) * bw.x + vec3(1.08, 1.12, 0.92) * bw.y + vec3(0.84, 0.76, 1.18) * bw.z;
  let fillCol = vec3(0.18, 0.14, 0.25) * bw.x + vec3(0.16, 0.26, 0.26) * bw.y + vec3(0.16, 0.12, 0.28) * bw.z;
  var col = albedo * ao * (0.88 + 0.24 * nGrain) * (fillCol + keyCol * (0.28 + 0.85 * ndl));

  // Subtle distant magma fissures ONLY in deep outer chasms (below y = -18u, crisp & controlled!)
  let chasm = smoothstep(-16.0, -28.0, wp.y);
  let vein = smoothstep(0.58, 0.82, fbm(wp.xz * 0.022 + vec2(t * 0.12, -t * 0.08)));
  let emCol = vec3(1.85, 0.42, 0.08) * bw.x + vec3(0.15, 0.85, 0.92) * bw.y + vec3(0.95, 0.32, 1.85) * bw.z;
  col = col + emCol * chasm * vein * 0.55;

  // Boss Raid Crucible: clean dark carved stone floor, subtle focal lighting under boss,
  // and LIVE TEAL SAFE-SHADOW WEDGES behind the 4 Runic Aegis Cover Monoliths!
  let hasBoss = u.v[6].z;
  let waveR = u.v[7].z;
  if (hasBoss > 0.5) {
    let bp = u.v[6].xy;
    let rel = wp.xz - bp;
    let d = length(rel);
    let pulse = 0.82 + 0.18 * sin(t * 2.4);

    // Boss Impact on the Land: trampled worn clearing + scorched/withered boss corruption radiating outward!
    if (d < 340.0) {
      let corrupt = smoothstep(260.0, 60.0, d + (nMid - 0.5) * 90.0);
      let scorchCol = vec3(0.042, 0.028, 0.036) * bw.x + vec3(0.055, 0.032, 0.082) * bw.y + vec3(0.048, 0.024, 0.095) * bw.z;
      let trampledCol = vec3(0.046, 0.046, 0.064) * (0.72 + 0.38 * nMid);
      col = mix(col, trampledCol * (0.65 + 0.45 * ndl), smoothstep(340.0, 275.0, d) * 0.58);
      col = mix(col, scorchCol * (0.65 + 0.45 * ndl), corrupt * 0.72);
      // Hairline glowing corruption cracks radiating near the boss dais
      let crackGlow = smoothstep(0.66, 0.82, nMid) * corrupt * 0.45;
      let corrEm = vec3(2.1, 0.52, 0.12) * bw.x + vec3(1.15, 0.38, 2.2) * bw.y + vec3(1.35, 0.42, 2.4) * bw.z;
      col = col + corrEm * crackGlow * pulse;
    }
    // Clean, restrained outer arena boundary ring (R = 300u) + boss focal dais glow (R = 74u)
    let rOuter = exp(-pow((d - 300.0) * 0.30, 2.0)) * 0.38;
    let rDais = exp(-pow((d - 74.0) * 0.28, 2.0)) * 0.65;
    let accent = vec3(1.65, 0.48, 0.12) * bw.x + vec3(0.28, 1.45, 0.78) * bw.y + vec3(1.15, 0.42, 1.95) * bw.z;
    col = col + accent * (rOuter + rDais) * pulse;
    // Warm focal spotlight pooling gently around the boss
    col = col + accent * exp(-d * 0.0085) * 0.16;

    // 4 Functional Runic Aegis Monoliths at R = 215u (45, 135, 225, 315 deg):
    // Paint a clear, readable TEAL SAFE-SHADOW WEDGE behind each monolith so players instantly
    // understand: "hide behind this pillar to block the Stadium Wave!"
    let ax = abs(rel.x);
    let ay = abs(rel.y);
    let diagDist = abs(ax - ay) * 0.70710678;
    let behindPillar = smoothstep(208.0, 222.0, d) * smoothstep(308.0, 292.0, d) * smoothstep(29.0, 22.0, diagDist);
    let shadowBoost = select(0.18, 0.75, waveR > 1.0);
    col = col + vec3(0.18, 0.95, 1.15) * behindPillar * shadowBoost * pulse;

    // Expanding Stadium Wave shockwave ring — visually STOPPED/BLOCKED inside the 4 pillar shadows!
    if (waveR > 1.0) {
      let wd = length(wp.xz - u.v[7].xy);
      let wRing = exp(-pow((wd - waveR) * 0.18, 2.0));
      let wFade = clamp((270.0 - waveR) / 60.0, 0.0, 1.0);
      let blocked = behindPillar;
      col = col + vec3(0.32, 2.4, 2.8) * wRing * wFade * (1.0 - blocked) * 1.15;
    }
  } else if (waveR > 1.0) {
    let wd = length(wp.xz - u.v[7].xy);
    let wRing = exp(-pow((wd - waveR) * 0.18, 2.0));
    let wFade = clamp((270.0 - waveR) / 60.0, 0.0, 1.0);
    col = col + vec3(0.32, 2.4, 2.8) * wRing * wFade * 1.15;
  }

  // Smooth exponential 3D atmospheric distance fog matching the sky horizon seamlessly
  let camDist = length(wp - camPos);
  let fog = 1.0 - exp(-pow(camDist * 0.00088, 1.65));
  let fogCol = vec3(0.16, 0.075, 0.088) * bw.x + vec3(0.11, 0.21, 0.19) * bw.y + vec3(0.10, 0.058, 0.18) * bw.z;
  col = mix(col, fogCol, clamp(fog, 0.0, 0.96));
  return vec4(col, 1.0);
}
`

const PILLAR_WGSL: string = `
struct U { v: array<vec4<f32>, 8> }
@group(0) @binding(4) var<uniform> u: U;
// 4 Functional Runic Aegis Cover Monoliths: [0] = (wx, wy, wz, scale), [1] = (rotY, waveActive, 0, 0)
@group(0) @binding(6) var<storage, read> inst: array<vec4<f32>>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) waveOn: f32,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VSOut {
  // Sculpted Runic Aegis Shield-Monolith (clean weathered architectural stone slab — zero goofy cones!):
  // Wide curved/beveled stone cover barrier facing the boss (width 36u, thickness 14u, height 54u)
  // Built as 2 stacked boxes (pedestal base + tapered shield-monolith slab): 2 * 36 = 72 verts
  let d0 = inst[iid * 2u];
  let d1 = inst[iid * 2u + 1u];
  let basePos = d0.xyz;
  let sc = d0.w;
  let rot = d1.x;
  let waveOn = d1.y;

  let isTop = vid >= 36u;
  let v = vid % 36u;
  let face = v / 6u;
  let c = v % 6u;

  // Box dimensions in local space (X = wide cover face perpendicular to boss ray, Z = thickness, Y = height)
  let hw = select(21.0, 17.5, isTop) * sc;
  let hd = select(10.0, 6.8, isTop) * sc;
  let y0 = select(0.0, 11.0, isTop) * sc;
  let y1 = select(11.0, 54.0, isTop) * sc;

  var quad = array<vec2<f32>, 6>(
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
    vec2(1.0, -1.0),  vec2(1.0, 1.0),  vec2(-1.0, 1.0)
  );
  let q = quad[c];
  var lp = vec3(0.0, 0.0, 0.0);
  var ln = vec3(0.0, 1.0, 0.0);
  var uv = q * 0.5 + 0.5;

  // Taper top slightly for heroic Blizzard silhouette
  let taper = select(1.0, mix(1.0, 0.82, uv.y), isTop);

  if (face == 0u) {        // +Z front (facing boss)
    lp = vec3(q.x * hw * taper, mix(y0, y1, uv.y), hd * taper);
    ln = vec3(0.0, 0.08, 1.0);
  } else if (face == 1u) { // -Z back (safe cover side!)
    lp = vec3(-q.x * hw * taper, mix(y0, y1, uv.y), -hd * taper);
    ln = vec3(0.0, 0.08, -1.0);
  } else if (face == 2u) { // +X side
    lp = vec3(hw * taper, mix(y0, y1, uv.y), -q.x * hd * taper);
    ln = vec3(1.0, 0.08, 0.0);
  } else if (face == 3u) { // -X side
    lp = vec3(-hw * taper, mix(y0, y1, uv.y), q.x * hd * taper);
    ln = vec3(-1.0, 0.08, 0.0);
  } else if (face == 4u) { // +Y cap
    let capT = select(1.0, 0.82, isTop);
    lp = vec3(q.x * hw * capT, y1, q.y * hd * capT);
    ln = vec3(0.0, 1.0, 0.0);
  } else {                 // -Y bottom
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
  o.uv = vec2(uv.x, select(0.0, uv.y, isTop));
  o.waveOn = waveOn;
  o.pos = vp * vec4(wp, 1.0);
  return o;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
  let t = u.v[4].w;
  let camPos = u.v[4].xyz;
  let sunDir = normalize(vec3(0.42, 0.78, -0.46));
  let N = normalize(in.normal);
  let V = normalize(camPos - in.worldPos);
  let ndl = max(dot(N, sunDir), 0.0);
  let rim = pow(1.0 - max(dot(N, V), 0.0), 2.2);

  // Value 2 (Interactive Cover): Weathered dark slate-iron monolith with carved teal Aegis shield runes
  let baseStone = vec3(0.11, 0.13, 0.17);
  var col = baseStone * (0.35 + 0.85 * ndl) + vec3(0.08, 0.22, 0.28) * rim * 0.55;

  // Carved glowing Aegis rune chevron on the monolith face (pulses brightly when blocking a Stadium Wave!)
  let rx = abs(in.uv.x - 0.5);
  let ry = in.uv.y;
  let border = smoothstep(0.42, 0.46, rx) * smoothstep(0.08, 0.14, ry) * smoothstep(0.94, 0.88, ry);
  let chevron = smoothstep(0.055, 0.015, abs(ry - 0.58 + rx * 0.65)) * smoothstep(0.32, 0.24, rx);
  let pulse = 0.75 + 0.25 * sin(t * 3.5);
  let boost = select(0.55, 1.55, in.waveOn > 0.5);
  col = col + vec3(0.22, 1.65, 2.05) * (border * 0.45 + chevron * 1.1) * pulse * boost;

  let camDist = length(in.worldPos - camPos);
  let fog = 1.0 - exp(-pow(camDist * 0.00088, 1.65));
  col = mix(col, vec3(0.14, 0.08, 0.11), clamp(fog, 0.0, 0.92));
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

// ------------------------------------------------------------ 3D Renderer State

const MAX_PILLARS: i32 = 8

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

  /** Builds the exact right-handed 3D WoW over-the-shoulder camera behind (myX, myZ) looking across the 3D arena. */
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
    // Lower, heroic WoW over-the-shoulder 3rd-person camera: dramatic foreground-to-background 3D depth!
    this.eyeX = myX - fwdX * 140.0
    this.eyeZ = myZ - fwdZ * 140.0
    const eyeGround: f64 = terrainHeight(this.eyeX, this.eyeZ, bossX, bossZ, hasBoss)
    const wantEyeY: f64 = myH + 66.0
    this.eyeY = wantEyeY > eyeGround + 28.0 ? wantEyeY : eyeGround + 28.0
    const atX: f64 = myX + fwdX * 220.0
    const atZ: f64 = myZ + fwdZ * 220.0
    const atY: f64 = myH + 34.0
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
    _arenaBiome: i32,
    waveX: f64,
    waveZ: f64,
    waveR: f64
  ): void {
    if (!this.ready || !this.vpReady || !gfxPassesReady()) {
      return
    }

    // ONLY 4 functional Runic Aegis Cover Monoliths around the active boss (45, 135, 225, 315 deg at R = 215u).
    // Zero decorative clutter anywhere on the terrain! Only draw when within the 3D terrain mesh span.
    let nInst: i32 = 0
    if (hasBoss) {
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
          this.instData[o + 3] = toF32(1.0)
          // Orient the wide shield face perpendicular to the radial ray from the boss
          this.instData[o + 4] = toF32(-ang + 1.57079633)
          this.instData[o + 5] = toF32(waveR > 1.0 ? 1.0 : 0.0)
          this.instData[o + 6] = toF32(0.0)
          this.instData[o + 7] = toF32(0.0)
          nInst = nInst + 1
        }
        gfxStorageWrite(this.pillarBuf, 0, this.instData, nInst * 8)
      }
    }

    // Pass 1: 3D HDR World (Clean Atmospheric Sky + Cool Low-Contrast 3D Terrain + 4 Functional Cover Monoliths)
    gfxPass(this.hdrTarget, GFX_LOAD_CLEAR, 0.025, 0.028, 0.05, 1.0)

    gfxUniform(16, this.eyeX)
    gfxUniform(17, this.eyeY)
    gfxUniform(18, this.eyeZ)
    gfxUniform(19, timeSec)
    gfxUniform(20, camYaw)
    gfxUniform(21, b0)
    gfxUniform(22, b1)
    gfxUniform(23, b2)
    gfxDraw(this.skyShader, 3)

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

    if (nInst > 0) {
      gfxStorageBind(this.pillarBuf)
      for (let i: i32 = 0; i < 16; i++) {
        gfxUniform(i, toF64(this.vp[i]))
      }
      gfxUniform(16, this.eyeX)
      gfxUniform(17, this.eyeY)
      gfxUniform(18, this.eyeZ)
      gfxUniform(19, timeSec)
      gfxDrawInstanced(this.pillarShader, 72, nInst)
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
