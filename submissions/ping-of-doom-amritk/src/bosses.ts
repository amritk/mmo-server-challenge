// The boss roster: server pain, played as epic menace. One boss a period,
// drawn from the hotspot seed (bossKind), so the server and every client agree
// on who lands next without being told.
//
// `name` is what INFO carries for the boss's entity, so it keeps to the core's
// name rule: at most 16 bytes of letters, digits, space, `_ - .`. The lines are
// for the client.
import { GOLDEN, mix64 } from "./core"

/** The boss's entity name, as INFO carries it. */
export const bossName = (k: i32): string => {
  if (k === 0) {
    return "Lord Lagspike"
  }
  if (k === 1) {
    return "Load Balancer"
  }
  if (k === 2) {
    return "Gary"
  }
  if (k === 3) {
    return "The Mega Crab"
  }
  if (k === 4) {
    return "Packet Phantom"
  }
  if (k === 5) {
    return "Jitter Wraith"
  }
  if (k === 6) {
    return "Thundering Herd"
  }
  if (k === 7) {
    return "Null Pointer"
  }
  if (k === 8) {
    return "The Collector"
  }
  if (k === 9) {
    return "Deadlock"
  }
  if (k === 10) {
    return "Cache Miss"
  }
  return "Race Condition"
}

/** The epithet the client shows under the name. */
export const bossTitle = (k: i32): string => {
  if (k === 0) {
    return "Lord of the Long Tail"
  }
  if (k === 1) {
    return "Distributor of Pain"
  }
  if (k === 2) {
    return "Destroyer of Brunch"
  }
  if (k === 3) {
    return "Terror of the Tidepool"
  }
  if (k === 4) {
    return "the Unacknowledged"
  }
  if (k === 5) {
    return "Haunter of the p99"
  }
  if (k === 6) {
    return "a Thousand Woken Threads"
  }
  if (k === 7) {
    return "Dereferencer of Hope"
  }
  if (k === 8) {
    return "Stopper of Worlds"
  }
  if (k === 9) {
    return "the Patient One"
  }
  if (k === 10) {
    return "Who Is Never There"
  }
  return "First and Last"
}

/** What he says when he lands. */
export const bossSpawnLine = (k: i32): string => {
  if (k === 0) {
    return "Your ping is my power!"
  }
  if (k === 1) {
    return "Twenty thousand of you? I've handled worse."
  }
  if (k === 2) {
    return "I'll have the eggs. And your souls."
  }
  if (k === 3) {
    return "Should've stuck to fishing."
  }
  if (k === 4) {
    return "Did you get that? ...No? Good."
  }
  if (k === 5) {
    return "Tick... tick... tiiiick."
  }
  if (k === 6) {
    return "We all woke up at once!"
  }
  if (k === 7) {
    return "You reference me? I reference NOTHING."
  }
  if (k === 8) {
    return "Stop the world. I'm cleaning up."
  }
  if (k === 9) {
    return "I'm waiting for you. You're waiting for me."
  }
  if (k === 10) {
    return "Not here. Not ever."
  }
  return "I was here first. Or was I?"
}

/** What he says when the period ends with him alive. */
export const bossEscapeLine = (k: i32): string => {
  if (k === 0) {
    return "See you in 3,000 units."
  }
  if (k === 1) {
    return "Rerouting... to somewhere else."
  }
  if (k === 2) {
    return "Brunch is cancelled. Forever."
  }
  if (k === 3) {
    return "Sideways, and away!"
  }
  if (k === 4) {
    return "Retransmit THIS."
  }
  if (k === 5) {
    return "Your p99 is mine."
  }
  if (k === 6) {
    return "Back to sleep... for now."
  }
  if (k === 7) {
    return "Segmentation... fault... yours."
  }
  if (k === 8) {
    return "Your memory has been freed."
  }
  if (k === 9) {
    return "Neither of us wins."
  }
  if (k === 10) {
    return "Evicted!"
  }
  return "Too slow. Or too fast."
}

export const BOSS_COUNT: i32 = 12
const BOSS_SALT: u64 = 0xb055b055d00d1e55

/** The boss of period `k` for this seed. */
export const bossKind = (seed: u64, k: i32): i32 =>
  toI32(mix64(seed ^ BOSS_SALT ^ (toU64(k + 1) * GOLDEN)) % toU64(BOSS_COUNT))
