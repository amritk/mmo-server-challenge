// How fast one process pushes GSO datagrams through udpSendBatch: BATCH
// messages of SEGS × 1400-byte datagrams each per call, to a sink socket on
// loopback that is never read. Prints datagrams/s and Gbit/s after SECS.
// env: SINK (port, 9000) SEGS (10) BATCH (256) SECS (5)

const envI32 = (name: string, dflt: i32): i32 => {
  const v = getenv(name)
  if (v === null || v.length === 0) {
    return dflt
  }
  let n: i32 = 0
  for (let i: i32 = 0; i < v.length && i < 9; i++) {
    const c = v.charCodeAt(i)
    if (c < 48 || c > 57) {
      return dflt
    }
    n = n * 10 + (c - 48)
  }
  return n
}

export const main = (): i32 => {
  const sinkPort = envI32("SINK", 9000)
  const segs = envI32("SEGS", 10)
  const batch = envI32("BATCH", 256)
  const secs = envI32("SECS", 5)
  if (segs < 1 || segs > 40 || batch < 1 || batch > 1024) {
    console.error("SEGS 1..40, BATCH 1..1024")
    return 64
  }
  const sink = udpBind("127.0.0.1", sinkPort, 0)
  const fd = udpBind("0.0.0.0", 0, 0)
  if (sink < 0 || fd < 0) {
    console.error(`bind failed: ${sink} ${fd}`)
    return 1
  }
  if (netSetOption(fd, NET_SO_SNDBUF, 16777216) < 0) {
    console.error("SO_SNDBUF refused")
  }
  const msg = segs * 1400
  const buf: u8[] = new Array<u8>(msg)
  for (let i: i32 = 0; i < msg; i++) {
    buf[i] = toU8(i & 0x7F)
  }
  const offs: i32[] = new Array<i32>(batch)
  const lens: i32[] = new Array<i32>(batch)
  const addrOffs: i32[] = new Array<i32>(batch)
  const segArr: i32[] = new Array<i32>(batch)
  for (let i: i32 = 0; i < batch; i++) {
    offs[i] = 0
    lens[i] = msg
    addrOffs[i] = 0
    segArr[i] = 0
    if (segs > 1) {
      segArr[i] = 1400
    }
  }
  // ::ffff:127.0.0.1, port big-endian
  const to: u8[] = new Array<u8>(18)
  to[10] = 0xFF
  to[11] = 0xFF
  to[12] = 127
  to[15] = 1
  to[16] = toU8(sinkPort >> 8)
  to[17] = toU8(sinkPort & 0xFF)
  const t0 = monotonicNanos()
  const end = t0 + toI64(secs) * 1000000000
  let sent: i64 = 0
  let refused: i64 = 0
  let calls: i64 = 0
  while (monotonicNanos() < end) {
    const r = udpSendBatch(fd, buf, offs, lens, to, addrOffs, segArr, batch)
    calls = calls + 1
    if (r.isOk()) {
      sent = sent + toI64(r.value)
    } else {
      refused = refused + 1
    }
  }
  const took = toF64(monotonicNanos() - t0) / 1000000000.0
  const dgrams = toF64(sent) * toF64(segs) / took
  console.log(`dgrams/s ${toI64(dgrams)} gbit/s ${dgrams * 1400.0 * 8.0 / 1000000000.0} calls ${calls} refused ${refused}`)
  return 0
}
