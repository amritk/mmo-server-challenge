# Ping of Doom: a Nish entry

A boss-rush MMO. Once a minute the ground rumbles, a world boss lands somewhere on the map with a
catchphrase and a screen shake, and the whole server runs at it. The boss rides the challenge's
seeded hotspot: about 30 s of running and about 30 s of fighting before the next one lands.

**Status: playable.** The server (formerly the working title Starfall) speaks the core contract
([docs/CORE.md](../../docs/CORE.md), [docs/PROTOCOL.md](../../docs/PROTOCOL.md)) on the open map
and passes `tide-bot --mode check`. Every period's boss lands on the hotspot, fires red ground rings
and an 8-second expanding **Stadium Wave** shockwave ring (`X_WAVE`) to leap over, and grants every
attacker a 5-minute stacking **Slayer** damage buff (`X_BUFF`, up to `x5` / `+75%`, resets on death)
when defeated; the extensions are in [docs/PROTOCOL.md](docs/PROTOCOL.md). The
browser client is Nish too: [client/main.ts](client/main.ts) + [client/world3d.ts](client/world3d.ts) is a full 3D `nish/gfx` game, built by
`build.sh` to `web/wasm/` and run by `nish/page/gfx` on WebGPU. It renders a 3-biome 3D heightmap continent
(Volcanic Caldera, Emerald Plains, Twilight Voidwood) with HDR bloom, volumetric boss sky beacons,
4 runic Aegis cover monoliths, articulated 3D CC0 KayKit heroes (`web/heroes3d.bin`, `web/kaykit-atlas.png`),
towering depth-tested 3D KayKit Skeleton raid bosses (`web/bosses3d.bin`, `web/kaykit-boss-tex.png`),
and 3D KayKit forest trees/boulders/crags (`web/props3d.bin`), 4 Ping/HTTP-themed classes
(TCP Knight, Socket Mage, Packet Ranger, Proxy Cleric) with WoW-style cast bars, 3D AoE telegraphs,
third-person pointer-lock mouse turning, scroll zoom, and `Shift` sprint (`C_SPRINT`), plus `GfxActionMap`
input (`WASD` move, `1`–`4` skills & dash, `Space` jump over shockwaves, `F` rush boss, `Enter` chat;
gamepad and touch `GfxStick` supported), `nish/synth` audio through `nish/gfx/audio`, and WebSocket via
`nish/host/socket`. The earlier plain-JavaScript client is `web/classic.html`, for browsers without WebGPU.
3D hero & nature models are CC0 1.0 Public Domain assets by Kay Lousberg ([KayKit](https://www.kaylousberg.com)).

- **Language:** [Nish](https://github.com/amritk/nish), a TypeScript-syntax language compiled
  ahead of time to native code through LLVM. Nish 0.75.0 is pinned in `install.sh` (the client needs its `nish/gfx` input, audio and `nish/host/socket`).
- **Dependencies:** none outside Nish's standard library (`nish:net`, `nish/sync/shm`, `nish/bytes`,
  prefork).

## Running it

```bash
sudo ./install.sh                 # clang-18, Node 22, nish@0.75.0 into /opt/nish
./build.sh                        # -> bin/ping-of-doom
HOTSPOT_SEED=42 PORT=7000 ./run.sh
# from the repo root, in another shell:
./target/release/tide-bot --port 7000 --seed 42 --mode check
```

To play in the browser, start the WebSocket bridge from the repo root (and optionally a crowd of background bots):

```bash
TIDE_SERVER=127.0.0.1:7000 ./target/release/tide-bridge \
  --listen 127.0.0.1:8090 --web submissions/ping-of-doom-amritk/web --data data
# open http://127.0.0.1:8090/ (WebGPU) or http://127.0.0.1:8090/classic.html (fallback)
```

`run.sh` honours `WORKERS` (default: the CPU count, at most 16) and `CAP` (players per worker,
default 4096, a multiple of 64; `WORKERS × CAP ≤ 65536`). `SHARE_PORTS=1` makes every worker bind
every port with `SO_REUSEPORT`. By default each worker owns the ports `i % WORKERS == worker`.

For local development with a compiler in `node_modules`:
`NISH=~/apps/me/nish064/node_modules/.bin/nish ./build.sh`. Add `-g` to the compile line to get
perf symbols.

## Server design

```
supervisor (main.ts) ── creates shm region "ping-of-doom-<port>", stores t0, preforks W workers
   │
   ├─ worker 0 ── owns ports 7000, 7008 ─┐
   ├─ worker 1 ── owns ports 7001, 7009 ─┤   shared region: per-worker position records
   ...                                    ├── (2 parities), name records, a tick barrier
   └─ worker 7 ── owns ports 7007, 7015 ─┘
```

There are several processes because Nish threads cannot share writable memory. Each worker is
one process with its own players, and the workers meet through a `SharedRegion` (POSIX shm).

**One tick T (20 Hz, on the shared t0 clock), in every worker at once:**

1. **Phase A.** Drain the sockets, apply each player's latest MOVE (f32 step of exactly 5, clamped
   to [0, 10000]) and USE (1 s cooldown, odds from `data/core.json`). Write every own player's
   16-byte position record (id, f32 x, f32 y, flags, alive) into parity `T % 2` of the region.
   Then arrive at a futex barrier (spin 200, then `waitI32` with a 20 ms timeout).
2. **Gather.** Read every worker's records and counting-sort them into a 200×200 grid of
   50-unit cells, *one grid per phase* (`slot % 4`). Also build `grec`, the 13-byte STATE records
   in grid order, so a view only copies them.
3. **View, per own player.**
   - Near scan: the 3×3 cells around the player, in all phases, within 50 units. These go out every tick.
   - Far scan: only the due phase (`tick % 4`), within 150 units, or 155 for a player already in
     view (hysteresis). Every far player is therefore sent at least every 4th tick, as the
     contract requires.
   - Each viewer keeps a bitset of the global slots it has been told about, plus a summary
     bitmask over the bitset's words. A new slot queues INFO (id, name) on the reliable lane.
     LEAVE is reconciled once per phase, by walking the due phase's bits (`PHASE_MASK << due`,
     `Math.ctz64`) and dropping those not stamped this tick.
   - A freed slot is quarantined for 20 ticks, so every viewer's bit for it is cleared before
     another player reuses it.
4. **Send.**
   - Each player's tick is packed into 1400-byte segments: DATA header, reliable messages
     (new ones plus resends after 20 ticks, at most 4 a tick), STATE records and TICK_END. The
     segments are zero-padded to exactly 1400 bytes, so one buffer can be split by GSO.
   - Players are packed back to back into one 11 MB output buffer, and each socket queues its
     messages (≤ 46 segments each, under 64 KB).
   - `udpSendBatch` (sendmmsg with a per-message `UDP_SEGMENT`) hands a socket's queue to the
     kernel in one system call every 64 messages, so sends interleave with view work. Destination addresses are read in place from the session table.

**Sessions.**
- The id/session is `(generation << 16) | global slot`.
- The handshake cookie is `mix64(address hash, nonce, epoch = tick / 200, secret)`, so a
  HELLO costs no state.
- Players time out after 100 silent ticks. A reliable ring that overflows (128 chunks)
  drops the player instead of corrupting their state.

**Hotspot.** The splitmix64 path from CORE.md. Every worker computes it, and it advances after
`tick++` when `tick % 1200 == 0`, so a join on the boundary tick sees the new position.

**Spawns.** Uniform in [100, 9900]², the open map. The swarm load (40% of bots chasing a 300-unit disc around
the hotspot) is the expensive part. It decides the per-player bytes, not the spawn points.

## Measured (local, one machine)

The machine is 32 threads, with the server pinned to 8 (CPUs 0-3,16-19) and `tide-bot` to the
other 24, over loopback, so there is no NIC limit. `--step-secs 60`, the official ramp pacing.

| Build | Result |
|---|---|
| first working build (Nish 0.60) | ramp: 16k–22k PASS, 24k FAIL. 15k hold PASS (p99 19 ms, vis 100% of 27M checks, 41.8 KB/player/s) |
| optimized view/gather (Nish 0.60) | ramp from 22k step 1k: 22k (p99 6 ms), 23k (p99 18), 24k (p99 28) PASS. 25k and 24.5k FAIL. **24,000**, 83 KB/player/s |
| Nish 0.64, same source (control) | ramp from 22k: 22k (p99 11 ms), 23k (p99 20) PASS. 24k FAIL. **23,000**, 80 KB/player/s |
| Nish 0.64 + `udpSendBatch`, one 1,024-message flush at the end of the tick | 22k (p99 17), 23k (p99 27) PASS. 24k FAIL. **23,000**, 72 KB/player/s |
| **Nish 0.64 + `udpSendBatch` every 64 messages (current)** | 22k (p99 14), 23k (p99 18), 24k (p99 27) PASS. 25k and 24.5k FAIL. **24,000**, 71 KB/player/s |
| Renamed to Ping of Doom, same engine (2026-12-11, `spike/ramp.sh nish`, kernel *not* tuned) | 22k (p99 12), 23k (p99 21) PASS. 24k (p99 121) and 23.5k FAIL. **23,000**, 80 KB/player/s; server peak 5.5 of 8 cores |
| Nish 0.67 against 0.64, same source (2026-12-15, `SERVER_BIN=... spike/ramp.sh nish` from 22k, quiet machine) | 0.67: 22k (p99 6), 23k (p99 15), 24k (p99 24) PASS, 24.5k FAIL. 0.64: 22k (p99 7), 23k (p99 15), 24k (p99 23) PASS, 24.5k FAIL. Both **24,000**, 84 and 86 KB/player/s |
| **Nish 0.67 + deadline spin, 3×3 due-phase fast path, unchecked gather, prefault** (2026-12-15, half-rig A/B: 8 server + 8 bot CPUs, 18k→20k dense crowd) | vs previous build: 18k p99 6→**5 ms**, 20k (45% hotspot) p99 14→**13 ms**; `late` 684→**44 µs**, `maxLate` 1,084→**84 µs**, `barrier` 1,038→**32 µs**, `views` 19.4→**18.6 ms**; `PIN=1` beat `PIN=0` (`maxLate` 1.4 vs 4.0 ms) |
| **+ slab-copy `send()`, fast `pad()`, `KEEP=151`, `REL_MAX=1370`** (2026-12-15, half-rig: 8 server + 8 bot CPUs, 22k→24k) | 22k (p99 **5 ms**), 23k (p99 **18 ms**, **79.3 KB/player/s**, down ~8% from 86 KB/p/s) PASS; at 24k steady state `views` dropped 28–31→**25.5 ms** (`late` 50 µs, `barrier` 20 µs), peaking at 51.8 ms during the 29.6 MB/tick (~38 Gbps) crowd spike |
| **+ bitwise `seen[]` LEAVE, circle-chord AOI, `SEG=1395`, `KEEP2=22501`, `RING_SEE=450`, 5 Hz far boss** (2026-12-15, half-rig: 8 server + 8 bot CPUs, `SERVER_CPUS=4-7,20-23`) | 22k PASS (p99 **6 ms**, `7,399 B/p/s`), 23k PASS (p99 **18 ms**, **`63,188 B/p/s`**), 24k VOID (`tide-bot` overloaded on 8 CPUs, **`98,701 B/p/s`** — under the 100 KB/p/s budget, down from 104.4 KB/p/s) |
| **+ zero-copy per-socket flush, per-phase `vsum`, `cellOf` mul, cached `gcell[]`** (2026-12-15, half-rig: 8 server + 8 bot CPUs, `SERVER_CPUS=4-7,20-23`) | 22k PASS (p99 **5 ms**, p50 2 / p95 4), 23k PASS (p99 **18 ms**, **`57,754 B/p/s`**, vis 100.000%); at 24k `views` dropped 29.4→**28.5 ms** (`2,092 µs/MB`), `peakLate` 105→**57.1 ms**, `gather` 875→**843 µs** |
| **Nish 0.70.0 + `--cpu x86-64-v3` (AVX2/FMA/BMI1) + bounds/layout cleanup** (2026-12-16, half-rig: 8 server + 8 bot CPUs) | 22k PASS (p99 **6 ms**), 23k PASS (p99 **18 ms**, **`57,580 B/p/s`**, `views` dropped 21.06→**19.55 ms**, **`2,616 µs/MB`**), 24k VOID (`tide-bot` overloaded on 8 CPUs, `0` resends) |
| **+ unchecked `put/get` + phase-major `vis[]` (4× denser 1 KB/player/phase)** (2026-12-16, half-rig: 8 server + 8 bot CPUs) | 22k PASS (p99 **5 ms**, p50 2 / p95 4), 23k PASS (p99 **18 ms**, **`57,075 B/p/s`**, `views` **18.84 ms** / **`2,502 µs/MB`**, `gather` **642 µs**), 24k `views` **28.36 ms**, `peakV` **53.9 ms**, `peakLate` **69.9 ms** (-63%) |
| **+ phase-outer near-AOI scan, `selfPh` hoist, exact `KEEP2=22500`, unchecked `gather()`/`send()`** (2026-12-22, half-rig: 8 server + 8 bot CPUs, seed 42) | 22k PASS (p50 2 / p95 4 / p99 **4 ms**, vis 100.000%), 23k PASS (p50 7 / p95 14 / p99 **17 ms**, vis 100.000% of 13.4M checks, **`37,152 B/p/s`**); paired A/B vs previous: `gather` 559→**527 µs** (-5.7%), `views` 2,829→**2,814 µs/MB**, `peakLate` 3.31→**0.13 ms** |
| **Nish 0.74.0 + single 32u grid, viewer-staggered heavy ticks, whole-cell `copyBytes`, zero-`vis[]` 5-tick history `INFO`/`LEAVE`, dynamic `vMove` rings, L2-resident `out[]`** (2026-12-22, half-rig: 8 server + 8 bot CPUs, seed 42) | 22k PASS (p50 2 / p95 4 / p99 **5 ms**, vis 100.000%), 23k PASS (p50 7 / p95 14 / p99 **17 ms**, vis 100.000% of 13.1M checks, **`36,587 B/p/s`**); `views` 17.47→**14.69 ms** (-15.9% at 22k–23k; **1,230 µs/MB** at 30.7 MB/tick crowd peak), `peakV` **24.59 ms**; `--mode check` 24/24 PASS |
| **Nish 0.75.0 (paired A/B vs 0.74.0, same source)** (2026-12-24, half-rig: 8 server + 8 bot CPUs, seed 42) | 22k PASS (p50 2 / p95 4 / p99 **5 ms**), 23k PASS (p50 6 / p95 13 / p99 **15 ms**, vis 100.000% of 13.2M checks); vs 0.74.0: `gather` 623→**494 µs** (-20.7%), `views` 2,352→**2,256 µs/MB** (-4.1%), `peakV` 22.41→**21.25 ms**, `peakLate` 1.16→**0.15 ms**; `--mode check` 24/24 PASS |

The bot seed is random and the crowd density changes from run to run, so ±1k between single
ramps is noise. Compare builds with back-to-back ramps.

**Spike baselines (2026-12-11, same rig, `ops/tune-linux.sh` not applied):**

- **Tidepool reference, `spike/ramp.sh tidepool` from 1k:** **16,500** on this rig (official
  box: 13,000). Steps through 16k PASS, 17k FAIL (p99 1.5 s), 16.5k PASS (p99 38 ms). Per player
  per second, bytes and datagrams grow with the crowd: 1k: 5.0 KB / 20 dgrams; 8k: 60 KB / 56;
  12k: 91 KB / 77; 16.5k: 92 KB / 76; at the failing 17k: 102 KB / 84. Server peak 6.5 of 8 cores.
  Our 23k step runs 65 KB / 61 dgrams per player per second, against the void budget of 100 KB and 100 datagrams.
- **`spike/gso.sh`** (`udpSendBatch`, GSO, batch 256, 10 segments, one pinned process per CPU): 6.3M
  datagrams/s from 1 process, 12.6M from 2, 24.6M from 4, 48.1M from 8 (6.0M per process).
  It scales linearly, so the send syscall path is not the limit. Loopback keeps segments
  whole, so NIC segmentation is untested.

Conformance (`--mode check`, 200 bots, 120 s): **CONFORMANT**, all 24 checks PASS, jitter p99 1 ms.

**What fails first:** dense hotspot crowds. When the swarm piles up, a worker's bytes per tick go from
~12 MB to ~32 MB, views take up to 50 ms, and the lateness accumulates. Receive and phase A stay small.

**The real ceiling is the official box, not the code.** Every player in a crowd sees every
other, so the traffic grows with N². Under the bots' behaviour the estimate is ~11.7 Gbps at 22k
players, against a 12.5 Gbps NIC and the load generator's 100 KB/s-per-player limit. So the
c6in.2xlarge should top out near **21–22k**, and the tie-breaks (tick jitter p99, then bytes per
player) will probably decide placings. Those are where the remaining work is.

## Development tools

- `dev/core-check.sh` diffs `src/core.ts` against the referee's own code (`crates/common`) for
  the same seeds: the hotspot path, splitmix64, movement as f32 bits and the USE table. It
  needs cargo; it is not part of the build.
- `spike/ramp.sh tidepool|nish` runs a server pinned to `SERVER_CPUS` (default `0-3,16-19`) under
  a `tide-bot` ramp on `BOT_CPUS` (default `4-15,20-31`), and writes the ramp report, both logs and
  the server's CPU use to `results/`. Run `ops/tune-linux.sh` as root first. It refuses to
  start if anything already holds `PORT`..`PORT+15`; otherwise the bots would measure that
  server while ours failed to bind.
- `spike/gso.sh` measures `udpSendBatch` with GSO from 1, 2, 4 and 8 pinned processes. On
  loopback the kernel never splits GSO segments, so this measures the syscall path, not NIC
  segmentation.

## Upstreamed to Nish for this entry

All landed in Nish 0.62–0.64 and are used here:

| Feature | Replaced |
|---|---|
| `bitsToF32` | a hand-built f64 bit pattern (subnormals lost) |
| f32/u64 module constants, u64 literals above 2^53 | `w64(hi, lo)` at every use |
| float literals take their float operand's type | `toF64(500)`-style literals |
| `Math.ctz64` / `clz64` / `popcount64` | a ctz built from `Math.clz32` |
| `udpSendBatch` / `udpRecvBatch` (sendmmsg/recvmmsg) | one `udpSendTo` syscall per player per tick |
| `getF32LE` / `setF32LE` in `nish/bytes` | (available; the hot path uses its own little-endian helpers) |
| `copyBytes` as one `llvm.memmove` | a 13-byte unchecked byte loop |

The prompts are in `../../../mmo-nish-prompts.md` in the author's workspace, which is outside this repo.

## Notes for whoever picks this up next

- **Files:**
  - `src/main.ts`: supervisor and env.
  - `src/worker.ts`: everything per tick.
  - `src/core.ts`: splitmix, hotspot, USE odds, movement.
  - `src/shared.ts`: the region layout.
- **Worker log:** each worker prints a line every 100 ticks: players, gather µs, views µs, late,
  bytes/tick, datagrams/tick, resent/tick, max view µs, max lateness, drainEnd, phaseA, barrier.
  Use it first when a ramp step fails.
- **Local test loop:**
  - Run `tide-bot --mode check` first.
  - Then `tide-bot --mode ramp --start 22000 --step 1000 --step-secs 60`, with the server under
    `taskset -c 0-3,16-19` and the bot on the rest.
  - Kill the server with `pkill -x ping-of-doom`, not `pkill -f`: `-f` matches the shell running the
    script and kills it too.
  - For profiles: `perf record -F 499 -e cycles:u -p <pids>`, then `perf report --sort srcline` on a `-g` build.
- **Open ideas:**
  - Jitter: steadier send timing, pacing each player's send to a fixed offset in the tick.
  - Receive: `udpRecvBatch` in `drain`. The sockets are not bound with GRO, so it can be dropped
    in directly. Inputs are small, so it is worth less than the send batching.
  - The game layer: extension opcodes `0xA0–0xFF`.
- **Real-NIC testing** needs two machines, e.g. the old contest rig VMs or two c6in.2xlarge.
  Loopback hides the NIC ceiling. Once the PR's CI is green, a maintainer can add the
  `benchmark` label. The official boxes then run the check, the ramp and the hold, and the bot
  posts the score on the PR (`ops/bench/drive.sh` upstream).
