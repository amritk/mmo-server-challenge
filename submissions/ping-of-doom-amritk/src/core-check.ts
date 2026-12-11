// Prints what dev/core-check-rs prints from the referee's own code
// (crates/common) for the same inputs, so the two can be diffed: the hotspot
// path, splitmix64, movement steps as f32 bits and the USE table.
// Run dev/core-check.sh.
import { HotspotPath, moveLength, SplitMix, stepAxis, useOutcome } from "./core"

export const main = (): i32 => {
  const h = new HotspotPath(42)
  for (let k: i32 = 0; k < 40; k++) {
    console.log(`hot ${k} ${f64ToBits(h.x)} ${f64ToBits(h.y)}`)
    h.advance()
  }
  const r = new SplitMix(7)
  const a: u64 = r.next()
  const b: u64 = r.next()
  console.log(`sm ${a} ${b}`)
  let x: f32 = 4999.5
  let y: f32 = 3.25
  // the last two directions are too long for 1e30 and infinite: move, then stop
  const dxs: f32[] = [1.0, -0.3, 0.7071, 3.0, 0.0, -2.5, 2e30, 3e38]
  const dys: f32[] = [0.0, 0.9, 0.7071, -4.0, 1.0, -0.1, -1e30, 3e38]
  for (let i: i32 = 0; i < 8; i++) {
    const len: f32 = moveLength(dxs[i], dys[i])
    if (len > toF32(0)) {
      const ux: f32 = dxs[i] / len
      const uy: f32 = dys[i] / len
      for (let s: i32 = 0; s < 1000; s++) {
        x = stepAxis(x, ux)
        y = stepAxis(y, uy)
      }
    }
    console.log(`mv ${i} ${f32ToBits(x)} ${f32ToBits(y)}`)
  }
  // every draw of the table once: the counts are the weights
  const counts: i32[] = [0, 0, 0, 0, 0, 0]
  for (let d: i32 = 0; d < 1000; d++) {
    const o: i32 = useOutcome(d)
    if (!(o >= 0 && o < toI32(counts.length))) {
      panic("outcome out of range")
    }
    counts[o] = counts[o] + 1
  }
  console.log(`use ${counts[0]} ${counts[1]} ${counts[2]} ${counts[3]} ${counts[4]} ${counts[5]}`)
  return 0
}
