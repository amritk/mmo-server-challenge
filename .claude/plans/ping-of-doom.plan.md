---
name: Ping of Doom — a Nish boss-rush MMO for the MMO Server Challenge
overview: A 2.5D "WoW-lite" where the whole server fights one world boss a minute, the boss riding the challenge's seeded 60 s hotspot. The server is our Starfall Nish engine (branch nish-starfall; preforked workers over a shared-memory world, per-phase grids, GSO udpSendBatch), which already holds 24,000 players locally; this plan adds the boss game, the Nish browser client and tie-break tuning, and upstreams the reusable networking pieces to the Nish std.
stages:
  - id: spike
    title: Measure the ceiling before building
    goal: Know the CPU cost of the work (fan-out, packets, Nish UDP send) on the local 32-core box, with the server held to 8 CPUs, so the architecture is sized against numbers
    verification: A short results table in the submission README draft with Tidepool's ramp on the 32-core box (server pinned to 8 CPUs), bytes and datagrams per player per second, and Nish udpSendBatch datagrams per second per core
    todos:
      - id: spike-local-rig
        content: Use the 32-core box as server plus load generator with spike/ramp.sh — server on 0-3,16-19 (4 cores and their siblings, like the 8 vCPUs), tide-bot on the rest, ops/tune-linux.sh applied (the 2026-12-11 baselines ran untuned; tune before A/B ramps) — see Spike
        status: completed
      - id: spike-tidepool-baseline
        content: Run spike/ramp.sh tidepool on that rig for the reference baseline next to Starfall's measured 24k, recording bytes and datagrams per player per second — see Spike
        status: completed
      - id: spike-nish-udp
        content: Bench Nish udpSendBatch with GSO from 1 to 8 pinned processes with spike/gso.sh (loopback keeps GSO segments whole, so it measures the syscall path only) — see Spike
        status: completed
  - id: core
    title: Conformant core in Nish
    goal: A Nish server that passes tide-bot --mode check with the whole core contract — done by Starfall, renamed into this entry
    verification: tide-bot --mode check prints CONFORMANT against PORT=7000 HOTSPOT_SEED=42 bash run.sh from the submission folder
    todos:
      - id: core-scaffold
        content: Rename submissions/starfall-amritk to submissions/ping-of-doom-amritk (install.sh with pinned nish 0.64.0, build.sh, run.sh, setup.sh) — see Submission layout
        status: completed
      - id: core-transport
        content: The transport in src/worker.ts — cookie handshake, two lanes, reliable resend and ack, GSO segments under 1,400 bytes — see Core in Nish
        status: completed
      - id: core-rules
        content: src/core.ts — f32-exact movement, splitmix64 hotspot path, USE odds — checked bit for bit against crates/common by dev/core-check.sh — see Core in Nish
        status: completed
      - id: core-conformance
        content: Pass tide-bot --mode check locally (done, CONFORMANT under the new name) and in a CI-equivalent ubuntu 24.04 container (done: root install.sh, non-root build.sh, CONFORMANT 24/24, p99 1 ms) — see Verification
        status: completed
  - id: engine
    title: Multicore engine (Starfall)
    goal: Starfall's preforked workers over a shared-memory world, kept as the engine, with the hooks the boss game needs and the cheap wins its notes list
    verification: Local ramp on the 32-core box (server on 0-3,16-19) holds Starfall's 24,000 or better, interleaved A/B against the previous build, with jitter p99 no worse
    todos:
      - id: engine-shm-world
        content: Per-worker position records in a SharedRegion, two tick parities, name records — done in Starfall's src/shared.ts — see Engine architecture
        status: completed
      - id: engine-barrier
        content: Futex tick barrier on the shared t0 clock (spin 200, then waitI32) — done in Starfall — see Engine architecture
        status: completed
      - id: engine-index
        content: Gather every worker's records into a 200 × 200 grid per phase (slot % 4) and pre-encoded 13-byte STATE records in grid order — done in Starfall — see Engine architecture
        status: completed
      - id: engine-fanout
        content: Near scan every tick, far scan of the due phase, bitset visible sets with INFO on entry and LEAVE per phase, 20-tick slot quarantine — done in Starfall — see Engine architecture
        status: completed
      - id: engine-send
        content: Pack 1,400-byte GSO segments back to back and udpSendBatch every 64 messages — done in Starfall — see Engine architecture
        status: completed
      - id: engine-pin
        content: Pin each worker to one CPU with setCpuAffinity, measured against floating workers by interleaved ramps — see Tuning (done: PIN=1 beat PIN=0, maxLate 1.4 ms vs 4.0 ms)
        status: completed
      - id: engine-recv-batch
        content: Read the sockets with udpRecvBatch in drain (no GRO is bound, so it drops straight in) — see Engine architecture
        status: completed
      - id: engine-boss-hooks
        content: Add the boss to the shared region — each worker publishes its damage total per tick parity and every worker steps the same boss state machine after the barrier (no leader needed: the boss stands on the deterministic hotspot) — see Boss loop
        status: completed
  - id: game
    title: The boss loop
    goal: A world boss spawns at every hotspot jump with screen shake and a catchphrase, dies to the crowd in about 50 s or escapes at 60 s, with USE as the attack
    verification: In a local run with 200 bots plus one browser player, bosses spawn on each jump, die or escape on schedule, and tide-bot --mode check still prints CONFORMANT
    todos:
      - id: game-boss-entities
        content: Send bosses and adds as STATE records with reserved ids from 0xFFFF0000 — see Boss loop
        status: completed
      - id: game-flags
        content: Encode class, ghost, HP quarter and action into the STATE flags byte — see Flags byte (class, ghost, HP quarter and action all wired via 0xB0 CLASS)
        status: completed
      - id: game-damage
        content: Map USE outcomes to damage, keep RESULT balance as Glory, size boss HP adaptively to land the kill near tick 1,000 of the period — see Boss loop
        status: completed
      - id: game-mechanics
        content: Add boss phases, telegraphed AoE rings, player HP, ghosts and revive, MVP broadcast — see Boss loop (done without adds; phases set the ring rate; ghosts also revive after 15 s)
        status: completed
      - id: game-roster
        content: Write the roster — 12 bosses with names, titles, catchphrases and escape taunts, drawn per period from the seed — in src/bosses.ts (a Nish module the wasm client can import, instead of data/bosses.json) — see Boss roster
        status: completed
      - id: game-ext-protocol
        content: Document 0xA0+ opcodes in docs/PROTOCOL.md of the submission, unreliable lane for per-tick boss state — see Extension protocol
        status: completed
  - id: client
    title: 2.5D browser client
    goal: A playable isometric client served through crates/bridge — rush, fight, dodge rings, see the crowd
    verification: The client plays end to end through tide-bridge at 127.0.0.1:8090 with 150 background bots, on desktop and a phone
    todos:
      - id: client-stopgap-js
        content: A plain-JS client in web/ (game.js, roster.js generated from src/bosses.ts) so the game is playable and testable through tide-bridge before WP102 — isometric crowd, boss, banners, shake, damage numbers, compass, minimap, F to auto-run; replaced by the Nish client when it lands
        status: completed
      - id: client-socket
        content: Give a wasm32 game a WebSocket through page imports and two nish/host/ring storage rings, written to upstream as nish/host/socket — see Nish roadmap dependencies
        status: completed
      - id: client-shell
        content: Build the Nish wasm client in client/ sharing src/core and the frame codec with the server, built into web/ by build.sh — see Client
        status: completed
      - id: client-render
        content: Render the isometric world, y-sorted sprites, boss, rings, damage numbers and screen shake — see Client
        status: completed
      - id: client-hud
        content: Add boss HP bar, catchphrase banner, compass arrow to the boss, minimap, MVP card, class pick — see Client
        status: completed
  - id: tune
    title: Tune on the official box type
    goal: Reach the NIC ceiling with the lowest p99 jitter, on AWS only in the last days to keep cost down
    verification: Hold passes at the target count on our c6in pair, two runs in a row, with zero UDP and ENA drops
    todos:
      - id: tune-aws-box
        content: Near the deadline, stand up a c6in.2xlarge server plus c6in.8xlarge load generator in one placement group, measure ENA allowance counters per step, tear down after — see Tuning
        status: pending
      - id: tune-jitter
        content: Profile tick phases, remove allocations and page faults from steady state, tune send pacing — see Tuning (done locally: 2 ms deadline spin, 3x3 due-phase fast path, unchecked gather, startup prefault — late 684->44 us, barrier 1038->32 us, p99 -1 ms)
        status: completed
      - id: tune-setup
        content: Add setup.sh with any sysctl that measured a win — see Tuning
        status: pending
  - id: ship
    title: Submit and upstream
    goal: A green PR upstream early, then the reusable pieces in the Nish std
    verification: PR to arjaythedev/mmo-server-challenge is green in CI, and each upstreamed module ships with tests in the Nish repo
    todos:
      - id: ship-early-pr
        content: Open the submission PR as soon as the core stage is conformant, and keep pushing to it — see Timeline
        status: pending
      - id: ship-readme
        content: Write the submission README — game, controls, stack, optimizations, measured table — see Submission layout
        status: pending
      - id: ship-upstream
        content: Upstream nish/net/udp-lanes, nish/sync/barrier, nish/game/aoi, nish/host/socket and any measured udpSendBatch change — see Upstream to Nish std
        status: pending
---

## Context

The challenge ([README.md](../../README.md), rules frozen in [docs/CORE.md](../../docs/CORE.md)) scores the most bots a server holds for a 5-minute run on one `c6in.2xlarge` (8 vCPU, 12.5 Gbps sustained). The top 5 then go to a community "fun" vote. Deadline **December 26, 2026** (15 days from this plan). One folder per person, `submissions/<game>-<user>/`.

Facts from the rules and the referee's code that shape everything:

| Fact | Where | Consequence |
|---|---|---|
| Hotspot jumps exactly 3,000 units every 1,200 ticks (60 s) on a seeded splitmix64 path | [CORE.md → hotspot path](../../docs/CORE.md) | The boss **is** the hotspot. Its clock is fixed: we can't delay or extend a fight |
| Players move 100 u/s, exactly | [CORE.md → The world](../../docs/CORE.md) | The rush takes **~30 s**, leaving ~30 s to fight. No knockbacks, roots, slows or dashes, ever |
| 40% of bots chase the hotspot to a personal spot within 1.5 radii (300 units) | [shard.rs:1190](../../crates/bot/src/shard.rs) | The crowd at the boss is the whole cost, and it grows ~N² |
| STATE records with ids the bot doesn't know are skipped | [shard.rs:795](../../crates/bot/src/shard.rs) | Bosses and adds can be plain 13-byte STATE records, sent through the same path to everyone |
| The bot walks each tick's unreliable tail frame by frame and ignores `0xA0+` | [udp.rs:130](../../crates/common/src/udp.rs), [CORE.md → wire format](../../docs/CORE.md) | Per-tick boss state can ride the unreliable lane, with no acks and no resends |
| USE rolls a fixed table: expected reward 27.35, mythic (1 in 1,000) is 10,000 | [data/core.json](../../data/core.json) | USE is the attack. The outcome tiers become hit, crit, mega-crit, etc. |
| Bots spread over all 16 ports | [main.rs:362](../../crates/bot/src/main.rs) | Each of 8 workers can own 2 ports outright: no session handoff |
| Tidepool held 13,000 at 680 MB/s (5.4 Gbps); fan-out hit 49 of 50 ms at 14–15k | [PRD.md §7](../../PRD.md) | Bytes are protocol-fixed and grow ~N², so entries compete on CPU and jitter |
| Starfall, our Nish engine, passes a 24,000 ramp on the 32-thread box with the server on 8 CPUs, at 71 KB/player/s; dense hotspot crowds fail first | [the entry's README](../../submissions/ping-of-doom-amritk/README.md) | CPU is no longer the limit. Its estimate is ~11.7 Gbps at 22k against the 12.5 Gbps NIC, so the official box tops out near **21–22k** and the tie-breaks (jitter p99, then bytes) decide placings |

Nish today (0.64.0, [amritk/nish](https://github.com/amritk/nish)) already has what the server needs:
- **UDP:** `udpBind` with `SO_REUSEPORT` and GRO; `udpSendTo` with GSO; `udpSendBatch` (sendmmsg, per-message GSO, ≤1,024 messages); `udpRecvBatch` (recvmmsg).
- **Shared memory:** `nish/sync/shm` gives named regions, C11 atomics, futex `wait`/`wake`, and `lend()` byte windows over shared memory. `nish/sync/ring` gives SPSC rings.
- **Process control:** `setCpuAffinity`, `nish/net/prefork`.

`udpSendBatch` is barred inside `scope()` tasks and parallel bodies, and tasks may only write through a `Mutex` or `Channel`. So the hot path is processes, not threads.

## Approach

**Game: Ping of Doom**, named in the bosses' theme of server pain played as epic menace. Strictly boss battles, as asked. Every minute the ground shakes, a boss lands at the new hotspot with a catchphrase, and everyone sprints to it. The minute *is* the encounter: ~30 s rush, ~30 s fight, kill or he escapes. "Kill him in time" maps directly onto the contest's 60 s clock.

**Transport: the challenge's raw UDP, as the rules fix it.** The wire format is frozen and the bots speak only it, so QUIC, WebTransport and encryption are off the table for the scored path. Browsers reach us through the official WebSocket bridge. Raw UDP with no pacing is also the right call for bursty 20 Hz ticks: nothing holds packets back.

**Performance thesis.** Bytes are fixed by the protocol, so the ceiling is the NIC (~19–20k players if bytes scale ~N²). We win by:
1. reaching that ceiling on CPU with headroom: Starfall's per-core workers already pass 24k locally, so this is about keeping it there with the bosses added;
2. winning the tie-break on p99 jitter, with an absolute tick clock, pinned workers, no steady-state allocations, and one send burst per tick.

**Lessons carried over:**
- **From our multicore entry ([nish-std-amritk](https://github.com/amritk/multicore-server-challenge/tree/main/submissions/nish-std-amritk)):**
  - prefork workers with `SO_REUSEPORT` sharing nothing mutable;
  - "encode once, copy many" (an article encoded once per plan becomes a STATE record encoded once per tick);
  - batch per tick rather than per event;
  - judge every change by interleaved before/after pairs on the same box.
- **From the twelve-dollar top entries:**
  - batched syscalls (io_uring, `sendmmsg`/`recvmmsg`);
  - preallocated buffers and no allocation per request;
  - PGO where the toolchain allows it.

**Design levers the rules allow, and which we take:**
- **Spawns spread uniformly over the map.** Wanderers and Users (60% of bots) stay sparse and nearly free to serve.
- **No terrain map.** An open world means no terrain checks and no `step_terrain` cost. The 2.5D height is cosmetic and drawn client-side only.
- **Game data packed into the flags byte.** It's free: no extra bytes.

## Spike

Do this first; it decides how hard the engine stage has to push.

- **Rig: the 32-core development box until the last days.** Pin the server to 8 CPUs (`taskset -c`), ideally 4 physical cores and their hyperthread siblings, which is what a `c6in.2xlarge`'s 8 vCPUs are. Run `tide-bot` on the other CPUs, and apply [ops/tune-linux.sh](../../ops/tune-linux.sh).
- **What loopback can and can't tell us.** It measures CPU per tick phase, jitter, and bytes and datagrams per player; those are protocol-fixed, so they carry over. It has no NIC, so the 12.5 Gbps and packets-per-second walls only show on AWS (see Tuning).
- **Tidepool baseline.** Run the ramp and one hold. Per step, record bytes and datagrams per player per second (the void budget is 100 KB and 100 datagrams). This confirms or breaks the N² estimate.
- **Nish UDP.** A micro-bench modelled on [nish bench/udp-batch](https://github.com/amritk/nish/tree/main/bench/udp-batch):
  - `udpSendBatch` with GSO segments of 1,393 bytes, from 1 to 8 pinned processes;
  - `recvmmsg` against an io_uring receive, if Nish exposes one for UDP (`runtime-uring.c` covers TCP accept today).

## Core in Nish

Done by Starfall (branch `nish-starfall`), which this entry is built on. The files:

| File | Role |
|---|---|
| `src/core.ts` | splitmix64 and the hotspot path (f64, open map), the USE table, the f32 step and `moveLength` (the referee's `unit_dir`) |
| `src/core-check.ts`, `dev/core-check-rs/`, `dev/core-check.sh` | Prints the same values as the referee's own code for the same seeds and diffs them: hotspot path, splitmix64, movement as f32 bits, the USE table. Development only |
| `src/shared.ts` | The shared region's layout |
| `src/main.ts` | The supervisor: environment, the region, prefork |
| `src/worker.ts` | Everything per tick: transport, rules, gather, views, packing, sending |

**Status (Dec 11):** CONFORMANT, 24 of 24 checks. `dev/core-check.sh` matches the referee on all 50 lines. Moving the MOVE length test into `core.ts` fixed one spec gap: Starfall stopped a direction longer than 1e30, which the contract normalizes; bots never send one.

A single-process core written from `main` before Starfall was found is kept only in the tag `backup/pre-starfall-rebase` (local to the session that wrote it).

## Engine architecture

Starfall's design, which this entry keeps:

- **Processes, not threads.** The supervisor creates the shared region `ping-of-doom-<port>`, stores t0 and preforks `WORKERS` workers (default: the CPUs, at most 16). Each owns the ports where `port % WORKERS == worker` and its players end to end. Nish threads can't call `udpSendBatch` inside tasks, which is why this is processes.
- **One tick T, in every worker at once:**
  1. **Phase A.** Drain own sockets, apply MOVE and USE, step own players, write their 16-byte position records into parity `T % 2`, then meet at the futex barrier.
  2. **Gather.** Read every worker's records and counting-sort them into a 200 × 200 grid of 50-unit cells, one grid per phase (`slot % 4`), with the 13-byte STATE records in grid order.
  3. **Views.** Near scan of the 3 × 3 cells every tick; far scan of the due phase only, within 150 (or 155 for someone already in view). Visible sets are bitsets with a summary mask; INFO on entry, LEAVE reconciled per phase.
  4. **Send.** Each player's tick packed into zero-padded 1,400-byte segments, and `udpSendBatch` every 64 messages so sends overlap view work.
- **What fails first** is dense hotspot crowds: a worker's bytes per tick go from ~12 MB to ~32 MB and views take up to 50 ms.

**What the boss game adds** (`engine-boss-hooks`): boss HP as a shared atomic that workers add damage into, and boss records the leader writes each tick into the region so every worker's gather puts them into the grids like a player. Bots skip unknown ids in STATE, so no other path changes.

**Ideas to measure against it, not assume** (from the original plan): copying whole interior cells as slabs instead of testing every record, and diffing visible sets every 4th tick. Starfall already reached 24k without them; each goes in only if an interleaved ramp shows a win in the crowd phase.

## Boss loop

One period is 1,200 ticks.

| Tick in period | What happens |
|---|---|
| 0 | HOTSPOT moves. Global reliable `BOSS_SPAWN` (boss kind, catchphrase id, x, y, deadline). Every client gets screen shake, a banner and a compass arrow. Ghosts revive |
| 0–~600 | The rush, ~3,000 units at 100 u/s. Boss channels its entrance. Damage counts only from players within 300 of the boss |
| first fighter arrives | Boss HP sized (below) |
| 66% / 33% HP | Phase change: new attack pattern, adds spawn as STATE records |
| fight | Telegraphed AoE rings (`RING` ext: center, radius, resolve tick). Players inside at the resolve tick lose HP; at 0 they become ghosts (flag bit) and deal no damage until the next spawn. Rings never touch movement |
| kill | Loot shower, and a global reliable `MVP` (top 3 damage). The victory pose holds until tick 1,199 |
| 1,000 | **Rumble.** Global reliable `RUMBLE` with the next boss's position, read off the seeded path, so humans can start running 10 s early. Bots ignore it |
| 1,140–1,199, alive | Enrage (bigger rings) |
| 1,200 | If still alive, he escapes with a taunt. The next boss spawns either way |

- **Damage.** Each USE is a basic attack on the core's 1 s cooldown. Outcome → damage multiplier:

  | Outcome | Damage |
  |---|---|
  | common | 1× |
  | uncommon | 2× |
  | rare | 5× |
  | epic | 12× |
  | legendary | 40× |
  | mythic | 150× ("MYTHIC CRIT!", screen-wide flash) |

  RESULT's `balance` stays the core reward sum, shown as **Glory** (lifetime). Damage is our own number, kept separate as CORE.md requires.
- **HP sizing.** On the first fighter's arrival, and again every second, set `maxHP` so that the arena's measured damage rate (a 5 s window) kills him near tick **1,000**. Current HP keeps its fraction, never drops below damage already dealt, and gets ±10% noise. Humans out-damage bots about 6× (1 USE/s against ~0.15), so measuring beats guessing a per-head rate.
- **Player HP** is server-side. Your own HP goes to you only, on change; everyone else's shows as a quarter in the flags byte.

### Flags byte

The 8 bits are ours. They ride in every STATE and TICK_END for free.

| Bits | Players | Boss records |
|---|---|---|
| 0–1 | class (Warrior, Mage, Ranger, Cleric) | phase 0–3 |
| 2 | ghost | enraged |
| 3–4 | HP quarter | HP quarter |
| 5–7 | action: idle, attack, crit, mega-crit, hit, cheer, cast | animation |

### Boss roster

[data/bosses.json](../../submissions/ping-of-doom-amritk/data/bosses.json) holds about 12 bosses, picked per period by `splitmix64(seed ^ k)` so every client agrees. Each has a name, a spawn line and an escape taunt, nodding at the challenge:

- **Lord Lagspike:** "Your ping is my power!" / escape: "See you in 3,000 units."
- **The Load Balancer:** "Twenty thousand of you? I've handled worse."
- **Gary, Destroyer of Brunch:** "I'll have the eggs. And your souls."
- **The Mega Crab:** "Should've stuck to fishing." (a Tidepool nod)
- **Packet Loss Phantom:** "Did you get that? …No? Good."

## Extension protocol

Kept tiny. Target **≤ 1 KB/player/s** of extensions on top of the core.

| Op | Dir | Lane | Payload | Rate |
|---|---|---|---|---|
| `0xA0` BOSS_SPAWN | S→C | reliable | `u8 kind, u8 line, f32 x, f32 y, u32 deadlineTick` | 1/min, global |
| `0xA1` BOSS | S→C | unreliable | `u32 tick, u16 hpPermille, u8 phase` | 4 Hz global, 20 Hz within 600 units |
| `0xA2` RING | S→C | reliable | `u16 id, f32 x, f32 y, f32 r, u32 resolveTick` | per mechanic, within 600 units |
| `0xA3` ME | S→C | reliable | `u16 hp, u16 maxHp, u32 damageThisFight` | on change, self only |
| `0xA4` MVP / KILL / ESCAPE | S→C | reliable | `u8 kind, 3 × (u32 id, u32 damage)` | 1/min, global |
| `0xA5` RUMBLE | S→C | reliable | `u8 nextKind, f32 x, f32 y, u32 landTick` | 1/min, global, 10 s before the jump |
| `0xA8` CHAT | both | reliable | Tidepool's, 1 per 2 s | local |
| `0xB0` CLASS | C→S | reliable | `u8 class` | human only |

Everything a human receives, a bot receives through the same path (the no-special-casing rule).

## Client

**Built fresh in Nish**, compiled to `wasm32`, in `client/` of the submission; `build.sh` compiles it into `web/`.
- It shares `src/core/` (movement, hotspot path, frame codec) with the server, so prediction and the rumble/compass math are the server's own code.
- It renders through `nish/gfx` sprites in the browser (`nish/page/gfx`, the path the `diorama` demo uses for 2.5D), falling back to the `nish/page/game` framebuffer with `nish/raster` if a gfx gap blocks us.
- Text (boss names, catchphrases, damage numbers) comes from a baked bitmap-font atlas, with `nish/raster`'s 5×7 font as the fallback. No TrueType needed.
- The network is the one real gap: see Nish roadmap dependencies.

What it draws:
- an isometric projection of the 2D world, y-sorted sprites, and cosmetic height from a seeded noise function;
- damage numbers, rings, screen shake, and the rumble's ground cracks in the next boss's direction;
- a boss bar, a compass to the boss, a minimap, an MVP card and a class pick;
- touch controls.

## Nish roadmap dependencies

Read from the Nish repo's plan files on main (`.claude/plans/`), with each issue's state checked on GitHub on December 11.

**Needed first, in this order:**

| # | Issue | Why we need it | State |
|---|---|---|---|
| 1 | **New, no issue yet (searched): WebSocket for wasm32 games** (`nish/host/socket`: send/receive rings in module storage, plus page glue) | The client cannot reach the bridge without it. No roadmap issue covers it | Gap. Workaround: page `imports` + two `nish/host/ring` storage rings, the way `GAME_INPUT` works. We write it, then upstream |
| 2 | WP89 S7 #2242, S8 #2243, S19 #2572 (std/gpu and std/gfx in the browser) | Sprite rendering in the page | Closed: all three shipped |
| 3 | WP101 S2 #2993 (touch sticks, gestures, action map) | Phone play in the fun round | Open. Fallback: our own touch handling on raw pointer events |
| 4 | WP101 S1 #2985 (native-size rendering) | Crisp sprites at device pixels | Open. Nice to have |
| 5 | WP101 S3 #2994 (game audio on the web) | Boss roar, hit sounds | Open. Nice to have |

**Server: nothing on the roadmap blocks it.** Small gaps, each with a workaround:

| Gap | Workaround | Upstream? |
|---|---|---|
| `Math.sqrt` refuses `f32` | `toF32(Math.sqrt(toF64(x)))` is exactly the f32 square root (f64 has more than twice f32's precision, so the double rounding is harmless) | An `f32` overload, small issue |
| No absolute-deadline sleep (`clock_nanosleep` with `TIMER_ABSTIME`) | Wait to about 1 ms before the deadline, then spin on `monotonicNanos` | Yes, with `nish/sync/barrier` |
| #1238: shm `lend` cost and the `copyBytes` lowering | Closed: already shipped | Nothing left to do |
| `udpSendBatch` takes one contiguous buffer (no scatter-gather) | Copy slabs into the send buffer | Only if tuning measures a win |

**Not needed:** WP92 std/ui (#2417) and its TrueType (#2430) and HUD pack (#2437) stages are too large for 15 days; WP63's TCP io_uring follow-ups don't touch UDP.

## Tuning

On the c6in pair, after the engine works:
- per-phase timing histograms per worker;
- no allocation in steady state (arenas reset per tick);
- prefaulted shm;
- pinning against hyperthread pairs (vCPUs 0–7 are 4 cores × 2 threads);
- send pacing inside the burst;
- `SO_SNDBUF` sizing;
- `MSG_ZEROCOPY` only if a 9 KB GSO send shows it wins;
- busy-poll against epoll wait.

Each change gets an interleaved A/B on the same box, and only measured wins go into `setup.sh`.

## Upstream to Nish std

Candidates, each written generic and landed in [amritk/nish](https://github.com/amritk/nish) with tests once it has worked in the entry:

| Module | What it gives anyone |
|---|---|
| `nish/net/udp-lanes` | A game transport: cookie handshake, unreliable + reliable ordered lanes, tick segments, GSO packing |
| `nish/sync/barrier` | A futex tick barrier and absolute-deadline clock across processes over shm |
| `nish/game/aoi` | A grid counting sort plus slab interest management with distance tiers and staggering |
| `nish/host/socket` | A WebSocket for any wasm32 game, as storage rings plus page glue |
| An optional AEAD mode in `udp-lanes` | ChaCha20-Poly1305 or AES-GCM (both already in the std) for real games outside the contest: about 24 bytes and a few µs a packet |
| `udpSendBatch` changes | A scatter-gather variant, or zerocopy, only if the spike or tuning measures a win |

## Submission layout

`submissions/ping-of-doom-amritk/` holds:
- `install.sh`: LLVM 18 and Node via apt and an official tarball, plus `nish@<pinned>` from npm, following our multicore `install.sh`;
- `build.sh`;
- `run.sh`, which execs the binary with `PORT` and `HOTSPOT_SEED`;
- `src/` (server), `client/` (Nish wasm client, built into `web/`), `data/bosses.json` and `README.md`;
- no `terrain.txt`.

Self-contained: nothing points at the shared `crates/` or `data/`.

## Timeline

Today is December 11; the deadline is December 26.

| Days | Work |
|---|---|
| 1 | Spike scripts, core check; rebuilt on Starfall (done) |
| 2 | Local spike on the 32-core box: Tidepool baseline, Starfall re-measured under the new name; **open the PR early** (the benchmark needs a maintainer's label) |
| 2–6 | Game loop and engine boss hooks |
| 3–9 | Client (WP102 socket first) |
| 6–11 | Tie-break tuning on the 32-core box: jitter, recv batching, pinning |
| 11–13 | AWS pair: ENA counters, final tuning, then tear down |
| 14 | Final README and push |
| 15 | Buffer |

## Risks

- **Packets per second, not bytes, may be the wall.** ENA PPS allowances aren't published. The spike measures this first.
- **f32 exactness.** Covered by conformance and `dev/core-check.sh` against the referee's own code.
- **Boss as STATE records.** The bot skips unknown ids today. If a reviewer objects, the fallback is a `0xA1`-style unreliable entity frame, at a little extra bytes.
- **The 32-core box runs on loopback.** It measures CPU and jitter faithfully but has no NIC limits. The AWS pair comes in the last days, so a packets-per-second surprise would surface late; the Tuning stage holds margin for it.

## Out of scope

- Terrain maps and locked layers.
- Persistence, accounts and an economy beyond Glory.
- Any movement-altering mechanic: dashes, knockback, slows or teleports. The core forbids them.
- Kernel bypass, and anything that treats bots differently.

## Verification

```bash
cargo build --release -p tide-bot
```

```bash
cd submissions/ping-of-doom-amritk && bash build.sh && PORT=7000 HOTSPOT_SEED=42 bash run.sh
```

```bash
./target/release/tide-bot --port 7000 --seed 42 --transport udp --mode check
```

```bash
./target/release/tide-bot --port 7000 --seed 42 --transport udp --mode ramp --start 1000 --step 1000 --step-secs 60 --out results/ramp.json
```

```bash
./target/release/tide-bot --port 7000 --seed 42 --transport udp --mode hold --count <N> --secs 300 --out results/hold.json
```
