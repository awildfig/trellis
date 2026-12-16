# Rebuild: control plane

The shipped control plane is an 8 MB Node bundle with 170 inventoried inbound routes. This
directory is the clean-room replacement: written from `spec/`, no import from
`vendor/`, no dependency, and measured against the running original with
`harness/http_diff.py`.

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
| Boot configuration and its refusals (`spec/server.md` 2) | done |
| Gate chain: target parse, Host, cross-site, cross-origin (`spec/server.md` 3) | done |
| Health short-circuit on `GET` and `HEAD` | done |
| Loopback-only session answer | done |
| Accounts list, connect info, venue registry | done |
| Support FAQ, strategy gallery, indicator catalogue, Earn refusal | done |
| Liquidation family, P&L summary, diagnostics socket | done |
| Grids, hedge attach, optimized-band family, pair info | done |
| Bot create and deal close refusals | done |
| The `not found` tail, and the deny branch that shadows `/api/ai` and `/api/credits` | done |
| `GET /api/state` (`spec/state.md`) | done: 128-key document, both refusals, live scope keys |
| `PATCH /api/config` (`spec/config.md`) | the pipeline, merge rules and the two credential refusals; the per-field validator ladders in `spec/bot-config.md` are still a work list |
| `GET /api/pnl/trades` (`spec/pnl.md`) | done for the empty-store case, nulls not zeros |
| The key store (`spec/accounts.md`, "Keys at rest") | done: `LIQHUNTER_ACCOUNTS`, scrypt + aes-256-gcm, and the two refusal sentences |
| `POST /api/terminal/order/plan` and `/api/terminal/order` (`spec/misc-routes.md`) | the ticket pair: the venue's number policy, a plan the send must confirm, the durable submit hold, and one read back. Binance and BloFin are proven end to end against the fake venue; see `spec/execution.md` 11 |
| The decision tick (`src/runtime/tick.ts`, `spec/entry-gate.md`) | one context, one pass: a print through Gate A, the `trigger` frame, the core's verdict, the configured size, one order, one deal row. Opt-in with `WH_TICK_MS`; the signal source is a seam, because this slice has no feed |
| The root document | a real shell in `rebuild/ui/index.html`; the full screens are the next phase |
| Static UI, login page, sessions, CSRF, exit-only mode | not yet: public mode refuses to boot with a sentence saying so |

Three deliberate quirks that look like mistakes and are not:

1. **Two 404s with the same body and different headers.** The dispatcher tail
   writes `not found` with no `content-type`; the deny branch that shadows
   `/api/ai/*` and `/api/credits*` writes the same sentence as `text/plain`.
2. **The version string is ours** (`0.1.0`), so the harness compares it as a
   shape, not as `0.92.8`.
3. **Public mode refuses to start.** Answering 401s without a session store
   would look complete and be wrong.

## The decision tick

`src/runtime/tick.ts` is the path nothing else in this tree closed: a liquidation
print becomes a `trigger` request, the core's verdict becomes an order through the
execution service, and an acknowledged fill becomes an open row in the context's
deal book (`data/ctx/<slug>/positions-<bot>.json`). Every branch cites the line of
`spec/` it implements. A branch the spec does not settle does nothing and says
`Open:` why, because an invented rule is how a rebuild trades money it was never
told to trade.

It is off unless asked for:

```powershell
$env:WH_TICK_MS = "1000"      # one tick per second, per context with a bot1 slot
node --experimental-strip-types src/server.ts
```

| Variable | Default | Meaning |
|---|---|---|
| `WH_TICK_MS` | unset (off) | milliseconds between ticks; unset means the server runs no bot at all |

Default off is deliberate. The HTTP differential compares a server that must stay
quiet, and a tick that places orders during the capture would make the answer
depend on the clock. The loop calls the same engine client and the same execution
service the routes use and answers no route, so the response shapes cannot move
either way.

What a tick does not have yet is a market feed. It reads a snapshot (watched pairs,
band records, the print ring, marks), and this slice ships no reader for that
snapshot, so the scheduler's default source is empty and a tick decides nothing.
`test/runtime-tick.test.mjs` supplies its own snapshot and proves the path end to
end against `harness/fake-venue`: a print, the real core's verdict, an order the
fake venue acknowledges, and the deal row with the right side, size and symbol.
It also covers the engine refusing, the venue refusing, and the same signal
arriving twice.

## How it is measured

```powershell
python harness/http_diff.py compare --base http://127.0.0.1:8792
```

Current run: **46 of 46** corpus requests match the reference, and the full
route sweep (`tools/route_sweep.py`) reports **110 of 110** replayed inbound
routes matched, 0 mismatched, 0 unimplemented, one write case skipped because it
moves state that later reads depend on. The same 46 match a second,
independently seeded copy of the reference (`corpus/http-baseline-8793.json`).
That second comparison is the one that counts: it proves the suite is measuring
the product, not one recording.

The state document is generated from a capture by `tools/gen_state_seed.py`
into `src/state/seed-state.json`, which is what the shipped handler does with
its own literal (`spec/state.md`, `:253729`). The tool turns the clock, the boot
instant, the refresh deadline and the per-install webhook secret into tokens, so
no frozen time lives in the repo.

`tools/volatile_audit.py` is the control for the harness: it diffs two captures
of the same reference and lists every field that moves between them. The
harness normalises exactly those names. Without that step a rebuild is asked to
reproduce a random string.

The root document is compared by shape, not by content, because the rebuild is
a rebrand with its own UI (`rebuild/ui/index.html`). It must be a real HTML
document with a title; it must not be the original's page.

Still open in the rebuild, named:
- the per-field config validators (`spec/bot-config.md`), so a bad value is
  refused rather than stored;
- the ticket preview's live mark: a market ticket reports `price: null` because
  there is no market-data feed in this slice, and a limit ticket is priced from
  its own price;
- the market feed behind a tick: the print ring, the band cache and the marks are
  a snapshot this slice cannot yet fill, so `WH_TICK_MS` runs a loop over empty
  facts until that reader exists;
- the percentile table (`spec/bot-liq-scalper.md` §1.4), so `liqSizeThreshold` is
  always null and a percentile-sized entry is refused by the core rather than
  floored by a table the rebuild does not have;
- the gates this tick names and leaves unasked (`spec/bot-liq-scalper.md` §3.4
  D4-D17, D31), the stacked per pair cap (D22), and the `both` composite size
  sentence (Gate A8);
- the full UI screens;
- sessions, CSRF and exit-only mode, which is why public mode refuses to boot.

