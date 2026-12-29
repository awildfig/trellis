# Next

Updated 21 Dec 2026, base `a15bd2c`; checkpoint per [docs/handovers/LATEST.md](docs/handovers/LATEST.md). The full plan is [ROADMAP.md](ROADMAP.md). Work top to bottom; do not stop at a plan. Stage 1 items are independent: run them as parallel threads/PRs where your harness allows.

**22 Dec:** the pre-release audit is merged (PR 54; ROADMAP Stage 1b). The sitting now also runs [docs/verification/LIVE-SITTING-EXTRA.md](docs/verification/LIVE-SITTING-EXTRA.md).

**29 Dec:** the Manual bot is built (D-39, D-40): it sets take profit and stop loss on trades the owner opens on Bybit, on the private live feed. Its live check is in LIVE-SITTING-EXTRA. Open follow-ups: the six other exchanges, the settings file export, and new installers from this `main`.

**29 Dec, ready-made bots:** four two-way trend followers replace the averaging ones (D-43, [evidence](docs/verification/READY-MADE-BOTS.md)). Bots can now trade both ways on a strategy. Not yet traded on Demo.

**29 Dec, versions:** the current version is 1.2.0 and every build given to a person gets a new number (D-42, [VERSIONING.md](docs/operations/VERSIONING.md)). Where older notes say "v1.0.0", read "the first public release".

**Immediate objective:** Stage 1 is done (PRs 43-50), plus a hardening read-through (PR 52, 21 Dec: week-window trade history, stop on a bot's first order, crash-safe record books; see the addendum in the latest handover). Next is the owner's single live sitting (Stage 2), asked for on 21 Dec.

1. ~~**G-04 Hedge bot on the six other exchanges.**~~ Done 20 Dec: `stepStops` on every adapter, hedge cycle and unwind pass on all six fakes (`test/hedge-other-exchanges.test.mjs`). Original note: First action: read `rebuild/server/src/runtime/hedge-runner.ts`, `runtime/adapter-leg-venue.ts` and the comment at `rebuild/server/src/trading/desk.ts` (~line 748) that keeps Hedge on Bybit today, then add a per-step reduce-only trigger order to the `VenueAdapter` interface (`rebuild/server/src/execution/types.ts`, ~line 266) and the Binance adapter (`rebuild/server/src/execution/binance.ts`) with its conformance fake (`rebuild/server/test/conformance/fake-binance.mjs`), then the other five. First checkpoint: a new test runs attach → leg opens → leg protected → unwind on the Binance fake and `bash scripts/verify-local.sh` passes. Done when the same test passes on all six fakes.
2. ~~**G-21 live-check script**~~ done 20 Dec (`scripts/live-check.mjs`, green on the practice Bybit). Original note: `scripts/live-check.mjs`: drive the live matrix through the desk's own API against a URL; green against the practice Bybit ([recipe](docs/verification/VERIFICATION.md#practice-exchange-recipe)).
3. ~~**G-05b closed-trade history on the six.**~~ Done 20 Dec: `closedTrades(since)` on every adapter (Bitget/Bitunix/BloFin position history; Binance/Aster/WEEX trade list), Positions shows them and bot trades settle at the exchange's result (`test/closed-history-other.test.mjs`).
4. ~~**G-12**~~ done 21 Dec: stop-limit removed, stops are market (D-34); ~~**G-14**~~ done 21 Dec: `liq_*` rules read the liquidation feed (`domain/liq-rules.ts`); ~~**G-15**~~ done 22 Dec: the four "need" tests deleted on the owner's go; ~~**G-18**~~ done 21 Dec: `domain/readiness.ts`.
5. ~~**G-22**~~ done 21 Dec: `scripts/scrub-history.sh` rehearsed (see INFRASTRUCTURE); ~~**G-16**~~ done 21 Dec: screens checked against the brand, every screenshot re-captured from the practice copies.
6. ~~When Stage 1 is merged: post one message~~ sent 21 Dec. Original note: post one message to the owner asking for the Stage 2 sitting (what to have ready: Mac and PC on, demo keys for Bybit, Binance, Bitget, BloFin made trade-only, about 2 hours).

Owner-only items: see "What only the owner can do" in [ROADMAP.md](ROADMAP.md). Ask each once, with a recommendation, and keep working.
