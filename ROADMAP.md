# Roadmap to the first public release

Current checkpoint and evidence are in [docs/handovers/LATEST.md](docs/handovers/LATEST.md). Task states are `DONE`, `READY`, `IN_PROGRESS`, `BLOCKED` and `OWNER`. Priorities run from **P0** (release blocker) to **P3** (after the first release).

## The plan in one picture

```
Stage 1  Agents, in the cloud, no owner needed (most of the remaining work)
           Hedge on all seven · trade history on the six · stop-limit stops · liq_* in rules
           · dead tests · readiness machine · brand pass + screenshots · live-check script
           · history-scrub rehearsal · release-draft script (done)
Stage 2  ONE sitting at the owner's computer (about 2 hours; the agent drives it by Remote Control)
           owner: approve the session, type demo keys into Trellis, answer 3 short questions
           agent: build the version-matched .dmg and .exe, run the isolated live check
                  on Bybit Demo, then Binance/Bitget/BloFin demos
Stage 3  Agents fix whatever the live checks found (cloud), re-check only those rows next sitting
Stage 4  Owner says "go": GitHub cache follow-up, rebuild draft, publish,
           landing page re-recorded and indexed
```

Critical path: Stage 1 build work → Stage 2 live sitting → Stage 3 fixes → Stage 4 go. Stage 1 items are independent of each other and can run in parallel threads.

## What only the owner can do (the whole list)

| # | Ask | When | Time | Default if no answer |
|---|---|---|---|---|
| O-1 | Broker IDs for Bitget, BloFin and Binance (or "none yet") | Any time before publish | 5 min | Ship with Bybit's only; slots stay empty and the README says so |
| O-2 | Bitunix, Aster and WEEX have no demo: a tiny real-money check, or ship them labelled Preview | Before Stage 2 | 1 min | Ship as Preview |
| O-3 | GitHub repository settings: paste the About text; turn on private vulnerability reporting | Any time | 2 min | Old "clean-room" text stays on the repo page |
| O-4 | Stage 2 sitting: approve Remote Control on the Mac (and the PC for the .exe), type demo keys into Trellis's Accounts screen, watch | After Stage 1 | ~2 h | Nothing can be live-checked or released |
| O-5 | "Go" for the history scrub, publishing, and indexing the landing page | Stage 4 | 3 replies | Nothing is published |

Suggested About text: "Trellis by Currents: free, open-source trading bots for crypto futures, starting with Bybit. MIT."

Everything else is agent work. Hedge on all seven exchanges is built (D-31, 20 Dec) because the owner's goal is "all features, all exchanges"; the owner can still say Bybit-only.

## Stage 1: agent work (DONE)

| ID | Pri | Task | Where | Acceptance |
|---|---|---|---|---|
| G-04 | P1 | Hedge bot on the six: per-step reduce-only trigger (stop) orders in each adapter; hedge runner uses the adapter leg venue off Bybit; mark Hedge available per exchange | `rebuild/server/src/execution/{binance,bitget,bitunix,blofin,aster,weex}.ts`, `runtime/hedge-runner.ts`, `runtime/adapter-leg-venue.ts`, `test/conformance/` | DONE 20 Dec: hedge cycle and unwind pass on all six fakes; live check per exchange still in Stage 2 |
| G-05b | P1 | Closed-trade history on the six: each exchange's history read; closed deals book exchange-reported P&L | adapters + `trading/other-venues.ts` | DONE 20 Dec: history read and bot trades settled at the exchange's result on all six fakes; live check per exchange still in Stage 2 |
| G-12 | P2 | Stop-limit stops placed on the exchange, or remove the option from the builder | `runtime/deal-manager.ts` (refusal today) | DONE 21 Dec: option removed, every stop is a market order (D-34) |
| G-14 | P2 | `liq_*` indicators usable in strategy rules (fed by the liquidation feed) | `domain/strategy.ts`, `feed/` | DONE 21 Dec: `liq_*` rules save, show live readings and open rule bots from the feed (`test/strategy-liq.test.mjs`); they cannot be tested on past prices |
| G-15 | P2 | Port or delete the 4 tests that "need" the unpublished fake venue | `rebuild/server/test/` | DONE 22 Dec: deleted on the owner's go; `run.mjs` reports 0 "need" |
| G-18 | P2 | EXCHANGE_READINESS state machine (practice → public verified → key verified → offered) replacing the boolean | `domain/venues.ts` | DONE 21 Dec: `domain/readiness.ts` replaces `comingLater`; Accounts shows each exchange's state (`test/readiness.test.mjs`) |
| G-16 | P2 | Brand pass on screens added since 17 Dec; re-capture README screenshots | `rebuild/ui/index.html`, `docs/screenshots/` | DONE 21 Dec: Accounts list tightened; all practice-copy screenshots re-captured; crawl green |
| G-21 | P1 | Live-check script: drives the VERIFICATION live matrix against a running desk with demo keys (connect, order with stop/target, each bot kind at minimum size, Stop all, restart safety) and writes evidence (order ids, screenshots) to `docs/screenshots/live/` | `scripts/live-check.mjs` (new) | DONE 20 Dec: green against the practice Bybit (L-02, L-04/06, L-05, L-08, L-13, L-14 attach, L-15); evidence JSON, no screenshots |
| G-22 | P1 | History-scrub rehearsal on a mirror clone (cloud): script, dry run, before/after checks; the real run is Stage 4 from the owner's computer | `scripts/scrub-history.sh` (new, pattern kept out of the public repo) | DONE 21 Dec: 777 lines before, 0 after, tests green on the rewritten copy; rules file kept private |
| G-23 | P1 | Release-draft script so a refresh is one command on the owner's computer | `scripts/release-draft.sh` | DONE 19 Dec (build tested on Linux; upload/seal need a signed-in GitHub CLI) |
| G-03 | P1 | Liquidation bands bot | | DONE (PR 35) |
| G-08, G-20 | P1 | README truth; new-bot defaults 5% stop, 3x | | DONE (PR 37) |
| G-05a | P1 | Terminal chart and order book per exchange | | DONE (PR 36) |
| G-13, G-19 | P1 | Legacy scalper loop and `botTradingReady` retired | | DONE (PR 40) |

## Stage 1b: pre-release audit (DONE 22 Dec, PRs 52 and 54)

One lead read the Bybit path (PR 52); ten agents then each read one area line by line against the exchanges' public documents and fixed what they found, each fix with a test that fails on the old code (PR 54): Hedge and Grids, Bitget, Bitunix, BloFin, WEEX, Binance and Aster, the shared six-exchange path and the bot deal manager, the core (engine, state files, shutdown), every screen as a first-time user, and installers, sign-in and documents. By the documents, Bitget and WEEX could not have connected before this pass. All proof is on practice copies. What only a real exchange can settle is listed in [docs/verification/LIVE-SITTING-EXTRA.md](docs/verification/LIVE-SITTING-EXTRA.md) and is part of Stage 2.

Owner decisions the audit raised. All four settled 22 Dec: the owner did not object to the defaults, so each default stands.

| # | Question | Decided (22 Dec) |
|---|---|---|
| O-6 | WEEX's documents name a simulation host. Try it in the sitting with ordinary keys? | Yes, try; WEEX stays Preview unless it passes |
| O-7 | Disconnecting an account deletes its bots (the prompt now says so). Keep the bots, or add "replace key"? | Leave as is for v1 |
| O-8 | Prevent two Trellis processes sharing one data folder | Implemented with a crash-safe folder lock |
| O-9 | Dead code in a default install (old tick loop, position-entry path, four engine operations; list in the 22 Dec handover addendum). Remove after v1? | Keep for v1, remove after |

### Code audit follow-up

| Work | Implementation and acceptance |
|---|---|
| Instance lock and logs | Reject a second server using the same folder, even on another port. Reopen after a crash. Keep two bounded Unix log files. |
| Retired scalper deals | Use Positions and P&L for exchange actions. Verify the pair is clear before archiving its saved deal with no booked P&L. |
| Hedge | Resize proportionally after a partial main close, reconcile fills across restart and retain protection during resizing. Back off on definitive refusals. Confirm the stop replacement and order evidence on Demo. |
| Settings and order checks | Validate edited pair filters before saving or importing. Apply separate order caps where the exchange supplies them. Allow rounding only at the reported precision. |
| Manual bot portability | Ship selected-account settings export and disabled import for Bybit. |
| Manual on other exchanges | First prove each venue exposes the side, position identity, user exits and reduce-only order evidence needed to preserve user protection through partial fills and restart. Build and verify per-venue adapters, starting with a Demo venue. Keep the Bybit path and its live feed. |

Native installers, exchange checks and fresh live screenshots remain Stage 2 and Stage 4 work.

## Trading feature completion

| Order | Work | Acceptance |
|---|---|---|
| 1 | Manual bot on BloFin Demo | Adopt only a proven position identity in supported hedge mode. Preserve user orders, recover a lost acknowledgement and leave unsupported protection settings disabled. Verify on a practice exchange, then on Demo. |
| 1 | Split take profit for automated bots | Share allocation rules with Manual. Verify partial fills, rounding, restarts and reduce-only orders through the shared deal engine and replay. Keep the stop in place throughout. |
| 2 | Advanced averaging and exit rules | Add configurable price and time steps, ATR spacing and targets, and exchange-reported funding offsets. Verify preview, replay and live ownership agree. Extend adopted Manual positions with explicitly opted-in averaging and trailing exits. |
| 2 | Hedge management | Opt-in automatic attachment, with a pair allowlist. Confirm ownership and hand off the main target only with supported order evidence. Restore it on release. Verify resets and competing owners. |
| 2 | Grids | Bound trailing growth and shifts by range and exposure. Preserve filled cells and tracked orders. Verify portfolio profit and loss exits, live and replay. |
| 2 | TradingView controls | Reconcile each command once. Add safe reversal, sizing, additions, protection changes, bot pause/resume and bulk close limited to the bot's own trades. Verify retries and restarts. |
| 2 | Liquidation and scanner tools | Learn size percentiles within the selected feed, pair and side. Add documented candle-based scanner rules, test signal timing and leave incomplete samples idle. |
| 3 | Screen and release verification | Check each screen and refresh the README captures. Run the local gate, then version and verify native installers and the isolated Demo matrix. |

## Stage 2: native installers and live Demo (OWNER, O-4)

Use [the version-matched build procedure](docs/operations/INFRASTRUCTURE.md#releases-without-github-runners) and the source commit in [Next](NEXT.md) to build and test Mac and Windows installers. Run `scripts/live-check.mjs` on a dedicated, empty desk with one Bybit Demo account, then repeat for Binance, Bitget and BloFin Demo. Complete the manual rows in the [live matrix](docs/verification/VERIFICATION.md#b-live-matrix-the-owners-computer-bybit-demo-first-then-each-other-exchange) and [extra checks](docs/verification/LIVE-SITTING-EXTRA.md), including Manual split take profit and the ready-made short. Record untriggered rows as pending. If a position lacks its stop or an order duplicates, halt the session and verify the test account is flat. Seal the assets for the exact tested version with the owner's approval.

## Stage 3: fixes (agents)

Each live failure becomes a failing practice-copy test first, then the fix, then a re-check of only that row at the next sitting.

## Stage 4: release (owner's go at each step)

1. Preserve the clean public repository and both verified prereleases. The original repository and its historical pull requests are private.
2. Rebuild and seal the draft from final `main` (script).
3. Owner says publish; publish as a normal release. Expect `release.yml` to queue or fail on the new tag (no runners); it is not needed.
4. Verify the one-line installer on the owner's computer.
5. Re-record landing-page clips; index the page on the owner's go.

## P3 (after v1)

Auto-updater, signed installers, phone access, coin-margined contracts, unlock passphrase.

Project machine: [docs/architecture/PROJECT-STATE-MACHINE.md](docs/architecture/PROJECT-STATE-MACHINE.md). Earlier gap detail: [docs/handovers/2026-12-18-0930/HANDOVER.md](docs/handovers/2026-12-18-0930/HANDOVER.md).
