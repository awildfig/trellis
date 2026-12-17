# Currents Desk: control plane

The HTTP server behind Currents Desk: the API, the gate chain, the state
document, the catalogues, the order adapters and the bot loop. It has no
dependencies outside Node itself.

## Run it

```powershell
cd rebuild/server
$env:PORT = "8792"
node --experimental-strip-types src/server.ts
```

Node 22.13 or newer with built-in SQLite. TypeScript is executed by Node's own type stripping, so there
is no build step and no toolchain to install.

### Submission journal

`pending-submits.json` holds unresolved submissions and their exact order evidence. Its
`pending-submits.json.writer.sqlite` sidecar provides a short-lived writer lock. A write takes
the lock before reading the journal and holds it through verified replacement. A busy writer
causes the current action to refuse before transport. The operating system releases the lock
when a process exits. A pending result in the JSON still requires its own recovery.

Keep the sidecar in place while any server is using the data directory. Run journal writers
on a local filesystem with working SQLite locks and atomic rename. Upgrade all writers sharing
a data directory together so they use the same lock. The JSON format and existing holds carry
forward.

## What is implemented, and what is not

| Area | State |
|---|---|
| Boot configuration and its refusals | done |
| Gate chain: target parse, Host, cross-site, cross-origin | done |
| Health short-circuit on `GET` and `HEAD` | done |
| Loopback-only session answer | done |
| Accounts list, connect info, venue registry | done |
| Support FAQ, indicator catalogue | done |
| Liquidation family, P&L summary, diagnostics socket | done |
| Grids, hedge attach, optimized-band family, pair info | done |
| Bot create and deal close refusals | done |
| The `not found` tail, and the deny branch that shadows `/api/ai` and `/api/credits` | done |
| `GET /api/state` | done: 128-key document, both refusals, live scope keys |
| `PATCH /api/config` | the pipeline, merge rules and the two credential refusals; the per-field validators are still a work list |
| `GET /api/pnl/trades` | done for the empty-store case, nulls not zeros |
| The key store | done: `CURRENTS_ACCOUNTS`, scrypt + aes-256-gcm, and the two refusal sentences |
| `POST /api/terminal/order/plan` and `/api/terminal/order` | the ticket pair: the venue's number policy, a plan the send must confirm, the durable submit hold, and one read back. Binance and BloFin are tested end to end against a fake exchange |
| The decision tick (`src/runtime/tick.ts`) | one context, one pass: a print through Gate A, the `trigger` frame, the core's verdict, the configured size, one order, one deal row. Opt-in with `CURRENTS_TICK_MS`; the signal source is a seam, because this slice has no feed |
| The root document | a real shell in `rebuild/ui/index.html`; the full screens are the next phase |
| Static assets, login page, sessions, server mode | done: `GET /assets/…`, `GET /login`, password sign-in and sessions in `http/auth.ts` |

Two deliberate quirks that look like mistakes and are not:

1. **Two 404s with the same body and different headers.** The dispatcher tail
   writes `not found` with no `content-type`; the deny branch that shadows
   `/api/ai/*` and `/api/credits*` writes the same sentence as `text/plain`.
2. **Public mode refuses to start.** Answering 401s without a session store
   would look complete and be wrong.

## The decision tick

`src/runtime/tick.ts` is the path nothing else in this tree closed: a liquidation
print becomes a `trigger` request, the core's verdict becomes an order through the
execution service, and an acknowledged fill becomes an open row in the context's
deal book (`data/ctx/<slug>/positions-<bot>.json`). A branch whose rule is not
settled yet does nothing and says `Open:` why, because an invented rule is how a
bot trades money it was never told to trade.

It is off unless asked for:

```powershell
$env:CURRENTS_TICK_MS = "1000"      # one tick per second, per context with a bot1 slot
node --experimental-strip-types src/server.ts
```

| Variable | Default | Meaning |
|---|---|---|
| `CURRENTS_TICK_MS` | unset (off) | milliseconds between ticks; unset means the server runs no bot at all |

Default off is deliberate: a server that places orders on its own should only do
so when asked. The loop calls the same engine client and the same execution
service the routes use and answers no route, so the response shapes cannot move
either way.

What a tick does not have yet is a market feed. It reads a snapshot (watched pairs,
band records, the print ring, marks), and this slice ships no reader for that
snapshot, so the scheduler's default source is empty and a tick decides nothing.
`test/runtime-tick.test.mjs` supplies its own snapshot and proves the path end to
end against a fake exchange: a print, the real core's verdict, an order the
fake venue acknowledges, and the deal row with the right side, size and symbol.
It also covers the engine refusing, the venue refusing, and the same signal
arriving twice.

## Still open

- the per-field config validators, so a bad value is
  refused rather than stored;
- the ticket preview's live mark: a market ticket reports `price: null` because
  there is no market-data feed in this slice, and a limit ticket is priced from
  its own price;
- the market feed behind a tick: the print ring, the band cache and the marks are
  a snapshot this slice cannot yet fill, so `CURRENTS_TICK_MS` runs a loop over empty
  facts until that reader exists;
- the percentile table, so `liqSizeThreshold` is always null and a
  percentile-sized entry is refused by the core rather than floored by a table
  the server does not have;
- several entry gates the tick names and leaves unasked, the stacked per-pair
  cap, and the `both` composite size;
- the full UI screens;
- sessions survive a restart only in memory, so a restart signs everyone out.

