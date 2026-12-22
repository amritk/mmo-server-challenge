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
| 0–1 | class: 0 TCP Knight, 1 Socket Mage, 2 Packet Ranger, 3 Proxy Cleric | phase: 0 above 2/3 HP, 1 above 1/3, 2 below, 3 dead |
| 2 | ghost: at 0 HP, deals no damage | enraged (period tick ≥ 1,140) |
| 3–4 | HP quarter, 0–3 (100 HP is 3) | HP quarter, 0–3 |
| 5–7 | action pose: 1 attack, 2 crit (rare/epic/skill 2), 3 mega-crit (legendary/mythic/skill 4), 4 jump (Spacebar / dash) | 0 |

## Server to client

| Op | Name | Lane | Payload | When |
|---|---|---|---|---|
| `0xA0` | `BOSS_SPAWN` | reliable | `u32 id, u8 kind, f32 x, f32 y, u32 endTick` | everyone at period start; to a player on join |
| `0xA1` | `BOSS` | unreliable, before `TICK_END` | `u32 id, u8 flags, u16 hpPermille` | everyone, every 5th tick (4 Hz) |
| `0xA2` | `RING` | reliable | `u16 number, f32 x, f32 y, f32 radius, u32 hitTick` | to players within 700 units of its centre, when it is drawn |
| `0xA3` | `HIT` | reliable | `u32 useSeq, u16 damage, u32 fightDamage` | to you, when your USE hit the boss |
| `0xA4` | `BOSS_END` | reliable | `u32 id, u8 how (0 killed, 1 escaped), u32 tick, u8 n, n × (u32 id, u32 damage, u8 nameLen, name)` | everyone, on the kill or at period tick 1,199; the n ≤ 3 top fighters of the whole server |
| `0xA5` | `RUMBLE` | reliable | `u8 nextKind, f32 x, f32 y, u32 landTick` | everyone at period tick 1,000: where the next boss lands |
| `0xA6` | `ME` | reliable | `u8 hp, u16 ring (0 for a revive), u32 reviveTick (0 alive)` | to you, when your HP changes |
| `0xA8` | `CHAT` | reliable | `u32 fromId, u8 nameLen, name, u8 textLen, text` | to players within 150 units of the speaker (including the speaker) |
| `0xA9` | `WAVE` | reliable | `u16 waveNo, f32 x, f32 y, u32 startTick, f32 speed` | every 8 s (160 ticks) while boss is alive, to players within 700 units; expanding Stadium Wave shockwave ring |
| `0xAA` | `BUFF` | reliable | `u8 stacks (0–5), u32 untilTick` | on boss kill (stacks +1 up to 5, refreshes 5-min Slayer buff: +15% boss DMG per stack) or death (resets to 0) |

## Client to server

| Op | Name | Lane | Payload | When |
|---|---|---|---|---|
| `0xA8` | `CHAT` | reliable | `u8 len, text` (1–120 printable bytes, trimmed) | at most once per 40 ticks (2 s); rejected with `REJECT` if invalid or rate-limited |
| `0xB0` | `CLASS` | reliable | `u8 class` (`0` TCP Knight, `1` Socket Mage, `2` Packet Ranger, `3` Proxy Cleric; masked `& 3`) | after `WELCOME`, whenever the player picks a class |
| `0xB2` | `JUMP` | reliable | *(empty)* | Spacebar leap: airborne for 11 ticks (0.55 s, 16-tick CD), dodges `WAVE` shockwave rings |
| `0xB3` | `SKILL` | reliable | `u8 slot` (`2` heavy AoE 4 s CD, `3` dash + brief wave invuln 5 s CD, `4` class ultimate 10 s CD) | class skills on keys `2`–`4` (`1` / click sends core `USE`) |
| `0xB4` | `SPRINT` | reliable | `u8 on` (`0` off, `1` on) | Shift sprint toggle (1.65× movement speed for human players; never sent by bots) |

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

## Rings, HP and ghosts

From period tick 100 until he dies, the boss draws a ring every 60 ticks above 2/3 HP, every 40
above 1/3, every 28 below, and every 20 once enraged. A ring is centred within 260 units of him
with a radius of 80–139, except every fourth, a 190-unit stomp centred on him; enraged rings are
1.4 times wider. Each one hits 40 ticks (2 s) after it is drawn, for 34 HP (50 enraged), every
player standing inside. Rings never move anyone; the core's movement stays exact.

Players have 100 HP. At 0 a player is a ghost: their USEs still get their core `RESULT`, but do
no damage. A ghost revives with full HP 300 ticks (15 s) after falling, or when the next boss
lands, which also heals everyone.

The ring schedule is a function of the seed, the period, the ring's number and the boss's HP, so
every worker draws the same rings ([src/boss.ts](../src/boss.ts)) and hurts only its own players.

## Top fighters

Each worker keeps its three highest damage dealers of the period and publishes them, with the
damage, per tick parity in the shared region. On the kill or escape, every worker merges all of
them into the server's top three, named from the shared name table, for `BOSS_END`.
