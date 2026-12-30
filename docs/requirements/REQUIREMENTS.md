# Requirements traceability

Sources: the owner's messages in the Claude project "Trellis" (project chat and threads, 17-18 Dec 2026), project instructions, the project's private notes. Quotes keep the owner's spelling. Status words: VERIFIED_COMPLETE, IMPLEMENTED_UNVERIFIED, PARTIALLY_COMPLETE, IN_PROGRESS, PLANNED, OUT_OF_SCOPE. Snapshot of 18 Dec 2026; update rows as work lands. "Practice" = verified against practice copies of exchanges only.

| ID | Requirement | Source | Status | Evidence | Remaining work |
|---|---|---|---|---|---|
| R01 | Align Trellis with the Currents Design System and Trading-desk branding: "wording and language and colouring and everything", animations too | The owner 17 Dec 11:29, 11:31 | IMPLEMENTED_UNVERIFIED (the owner never signed off explicitly) | PRs 1, 2, 8, 15 | Re-check after final UI changes; ask the owner for sign-off with screenshots at acceptance |
| R02 | No licence; remove it "at all levels", "visually and technically" | The owner 17 Dec 11:34 | VERIFIED_COMPLETE | No licence gate in tree (grep 18 Dec); README "No licence of any kind" | none |
| R03 | Give it away as open source; "no license, no fee, nothing. 100% open and free"; MIT including the Currents name and logo | The owner 17 Dec 11:35, 13:35 | VERIFIED_COMPLETE | `LICENSE`, `rebuild/LICENSE`, commit 0dfefe0 | none |
| R04 | Screenshots showing it in operation, in the repo and on the README front page | The owner 17 Dec 11:41, 12:37 | VERIFIED_COMPLETE (17 Dec), needs refresh at the end | `docs/screenshots`, README | Re-capture after final UI |
| R05 | Bot mockups; show the create-a-bot option | The owner 17 Dec 11:58, 12:21 | VERIFIED_COMPLETE | Screens in README | none |
| R06 | Every screen dense, design sweep with Impeccable/Better UI and brand; full screenshot suite | The owner 17 Dec 12:25 | VERIFIED_COMPLETE (17 Dec) | PR 1 | Apply to new screens (bands, preview exchanges) |
| R07 | Run Opus audits to ensure it actually works | The owner 17 Dec 12:47 | VERIFIED_COMPLETE | private audit report | none |
| R08 | Fable re-audit, design fixes, "ready for anyone to download install and use in full" | The owner 17 Dec 13:11 | IN_PROGRESS | fix-plan.md; most fixes merged | Live checks, release |
| R09 | End goal: "the whole thing working as desined, all features, all exchanges" | The owner 17 Dec 13:27 | PARTIALLY_COMPLETE | All features on the practice copies of all seven exchanges, the Hedge bot included (D-31); six exchanges in preview | Live checks |
| R10 | "trellis v1 ready for release, open source and free" | The owner 17 Dec 13:30 | IN_PROGRESS | Draft release exists (stale) | Path to completion |
| R11 | "no reference to [old vendor name] or any [old vendor name] terminology anywhere frontend backend or code" | The owner 17 Dec 13:31 | VERIFIED_COMPLETE in the current tree and published application archives | 30 Dec file and archive audit | R12 |
| R12 | Rewrite public git history to remove old names | Owner approved the live rewrite on 30 Dec | VERIFIED_COMPLETE on all branches and tags | Fresh remote mirror verified after the atomic update | GitHub-controlled pull-request refs still reachable |
| R13 | Use multiple threads; plan from here to done | The owner 17 Dec 13:33 | VERIFIED_COMPLETE | 12 threads | none |
| R14 | Refuse keys that can withdraw | owner "yes" 17 Dec 13:34 | VERIFIED_COMPLETE on practice | PR 5 | Live check |
| R15 | New bot defaults: 5% stop, 3x leverage, 20 USDT, created switched off | owner "yes" 17 Dec 13:34 | VERIFIED_COMPLETE (PR 37) | Every bot built from scratch starts at a 5% stop and 3x in the bot builder, and is created switched off (BOT machine). Starter templates keep their own values, stop off included (R22) | none |
| R16 | No unlock passphrase in v1 | The owner "no" 17 Dec 13:34 | VERIFIED_COMPLETE (not built) | — | none |
| R17 | Phone access: "maybe", after v1 | The owner 17 Dec 13:34 | OUT_OF_SCOPE v1 | — | none |
| R18 | Build from what we have and the repo docs, not the original vendor file | The owner 17 Dec 13:37 ("work with whayt we hve. do some reading on all docs in repo") | Standing rule | — | Never request or use vendor originals |
| R19 | Standalone, "running local for people or on server" | The owner 17 Dec 13:39 | IMPLEMENTED_UNVERIFIED for real users | Installers, server mode, Docker; CI green | Live install after publish |
| R20 | Bot building "user friendly, robust, powerful" | The owner 17 Dec 13:44 | VERIFIED_COMPLETE on practice | PR 6, 14, 16, 21-24 | Live |
| R21 | "the key for trellis is driving volume, then i get broker income" | The owner 17 Dec 13:45 | Standing goal | Bybit broker ID on every call | Other exchanges' IDs (R33) |
| R22 | Ready-made bots with real results; since 29 Dec four trend followers in place of the owner's PDF bots (D-43) | The owner 17 Dec 13:53, 13:54 | IMPLEMENTED_UNVERIFIED on live price data | PR 6; values exact, stop OFF (the owner chose) | Replay on real Bybit candles from the owner's computer |
| R23 | Research CCXT for ideas | The owner 17 Dec 13:57 | VERIFIED_COMPLETE | Decision D-09 | Borrow quirks per exchange |
| R24 | "we think and build in state engines" | The owner 17 Dec 13:59 | VERIFIED_COMPLETE for bots, deals, orders, connections, grids, hedge, alerts | STATE-MACHINES.md | Keep for new work |
| R25 | "from what we have to live and release ready as quickly as possible" | The owner 17 Dec 13:59 | Standing priority | — | — |
| R26 | Landing page joincurrents.io/trellis "with animations, screenshots, to sell this thing (sell for free)" | The owner 17 Dec 14:00 | IMPLEMENTED_UNVERIFIED (live, noindex) | currents PRs 28-32 merged to the site repository | Index only after all claims true and the owner's go |
| R27 | Standing approval to own and action all merges | The owner 17 Dec 14:01 | Standing permission | Project instructions | Applies to Trellis PRs once checks pass |
| R28 | Packaged releases (.dmg, .exe etc.), unsigned for now, keep terminal install | The owner 17 Dec 14:07, 14:08 | PARTIALLY_COMPLETE | Draft v1.0.0 has packages (stale) | Rebuild from final main |
| R29 | Product name "Trellis everywhere" | The owner 17 Dec 15:32 | VERIFIED_COMPLETE | PR 13 | none |
| R30 | Use Bybit referral link https://partner.bybit.com/b/JOINCURRENTS | The owner 17 Dec 15:44 | VERIFIED_COMPLETE | Accounts screen, README, landing page | none |
| R31 | Live Bybit test LAST ("we will do that last, we have plenty more threads to pull") | The owner 17 Dec 16:14 | Standing order of work | — | PATH P4 |
| R32 | Landing page keeps the full seven-bot pitch "because it will all be built" | The owner 17 Dec 16:57 | Obligation: all seven bots must work | Bands bot merged (PR 35) | Live-check each bot kind |
| R33 | Broker IDs for other exchanges (slots exist for Bitget, BloFin, Binance only; Bitunix, WEEX, Aster have no per-order field) | Agent asked 17 Dec 13:45; the owner will give them later (memory) | AWAITING_DECISION (the owner) | `exchange-brokers.ts` slots empty | Wire when given; disclose in README |
| R34 | Do not publish any release yet: "lets wait and get them all done when its right time" | The owner 17 Dec 17:20 | Standing rule | Release is draft | Publish only on the owner's go |
| R35 | Fresh Fable audit of done / to wire / to do | The owner 17 Dec 20:32 | VERIFIED_COMPLETE | Wiring private audit report | none |
| R36 | "you have your path to completion, let's work it" | The owner 17 Dec 21:20 | IN_PROGRESS | PRs 21-34 | Continue |
| R37 | "Why is nothing running when we have work to do" (do not sit idle) | The owner 18 Dec 08:27 | Standing preference | — | Keep building anything that needs nobody |
| R38 | Test against Bybit Demo, not a private fake (small fault-injection fakes for CI only) | The owner 17 Dec (memory) | Standing rule | — | Live demo test |
| R39 | Bybit broker ID Jf000991 stays on every order and is disclosed in the README | The owner 17 Dec; project instructions | VERIFIED_COMPLETE | `bybit-broker.ts`, README | none |
| R40 | Landing page must drive "open source and free" first and say users may remove the broker code from their own copy | The owner 17 Dec (memory) | VERIFIED_COMPLETE (T) | currents PR 30 | Re-check at indexing |
| R41 | Landing page recordings: no progress bars, no flicker, calm (reference paganie.com); "underselling the power of this desk which is FREE" | The owner 17 Dec (memory) | VERIFIED_COMPLETE (T) | currents PRs 29-32 | Re-record after final UI |
| R42 | Motion micro-details from the 14 animation repos | The owner 17 Dec 12:57 | VERIFIED_COMPLETE | PR 2 | none |
| R43 | Explain things to the owner in plain, non-technical language | Project instructions | Standing rule | — | — |
| R44 | Handover package (this) | The owner 18 Dec 08:42 | VERIFIED_COMPLETE on delivery | [docs/handovers/2026-12-18-0930/](../handovers/2026-12-18-0930/HANDOVER.md) | — |
| R46 | Split take profit and stop loss to break-even on the Manual bot | The owner 29 Dec | IMPLEMENTED_UNVERIFIED (practice exchange) | `test/manual-bot.test.mjs`, D-41 | Live check on Bybit Demo |
| R45 | A Manual bot that sets take profit and stop loss as soon as a trade is opened directly on Bybit, "aim for sub second" | The owner 29 Dec | IMPLEMENTED_UNVERIFIED (practice exchange, about 0.3 s) | `test/manual-bot.test.mjs`, D-39, D-40 | Live check on Bybit Demo ([LIVE-SITTING-EXTRA](../verification/LIVE-SITTING-EXTRA.md)); the six other exchanges |

## Requirements at risk of being forgotten

1. ~~**R09 "all exchanges" vs the Hedge bot**~~ resolved 20 Dec: the Hedge bot runs on all seven exchanges (D-31), on practice copies until the live checks.
2. **R32 seven-bot pitch**: every bot kind needs a live check before the page is indexed.
3. **R22 real-data backfill**: never run against live Bybit candles from the cloud (blocked).
4. **R19 "run on a server"**: only tested in CI's container; nobody has installed a real server.
5. **R01 brand sign-off**: the owner never explicitly approved the final look; new screens (bands, Preview exchanges) were added after the brand sweep.
6. ~~**R15 defaults**~~ fixed (PR 37): a plain new averaging bot starts at a 5% stop and 3x.
7. **Implicit**: README accuracy. Checked line by line against the code on 21 Dec; keep it true in the same change as the code.
