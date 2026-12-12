# Ping of Doom: extension protocol

Everything here rides on the challenge's core protocol ([docs/CORE.md](../../../docs/CORE.md),
[docs/PROTOCOL.md](../../../docs/PROTOCOL.md)) as `0xA0–0xFF` frames, which `tide-bot` ignores.
Every player gets these frames, bots included, from the same code path.

## The boss as an entity

Each 60 s hotspot period (`[1200k, 1200(k+1))`) has one boss, standing on the hotspot.

- **Id:** `0xFFFF0000 | (k & 0xFFFF)`. Player session ids never use generation `0xFFFF`, so they never collide.
- **Which boss:** `bossKind(seed, k)` in [src/bosses.ts](../src/bosses.ts), from `HOTSPOT_SEED`. The roster
  (names, titles, lines) lives there, for the server and the client alike.
- **On the core:** an ordinary `STATE` record within view range (150 units, kept until 155), with
  `INFO` carrying his name on entry and `LEAVE` when he is out of range or the period ends.

## Flags byte

| Bits | Player (`STATE`, `TICK_END`) | Boss (`STATE`) |
|---|---|---|
| 0–1 | class (not yet used: 0) | phase: 0 above 2/3 HP, 1 above 1/3, 2 below, 3 dead |
| 2 | ghost (not yet used) | enraged (period tick ≥ 1,140) |
| 3–4 | HP quarter (not yet used) | HP quarter, 0–3 |
| 5–7 | action for 10 ticks after a USE: 1 attack, 2 crit (rare, epic), 3 mega-crit (legendary, mythic) | 0 |

## Server to client

| Op | Name | Lane | Payload | When |
|---|---|---|---|---|
| `0xA0` | `BOSS_SPAWN` | reliable | `u32 id, u8 kind, f32 x, f32 y, u32 endTick` | everyone at period start; to a player on join |
| `0xA1` | `BOSS` | unreliable, before `TICK_END` | `u32 id, u8 flags, u16 hpPermille` | everyone, every 5th tick (4 Hz) |
| `0xA3` | `HIT` | reliable | `u32 useSeq, u16 damage, u32 fightDamage` | to you, when your USE hit the boss |
| `0xA4` | `BOSS_END` | reliable | `u32 id, u8 how (0 killed, 1 escaped), u32 tick` | everyone, on the kill or at period tick 1,199 |
| `0xA5` | `RUMBLE` | reliable | `u8 nextKind, f32 x, f32 y, u32 landTick` | everyone at period tick 1,000: where the next boss lands |

Planned: `0xA2 RING`, `0xA4` MVP, `0xA8 CHAT`, `0xB0 CLASS` (client to server).

## Damage

A USE is an attack. It hits when the boss is alive and you are within 300 units of him, for the
damage of its core outcome: common 1, uncommon 2, rare 5, epic 12, legendary 40, mythic 150. The
core `RESULT` and its balance are unchanged; the client shows that balance as **Glory**.

The boss's max HP starts at 300. From period tick 100 to 900, every second, it is retargeted so
that the crowd's damage rate over the last 5 s would kill him near period tick 1,000 (±10% per
period, from the seed), moving at most 25% per step. If he is alive at tick 1,199, he escapes.

Every worker process computes the same boss: each publishes its damage total per tick parity in
the shared region, and after the barrier every worker sums them and steps the same state
machine ([src/boss.ts](../src/boss.ts)).
