# Next

Updated 18 Dec 2026, `main` `c15b029`. Work top to bottom. Do not stop at a plan.

1. ~~In-flight PRs 36 and 37~~ merged 18 Dec (chart and order book per exchange; new-bot defaults, README, bands clock).
2. ~~**Remove the legacy slot-bot path**~~ done 18 Dec (PR 40): server no longer starts the loop, flag gone, old slot can only be switched off and deleted. Original note: the legacy slot route family in `rebuild/server/src/http/routes/bot-builder.ts` and `rebuild/server/src/http/routes/config.ts`, the `botTradingReady` flag, the `TRELLIS_TICK_MS` loop (`rebuild/server/src/runtime/tick.ts`) and the UI that reaches them. Trace callers first so the averaging-engine liquidation scalper keeps working. Rewrite `bot-builder.test.mjs`; run `surface.test.mjs --update` and review the diff. Never just set the flag true.
3. **Hedge bot on the six** (G-04): one decision card to the owner (all seven vs Bybit-only for v1; recommend all seven), then build per-step reduce-only trigger orders in each adapter while waiting.
4. **Closed-trade history on the six** (G-05b).
5. Stop-limit stops or remove the option (G-12); `liq_*` in strategy rules (G-14); dead "need" tests (G-15).
6. Refresh the release draft locally ([INFRASTRUCTURE](docs/operations/INFRASTRUCTURE.md#releases-without-github-runners)) and prepare the live check on the owner's computer.

Owner-only items (ask once each, keep working meanwhile): broker IDs; Hedge scope; real-money checks for Bitunix, Aster, WEEX; About text and vulnerability reporting; history scrub, publish and indexing go-aheads.
