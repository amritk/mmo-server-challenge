// Starfall's server. A supervisor makes the shared region (shared.ts), sets
// the clock's tick 0 a moment ahead, and starts the worker processes
// (nish/net/prefork); each worker binds its share of the 16 UDP ports and
// runs the tick loop (worker.ts).
//
// Environment: HOTSPOT_SEED (u64), PORT (first of 16 ports, default 7000),
// WORKERS (default: the CPUs), CAP (players a worker holds, default 4096),
// SHARE_PORTS=1 (every worker binds every port with SO_REUSEPORT; the
// default, when WORKERS divides 16, gives each worker its own ports).
import { getenv, monotonicNanos } from "nish:process"
import { PreforkConfig, preforkWith } from "nish/net/prefork"
import { createRegion, openRegion, RELEASE, unlinkRegion } from "nish/sync/shm"
import { HDR_READY, HDR_T0, Layout } from "./shared"
import { Config, Worker } from "./worker"

const WORKER_FLAG: string = "--nish-prefork-worker="

const envInt = (name: string, fallback: i32): i32 => {
  const v: string | null = getenv(name)
  if (v === null || v.length === 0 || v.length > 9) {
    return fallback
  }
  let n: i32 = 0
  for (let k: i32 = 0; k < toI32(v.length); k++) {
    const c: i32 = toI32(v.charCodeAt(k))
    if (c < 48 || c > 57) {
      return fallback
    }
    n = n * 10 + (c - 48)
  }
  return n
}

const envU64 = (name: string, fallback: u64): u64 => {
  const v: string | null = getenv(name)
  if (v === null || v.length === 0 || v.length > 20) {
    return fallback
  }
  let n: u64 = 0
  for (let k: i32 = 0; k < toI32(v.length); k++) {
    const c: i32 = toI32(v.charCodeAt(k))
    if (c < 48 || c > 57) {
      return fallback
    }
    n = n * 10 + toU64(c - 48)
  }
  return n
}

export const main = (): i32 => {
  const args: string[] = process.argv
  let worker: i32 = -1
  for (const a of args) {
    if (a.startsWith(WORKER_FLAG)) {
      worker = parseInt(a.slice(WORKER_FLAG.length))
    }
  }
  const cpus: i32 = availableParallelism()
  const workers: i32 = envInt("WORKERS", cpus > 16 ? 16 : cpus)
  const cap: i32 = envInt("CAP", 4096)
  const port: i32 = envInt("PORT", 7000)
  const lay = new Layout(workers, cap)
  const name: string = `ping-of-doom-${port}`

  if (worker < 0) {
    if (workers < 1 || workers > 16 || cap < 64 || cap % 64 !== 0 || workers * cap > 65536) {
      console.error(`ping-of-doom: WORKERS ${workers} x CAP ${cap} must be at most 16 x a multiple of 64, 65536 slots in all`)
      return 1
    }
    const stale = unlinkRegion(name)
    if (stale.isErr()) {
      // none was left behind
    }
    const made = createRegion(name, lay.bytes)
    if (made.isErr()) {
      console.error(`ping-of-doom: region ${name}: ${made.error.message}`)
      return 1
    }
    const region = made.value
    region.storeI64(HDR_T0, monotonicNanos() + toI64(300000000), RELEASE)
    region.storeI32(HDR_READY, 1, RELEASE)
    console.error(`ping-of-doom: ${workers} workers x ${cap} slots on UDP ${port}-${port + 15}, seed ${envU64("HOTSPOT_SEED", toU64(1))}`)
    const cfg = new PreforkConfig()
    cfg.workers = workers
    cfg.restart = false
    const r: i32 = preforkWith(args, cfg)
    const gone = unlinkRegion(name)
    if (gone.isErr()) {
      console.error(`ping-of-doom: unlink ${name}: ${gone.error.message}`)
    }
    return r === -1 ? 0 : 1
  }

  const opened = openRegion(name)
  if (opened.isErr()) {
    console.error(`ping-of-doom worker ${worker}: region ${name}: ${opened.error.message}`)
    return 1
  }
  const cfg = new Config()
  cfg.worker = worker
  cfg.workers = workers
  cfg.cap = cap
  cfg.port = port
  cfg.ports = 16
  cfg.shareAll = envInt("SHARE_PORTS", 16 % workers === 0 ? 0 : 1) === 1
  cfg.seed = envU64("HOTSPOT_SEED", toU64(1))
  const w = new Worker(cfg, lay, opened.value)
  if (!w.bind()) {
    return 1
  }
  w.run()
  return 0
}
