// WP102 host socket (candidate for upstream nish/host/socket):
// A single-producer, single-consumer byte-record ring over module storage,
// pumped by web/page-socket.mjs into one browser WebSocket at step boundaries.
//
// Backed by Int32Array module storage; bytes are laid out little-endian so
// web/page-socket.mjs views the exact same memory as a Uint8Array:
//   bytes 0..3: head (u32 LE, modulo 2 * capacity)
//   bytes 4..7: tail (u32 LE, modulo 2 * capacity)
//   bytes 8..:  records of [u32 LE length, u8 kind (0=bin, 1=text), payload...]

export const SOCKET_IDLE: i32 = 0
export const SOCKET_CONNECTING: i32 = 1
export const SOCKET_OPEN: i32 = 2
export const SOCKET_CLOSING: i32 = 3
export const SOCKET_CLOSED: i32 = 4

export const SOCKET_REQ_NONE: i32 = 0
export const SOCKET_REQ_CONNECT: i32 = 1
export const SOCKET_REQ_CLOSE: i32 = 2

export const SOCKET_KIND_BINARY: i32 = 0
export const SOCKET_KIND_TEXT: i32 = 1

export const SOCKET_EMPTY: i32 = -1
export const SOCKET_SHORT: i32 = -2

const RING_HDR: i32 = 8
const REC_HDR: i32 = 5
const OUT_CAP: i32 = 65536
const IN_CAP: i32 = 262144

// Module storage read in place by web/page-socket.mjs via loader.views().storage.
// SOCKET_CTRL: [request, state, closeCode, bufferedAmount, urlLength, lastKind, generation, reqCloseCode, ...]
export const SOCKET_CTRL: Int32Array = new Int32Array(16)
export const SOCKET_URL: Int32Array = new Int32Array(256) // 1024 bytes
export const SOCKET_OUT: Int32Array = new Int32Array((RING_HDR + OUT_CAP) / 4)
export const SOCKET_IN: Int32Array = new Int32Array((RING_HDR + IN_CAP) / 4)

const getByte = (arr: Int32Array, idx: i32): i32 => {
  const wi: i32 = idx / 4
  const w: i32 = arr[wi]
  const sh: i32 = (idx & 3) * 8
  return (w >> sh) & 0xff
}

const setByte = (arr: Int32Array, idx: i32, val: i32): void => {
  const wi: i32 = idx / 4
  const sh: i32 = (idx & 3) * 8
  const mask: i32 = 0xff << sh
  arr[wi] = (arr[wi] & ~mask) | ((val & 0xff) << sh)
}

const normCount = (v: i32, cap: i32): i32 => {
  const span: i32 = cap * 2
  if (span <= 0) {
    return 0
  }
  let r: i32 = v % span
  if (r < 0) {
    r = r + span
  }
  return r
}

const ringUsed = (ring: Int32Array, cap: i32): i32 => {
  const head: i32 = normCount(ring[0], cap)
  const tail: i32 = normCount(ring[1], cap)
  const used: i32 = normCount(tail - head, cap)
  return used > cap ? cap : used
}

export const byteRingPush = (ring: Int32Array, kind: i32, src: Int32Array, at: i32, n: i32): boolean => {
  const cap: i32 = toI32(ring.length) * 4 - RING_HDR
  if (cap <= REC_HDR || n < 0 || at < 0 || at + n > toI32(src.length) * 4) {
    return false
  }
  const need: i32 = REC_HDR + n
  if (need > cap - ringUsed(ring, cap)) {
    return false
  }
  const span: i32 = cap * 2
  let tail: i32 = normCount(ring[1], cap)
  let pos: i32 = tail % cap
  setByte(ring, RING_HDR + pos, n & 0xff)
  pos = (pos + 1) % cap
  setByte(ring, RING_HDR + pos, (n >> 8) & 0xff)
  pos = (pos + 1) % cap
  setByte(ring, RING_HDR + pos, (n >> 16) & 0xff)
  pos = (pos + 1) % cap
  setByte(ring, RING_HDR + pos, (n >> 24) & 0xff)
  pos = (pos + 1) % cap
  setByte(ring, RING_HDR + pos, kind & 0xff)
  pos = (pos + 1) % cap
  for (let i: i32 = 0; i < n; i++) {
    setByte(ring, RING_HDR + pos, getByte(src, at + i))
    pos = pos + 1
    if (pos === cap) {
      pos = 0
    }
  }
  ring[1] = (tail + need) % span
  return true
}

export const byteRingPeekLength = (ring: Int32Array): i32 => {
  const cap: i32 = toI32(ring.length) * 4 - RING_HDR
  if (cap <= REC_HDR) {
    return SOCKET_EMPTY
  }
  const used: i32 = ringUsed(ring, cap)
  if (used < REC_HDR) {
    return SOCKET_EMPTY
  }
  const head: i32 = normCount(ring[0], cap)
  const p0: i32 = head % cap
  const p1: i32 = (p0 + 1) % cap
  const p2: i32 = (p0 + 2) % cap
  const p3: i32 = (p0 + 3) % cap
  const len: i32 =
    getByte(ring, RING_HDR + p0) |
    (getByte(ring, RING_HDR + p1) << 8) |
    (getByte(ring, RING_HDR + p2) << 16) |
    (getByte(ring, RING_HDR + p3) << 24)
  if (len < 0 || REC_HDR + len > used) {
    ring[0] = ring[1]
    return SOCKET_EMPTY
  }
  return len
}

export const byteRingShift = (ring: Int32Array, dst: Int32Array, at: i32): i32 => {
  const cap: i32 = toI32(ring.length) * 4 - RING_HDR
  if (cap <= REC_HDR) {
    return SOCKET_EMPTY
  }
  const len: i32 = byteRingPeekLength(ring)
  if (len < 0) {
    return SOCKET_EMPTY
  }
  if (at < 0 || at + len > toI32(dst.length) * 4) {
    return SOCKET_SHORT
  }
  const span: i32 = cap * 2
  const head: i32 = normCount(ring[0], cap)
  const pKind: i32 = (head + 4) % cap
  SOCKET_CTRL[5] = getByte(ring, RING_HDR + pKind)
  let pos: i32 = (head + REC_HDR) % cap
  for (let i: i32 = 0; i < len; i++) {
    setByte(dst, at + i, getByte(ring, RING_HDR + pos))
    pos = pos + 1
    if (pos === cap) {
      pos = 0
    }
  }
  ring[0] = (head + REC_HDR + len) % span
  return len
}

export const socketState = (): i32 => SOCKET_CTRL[1]
export const socketCloseCode = (): i32 => SOCKET_CTRL[2]
export const socketBufferedAmount = (): i32 => SOCKET_CTRL[3]
export const socketLastKind = (): i32 => SOCKET_CTRL[5]

export const socketConnect = (url: string): boolean => {
  const st: i32 = SOCKET_CTRL[1]
  if (st !== SOCKET_IDLE && st !== SOCKET_CLOSED) {
    return false
  }
  const n: i32 = toI32(url.length)
  if (n <= 0 || n > toI32(SOCKET_URL.length) * 4) {
    return false
  }
  for (let i: i32 = 0; i < n; i++) {
    setByte(SOCKET_URL, i, toI32(url.charCodeAt(i)))
  }
  SOCKET_CTRL[4] = n
  SOCKET_CTRL[0] = SOCKET_REQ_CONNECT
  return true
}

export const socketSend = (src: Int32Array, at: i32, n: i32): boolean => {
  if (SOCKET_CTRL[1] !== SOCKET_OPEN) {
    return false
  }
  return byteRingPush(SOCKET_OUT, SOCKET_KIND_BINARY, src, at, n)
}

export const socketReceive = (dst: Int32Array, at: i32): i32 => byteRingShift(SOCKET_IN, dst, at)

export const socketClose = (code: i32): void => {
  SOCKET_CTRL[7] = code
  SOCKET_CTRL[0] = SOCKET_REQ_CLOSE
}
