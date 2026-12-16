# `src/engine`: the client for the Go decision core

The core (`rebuild/engine/wh-core`) is a separate process that answers one
request per frame on stdin and writes one reply per frame on stdout
(`spec/protocol.md`, `spec/workerloop.md`). This directory is the only code in
the control plane that knows that. Everything above it asks a question and gets
an answer, or gets a refusal that says why there is none.

```ts
import { EngineClient, loadEngineConfig } from "./engine/index.ts";

const engine = new EngineClient(loadEngineConfig());
engine.start();

const bands = await engine.call("bands", { period: 3, candles });
// { protocolVersion: 1, algorithmVersion: 1, requestId: "wh-1-…", op: "bands", … }
```

## What it does, in order

1. **Spawn.** `start()` runs the configured command with piped stdio and reads
   the handshake frame the core writes before it reads anything. Nothing is
   requested until that frame has arrived, so a client can never send into a
   core that is not there.
2. **Handshake → status.** `build`, `protocolVersion`, `algorithmVersion`,
   `capabilities`, `channel` and `sessionNonce` are copied out of the frame and
   become the status object. Only then is the state `ready`.
3. **Request.** `call(op, body)` writes one frame: 4-byte big-endian length, then
   JSON. The envelope is written in the order the core's routing and
   queue-deadline peeks require — `op`, `expiresAtMs`, `requestId`,
   `protocolVersion`, `algorithmVersion`, then the body — because a key the core
   does not recognise before `requestId` costs the request its id
   (`spec/workerloop.md` §5). A body may not contain an envelope key; that is a
   `TypeError`, not a silent override.
4. **Reply.** `requestId` is the only way to match a reply: the core runs
   several workers and writes in completion order, so frames can overtake each
   other. A reply nobody is waiting for is counted (`strayReplies`) and recorded
   in `lastError`; it is never handed to a caller who asked a different
   question.
5. **Deadline.** Every call carries an expiry and a local timer. A reply that
   misses it is refused (`deadline_exceeded`) rather than accepted late — the
   core's own rule, kept on this side too: an answer computed after its deadline
   is worse than no answer.
6. **Supervision.** A child that exits is restarted with exponential backoff
   (`restartBackoffMs`, doubling, capped at 30 s, up to `maxRestarts`). Pending
   calls are rejected with `engine_exited`; they are never completed with a
   guess. When the restart budget is spent the state is `degraded` and stays
   there.
7. **Degrade honestly.** State is one of `idle`, `starting`, `ready`, `degraded`,
   `stopped`. A call made when the engine is not `ready` rejects with an
   `EngineUnavailableError` that carries the real reason (`lastError`,
   `lastErrorCode`) — a missing binary, a handshake that never came, a restart
   budget that ran out. No decision is fabricated and no refusal is invented.

A refusal **from the core** is not a transport failure: `kind: "error"`,
`ok: false` and `accepted: false` are answers, so `call()` resolves with the
frame, and `status().lastRefusal` keeps the last one so an operator can see why
the engine is unlicensed without replaying a request.

## `status()`

| Field | Meaning |
|---|---|
| `state` | `idle` / `starting` / `ready` / `degraded` / `stopped` |
| `build` | handshake build id, `null` before a handshake |
| `protocolVersion`, `algorithmVersion` | what the core says it speaks |
| `capabilities` | advertised delta ops (`hedgeClosedDelta/1`, `bandsWindowDelta/1`) |
| `channel`, `sessionNonce` | handshake identity for this session |
| `pid` | child pid, `null` when nothing is running |
| `binary`, `command`, `transport` | exactly what was spawned, and how (`"native"` or `"wsl"`) |
| `restarts` | restarts attempted in this client's life |
| `lastError` / `lastErrorCode` | the last thing that went wrong, and its code |
| `lastStderr` | the core's last line on stderr (it never writes errors to stdout) |
| `lastRefusal` | `{ op, reply, at }` for the last refusal frame, verbatim |
| `lastReplyAt`, `startedAt`, `readyAt`, `nextRestartAt` | timestamps |
| `pending`, `strayReplies`, `deadlineMisses` | counters |

`lastError` is deliberately sticky: it answers *what was the last thing that went
wrong*, while `state` answers *is it healthy now*. A successful restart still
shows why it was needed.

## Running it against `rebuild/engine/wh-core`

Build the core first (Go lives inside WSL on this machine):

```sh
wsl -e bash -lc "cd /mnt/c/.../projects/wick-hunter-0.92.8/rebuild/engine && go build -o wh-core ."
```

Then, from `rebuild/server`:

```sh
node --test test/engine.test.mjs          # the whole client, against the real binary
node --experimental-strip-types src/server.ts   # boots and starts the core
```

The client defaults to `rebuild/engine/wh-core.exe` on Windows when that build
exists, and `rebuild/engine/wh-core` otherwise. The path is resolved from the source.

**Linux core on Windows.** The client detects the ELF header and runs the same
file through WSL — `wsl -e /mnt/c/.../rebuild/engine/wh-core` — and reports
`transport: "wsl"` in the status. That is a translation of *how* the binary is
reached, not a substitute for it: the frames, the binary and the replies are the
real ones. Nothing is wrapped when the host is Linux or when the binary is native
to the host.

| Variable | Default | Meaning |
|---|---|---|
| `WH_CORE_BIN` | `rebuild/engine/wh-core.exe` on Windows if present, otherwise `rebuild/engine/wh-core` | path to the core |
| `WH_CORE_ARGS` | none | whitespace-separated flags, e.g. `-workers 1` |
| `WH_CORE_DEADLINE_MS` | `5000` | per-request budget (sent as `expiresAtMs`) |
| `WH_CORE_HANDSHAKE_MS` | `10000` | how long the handshake may take |
| `WH_CORE_RESTART_BACKOFF_MS` | `250` | first restart delay, then doubled |
| `WH_CORE_MAX_RESTARTS` | `5` | restarts before the state settles at `degraded` |

`-work-delay-ms` on the core is test-only and is how the deadline path is
exercised without timing luck.

## What is not done here

* The core's licence gate is not active: the rebuild ships no vendor keyring, so
  no `lease.install` can succeed and an active gate would refuse every decision
  op forever. The port of the gate's refusal lives in
  `rebuild/engine/licence.go` (`licenceSession.decisionRefusal`); wiring it is one
  call in `main.go`'s `handle()`, which is outside this client and outside the
  file set this work was scoped to. See `spec/protocol.md`, "Measured: the
  licence ops".
* The client does not retry a failed *request*: a deadline miss or a crash
  rejects. Retrying a decision is a policy call for the caller, which knows
  whether the request is idempotent.
