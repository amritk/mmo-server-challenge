// Ping of Doom's browser client: the core protocol plus our 0xA0+ boss
// extensions (docs/PROTOCOL.md), over the challenge's WebSocket bridge at /ws.
// A plain-JS stopgap until the Nish wasm client (plan stage "client") can
// open a socket; it draws the 2D world in a 2.5D isometric view.
import { ROSTER } from './roster.js';

// ------------------------------------------------------------ protocol
const C = { HELLO: 1, MOVE: 2, USE: 3, CLASS: 0xb0 };
const S = { WELCOME: 0x81, STATE: 0x82, LEAVE: 0x83, INFO: 0x84, RESULT: 0x85, HOTSPOT: 0x86, TICK_END: 0x87, REJECT: 0x88 };
const X = { BOSS_SPAWN: 0xa0, BOSS: 0xa1, RING: 0xa2, HIT: 0xa3, BOSS_END: 0xa4, RUMBLE: 0xa5, ME: 0xa6 };
const HP_MAX = 100;
// F stops here: inside reach, outside the stomp (190) centred on the boss
const PARK = 235;
const BOSS_BASE = 0xffff0000;
const REACH = 300;
const TICK_MS = 50;

const enc = new TextEncoder();
const dec = new TextDecoder();
class W {
  constructor(op) { this.op = op; this.b = []; }
  u8(v) { this.b.push(v & 255); return this; }
  u32(v) { this.b.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); return this; }
  f32(v) { this.b.push(...new Uint8Array(new Float32Array([v]).buffer)); return this; }
  str(s) { const a = enc.encode(s).slice(0, 16); this.b.push(a.length, ...a); return this; }
  bytes() { const n = this.b.length + 1; return new Uint8Array([n & 255, n >> 8, this.op, ...this.b]); }
}
class R {
  constructor(dv, p, end) { this.dv = dv; this.p = p; this.end = end; }
  u8() { return this.dv.getUint8(this.p++); }
  u16() { const v = this.dv.getUint16(this.p, true); this.p += 2; return v; }
  u32() { const v = this.dv.getUint32(this.p, true); this.p += 4; return v; }
  u64() { const lo = this.dv.getUint32(this.p, true), hi = this.dv.getUint32(this.p + 4, true); this.p += 8; return hi * 4294967296 + lo; }
  f32() { const v = this.dv.getFloat32(this.p, true); this.p += 4; return v; }
  str() { const n = this.u8(); const s = dec.decode(new Uint8Array(this.dv.buffer, this.dv.byteOffset + this.p, n)); this.p += n; return s; }
}

// ------------------------------------------------------------ state
let ws = null;
let rx = new Uint8Array(0);
const me = { id: 0, x: 5000, y: 5000, vx: 5000, vy: 5000, flags: 0, name: '', cls: 0, joined: false, hp: HP_MAX, reviveAt: 0 };
// read by dev tests: a headless browser cannot see module scope
window.__pod = { me, dir: () => dir, rings: () => rings.size };
let tick = 0;
let tickAt = performance.now();
const ents = new Map(); // id -> { x, y, vx, vy, flags, name, seen }
const names = new Map();
const boss = { id: 0, kind: 0, x: 0, y: 0, end: 0, flags: 0, hp: 1000, alive: false, over: null };
let hot = null;
let rumble = null; // { kind, x, y, land }
let glory = 0, fightDmg = 0, kills = 0;
let moveSeq = 0, useSeq = 0, dir = [0, 0], lastUse = -1e9;
const pops = []; // floating damage numbers
const rings = new Map(); // number -> { x, y, r, at, from, boom }
let shake = 0;

const $ = (s) => document.querySelector(s);
const canvas = $('#scene');
const ctx = canvas.getContext('2d');
const mini = $('#mini').getContext('2d');
const TOUCH = matchMedia('(pointer: coarse)').matches;
let CW = 0, CH = 0, DPR = 1, K = 2;

function send(w) { if (ws && ws.readyState === 1) ws.send(w.bytes()); }

function connect(name) {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => send(new W(C.HELLO).str(name));
  ws.onmessage = (ev) => onBytes(new Uint8Array(ev.data));
  ws.onclose = () => { $('#gone').style.display = 'grid'; };
  $('#join').style.display = 'none';
  if (TOUCH) $('#attack').style.display = 'block';
}

function onBytes(chunk) {
  const buf = new Uint8Array(rx.length + chunk.length);
  buf.set(rx); buf.set(chunk, rx.length);
  const dv = new DataView(buf.buffer);
  let p = 0;
  while (buf.length - p >= 2) {
    const len = dv.getUint16(p, true);
    if (buf.length - p - 2 < len) break;
    try { handle(buf[p + 2], new R(dv, p + 3, p + 2 + len)); } catch (e) { console.error('bad frame', buf[p + 2], e); }
    p += 2 + len;
  }
  rx = buf.slice(p);
}

function handle(op, r) {
  switch (op) {
    case S.WELCOME:
      me.id = r.u32(); tick = r.u32(); me.x = me.vx = r.f32(); me.y = me.vy = r.f32(); me.name = r.str(); me.joined = true;
      send(new W(C.CLASS).u8(me.cls));
      feed(`You joined as <b>${esc(me.name)}</b>. Find the boss.`);
      break;
    case S.STATE: {
      r.u32(); const n = r.u16();
      for (let i = 0; i < n; i++) {
        const id = r.u32(), x = r.f32(), y = r.f32(), fl = r.u8();
        let e = ents.get(id);
        if (!e) { e = { x, y, vx: x, vy: y, flags: 0, swing: 0 }; ents.set(id, e); }
        if ((fl >> 5) !== 0 && (e.flags >> 5) === 0) e.swing = 1;
        e.x = x; e.y = y; e.flags = fl; e.seen = tick;
      }
      break;
    }
    case S.LEAVE: { r.u32(); const n = r.u16(); for (let i = 0; i < n; i++) ents.delete(r.u32()); break; }
    case S.INFO: { const id = r.u32(); names.set(id, r.str()); break; }
    case S.RESULT: { r.u32(); r.u16(); glory = r.u64(); break; }
    case S.HOTSPOT: { r.u32(); hot = { x: r.f32(), y: r.f32(), r: r.f32() }; break; }
    case S.TICK_END: {
      tick = r.u32(); tickAt = performance.now(); r.u32();
      me.x = r.f32(); me.y = r.f32(); me.flags = r.u8();
      // anyone not refreshed for a while has left view without a LEAVE yet
      for (const [id, e] of ents) if (tick - e.seen > 30) ents.delete(id);
      break;
    }
    case S.REJECT: break;
    case X.BOSS_SPAWN: {
      boss.id = r.u32(); boss.kind = r.u8(); boss.x = r.f32(); boss.y = r.f32(); boss.end = r.u32();
      boss.alive = true; boss.hp = 1000; boss.over = null; fightDmg = 0; rumble = null; rings.clear();
      const b = ROSTER[boss.kind];
      banner(b.name, b.title, `“${b.spawn}”`, 4200);
      shake = 1;
      feed(`<b>${esc(b.name)}</b> has landed!`);
      break;
    }
    case X.BOSS: {
      const id = r.u32(), fl = r.u8(), pm = r.u16();
      if (id === boss.id) { boss.flags = fl; boss.hp = pm; boss.alive = (fl & 3) !== 3; }
      break;
    }
    case X.HIT: {
      r.u32(); const d = r.u16(); fightDmg = r.u32();
      pops.push({ x: boss.x + (Math.random() - 0.5) * 30, y: boss.y + (Math.random() - 0.5) * 30, d, t: 0 });
      if (d >= 40) shake = Math.max(shake, d >= 150 ? 0.9 : 0.5);
      break;
    }
    case X.BOSS_END: {
      const id = r.u32(), how = r.u8(); r.u32();
      const top = [];
      if (r.p < r.end) { const n = r.u8(); for (let i = 0; i < n; i++) top.push({ id: r.u32(), dmg: r.u32(), name: r.str() }); }
      if (id !== boss.id) break;
      const b = ROSTER[boss.kind];
      boss.alive = false; boss.over = how; rings.clear();
      mvpCard(top, how);
      if (how === 0) {
        if (fightDmg > 0) kills++;
        banner(`${b.name} DEFEATED`, fightDmg > 0 ? `you dealt ${fightDmg.toLocaleString()} damage` : 'the crowd brought him down', '', 3800);
        feed(`<b>${esc(b.name)}</b> was defeated.`);
        shake = 0.7;
      } else {
        banner(`${b.name} escaped`, '', `“${b.escape}”`, 3000);
        feed(`<b>${esc(b.name)}</b> got away.`);
      }
      break;
    }
    case X.RUMBLE: {
      rumble = { kind: r.u8(), x: r.f32(), y: r.f32(), land: r.u32() };
      shake = 0.35;
      banner('The ground rumbles...', `${ROSTER[rumble.kind].name} lands in 10 s`, 'follow the red arrow', 2600);
      feed(`Rumble! <b>${esc(ROSTER[rumble.kind].name)}</b> is coming.`);
      break;
    }
    case X.RING: {
      const no = r.u16(), x = r.f32(), y = r.f32(), rad = r.f32(), at = r.u32();
      rings.set(no, { x, y, r: rad, at, from: tick, boom: 0 });
      break;
    }
    case X.ME: {
      const hp = r.u8(), by = r.u16(), revive = r.u32();
      const was = me.hp;
      me.hp = hp; me.reviveAt = revive;
      if (hp < was) {
        pops.push({ x: me.x, y: me.y, d: hp - was, t: 0, self: true });
        shake = Math.max(shake, 0.45);
        const el = $('#hurt'); el.style.transition = 'none'; el.style.opacity = '1';
        requestAnimationFrame(() => { el.style.transition = 'opacity .6s'; el.style.opacity = '0'; });
        if (hp === 0) {
          banner('YOU FELL', `a ghost rises again in ${Math.round((revive - tick) / 20)} s, or when the next boss lands`, '', 3200);
          feed('You fell. Ghosts deal no damage.');
        }
      } else if (was === 0 && hp > 0) {
        feed('You rise again!');
      }
      break;
    }
    default: break; // other extensions: not ours
  }
}

// ------------------------------------------------------------ input
const keys = new Set();
// Physical keys (e.code), so WASD sits in the same place on any layout, read in
// the capture phase so page-level handlers cannot get in first.
const MOVE_KEYS = { KeyW: 'u', ArrowUp: 'u', KeyS: 'd', ArrowDown: 'd', KeyA: 'l', ArrowLeft: 'l', KeyD: 'r', ArrowRight: 'r' };
addEventListener('keydown', (e) => {
  if (!me.joined || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.code === 'Space') { attack(); e.preventDefault(); return; }
  if (e.code === 'KeyF') { if (!e.repeat) { autoRun = !autoRun; if (!autoRun) updateDir(); } e.preventDefault(); return; }
  const m = MOVE_KEYS[e.code];
  if (!m) return;
  e.preventDefault();
  autoRun = false;
  keys.add(e.code); updateDir();
}, true);
addEventListener('keyup', (e) => { if (keys.delete(e.code)) updateDir(); }, true);
addEventListener('blur', () => { keys.clear(); touchDir = null; updateDir(); });
canvas.addEventListener('mousedown', () => { if (me.joined && !TOUCH) attack(); });

// touch: hold anywhere to walk toward your finger
let touchDir = null;
let autoRun = false;
const touchAt = (t) => {
  autoRun = false;
  const [px, py] = iso(me.vx, me.vy); // the camera may lean off you
  const dx = t.clientX - px, dy = t.clientY - py;
  const l = Math.hypot(dx, dy);
  touchDir = l < 24 ? null : [dx / l, dy / l];
  updateDir();
};
canvas.addEventListener('touchstart', (e) => { touchAt(e.touches[0]); e.preventDefault(); }, { passive: false });
canvas.addEventListener('touchmove', (e) => { touchAt(e.touches[0]); e.preventDefault(); }, { passive: false });
canvas.addEventListener('touchend', (e) => { if (e.touches.length === 0) { touchDir = null; updateDir(); } });
$('#attack').addEventListener('touchstart', (e) => { attack(); e.preventDefault(); e.stopPropagation(); }, { passive: false });

function updateDir() {
  // screen directions to world: screen x is (wx - wy), screen y is (wx + wy) / 2
  let sx = 0, sy = 0;
  if (touchDir) [sx, sy] = touchDir;
  const held = (d) => [...keys].some((c) => MOVE_KEYS[c] === d);
  if (held('u')) sy -= 1;
  if (held('d')) sy += 1;
  if (held('l')) sx -= 1;
  if (held('r')) sx += 1;
  let dx = (sx + 2 * sy) / 2, dy = (2 * sy - sx) / 2;
  const l = Math.hypot(dx, dy);
  if (l > 0) { dx = Math.round(dx / l * 1000) / 1000; dy = Math.round(dy / l * 1000) / 1000; }
  if (dx !== dir[0] || dy !== dir[1]) { dir = [dx, dy]; send(new W(C.MOVE).u32(++moveSeq).f32(dx).f32(dy)); }
}

// F: run to the boss (or to where the rumble says the next one lands)
function steer() {
  if (!autoRun || !me.joined) return;
  const t = rumble ?? (boss.id !== 0 ? boss : null);
  if (!t) return;
  let dx = t.x - me.x, dy = t.y - me.y;
  const l = Math.hypot(dx, dy);
  if (l < (t === rumble ? 120 : PARK)) { autoRun = false; updateDir(); return; }
  dx = Math.round(dx / l * 50) / 50; dy = Math.round(dy / l * 50) / 50;
  if (dx !== dir[0] || dy !== dir[1]) { dir = [dx, dy]; send(new W(C.MOVE).u32(++moveSeq).f32(dx).f32(dy)); }
}

function attack() {
  const now = performance.now();
  if (now - lastUse < 1000) return;
  lastUse = now;
  send(new W(C.USE).u32(++useSeq));
}

// ------------------------------------------------------------ hud
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let bannerTimer = 0;
function banner(big, sub, line, ms) {
  const el = $('#banner');
  el.querySelector('.big').textContent = big;
  el.querySelector('.sub').textContent = sub;
  el.querySelector('.line').textContent = line;
  el.classList.add('on');
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => el.classList.remove('on'), ms);
}
let mvpTimer = 0;
function mvpCard(top, how) {
  const el = $('#mvp');
  if (top.length === 0) return;
  el.querySelector('h3').textContent = how === 0 ? 'TOP DAMAGE' : 'TOP DAMAGE · HE GOT AWAY';
  el.querySelector('.rows').innerHTML = top.map((t, i) =>
    `<div class="row${t.id === me.id ? ' me' : ''}"><span>${['🥇', '🥈', '🥉'][i]} ${esc(t.name || names.get(t.id) || 'someone')}</span><b>${t.dmg.toLocaleString()}</b></div>`).join('');
  const mine = top.findIndex((t) => t.id === me.id);
  el.querySelector('.you').textContent = mine >= 0 ? 'That\'s you! Glory to the top three.' : fightDmg > 0 ? `you dealt ${fightDmg.toLocaleString()}` : '';
  el.classList.add('on');
  clearTimeout(mvpTimer);
  mvpTimer = setTimeout(() => el.classList.remove('on'), 6500);
}
function feed(html) {
  const el = $('#feed');
  const d = document.createElement('div');
  d.innerHTML = html;
  el.prepend(d);
  while (el.children.length > 6) el.lastChild.remove();
}
function hud() {
  const bar = $('#bossbar');
  if (boss.id === 0) { bar.style.display = 'none'; } else {
    bar.style.display = 'block';
    const b = ROSTER[boss.kind];
    bar.querySelector('.name').textContent = b.name;
    bar.querySelector('.title').textContent = b.title;
    bar.querySelector('.fill').style.width = `${boss.alive ? boss.hp / 10 : 0}%`;
    bar.querySelector('.bar').classList.toggle('rage', boss.alive && (boss.flags & 4) !== 0);
    const left = Math.max(0, Math.ceil((boss.end - tick) / 20));
    bar.querySelector('.hp').textContent = boss.over === 0 || (!boss.alive && boss.over === null) ? 'DEFEATED' : boss.over === 1 ? 'ESCAPED' : `${(boss.hp / 10).toFixed(1)}%`;
    bar.querySelector('.time').textContent = boss.alive ? `escapes in ${left}s` : `next boss in ${left}s`;
  }
  const d = Math.hypot(me.vx - boss.x, me.vy - boss.y);
  const range = boss.alive ? (d <= REACH ? '<b>in range</b>' : `${Math.round(d)} units away`) : '';
  const hb = $('#hpbar');
  hb.querySelector('.fill').style.width = `${me.hp}%`;
  hb.classList.toggle('low', me.hp <= 34);
  hb.querySelector('.v').textContent = me.hp === 0 ? `ghost · ${Math.max(0, Math.ceil((me.reviveAt - tick) / 20))}s` : `${me.hp}`;
  $('#ghostveil').style.display = me.joined && me.hp === 0 ? 'block' : 'none';
  $('#stats').innerHTML = `Glory <b>${glory.toLocaleString()}</b> · damage this fight <b>${fightDmg.toLocaleString()}</b> · kills <b>${kills}</b><br>${range}`;
}

// ------------------------------------------------------------ drawing
function resize() {
  DPR = Math.min(devicePixelRatio || 1, 2);
  CW = innerWidth; CH = innerHeight;
  canvas.width = CW * DPR; canvas.height = CH * DPR;
  // fit the boss's whole reach (300 units) plus a margin around you
  K = Math.max(1.0, Math.min(CW / 2 / 1.414 / 290, CH / 1.414 / 290) * 1.1);
}
addEventListener('resize', resize);
resize();

const hash = (n) => { n = Math.imul(n ^ (n >>> 16), 0x45d9f3b); n = Math.imul(n ^ (n >>> 16), 0x45d9f3b); return (n ^ (n >>> 16)) >>> 0; };
let camX = 5000, camY = 5000, camLean = 0;
const iso = (x, y) => [CW / 2 + (x - camX - (y - camY)) * K, CH / 2 + (x - camX + (y - camY)) * K * 0.5];

function ground() {
  const g = ctx.createRadialGradient(CW / 2, CH / 2, 0, CW / 2, CH / 2, Math.max(CW, CH) * 0.7);
  g.addColorStop(0, '#2a2236'); g.addColorStop(1, '#0c0a14');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, CW, CH);
  // 50-unit flagstones in view, with a little seeded rubble on some
  const T = 25, N = 10000 / T;
  const span = Math.ceil((CW + CH) / K / T) + 2;
  const c0 = Math.floor(camX / T) - span, r0 = Math.floor(camY / T) - span;
  for (let r = r0; r <= r0 + 2 * span; r++) {
    for (let c = c0; c <= c0 + 2 * span; c++) {
      if (c < 0 || r < 0 || c >= N || r >= N) continue;
      const [ax, ay] = iso(c * T, r * T);
      if (ax < -60 * K || ax > CW + 60 * K || ay < -40 * K || ay > CH + 40 * K) continue;
      const h = hash(c * 7919 + r * 104729);
      const [bx, by] = iso(c * T + T, r * T);
      const [cx, cy] = iso(c * T + T, r * T + T);
      const [dx, dy] = iso(c * T, r * T + T);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.lineTo(cx, cy); ctx.lineTo(dx, dy); ctx.closePath();
      const l = 15 + (h % 5);
      ctx.fillStyle = `hsl(265 14% ${l}%)`;
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.lineWidth = 1; ctx.stroke();
      if (h % 11 === 0) {
        const [px, py] = iso(c * T + 5 + (h >>> 8) % 15, r * T + 5 + (h >>> 16) % 15);
        ctx.fillStyle = 'rgba(0,0,0,.35)';
        ctx.beginPath(); ctx.ellipse(px, py, 3 * K, 1.5 * K, 0, 0, 7); ctx.fill();
      }
    }
  }
  // map edge
  ctx.strokeStyle = 'rgba(255,80,100,.5)'; ctx.lineWidth = 3;
  ctx.beginPath();
  for (const [x, y] of [[0, 0], [10000, 0], [10000, 10000], [0, 10000], [0, 0]]) { const [sx, sy] = iso(x, y); ctx.lineTo(sx, sy); }
  ctx.stroke();
}

function ring(x, y, rad, color, width, dash) {
  ctx.save();
  ctx.strokeStyle = color; ctx.lineWidth = width;
  if (dash) ctx.setLineDash(dash);
  const [sx, sy] = iso(x, y);
  ctx.beginPath(); ctx.ellipse(sx, sy, rad * K * 1.414, rad * K * 0.707, 0, 0, 7); ctx.stroke();
  ctx.restore();
}

const CLASS_COLORS = ['#d9534f', '#9b6bff', '#43b581', '#5bc0de'];
function player(e, self) {
  const [sx, sy] = iso(e.vx, e.vy);
  const s = K * (self ? 1.15 : 1);
  const cls = e.flags & 3;
  const ghost = (e.flags & 4) !== 0;
  if (ghost) {
    // a pale, floating wisp
    ctx.save();
    ctx.globalAlpha = self ? 0.75 : 0.35;
    const f = Math.sin(performance.now() / 260 + (e.id % 7)) * 2 * s;
    ctx.fillStyle = '#bcd0ff';
    ctx.beginPath(); ctx.arc(sx, sy - 16 * s + f, 4 * s, Math.PI, 0); ctx.lineTo(sx + 4 * s, sy - 6 * s + f);
    ctx.lineTo(sx + 1.5 * s, sy - 8 * s + f); ctx.lineTo(sx - 1.5 * s, sy - 6 * s + f); ctx.lineTo(sx - 4 * s, sy - 8 * s + f); ctx.closePath(); ctx.fill();
    ctx.restore();
    if (self) { ctx.fillStyle = '#bcd0ff'; ctx.font = `700 ${Math.max(11, 4 * K)}px system-ui`; ctx.textAlign = 'center'; ctx.fillText(me.name, sx, sy - 24 * s); }
    return;
  }
  ctx.fillStyle = 'rgba(0,0,0,.35)';
  ctx.beginPath(); ctx.ellipse(sx, sy, 5 * s, 2.5 * s, 0, 0, 7); ctx.fill();
  const act = e.flags >> 5;
  const lean = e.swing > 0 ? Math.sin(e.swing * Math.PI) * 4 * s : 0;
  ctx.fillStyle = self ? '#ffcf5a' : CLASS_COLORS[cls];
  ctx.beginPath(); ctx.roundRect(sx - 3.5 * s + lean * 0.3, sy - 14 * s, 7 * s, 13 * s, 3 * s); ctx.fill();
  ctx.fillStyle = '#f2d6b3';
  ctx.beginPath(); ctx.arc(sx + lean * 0.5, sy - 16 * s, 3 * s, 0, 7); ctx.fill();
  // class headgear / emblem
  if (cls === 1) {
    // Mage: pointed hat
    ctx.fillStyle = '#6f42c1';
    ctx.beginPath(); ctx.moveTo(sx - 4 * s + lean * 0.5, sy - 18 * s); ctx.lineTo(sx + lean * 0.5, sy - 25 * s); ctx.lineTo(sx + 4 * s + lean * 0.5, sy - 18 * s); ctx.closePath(); ctx.fill();
  } else if (cls === 2) {
    // Ranger: hood
    ctx.fillStyle = '#2d8659';
    ctx.beginPath(); ctx.arc(sx + lean * 0.5, sy - 16.5 * s, 3.4 * s, Math.PI, 0); ctx.fill();
  } else if (cls === 3) {
    // Cleric: halo
    ctx.strokeStyle = '#ffec99'; ctx.lineWidth = Math.max(1, 0.9 * s);
    ctx.beginPath(); ctx.ellipse(sx + lean * 0.5, sy - 21 * s, 3.2 * s, 1.1 * s, 0, 0, 7); ctx.stroke();
  } else {
    // Warrior: helm crest
    ctx.fillStyle = '#c9302c';
    ctx.fillRect(sx - 1 * s + lean * 0.5, sy - 21 * s, 2 * s, 3 * s);
  }
  if (act > 0) {
    // weapon swing; brighter for crits
    ctx.strokeStyle = act === 3 ? '#ff4dff' : act === 2 ? '#ffcf5a' : '#e8e4f4';
    ctx.lineWidth = Math.max(1.5, 1.2 * s);
    ctx.beginPath(); ctx.moveTo(sx + 3 * s, sy - 9 * s); ctx.lineTo(sx + 3 * s + lean * 2 + 5 * s, sy - 18 * s + lean); ctx.stroke();
  }
  const q = (e.flags >> 3) & 3;
  if (!self && q < 3) {
    // hurt: a small bar over their head
    ctx.fillStyle = '#000'; ctx.fillRect(sx - 6 * s, sy - 23 * s, 12 * s, 2 * s);
    ctx.fillStyle = q === 0 ? '#e0452b' : '#ffb347'; ctx.fillRect(sx - 6 * s, sy - 23 * s, 12 * s * (q + 1) / 4, 2 * s);
  }
  if (self) {
    ctx.fillStyle = '#fff'; ctx.font = `700 ${Math.max(11, 4 * K)}px system-ui`; ctx.textAlign = 'center';
    ctx.fillText(me.name, sx, sy - 22 * s);
  }
}

const BOSS_HUE = [0, 200, 35, 15, 260, 180, 90, 300, 120, 220, 50, 330];
function drawBoss(now) {
  if (boss.id === 0) return;
  const [sx, sy] = iso(boss.x, boss.y);
  const s = K * 1.0;
  const hue = BOSS_HUE[boss.kind % BOSS_HUE.length];
  const dead = !boss.alive;
  const rage = (boss.flags & 4) !== 0 && !dead;
  const bob = dead ? 0 : Math.sin(now / 300) * 2 * s;
  ctx.fillStyle = 'rgba(0,0,0,.45)';
  ctx.beginPath(); ctx.ellipse(sx, sy, 26 * s, 12 * s, 0, 0, 7); ctx.fill();
  if (dead && boss.over === 1) return; // escaped: only the scorch mark
  ctx.save();
  if (dead) { ctx.translate(sx, sy - 8 * s); ctx.rotate(1.35); ctx.translate(-sx, -(sy - 8 * s)); ctx.globalAlpha = 0.55; }
  const body = dead ? '#555' : `hsl(${hue} 60% ${rage ? 50 : 38}%)`;
  // legs, body, head, horns
  ctx.fillStyle = dead ? '#444' : `hsl(${hue} 50% 24%)`;
  ctx.fillRect(sx - 14 * s, sy - 16 * s, 9 * s, 16 * s);
  ctx.fillRect(sx + 5 * s, sy - 16 * s, 9 * s, 16 * s);
  ctx.fillStyle = body;
  ctx.beginPath(); ctx.ellipse(sx, sy - 34 * s + bob, 22 * s, 22 * s, 0, 0, 7); ctx.fill();
  ctx.beginPath(); ctx.ellipse(sx, sy - 60 * s + bob, 12 * s, 11 * s, 0, 0, 7); ctx.fill();
  ctx.fillStyle = dead ? '#333' : '#f4ead2';
  for (const side of [-1, 1]) {
    ctx.beginPath();
    ctx.moveTo(sx + side * 8 * s, sy - 66 * s + bob);
    ctx.lineTo(sx + side * 20 * s, sy - 84 * s + bob);
    ctx.lineTo(sx + side * 4 * s, sy - 70 * s + bob);
    ctx.fill();
  }
  if (!dead) {
    ctx.fillStyle = rage ? '#fff' : '#ffdd33';
    ctx.shadowColor = rage ? '#ff3d00' : '#ffdd33'; ctx.shadowBlur = 12;
    ctx.beginPath(); ctx.arc(sx - 4.5 * s, sy - 61 * s + bob, 2.4 * s, 0, 7); ctx.arc(sx + 4.5 * s, sy - 61 * s + bob, 2.4 * s, 0, 7); ctx.fill();
  }
  ctx.restore();
  // floating name and HP bar
  if (!dead) {
    const w = 60 * s;
    ctx.fillStyle = '#000'; ctx.fillRect(sx - w / 2 - 2, sy - 98 * s - 2, w + 4, 6 * s + 4);
    ctx.fillStyle = rage ? '#ff7a00' : '#e23a4e'; ctx.fillRect(sx - w / 2, sy - 98 * s, w * boss.hp / 1000, 6 * s);
    ctx.fillStyle = '#fff'; ctx.font = `800 ${Math.max(12, 5 * K)}px system-ui`; ctx.textAlign = 'center';
    ctx.fillText(ROSTER[boss.kind].name, sx, sy - 102 * s);
  }
}

// AoE telegraphs: a red disc that fills from the middle until it hits, then a flash
function drawRings(now) {
  const ft = tick + Math.min(1, (now - tickAt) / TICK_MS);
  let inside = false;
  for (const [no, g] of rings) {
    const [sx, sy] = iso(g.x, g.y);
    const rx = g.r * K * 1.414, ry = g.r * K * 0.707;
    if (ft >= g.at) {
      if (g.boom === 0) { g.boom = now; if (Math.hypot(me.x - g.x, me.y - g.y) < g.r + 200) shake = Math.max(shake, 0.3); }
      const t = (now - g.boom) / 450;
      if (t > 1) { rings.delete(no); continue; }
      ctx.fillStyle = `rgba(255,190,120,${0.55 * (1 - t)})`;
      ctx.beginPath(); ctx.ellipse(sx, sy, rx * (1 + t * 0.15), ry * (1 + t * 0.15), 0, 0, 7); ctx.fill();
      continue;
    }
    const p = Math.max(0, Math.min(1, (ft - g.from) / Math.max(1, g.at - g.from)));
    ctx.fillStyle = 'rgba(255,40,60,.16)';
    ctx.beginPath(); ctx.ellipse(sx, sy, rx, ry, 0, 0, 7); ctx.fill();
    ctx.fillStyle = `rgba(255,40,60,${0.18 + 0.25 * p})`;
    ctx.beginPath(); ctx.ellipse(sx, sy, rx * p, ry * p, 0, 0, 7); ctx.fill();
    ctx.strokeStyle = `rgba(255,70,90,${0.6 + 0.4 * Math.sin(now / 70)})`; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.ellipse(sx, sy, rx, ry, 0, 0, 7); ctx.stroke();
    if (Math.hypot(me.x - g.x, me.y - g.y) <= g.r) inside = true;
  }
  if (inside && me.hp > 0) {
    const [sx, sy] = iso(me.vx, me.vy);
    ctx.fillStyle = '#ff4d5e'; ctx.font = `900 ${Math.max(14, 5 * K)}px system-ui`; ctx.textAlign = 'center';
    ctx.lineWidth = 3; ctx.strokeStyle = '#000';
    ctx.strokeText('MOVE!', sx, sy - 30 * K); ctx.fillText('MOVE!', sx, sy - 30 * K);
  }
}

function arrowTo(x, y, color, label) {
  const [tx, ty] = iso(x, y);
  if (tx > 40 && tx < CW - 40 && ty > 90 && ty < CH - 40) return;
  const a = Math.atan2(ty - CH / 2, tx - CW / 2);
  const rx = CW / 2 - 60, ry = CH / 2 - 70;
  const t = Math.min(rx / Math.abs(Math.cos(a) || 1e-9), ry / Math.abs(Math.sin(a) || 1e-9));
  const ax = CW / 2 + Math.cos(a) * t, ay = Math.max(140, CH / 2 + Math.sin(a) * t);
  ctx.save();
  ctx.translate(ax, ay); ctx.rotate(a);
  ctx.fillStyle = color; ctx.strokeStyle = '#000'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(18, 0); ctx.lineTo(-10, -12); ctx.lineTo(-4, 0); ctx.lineTo(-10, 12); ctx.closePath(); ctx.fill(); ctx.stroke();
  ctx.restore();
  ctx.fillStyle = '#fff'; ctx.font = '700 12px system-ui'; ctx.textAlign = 'center';
  ctx.fillText(label, ax - Math.cos(a) * 34, ay - Math.sin(a) * 30 + 4);
}

function minimap() {
  const m = mini, sc = 150 / 10000;
  m.clearRect(0, 0, 150, 150);
  if (hot) { m.strokeStyle = 'rgba(255,207,90,.6)'; m.beginPath(); m.arc(hot.x * sc, hot.y * sc, 5, 0, 7); m.stroke(); }
  if (rumble) { m.fillStyle = 'rgba(255,61,0,.8)'; m.beginPath(); m.arc(rumble.x * sc, rumble.y * sc, 4, 0, 7); m.fill(); }
  if (boss.id !== 0) { m.fillStyle = boss.alive ? '#ff4d5e' : '#666'; m.fillRect(boss.x * sc - 3, boss.y * sc - 3, 6, 6); }
  m.fillStyle = '#ffcf5a'; m.beginPath(); m.arc(me.vx * sc, me.vy * sc, 3, 0, 7); m.fill();
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  // ease toward the latest server positions (20 Hz) so movement is smooth
  const f = 1 - Math.exp(-dt * 18);
  me.vx += (me.x - me.vx) * f; me.vy += (me.y - me.vy) * f;
  for (const [id, e] of ents) {
    e.id = id;
    e.vx += (e.x - e.vx) * f; e.vy += (e.y - e.vy) * f;
    if (e.swing > 0) e.swing = Math.max(0, e.swing - dt * 3);
  }
  // in a fight, lean the camera toward the boss so both stay on screen
  let lean = 0;
  if (boss.id !== 0 && boss.alive) { const d = Math.hypot(boss.x - me.vx, boss.y - me.vy); if (d < 700) lean = 0.4 * Math.min(1, (700 - d) / 200); }
  camLean += (lean - camLean) * f * 0.25;
  camX = me.vx + (boss.x - me.vx) * camLean; camY = me.vy + (boss.y - me.vy) * camLean;
  steer();
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  if (shake > 0) {
    const m = shake * 14;
    ctx.translate((Math.random() - 0.5) * m, (Math.random() - 0.5) * m);
    shake = Math.max(0, shake - dt * 1.2);
  }
  ground();
  if (hot) ring(hot.x, hot.y, hot.r, 'rgba(255,207,90,.25)', 2, [8, 8]);
  if (boss.id !== 0 && boss.alive) ring(boss.x, boss.y, REACH, 'rgba(255,77,94,.35)', 2, [4, 10]);
  if (rumble) {
    const p = 0.5 + 0.5 * Math.sin(now / 120);
    ring(rumble.x, rumble.y, 60 + 30 * p, `rgba(255,61,0,${0.3 + 0.4 * p})`, 4);
  }
  drawRings(now);
  // y-sorted: players and the boss, by depth (x + y)
  const list = [];
  for (const [id, e] of ents) if (id < BOSS_BASE) list.push([e.vx + e.vy, () => player(e, false)]);
  if (me.joined) list.push([me.vx + me.vy, () => player({ id: me.id, vx: me.vx, vy: me.vy, flags: me.flags, swing: 0 }, true)]);
  if (boss.id !== 0) list.push([boss.x + boss.y, () => drawBoss(now)]);
  list.sort((a, b) => a[0] - b[0]);
  for (const [, draw] of list) draw();
  // damage numbers
  for (let i = pops.length - 1; i >= 0; i--) {
    const p = pops[i];
    p.t += dt;
    if (p.t > 1.2) { pops.splice(i, 1); continue; }
    const [sx, sy] = iso(p.x, p.y);
    const big = p.d >= 150 ? 2.2 : p.d >= 40 ? 1.7 : p.d >= 5 ? 1.25 : 1;
    ctx.globalAlpha = 1 - p.t / 1.2;
    ctx.font = `900 ${Math.round(14 * big)}px system-ui`; ctx.textAlign = 'center';
    ctx.lineWidth = 3; ctx.strokeStyle = '#000';
    const y = sy - 70 * K - p.t * 50;
    const txt = p.self ? `${p.d}` : p.d >= 150 ? `MYTHIC ${p.d}!` : `${p.d}`;
    ctx.strokeText(txt, sx, p.self ? sy - 30 * K - p.t * 40 : y);
    ctx.fillStyle = p.self ? '#ff3b4e' : p.d >= 150 ? '#ff4dff' : p.d >= 40 ? '#ff9f1a' : p.d >= 5 ? '#ffcf5a' : '#fff';
    if (p.self) { ctx.fillText(txt, sx, sy - 30 * K - p.t * 40); ctx.globalAlpha = 1; continue; }
    ctx.fillText(txt, sx, y);
    ctx.globalAlpha = 1;
  }
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  if (me.joined) {
    if (rumble) arrowTo(rumble.x, rumble.y, '#ff3d00', `${ROSTER[rumble.kind].name}`);
    else if (boss.id !== 0 && boss.alive) arrowTo(boss.x, boss.y, '#ff4d5e', `${Math.round(Math.hypot(me.vx - boss.x, me.vy - boss.y))}`);
    // attack cooldown under your feet
    const cd = Math.min(1, (now - lastUse) / 1000);
    if (cd < 1) {
      const [sx, sy] = iso(me.vx, me.vy);
      ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(sx, sy + 8, 7, -Math.PI / 2, -Math.PI / 2 + cd * Math.PI * 2); ctx.stroke();
    }
  }
  hud();
  minimap();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

for (const btn of document.querySelectorAll('#classes .cls')) {
  btn.addEventListener('click', () => {
    for (const b of document.querySelectorAll('#classes .cls')) b.classList.remove('on');
    btn.classList.add('on');
    me.cls = Number(btn.dataset.c) & 3;
  });
}
$('#join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  connect($('#name').value.trim() || 'hero');
});
$('#name').focus();
