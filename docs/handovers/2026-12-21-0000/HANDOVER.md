# Handover 21 Dec 2026

Checkpoint: the `main` commit that added this folder, built on `a15bd2c`. No tag (cloud sessions cannot push tags).

## What happened
Stage 1 of [ROADMAP.md](../../../ROADMAP.md) was finished in PRs 43-50: Hedge bot on the six other exchanges, the live-check script, closed-trade history on the six, stop-limit removed (D-34), `liq_*` strategy rules, the exchange readiness machine, the history-scrub script and rehearsal, and a brand pass with fresh screenshots.

## Open
- G-15: the four "need" test files. The owner was asked whether to delete them (recommended yes). Deleting needs the owner's go.
- Stage 2: the owner's live sitting (Mac and PC, demo keys for Bybit, Binance, Bitget and BloFin, about 2 hours). Asked 21 Dec.
- The release draft v1.0.0 still holds files from before PR 40; refresh it in Stage 2 with `scripts/release-draft.sh`.

## Facts a successor needs
- Endpoint shapes added for the six (partial stops, closed-trade history) come from public docs and are unchecked live; the live sitting checks them.
- The scrub rules file is private and lives outside the repository; the script prints usage without it.
- `domain/readiness.ts` is where an exchange moves to key-checked after a green live run, with its evidence path.

## Next
[NEXT.md](../../../NEXT.md), first open item.

## Addendum, 21 Dec 22:30 UTC: hardening read-through (PR 52, `33a0177`)

A read-through of the money-handling code against the exchanges' public documents, before the live sitting. Merged in PR 52; local verification PASS (58 server tests, 0 failed, 4 need; 17 screens).

- Closed trades on Bybit, Binance and Aster are read in seven-day windows (a start time alone means "the week after it" on those exchanges). Practice copies apply the same rule.
- A bot's first order carries its stop on Bybit (D-35).
- Record books are flushed before replacing the old file, retried on Windows, and an unreadable book is kept aside (`state/files.ts`: `writeFileAtomic`, `readRecordBook`). New stores should use these.
- `stepDecimals` (`runtime/leg-venue.ts`) replaces the log10 rounding, which cut a 0.25 step to one decimal.
- Read and found sound, no change: Bybit signing and clock, order placement and lost-answer handling, manual trading, sign-in and sessions, the request gates, the TradingView alert door, the liquidation stream topics.
- Not read line by line in this pass: `runtime/hedge-runner.ts`, `execution/service.ts`, `runtime/tick.ts`, and the Bitget, Bitunix, BloFin and WEEX adapters beyond their history reads. Bitunix and WEEX history window limits are not known from documents; check them in the live sitting (a trade open more than a week).
- Live sitting, extra rows worth watching: the stop is on the position straight after a bot's first fill (L-04/06); a closed bot trade shows the exchange's result.

## Addendum, 22 Dec: ten-area audit (PR 54)

Ten agents, one area each, own worktrees, merged without file clashes; local verification PASS on the combined tree (68 server tests, 0 failed, 4 need; 17 screens). New tests: `rebuild/server/test/audit-*.test.mjs`. New small modules: `runtime/one-at-a-time.ts`, `runtime/in-flight.ts`, `execution/rate-hold.ts`.

- Lead review covered the combined `runtime/deal-manager.ts` and `bot-runner.ts` diff line by line; the rest rests on each agent's tests and report.
- The four "need" test files cover `execution/service.ts` and the adapters and could not run; the adapters changed, so run them wherever the unpublished fixtures exist.
- Dead in a default install (evidence: no caller from `server.ts` or the routes): `runtime/tick.ts` `runTick` and below; `scheduler.ts` `startTickScheduler`, `ringSnapshotSource`, `fileSnapshotSource`, `contextsToTick`; `liq-overlay.ts` `LiqOverlay`; `service.ts` position-entry functions and that half of `holds.ts`; `state/deals.ts` `bookPositionFill`, `verifyBookedPositionFill`, `pendingCleanupSymbols`, `findOpenDeal`; `state/offers.ts` (no caller records an offer); Go `trigger.go`, `liqentry.go`, `hedge.go`, `lifecycle.go`. `ExecutionService` plan/submit is live only through `/api/terminal/order*`, which no screen calls.
- Next: Stage 2 sitting with LIVE-SITTING-EXTRA.md; owner decisions O-6 to O-9 in ROADMAP.

