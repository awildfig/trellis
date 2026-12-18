# Handover 2026-12-18 09:30 UTC

Checkpoint: `main` `c15b029` (continuity framework, PR 38, on top of `0451731`). Tag pushes are refused from cloud sessions, so the checkpoint is recorded by commit; the private recovery bundle carries a local tag `checkpoint-2026-12-18-handover`. Written by the session that built the continuity framework, at the owner's request.

## What this session did
- Installed the permanent continuity framework: AGENTS.md (+ CLAUDE.md adapter), `docs/continuity/` protocols, principles, routing and lessons, the `project-continuity` skill, root state files, this handover, and `scripts/verify-local.sh` as the local gate (GitHub billed usage is exhausted, permanently).
- Fixed a time bomb in the bands bot: `createBotBands` now passes its clock to the `BandWorker` (`runtime/bot-bands.ts`). Without it `liquidation-bands.test.mjs` failed from about 09:15 UTC on 18 Dec on unchanged code. Production behaviour is unchanged (both use the real time).
- Verified reality on `0451731`: `bash scripts/verify-local.sh` PASS (engine ok; server tests 52 passed, 0 failed, 4 "need"; "ok 17 screens"); `bash rebuild/release.sh` builds every archive locally.
- Found by reading code (18 Dec): `setBotTradingReady()` is never called, so `/api/features` says `botTrading: false` and legacy slot bots show "Stops are placed on the exchange: Not finished yet". The fix is to remove the legacy slot-bot path and its `TRELLIS_TICK_MS` loop, never to set the flag true. Plain new averaging bots defaulted to the SOL starter (no stop); PR 37 fixes that.

## In flight (owned by another session; do not touch while active)
- PR 36 (`claude/other-exchange-charts`): Terminal chart and order book from the account's own exchange.
- PR 37 (`claude/audit-fixes`): new-bot defaults 5% stop and 3x; legacy `liq-scalper` slot redirects to Create; `rebuild/README.md` catch-up.
Ownership test: activity on the PR or its thread within 2 hours means it is still owned.

## State of the product
Works on practice copies: Bybit manual trading, averaging (incl. starters), strategy, TradingView signal, liquidation scalper, liquidation bands, grids, Hedge, Stop all bots, reconcile, server mode, installers. Six other exchanges offered as Preview (connect, bots, grids, trading by hand; public reads live-checked on five). Missing: Hedge and closed-trade history on the six, broker IDs other than Bybit, every real-key check, fresh release, history scrub.

## Next
See [NEXT.md](../../../NEXT.md) and [ROADMAP.md](../../../ROADMAP.md). First: PRs 36/37, then remove the legacy slot-bot path.

## Owner decisions outstanding
Hedge on all seven or Bybit-only for v1 (recommend all seven); broker IDs for Bitget, BloFin, Binance; real-money checks for Bitunix, Aster, WEEX or keep Preview; About text and vulnerability reporting; go-aheads for history scrub, publish, indexing.

## Risks
Public repo: never commit private notes, device names, personal paths or keys. Six exchanges are offered before any real-key check (labelled Preview). History rewrite is destructive: back up with `git clone --mirror` and confirm with the owner at the moment.
