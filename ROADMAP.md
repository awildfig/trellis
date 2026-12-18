# Roadmap: path to Trellis v1.0.0

Updated 18 Dec 2026 against `main` `c15b029`. Task states: `DONE`, `IN_PROGRESS` (owner named), `READY` (anyone may start), `BLOCKED` (what on), `OWNER` (needs the project owner). Priorities: **P0** no release without it, **P1** required for the agreed v1, **P2** important, **P3** after v1.

Critical path: finish cloud-buildable work -> refresh the release draft -> live checks on the owner's computer (Bybit Demo first) -> fix -> acceptance -> history scrub -> publish -> landing page indexed.

## P0

| ID | Task | State | Acceptance |
|---|---|---|---|
| G-01 | Live checks with real demo keys (Bybit Demo first, then the other six) | BLOCKED on P1 build work and the owner's computer | Every row of [VERIFICATION](docs/verification/VERIFICATION.md) section B passes with screenshots |
| G-02 | Release v1.0.0: rebuild the draft from final `main`, publish on the owner's go | BLOCKED on G-01 | `releases/latest` is 1.0.0 (normal release); one-line installer works on a clean machine |

## P1

| ID | Task | State | Acceptance |
|---|---|---|---|
| G-03 | Liquidation bands bot | DONE (PR 35) | `features.bands` true by default; tests green |
| G-08 | `rebuild/README.md` truth | IN_PROGRESS (PR 37) | Every claim matches code |
| G-20 | New-bot defaults 5% stop, 3x, 20 USDT, created off | IN_PROGRESS (PR 37) | A test creates a default bot and asserts the values |
| G-05a | Terminal chart and order book from the account's own exchange | IN_PROGRESS (PR 36) | Terminal shows the selected exchange's prices |
| G-13 / G-19 | Remove the legacy slot-bot route family, the `botTradingReady` flag and the `TRELLIS_TICK_MS` loop **together**. Never just set the flag true (it would claim stops are on the exchange for a path that places none) | READY after PR 37 | No code path opens a position without a stop; `/api/features` truthful; golden surface updated and reviewed |
| G-04 | Hedge bot on the six other exchanges (needs per-step reduce-only trigger orders in each adapter) | OWNER decision first (all seven, or Bybit-only for v1; recommend all seven), then READY | A whole hedge cycle passes on all six conformance fakes |
| G-05b | Closed-trade history on the six | READY | Closed deals book exchange-reported P&L on the fakes |
| G-06 | Broker IDs for Bitget, BloFin, Binance (Binance needs a shorter client id first) | OWNER supplies IDs | IDs on every order where supported; disclosed in README |
| G-09 | GitHub About text; private vulnerability reporting on | OWNER (repo settings) | Settings show both |
| G-10 | Real-money check, or keep "Preview", for Bitunix, Aster, WEEX (no demo) | OWNER decision | Decision recorded in DECISIONS |
| G-11 | Live-only behaviours: liquidation streams, starter replay on real candles, TradingView webhook, Discord alert, server install with HTTPS | BLOCKED on G-01 | Included in the live matrix |
| G-07 | Scrub old names from git history | OWNER go at the moment; do last | History check empty; tests green |

## P2

| ID | Task | State |
|---|---|---|
| G-12 | Stop-limit stops placed on the exchange, or remove the option | READY |
| G-14 | `liq_*` indicators usable in strategy rules | READY |
| G-15 | Port or delete the 4 tests that "need" the unpublished fake venue | READY |
| G-16 | Brand pass on screens added after 17 Dec; owner sign-off with screenshots | READY, sign-off OWNER |
| G-17 | Re-record landing-page clips from final `main`; index on the owner's go | BLOCKED on G-02 |
| G-18 | Optional EXCHANGE_READINESS state machine (practice -> public verified -> key verified -> offered) | READY |

## P3 (after v1)

Auto-updater, signed installers, phone access, coin-margined contracts, unlock passphrase.

Detail for each gap: [docs/handovers/LATEST.md](docs/handovers/LATEST.md). Project machine: [docs/architecture/PROJECT-STATE-MACHINE.md](docs/architecture/PROJECT-STATE-MACHINE.md).
