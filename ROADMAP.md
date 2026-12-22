# Roadmap: from today to Trellis v1.0.0, with the owner's part kept small

Updated 19 Dec 2026, base `3160511`; checkpoint per [docs/handovers/LATEST.md](docs/handovers/LATEST.md). Task states: `DONE`, `READY` (an agent can start now), `IN_PROGRESS`, `BLOCKED` (on what), `OWNER` (needs the project owner). Priorities: **P0** no release without it, **P1** required for the agreed v1, **P2** important, **P3** after v1.

## The plan in one picture

```
Stage 1  Agents, in the cloud, no owner needed (most of the remaining work)
           Hedge on all seven · trade history on the six · stop-limit stops · liq_* in rules
           · dead tests · readiness machine · brand pass + screenshots · live-check script
           · history-scrub rehearsal · release-draft script (done)
Stage 2  ONE sitting at the owner's computer (about 2 hours; the agent drives it by Remote Control)
           owner: approve the session, type demo keys into Trellis, answer 3 short questions
           agent: refresh the release draft (+ .dmg), run the live-check script on Bybit Demo,
                  then Binance/Bitget/BloFin demos; on the Windows PC build the .exe
Stage 3  Agents fix whatever the live checks found (cloud), re-check only those rows next sitting
Stage 4  Owner says "go": history scrub (run from the owner's computer), rebuild draft, publish,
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

## Stage 1: agent work (READY now)

| ID | Pri | Task | Where | Acceptance |
|---|---|---|---|---|
| G-04 | P1 | Hedge bot on the six: per-step reduce-only trigger (stop) orders in each adapter; hedge runner uses the adapter leg venue off Bybit; mark Hedge available per exchange | `rebuild/server/src/execution/{binance,bitget,bitunix,blofin,aster,weex}.ts`, `runtime/hedge-runner.ts`, `runtime/adapter-leg-venue.ts`, `test/conformance/` | DONE 20 Dec: hedge cycle and unwind pass on all six fakes; live check per exchange still in Stage 2 |
| G-05b | P1 | Closed-trade history on the six: each exchange's history read; closed deals book exchange-reported P&L | adapters + `trading/other-venues.ts` | DONE 20 Dec: history read and bot trades settled at the exchange's result on all six fakes; live check per exchange still in Stage 2 |
| G-12 | P2 | Stop-limit stops placed on the exchange, or remove the option from the builder | `runtime/deal-manager.ts` (refusal today) | DONE 21 Dec: option removed, every stop is a market order (D-34) |
| G-14 | P2 | `liq_*` indicators usable in strategy rules (fed by the liquidation feed) | `domain/strategy.ts`, `feed/` | DONE 21 Dec: `liq_*` rules save, show live readings and open rule bots from the feed (`test/strategy-liq.test.mjs`); they cannot be tested on past prices |
| G-15 | P2 | Port or delete the 4 tests that "need" the unpublished fake venue | `rebuild/server/test/` | `run.mjs` reports 0 "need" (deleting a test file needs the owner's go; porting does not) |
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
| O-8 | Two copies of Trellis on one data folder would both trade (no lock). Add a lock file? | Add it in Stage 3 |
| O-9 | Dead code in a default install (old tick loop, position-entry path, four engine operations; list in the 22 Dec handover addendum). Remove after v1? | Keep for v1, remove after |

Left for Stage 3 (small, known, not blocking the sitting): largest market order is not checked in the preview (the exchange refuses instead); `execution/position-order-read.ts` compares average price times size to the quote exactly; Hedge is not shrunk when the main trade is reduced by hand; refused hedge steps retry every round with no back-off; settings values are not range-checked by the server; `trellis.log` is never trimmed; `scripts/live-check.mjs` leaves its test trade open on Ctrl-C; `rebuild/server/package.json` still says 0.1.1 (set to 1.0.0 when the draft is rebuilt); README screenshots predate the two-press close buttons (re-capture in Stage 4).

## Stage 2: the live sitting (BLOCKED on Stage 1, O-4)

Agent prepares: fresh `main`, the sitting's checklist, Remote Control on the owner's Mac. During the sitting the agent runs, on the Mac, `brew install dpkg` (free, so the .deb files build there too), `bash scripts/release-draft.sh build 1.0.0` and `upload 1.0.0 dist/* packages/*` (the owner approved replacing draft files on 18 Dec); builds and uploads the `.exe` on the PC; then `seal 1.0.0`, which refuses while any draft file is older than the released commit; installs from the refreshed draft; runs `scripts/live-check.mjs` on Bybit Demo (rows L-01 to L-20 of [VERIFICATION](docs/verification/VERIFICATION.md)), then Binance, Bitget and BloFin demos (L-21 to L-26). Any unprotected position or double order: Stop all bots with close-everything, record, stop the sitting.

## Stage 3: fixes (agents)

Each live failure becomes a failing practice-copy test first, then the fix, then a re-check of only that row at the next sitting.

## Stage 4: release (owner's go at each step)

1. History scrub from the owner's computer using the rehearsed script; mirror backup first; ask GitHub Support to purge cached pull-request refs.
2. Rebuild and seal the draft from final `main` (script).
3. Owner says publish; publish as a normal release. Expect `release.yml` to queue or fail on the new tag (no runners); it is not needed.
4. Verify the one-line installer on the owner's computer.
5. Re-record landing-page clips; index the page on the owner's go.

## P3 (after v1)

Auto-updater, signed installers, phone access, coin-margined contracts, unlock passphrase.

Project machine: [docs/architecture/PROJECT-STATE-MACHINE.md](docs/architecture/PROJECT-STATE-MACHINE.md). Earlier gap detail: [docs/handovers/2026-12-18-0930/HANDOVER.md](docs/handovers/2026-12-18-0930/HANDOVER.md).
