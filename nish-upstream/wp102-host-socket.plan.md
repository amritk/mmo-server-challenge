---
name: WP102 — nish/host/socket, a WebSocket for wasm32 games in the page
overview: A wasm32 game run by nish/page/game or nish/page/gfx has no way to talk to a server today. Add nish/host/socket — byte rings in module storage that the page runtimes pump into one browser WebSocket — following WP50's split (the mechanism is storage, the helpers are std and the page runtime), so a game sends and receives whole binary messages with no imports of its own.
stages:
  - id: s1-design
    title: WP102 S1 — the design note and its decisions
    goal: Settle the storage layout, the message and state semantics, and the open decisions before code
    verification: docs/wp102-host-socket.md is merged with every Decision needed answered, and the WP is linked from docs/README.md
    todos:
      - id: s1-note
        content: Write docs/wp102-host-socket.md — storage layout, ring record format, state machine, timing, overflow and close rules, native-target behaviour — see Design
        status: pending
      - id: s1-decisions
        content: Record the answers to the five decisions in the note's Questions section — see Decisions needed
        status: pending
  - id: s2-byte-ring
    title: WP102 S2 — a byte-record ring over module storage, both halves
    goal: Whole variable-length byte messages through one u8[] of module storage, with the same never-out-of-bounds guarantee as the i32 ring
    verification: The ring's Nish tests and its page-half tests pass under native, wasm32 and Node, including wrap, exact fit, full, zero-length and corrupted-count cases
    todos:
      - id: s2-nish-half
        content: Add byteRingPush, byteRingShift, byteRingPeekLength and byteRingFree over a u8[] to std/host/ring.ts — see Byte ring
        status: pending
      - id: s2-page-half
        content: Add byteRingOver to runtime/page.mjs and runtime/page.d.ts with the same arithmetic — see Byte ring
        status: pending
      - id: s2-tests
        content: Test both halves against each other, a Nish producer and a page consumer and back — see Tests
        status: pending
  - id: s3-socket
    title: WP102 S3 — nish/host/socket and its page half
    goal: A game calls socketConnect, socketSend and socketReceive, and both page runtimes pump one WebSocket for it without the game declaring an import
    verification: A wasm32 module using nish/host/socket, loaded by page-game and by page-gfx in Node 22 with its global WebSocket, exchanges messages with a local echo server
    todos:
      - id: s3-module
        content: Write std/host/socket.ts — the SOCKET_ storage, connect, send, receive, state, close and buffered-amount accessors, each documented — see API
        status: pending
      - id: s3-page
        content: Write runtime/page-socket.mjs and its .d.ts — attachSocket with beforeStep and afterStep, URL resolution, overflow queue, close codes — see Page half
        status: pending
      - id: s3-attach
        content: Call attachSocket from runtime/page-game.mjs and runtime/page-gfx.mjs when the layout has SOCKET_CTRL, plus a socket option on GameOptions and GfxOptions — see Page half
        status: pending
      - id: s3-native
        content: Apply the chosen native-target behaviour (compile-time refusal or a native pump) — see Decisions needed
        status: pending
  - id: s4-verify
    title: WP102 S4 — end-to-end, size and security
    goal: Prove it against a real server, prove it costs nothing to programs that do not import it, and record its attack surface
    verification: The e2e test, the size check and node scripts/security-scope.mjs all pass in CI
    todos:
      - id: s4-e2e
        content: Add an end-to-end test — a Nish echo server on nish/net/websocket and nish/net/http1-server, the example module loaded by both page runtimes under Node — see Tests
        status: pending
      - id: s4-size
        content: Show a wasm32 program that does not import nish/host/socket is byte-identical in size before and after, as WP50 section 12 requires — see Tests
        status: pending
      - id: s4-security
        content: Write docs/security/host-socket.md and its index row — inbound bytes are attacker-controlled, ring counts, length checks, overflow close — see Security
        status: pending
  - id: s5-docs
    title: WP102 S5 — the example and the guide
    goal: A user can copy a working networked browser game and read how it works
    verification: examples/game-net-chat builds and runs in a browser against its own server, and the guide pages link to it
    todos:
      - id: s5-example
        content: Add examples/game-net-chat — a nish/page/game module and a small Nish server, players' cursors and chat lines over one WebSocket — see Example
        status: pending
      - id: s5-guide
        content: Add a Talking to a server section to docs/guide/using-nish/browser-games.md and a pointer from gfx-games.md — see Docs
        status: pending
---

## Context

A wasm32 game in a page can draw, read input and play sound (`nish/host/game`, `nish/gfx`), but it cannot reach a server.
- `runtime/page-game.mjs` and `runtime/page-gfx.mjs` fetch only the module.
- A page may pass its own imports through `GameOptions.imports`, but every game would then write and maintain its own WebSocket glue.

The first user is a multiplayer browser game in Nish: the MMO Server Challenge entry. The official WebSocket↔UDP bridge serves the game at `/ws` on the page's own host, as binary messages that each hold one or more `u16 len, u8 opcode, payload` frames.

WP50 already fixed where such a thing goes (`docs/wp50-wasm-host.md` §11):
- **The compiler owns the mechanism:** module storage, the layout in `--emit-dts`, and the loader.
- **Helpers are std modules over storage, plus the page runtime's JavaScript.**

A std module cannot declare a page import, since imports come from the page's own file, so a std socket has to be storage plus a page half. §11 even names "the outbound datagram ring" as a ring's intended use.

## Approach

- **Storage rings, not imports.** The game writes whole messages into `SOCKET_OUT` and reads them from `SOCKET_IN`. The page runtime moves them to and from one `WebSocket`. The game declares nothing and the page passes nothing; it works because the layout has `SOCKET_CTRL`, as `GFX_INPUT` is found today.
- **Pumped at the step boundary.** Just before each `step`, the page moves queued inbound messages into `SOCKET_IN` and acts on connect and close requests. Just after it, the page drains `SOCKET_OUT` into `ws.send`. This is one thread, so no atomics, exactly as `nish/host/ring` argues. Inbound messages are seen at the next step, which is at most one step of latency.
- **Never drop, never reorder.**
  - Inbound messages that don't fit wait in a JavaScript queue and move in at the next step.
  - Past a bound, the page closes with 1009, so the game sees why.
  - Outbound, `socketSend` answers `false` when the ring is full; the game retries next step. Nothing is lost silently.
- **One connection per module in this WP.** Several are a follow-up (see Out of scope).

## Design

| Storage | Type | Written by | Holds |
|---|---|---|---|
| `SOCKET_CTRL` | `Int32Array(16)` | both, by word | `[request, state, closeCode, bufferedAmount, urlLength, lastKind, generation, ...reserved]` |
| `SOCKET_URL` | `Uint8Array(1024)` | the game | the URL, UTF-8, via `nish/host/text` |
| `SOCKET_OUT` | `Uint8Array(256 KiB)` | game pushes, page shifts | records `u32 length, u8 kind, bytes` |
| `SOCKET_IN` | `Uint8Array(1 MiB)` | page pushes, game shifts | the same records |

- **States:** `SOCKET_IDLE` 0, `SOCKET_CONNECTING` 1, `SOCKET_OPEN` 2, `SOCKET_CLOSING` 3, `SOCKET_CLOSED` 4. `closeCode` holds the close code the browser reported; for a close of the page's own it holds the page's code (1009 for overflow, 1006 for a failed connect).
- **Requests:** the game sets `request` to `CONNECT` or `CLOSE`. The page acts on it before the next step and clears it. `generation` goes up with every connect, so a message from an old connection never lands after a reconnect.
- **URL resolution:**
  - A relative URL (`/ws`) resolves against `location`, with `http:`→`ws:` and `https:`→`wss:`.
  - `ws:`/`wss:` pass as given.
  - Anything else closes with 1006 and an error state.
- **Kinds:** binary (0) and text (1). A text message arrives as its UTF-8 bytes, with `socketLastKind()` saying which it was. `binaryType` is `"arraybuffer"`.
- **Size limits:**
  - A message longer than its ring's capacity can never fit. `socketSend` answers `SOCKET_TOO_LONG`.
  - The page closes an inbound one with 1009.

## Byte ring

These are added to `std/host/ring.ts` beside the `i32` ring, sharing its protocol (`docs/wp50-wasm-host.md` §11):
- bytes 0–3 are the head and bytes 4–7 the tail, little-endian;
- each is a byte count kept modulo twice the capacity;
- a record is `u32 length, u8 kind, bytes`, wrapping at the end of the slots.

```ts
export const byteRingPush = (ring: u8[], kind: u8, src: readonly u8[], at: i32, n: i32): boolean
export const byteRingPeekLength = (ring: u8[]): i32      // next record's length, or -1 when empty
export const byteRingShift = (ring: u8[], dst: u8[], at: i32): i32 // bytes copied, -1 empty, -2 dst too short
export const byteRingFree = (ring: u8[]): i32
```

- **Never out of bounds, whatever the other side wrote.** Counts are reduced before use. A length past what is waiting reads as a corrupt ring: the reader empties the ring and the socket half closes with 1002. That is the same guarantee as `nish/host/ring` gives for its `i32` slots.
- **The page half** is `byteRingOver(memory, field)` in `runtime/page.mjs`, the same arithmetic over a `Uint8Array` made once and rebuilt on memory growth, as `ringOver` is.

## API

`std/host/socket.ts`, each declaration with a doc comment, `@param` and `@returns` (`scripts/gen-reference.mjs --check`):

```ts
import { SOCKET_OPEN, socketConnect, socketReceive, socketSend, socketState } from "nish/host/socket";

const inbox = new Array<u8>(65536);

export const step = (nowMs: f64): void => {
  if (socketState() === SOCKET_IDLE) {
    socketConnect("/ws");                  // the page's own host, ws or wss to match
  }
  let n = socketReceive(inbox, 0);          // one whole message, or SOCKET_EMPTY
  while (n >= 0) {
    handle(inbox, n);
    n = socketReceive(inbox, 0);
  }
  if (socketState() === SOCKET_OPEN && !socketSend(outbox, 0, outLength)) {
    // the outbound ring is full: keep it and try again next step
  }
};
```

| Function | Answers |
|---|---|
| `socketConnect(url)` | `false` when not `IDLE` or `CLOSED`, or the URL is longer than `SOCKET_URL` |
| `socketSend(src, at, n)` / `socketSendText(...)` | `false` when not `OPEN` or the ring has no room; `SOCKET_TOO_LONG` is a panic-free `false` with `socketLastError()` set |
| `socketReceive(dst, at)` | the length, `SOCKET_EMPTY` (-1), or `SOCKET_SHORT` (-2) when `dst` is too short (the message stays queued) |
| `socketState()`, `socketCloseCode()`, `socketBufferedAmount()`, `socketLastKind()` | the control words |
| `socketClose(code)` | requests a close; 1000 or 3000–4999, as the browser allows |

Messages queued with `socketSend` before `OPEN` are refused rather than buffered, so a game never sends into a connection it hasn't seen open.

## Page half

`runtime/page-socket.mjs` + `.d.ts`:

```ts
export interface SocketOptions {
  readonly url?: string;                     // overrides the game's URL (tests, proxies)
  readonly WebSocket?: typeof WebSocket;     // injected in tests; globalThis.WebSocket otherwise
  readonly maxQueuedBytes?: number;          // inbound overflow bound, default 4 MiB
}
export declare function attachSocket(game: LoadedGame, options?: SocketOptions):
  { beforeStep(): void; afterStep(): void; close(): void };
```

- `page-game.mjs` and `page-gfx.mjs` call `attachSocket` when `game.layout.SOCKET_CTRL` exists. They call `beforeStep` and `afterStep` around each `step` the loop makes, and call `close()` when the game stops or the page aborts it.
- `GameOptions.socket` and `GfxOptions.socket` pass `SocketOptions` through.
- `afterStep` also copies `ws.bufferedAmount` into its control word, so a game can throttle itself.

## Security

Everything in `SOCKET_IN` is bytes from the network, so `docs/security/host-socket.md` lands with its index row in the same PR (CLAUDE.md, "Attacker-facing code"). It covers:
- the ring's bounds under any counts;
- length checks before every copy;
- the overflow bound and its 1009 close;
- the URL accepting only `ws:`/`wss:`/relative;
- that no inbound byte is ever interpreted by the std module, only by the game.

`node scripts/security-scope.mjs` must name both new files.

## Decisions needed

1. **Native targets.** `nish/gfx` games also run in a native window. Two options:
   - (a) Refuse `nish/host/socket` at compile time off `wasm32` through a module file chosen by target (WP89 S6, `socket.native.ts`). This is recommended for this WP.
   - (b) A native pump over `nish/net/websocket` and `nish:net` in the native runner, the same API everywhere. This is a larger follow-up.
2. **Ring sizes.** 256 KiB out and 1 MiB in, or configurable? Storage is fixed at the top level, so configurable means several storage variants or a compiler flag. This WP recommends fixed sizes and notes the cost in WP50 §12's table.
3. **Text messages.** Deliver them with a kind (recommended), or binary only and close a text message with 1003?
4. **More than one connection.** A fixed 4 slots now, or one now and slots later? This WP recommends one now.
5. **Capability.** Does a `wasm32` page module that opens a socket declare `net` in its `expected.caps.json`? It does not call `nish:net`, so the honest answer may be a new `page.net` capability.

## Tests

- **Byte ring, both halves:**
  - push and shift across the wrap;
  - an exact fit, then full;
  - zero-length records;
  - `dst` too short;
  - counts a page wrote out of protocol;
  - a Nish producer with a JavaScript consumer, and the reverse.

  Mirror the existing ring tests for `std/host/ring.ts` and `runtime/page.mjs`.
- **Page half with a fake WebSocket:**
  - connect, open, message, close and error;
  - order kept across the overflow queue;
  - the 1009 overflow close;
  - an old connection's message dropped after a reconnect (generation);
  - relative-URL resolution for `http:` and `https:` locations.
- **End to end:**
  - the server is `examples/game-net-chat`'s Nish server on `nish/net/http1-server` + `nish/net/websocket`;
  - its module is loaded by `page-game` and by `page-gfx` in Node 22, whose global `WebSocket` is the browser's API;
  - the test asserts round trips, close codes and a reconnect.
- **Size:** a `wasm32` program that doesn't import the module is unchanged in bytes (WP50 §12).

## Example

`examples/game-net-chat`:
- a `nish/page/game` module showing every connected player's cursor and a chat line;
- a Nish server that relays messages;
- one `npm` script to run both.

It is the acceptance test S5 builds, and the shape the MMO client copies.

## Docs

- `docs/guide/using-nish/browser-games.md`: a new section, "Talking to a server" (states, the step-boundary timing, overflow and close codes, the example).
- `gfx-games.md`: a pointer to that section.
- The reference pages come from the doc comments.
- The commit subject is the changelog line (CLAUDE.md, "Commit messages are the changelog").

## Out of scope

- Several connections per module (Decision 4).
- A native pump (Decision 1b).
- WebTransport and WebRTC data channels; this is WebSocket only.
- Compression extensions (`permessage-deflate`) beyond what the browser negotiates by itself.
- Any change to `nish/net/websocket`.

## Verification

```bash
npm run build
```

```bash
npm test
```

```bash
npm run lint
```

```bash
node scripts/gen-reference.mjs --check
```

```bash
node scripts/security-scope.mjs
```

Each check is read by its exit status, never a piped tail.
