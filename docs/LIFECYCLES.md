# Lifecycles

Trellis is built as explicit state machines: every long-lived thing has a
small set of named states, and only the transitions drawn here move between
them. This page covers installing, running and signing in. Bots, deals, orders
and accounts have their own machines in the server code.

## Install and update

Recorded in `install.state` in the install folder, so a run cut short is
finished or undone by the next one.

```
installed | none ──► staging ──► swapped ──► installed
                       │            └── no answer ──► rolled-back (previous copy running again)
                       └── failure ──► stage removed, previous copy untouched
```

- **staging**: Node found or downloaded, the download checked against its
  SHA-256, the new copy built beside the old one. Nothing running has changed.
- **swapped**: the old copy stopped and moved aside, the new copy in place.
- **installed**: the new copy answered its health check; the old copy is deleted.
- **rolled-back**: the new copy did not answer, so the old one is back and running.

When a run starts and finds `swapped` with a previous copy still present, it puts
the previous copy back first. When it finds `staging`, it deletes the half-made
stage. A run that finds its port taken by another program, or its folder holding
something else, stops with nothing changed. Going back to the previous copy also
puts its settings file back. `trellis status` reports any state other than `installed`.
`trellis update` is the same machine started from the download.

## The running desk

```
stopped ──start──► starting ──health answers──► running
   ▲                  └── no answer in 30 s ──► failed (see: trellis logs)
   └──────── stop ◄──────────────────────────────┘
```

The login service (launchd, systemd or the Windows task) restarts `running` after
a crash. `trellis status` answers from the health check, not from the
service manager, so "running" always means "answering".

## A sign-in session (server desks)

`nextSession` in `rebuild/server/src/http/auth.ts`.

```
(none) ──sign in──► active ──use──► active
                      ├── use after 12 h idle ──► ended(idle)
                      ├── use after 7 days ─────► ended(expired)
                      ├── sign out ─────────────► ended(signed-out)
                      └── password changed ─────► ended(password-changed)
```

`ended` is final. Only active sessions are kept, as the SHA-256 of their token,
in memory; a restart ends them all.

## Sign-in attempts from one address

`nextAttempt` in the same file. An IPv6 address counts as its /64 network.

```
open(n failures in 15 min) ──fail, n+1 < 5──► open(n+1)
open ──fifth failure in 15 min──► locked(15 min)
open ──correct password──► open(0)
locked ──15 minutes pass──► open(0)
locked ──anything else──► locked   (the password is not even checked)
```

## Hedge bot

One machine per hedged pair (`HEDGE` in `rebuild/server/src/domain/hedge-engine.ts`),
recorded in `hedges.json` beside the data file. The exchange is the truth: each
round reads the pair's two sides and moves the machine to match.

```
off ──attach──► waiting ──trade opens──► watching ──first step──► hedging
 ▲                 ▲                        ▲ │                      │
 │                 └──── trade closed ──────┘ └── steps all closed ◄─┤
 │                                                                   │ trade closed, shared target or stop hedging
 └──────────── unwinding (closes every step, never your trade) ◄────┘
```

Each step (`HEDGE_LEG`): `opening ──► open ──in profit──► protected ──► closed`,
with `closing` when the bot closes it and `failed` when the exchange refuses the order.
A step's order id (`th-<pair>-<n>`) is written down before it is sent, so an
answer lost on the way is looked up rather than sent twice.

## Grids

One machine per grid (`GRID` in `rebuild/server/src/domain/grid-engine.ts`),
recorded in `grids.json`.

```
starting ──orders placed──► running ──stop, or price past a stop line──► stopping ──flat──► stopped ──► deleted
   │                          │  ▲                                                             │
   └──── problem ──► attention ◄─┘ (carry on)                                       start again ┘
```

Each step between two price lines (`GRID_CELL`): `ready ──► entering ──filled──► holding ──► exiting ──filled──► ready`,
one round trip each time it comes back to `ready`. A grid needs its pair to
itself: it will not start on a pair with a trade, orders, a hedge or a bot deal,
and it goes to `attention` if what the exchange holds stops matching its steps.
From `attention` two more moves exist: price past a stop line still stops and
closes the grid (`stopLine` to `stopping`), and "carry on" after a refused setup
starts it over (`retry` to `starting`). A grid is not `stopped` until every order
it cancelled has left the exchange's book.

## Exchange readiness

`rebuild/server/src/domain/readiness.ts`. How far each exchange has been checked.

| From | Allowed to | Evidence for the move |
|---|---|---|
| practice | public-checked | Prices and pair rules read from the real exchange |
| public-checked | key-checked, practice | `scripts/live-check.mjs` evidence file with a demo or real key; a failed check goes back |
| key-checked | offered, practice | The owner's go to drop the Preview label |
| offered | practice | A check that fails after release |

Every state but `offered` shows as Preview while `TRELLIS_PREVIEW_EXCHANGES` is on (the default) and is hidden when it is off. A move is a new step in `READINESS_HISTORY` with its date and evidence; `test/readiness.test.mjs` replays every history. Bybit's history starts at `offered` (owner's choice of first exchange); its key check is in the live sitting.

## A trade the Manual bot looks after

`MANUAL_TRADE` in `rebuild/server/src/domain/manual-bot.ts`, run by
`runtime/manual-runner.ts`. You open the trade on Bybit; the bot sets its take
profit and stop loss.

```
found ──take──► protecting ──placed──► protected ──average moved──► protecting
  │                 ├── refused three times, or past a level ──► attention ──► protecting
  │                 └── fresh trade already past a level ──► closing ──► closed
  └──leave──► left ──"Look after it"──► protecting
```

- **left**: open before the bot was switched on, opened while all bots were
  stopped, or left alone on request. Nothing on it is changed.
- A level you set yourself is always kept; only what is missing is added.
- **closed**: the position is gone from the exchange, seen twice.

## The live feed behind it

`PRIVATE_FEED` in `rebuild/server/src/execution/bybit-private-stream.ts`.

```
off ──► dialing ──► signing ──► listening
          ▲            └── dropped ──┴──► waiting ──retry──► dialing
```

While `listening`, a trade is acted on as soon as Bybit reports it, and the whole
account is still read every three seconds. In any other state it is read every second.

## One earlier take profit level

`SPLIT` in `rebuild/server/src/domain/manual-bot.ts`: a reduce-only limit order
that closes a share of a trade the Manual bot looks after. The last level is the
take profit on the position itself.

```
waiting ──send──► sending ──seen──► resting ──► filled
   ▲                 └── refused, lost ─┴── cancelled ──┐
   └─────────────────────────────────────────────────────┘
```

Each fill can move the stop loss (`stopGoal`): to just past the average entry, or
up one level at a time. It only ever tightens. If the price has already fallen back
past the new place, the stop that is on stays until the price returns. Levels of a
trade that is over are cancelled, so they never close part of the next one.
