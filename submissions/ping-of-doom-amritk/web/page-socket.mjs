// WP102 page-side WebSocket pump for a Nish wasm32 module using client/socket.ts.
// Reads SOCKET_CTRL, SOCKET_URL, SOCKET_OUT, SOCKET_IN directly from module storage.

const IDLE = 0;
const CONNECTING = 1;
const OPEN = 2;
const CLOSING = 3;
const CLOSED = 4;

const REQ_NONE = 0;
const REQ_CONNECT = 1;
const REQ_CLOSE = 2;

const RING_HDR = 8;
const REC_HDR = 5;

function readU32LE(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeU32LE(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function norm(v, cap) {
  const span = cap * 2;
  let r = v % span;
  if (r < 0) r += span;
  return r;
}

function byteRingUsed(ring, cap) {
  const head = norm(readU32LE(ring, 0), cap);
  const tail = norm(readU32LE(ring, 4), cap);
  const used = norm(tail - head, cap);
  return used > cap ? cap : used;
}

function byteRingPush(ring, kind, bytes) {
  const cap = ring.length - RING_HDR;
  const need = REC_HDR + bytes.length;
  if (need > cap - byteRingUsed(ring, cap)) return false;
  const span = cap * 2;
  let tail = norm(readU32LE(ring, 4), cap);
  let pos = tail % cap;
  const n = bytes.length;
  ring[RING_HDR + pos] = n & 0xff; pos = (pos + 1) % cap;
  ring[RING_HDR + pos] = (n >>> 8) & 0xff; pos = (pos + 1) % cap;
  ring[RING_HDR + pos] = (n >>> 16) & 0xff; pos = (pos + 1) % cap;
  ring[RING_HDR + pos] = (n >>> 24) & 0xff; pos = (pos + 1) % cap;
  ring[RING_HDR + pos] = kind & 0xff; pos = (pos + 1) % cap;
  const first = Math.min(n, cap - pos);
  ring.set(bytes.subarray(0, first), RING_HDR + pos);
  if (first < n) ring.set(bytes.subarray(first), RING_HDR);
  writeU32LE(ring, 4, (tail + need) % span);
  return true;
}

function byteRingShift(ring) {
  const cap = ring.length - RING_HDR;
  const used = byteRingUsed(ring, cap);
  if (used < REC_HDR) return null;
  const head = norm(readU32LE(ring, 0), cap);
  const p0 = head % cap;
  const len = (ring[RING_HDR + p0]
    | (ring[RING_HDR + ((p0 + 1) % cap)] << 8)
    | (ring[RING_HDR + ((p0 + 2) % cap)] << 16)
    | (ring[RING_HDR + ((p0 + 3) % cap)] << 24)) >>> 0;
  if (REC_HDR + len > used) {
    writeU32LE(ring, 0, readU32LE(ring, 4));
    return null;
  }
  const kind = ring[RING_HDR + ((p0 + 4) % cap)];
  const out = new Uint8Array(len);
  const pos = (head + REC_HDR) % cap;
  const first = Math.min(len, cap - pos);
  out.set(ring.subarray(RING_HDR + pos, RING_HDR + pos + first), 0);
  if (first < len) out.set(ring.subarray(RING_HDR, RING_HDR + (len - first)), first);
  writeU32LE(ring, 0, (head + REC_HDR + len) % (cap * 2));
  return { kind, bytes: out };
}

function resolveWsUrl(raw) {
  if (raw.startsWith('ws://') || raw.startsWith('wss://')) return raw;
  if (raw.startsWith('/')) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}${raw}`;
  }
  return null;
}

export function attachSocket(mod, options = {}) {
  const WS = options.WebSocket ?? globalThis.WebSocket;
  const maxQueuedBytes = options.maxQueuedBytes ?? (4 * 1024 * 1024);
  const dec = new TextDecoder();
  const enc = new TextEncoder();

  let ws = null;
  let generation = 0;
  const queue = [];
  let queuedBytes = 0;

  const storage = () => mod.views().storage;
  const asBytes = (view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

  function openSocket(ctrl, urlView) {
    const raw = options.url ?? dec.decode(asBytes(urlView).subarray(0, ctrl[4]));
    const resolved = resolveWsUrl(raw);
    generation++;
    ctrl[6] = generation;
    if (!resolved) {
      ctrl[1] = CLOSED;
      ctrl[2] = 1006;
      return;
    }
    const gen = generation;
    queue.length = 0;
    queuedBytes = 0;
    ctrl[1] = CONNECTING;
    ctrl[2] = 0;
    try {
      ws = new WS(resolved);
      ws.binaryType = 'arraybuffer';
    } catch {
      ctrl[1] = CLOSED;
      ctrl[2] = 1006;
      ws = null;
      return;
    }
    const cur = ws;
    cur.onopen = () => {
      if (gen !== generation) return;
      storage().SOCKET_CTRL[1] = OPEN;
    };
    cur.onmessage = (ev) => {
      if (gen !== generation) return;
      let kind = 0;
      let bytes;
      if (typeof ev.data === 'string') {
        kind = 1;
        bytes = enc.encode(ev.data);
      } else {
        bytes = new Uint8Array(ev.data);
      }
      const inRing = asBytes(storage().SOCKET_IN);
      if (REC_HDR + bytes.length > inRing.length - RING_HDR || queuedBytes + bytes.length > maxQueuedBytes) {
        try { cur.close(1009); } catch {}
        storage().SOCKET_CTRL[1] = CLOSED;
        storage().SOCKET_CTRL[2] = 1009;
        return;
      }
      queue.push({ kind, bytes });
      queuedBytes += bytes.length;
    };
    cur.onclose = (ev) => {
      if (gen !== generation) return;
      const c = storage().SOCKET_CTRL;
      c[1] = CLOSED;
      c[2] = ev.code || 1006;
      if (ws === cur) ws = null;
      if (options.onClose) options.onClose(c[2]);
    };
    cur.onerror = () => {
      if (gen !== generation) return;
      const c = storage().SOCKET_CTRL;
      if (c[2] === 0) c[2] = 1006;
    };
  }

  return {
    beforeStep() {
      const st = storage();
      const ctrl = st.SOCKET_CTRL;
      const req = ctrl[0];
      if (req !== REQ_NONE) {
        ctrl[0] = REQ_NONE;
        if (req === REQ_CONNECT) {
          if (ws) { try { ws.close(1000); } catch {} ws = null; }
          openSocket(ctrl, st.SOCKET_URL);
        } else if (req === REQ_CLOSE) {
          if (ws) {
            ctrl[1] = CLOSING;
            try { ws.close(ctrl[7] || 1000); } catch {}
          } else {
            ctrl[1] = CLOSED;
          }
        }
      }
      const inRing = asBytes(st.SOCKET_IN);
      while (queue.length > 0) {
        const msg = queue[0];
        if (!byteRingPush(inRing, msg.kind, msg.bytes)) break;
        queue.shift();
        queuedBytes -= msg.bytes.length;
      }
    },
    afterStep() {
      const st = storage();
      const ctrl = st.SOCKET_CTRL;
      const outRing = asBytes(st.SOCKET_OUT);
      while (ws && ws.readyState === 1) {
        const msg = byteRingShift(outRing);
        if (!msg) break;
        ws.send(msg.kind === 1 ? dec.decode(msg.bytes) : msg.bytes);
      }
      ctrl[3] = ws ? (ws.bufferedAmount | 0) : 0;
    },
    close() {
      generation++;
      if (ws) { try { ws.close(1000); } catch {} ws = null; }
    },
  };
}
