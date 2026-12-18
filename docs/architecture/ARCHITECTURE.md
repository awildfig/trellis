# Architecture

Read with [docs/LIFECYCLES.md](../LIFECYCLES.md). Re-checked against main `0451731` on 18 Dec 2026.

## Process view

```
 Browser (local)  or  Browser via HTTPS (server mode, password)
        |                                   |
        v                                   v
 +----------------------------------------------------------+
 | Trellis server  (Node 22, TypeScript, no dependencies)    |
 |  http/pipeline.ts  gates: host, origin, cross-site, auth  |
 |  http/dispatch.ts  ordered route table -> routes/*.ts     |
 |                                                           |
 |  trading/desk.ts  TradingDesk: accounts, Terminal, views  |
 |  runtime/  deal-manager, bot-runner, grid-runner,         |
 |            hedge-runner, bot-safety (stop all, reconcile),|
 |            start-gate (now | rules | alert | liquidation),|
 |            notifier (Discord), activity, backfill         |
 |  feed/     liquidation streams, pair list, market data    |
 |  state/    JSON stores in data/                           |
 |  execution/ exchange adapters (signed REST)               |
 +----------------------------+------------------------------+
            | stdio frames (4-byte length prefix)             | HTTPS (+ X-Referer: Jf000991 on Bybit)
            v                                                 v
 +----------------------+                 Bybit | Binance | Bitget | Bitunix
 | trellis-engine (Go)  |                 BloFin | Aster | WEEX
 | bands, trigger,      |
 | lifecycle, hedge ops |
 +----------------------+
```

The UI is one HTML file served at `/`. It builds its navigation from `GET /api/features`, so a screen that cannot work is not offered.

## Trade flow (averaging-style bots)

```
bot settings (bot builder, defaults 5% stop, 3x, 20 USDT, created off)
   -> BOT machine: off --start--> running
   -> start gate decides when a flat deal may open:
        now | rules (strategy) | alert (TradingView webhook) | liquidation | bands (PR 35)
   -> deal manager: DEAL flat -> entering -> unprotected -> open -> (averaged) -> trailing -> closing -> closed -> cooldown
        each step only on the exchange's answer; stop and target placed on the exchange
        Bybit: stop/target set on the position (setTradingStop)
        six others: stop/target orders remembered in data/protection.json (ProtectionBook)
   -> deal-events -> activity log, Discord alert, Dashboard/Deals/My bots
   -> bot-safety every 30 s: compare deal book with exchange; positions no bot owns are listed
```

## Order flow (manual Terminal)

```
preview -> write order to data/manual-orders.json (ORDER: sending)
        -> send with client id -> placed | filled | refused | unknown
        -> unknown is looked up by client id (and send time, for WEEX) rather than sent twice
        -> stop/target attached -> Positions -> close / halve / move stop
```

## Account connection

```
paste key in Accounts -> CONNECTION: checking -> connected | refused
   refused if the key can withdraw, or if position/margin mode cannot be set
connected -> key-problem (key revoked) -> connected | disconnected
disconnect refused while a bot, grid or hedge runs on the account
keys sealed with data/install.secret (TRELLIS_SECRET); never leave the machine except to the exchange
```

## Deployment shapes

1. **Local**: installer puts files in a user folder, starts a background service, listens on 127.0.0.1:8790 only, no sign-in.
2. **Server**: `install.sh --server` or Docker (`docker-compose.yml` with Caddy). `TRELLIS_PUBLIC_ORIGIN` turns on sign-in; password stored as scrypt in `data/login.hash` (`trellis password`).
3. **From a checkout**: `cd rebuild/server && PORT=8790 node --experimental-strip-types src/server.ts` (build the engine first).

## Release pipeline

`release.yml` (on `v*` tag, or run by hand with version 1.0.0 and "draft" ticked) builds archives `trellis-<os>-<arch>` via `rebuild/release.sh`; `package.yml` builds `Trellis-macos-*.dmg`, `Trellis-Setup-windows-x64.exe`, `trellis_*.deb`; `SHA256SUMS.txt` is checked by the installers. Installers download from `releases/latest`, which **skips pre-releases**, so v1.0.0 must be a normal release.

## Key environment switches

`PORT`, `HOST`, `TRELLIS_DATA`, `TRELLIS_PUBLIC_ORIGIN`, `TRELLIS_ALLOW_INSECURE_HTTP`, `TRELLIS_LOGIN_PASSWORD[_HASH]`, `TRELLIS_TLS_CERT/KEY`, `TRELLIS_SECRET` (normally from `data/install.secret`), `TRELLIS_OFFLINE=1` (no live feeds; tests), `TRELLIS_LIQ_FEED=0`, `TRELLIS_UNIVERSE=0`, `TRELLIS_BANDS` (on main: off unless `=1`; PR 35 makes it on by default with `=0` to switch off), `TRELLIS_BOTS=0`, `TRELLIS_PREVIEW_EXCHANGES=0` (hide the six), `TRELLIS_<EXCHANGE>_REST` / `TRELLIS_BYBIT_WS` (point at practice copies). The legacy `TRELLIS_TICK_MS` loop is retired and no longer read.

## State machines

The owner's rule: "we think and build in state engines". Every new behaviour must be a named machine with allowed moves; anything not listed is refused with a plain sentence. Below: (A) the product machines as they are in code at `2414e82` (re-checked on `0451731`) (read 18 Dec), and (B) the project's own completion machine with its current state.

### A. Product machines (from code)

Two helper styles exist: event-driven `step(machine, from, event)` in `rebuild/server/src/domain/lifecycle.ts`, and target-list `move(machine, record, to)` in `rebuild/server/src/trading/lifecycle.ts`.

### BOT (`domain/lifecycle.ts`)
| From | Event -> To |
|---|---|
| none | create -> off |
| off | start -> running; delete -> deleted; problem -> attention |
| running | pause -> paused; stop -> stopping; problem -> attention |
| paused | resume -> running; stop -> stopping; problem -> attention; delete -> deleted |
| stopping | stopped -> off; problem -> attention |
| attention | resolved -> paused; stop -> stopping |
| deleted | (final) |

### DEAL (`domain/lifecycle.ts`)
| From | Event -> To |
|---|---|
| flat | enter -> entering |
| entering | filled -> unprotected; rejected -> flat |
| unprotected | protected -> open; protectFailed -> closing; close -> closing; closedOnExchange -> closed |
| open | averaged -> unprotected; targetReached -> trailing; close -> closing; closedOnExchange -> closed |
| trailing | averaged -> trailing; close -> closing; closedOnExchange -> closed |
| closing | done -> closed; closedOnExchange -> closed |
| closed | rest -> cooldown |
| cooldown | rest -> flat |

Third failed protect attempt moves unprotected -> closing in the same save (`runtime/deal-events.ts`).

### ORDER (`trading/lifecycle.ts`)
sending -> placed | filled | done | refused | unknown; placed -> filled | cancelled; unknown -> placed | filled | cancelled; filled, done, refused, cancelled are final.

### CONNECTION (`trading/lifecycle.ts`)
checking -> connected | refused; connected -> key-problem | disconnected; key-problem -> connected | disconnected; refused, disconnected final.

### GRID and GRID_CELL (`domain/grid-engine.ts`)
GRID: starting -(placed)-> running; starting/running -(problem)-> attention; attention -(resolved)-> running; any live state -(stop / stopLine)-> stopping -(flat)-> stopped -(restart)-> starting | -(delete)-> deleted.
CELL: ready -> entering (entryPlaced) | holding (entryFilled); entering -> holding | ready (entryGone); holding -> exiting; exiting -> ready (exitFilled) | holding (exitGone); any -> stopped.

### HEDGE and HEDGE_LEG (`domain/hedge-engine.ts`)
HEDGE: off -(attach)-> waiting -(mainOpened)-> watching -(legOpened)-> hedging -(legsClosed)-> watching; hedging -(mainClosed / unwind / detach)-> unwinding -> watching | waiting | off; waiting/watching -(detach)-> off.
LEG: opening -> open | failed; open -(inProfit)-> protected | -(close)-> closing; protected -(trail)-> protected, -(close)-> closing, -(stopFilled)-> closed; closing -> closed.

### ALERT (`domain/signal.ts`)
received -> taken | ignored | expired (2-minute freshness). All three final.

### Bands (`runtime/bot-bands.ts`, PR 35)
Band cache per band bot: off, warming, ready, stale.

### Gaps against the rule
- No explicit machine for the *release* itself or for an *exchange's readiness* (practice-verified -> public-read verified -> real-key verified -> offered). Today that is a boolean `comingLater` plus `TRELLIS_PREVIEW_EXCHANGES`. Consider an EXCHANGE_READINESS machine in `domain/venues.ts` when the live checks happen (P2 recommendation, agent-proposed).
