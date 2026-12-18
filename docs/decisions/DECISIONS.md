# Decisions

Who decided: **A** = the owner; **AA** = agent recommendation the owner accepted; **AG** = agent decision, not confirmed by the owner (open to challenge with evidence). Dates are 2026.

| ID | Date | Decision | Who | Context and reasoning | Alternatives rejected | Reconsider if |
|---|---|---|---|---|---|---|
| D-01 | 17 Dec | No licence, fee or paid tier anywhere; remove licence gating visually and technically | A | Product is given away; income is broker rebates | Paid licence / exit-only mode (removed) | Never without the owner |
| D-02 | 17 Dec | MIT for everything, including the Currents name and mark | AA | A licence file is what legally lets people use it; the owner said "100% open and free" so the brand notice was dropped | Keeping the brand outside MIT | The owner says otherwise |
| D-03 | 17 Dec | Bybit broker ID `Jf000991` is the owner's; it stays on every Bybit request (`X-Referer`), cannot be switched off in the app, and is disclosed in READMEs. The landing page says users may strip it from their own copy | A | Commercial purpose | Removing it; opt-out switch | Never without the owner |
| D-04 | 17 Dec | Keep repo public; remove "clean-room" claims and vendor names; no vendor original files; build only from repo + public docs | A / AA | Audit found code citing decompiled vendor files while docs claimed clean-room | Making the repo private; using the original file | Legal advice |
| D-05 | 17 Dec | No [old vendor name] names or terms anywhere; env vars renamed (now `TRELLIS_*`); rewrite git history later | A | The owner's instruction | Leaving history as is | — |
| D-06 | 17 Dec | History rewrite happens LAST, after every open branch merges; warn active threads first; `refs/pull/*` need GitHub Support | AA | A rewrite invalidates every open branch | Doing it immediately | — |
| D-07 | 17 Dec | Bybit is the first fully working exchange (not Binance as the fix plan first proposed); accept ~2 weeks for a new Bybit adapter | A | The owner's choice | Binance first | — |
| D-08 | 17 Dec | End-to-end testing on Bybit Demo, not by rebuilding the big private fake exchange; small fakes only for CI | A | Faster and real | Rebuilding `harness/fake-venue` and `corpus` | — |
| D-09 | 17 Dec | Borrow from CCXT (quirks, error codes, demo hosts, with credit); do not depend on it | AA | CCXT sends its own Bybit broker id "CCXT" by default; ~72 MB; Trellis has no dependencies | Building on CCXT | — |
| D-10 | 17 Dec | Refuse withdraw-capable keys; defaults 5% stop, 3x, 20 USDT, created off; no passphrase; phone after v1 | A ("yes yes no maybe") | Safety | — | — |
| D-11 | 17 Dec | Starter bots copy the owner's PDF exactly with the stop OFF (the owner chose this over a wide stop); results come from replay on real prices, not the PDF's numbers | A | The owner's templates | Adding a stop | — |
| D-12 | 17 Dec | Releases: unsigned .dmg/.exe/.deb plus terminal one-liner | A | No Apple/Windows certificates yet | Buying certificates | Users hit warnings badly |
| D-13 | 17 Dec | Nothing is published until the owner says it is time; all goes out together | A | — | Publishing the draft early | The owner's go |
| D-14 | 18 Dec | Hedge bot stays Bybit-only for now: the other adapters' stops close a whole side, not one hedge step; needs per-step reduce-only trigger orders | AG | Technical limit | Shipping a hedge that could close the main trade | **Conflicts with "all features, all exchanges"**: build it or get the owner's OK |
| D-15 | 17 Dec | Averaging bots follow the Bybit account's margin mode (account-wide on Bybit) instead of stalling; deal keeps `marginMode`; disconnect refused while anything runs on the account | AG | Ready-made bots sat idle (isolated vs cross) | Forcing isolated | — |
| D-16 | 17 Dec | BTC starter moved from inverse BTCUSD to BTCUSDT; the owner was asked twice, did not answer | AG (coordinator) | Bybit adapter is linear-only | Adding coin-margined support | The owner wants inverse contracts |
| D-17 | 17 Dec | Live market feeds (liquidations, pair list) on by default; `TRELLIS_OFFLINE=1` for tests | AG | Screens must not be empty | Env opt-in | — |
| D-18 | 17 Dec | Liquidation scalper is an averaging bot with `startWhen: "liquidation"`; old `TRELLIS_TICK_MS` loop off and not offered (it opens positions without a stop) | AG | One deal engine for all bots | Keeping the legacy loop | Done 18 Dec: loop unwired from the server, slot routes reduced to switch-off and delete |
| D-19 | 17 Dec | Strategy and signal bots are averaging bots with `startWhen` rules/alert, no separate runtime; AI strategy bot removed (paid hub) | AG | One engine | Separate runtimes | — |
| D-20 | 17 Dec | Hedge and Grids are TypeScript state engines (`domain/hedge-engine.ts`, `grid-engine.ts`), not the Go `hedge.go`; desk standardises on Bybit hedge mode per symbol; one owner per pair | AG | Testable, restart-safe | Go hedge op | — |
| D-21 | 18 Dec | Network allowlist extended to Binance, Bitget, Bitunix, BloFin, Aster, WEEX hosts | A ("approved") | Public checks | — | — |
| D-22 | 18 Dec | Six other exchanges offered by default, labelled "Preview" and "at your own risk"; `TRELLIS_PREVIEW_EXCHANGES=0` hides them (PR 34) | AG (in-flight thread) | "All exchanges" goal | Keeping them hidden until a real-key check (the earlier plan: "hidden until each works") | **Before publishing**: real-key check each, or the owner decides they ship as Preview |
| D-23 | 17 Dec | Landing page keeps all seven bots in its pitch | A ("use everything because it will all be built") | — | Selling only what worked that day | — |
| D-24 | 17 Dec | joincurrents.io deploys from a separate private site repository; page is noindex and not in the sitemap until launch | A (approved release of /trellis) | Site deploy route | Direct deploys | — |
| D-25 | 17 Dec | Live demo checks run on the owner's computer because Bybit (and Binance) geo-block the cloud | Forced by evidence | CloudFront "block access from your country"; Binance HTTP 451 | Running in cloud | Cloud region changes |
| D-26 | 17 Dec | The owner adds demo keys only via the app's Accounts screen, never in chat | AA | Secrets hygiene | — | — |
| D-27 | 17 Dec | Unfinished screens are hidden via `GET /api/features` until they work, then switched on | AA | Honest screens | Showing refusals | — |
| D-28 | 17 Dec | Agents own and merge Trellis PRs once checks pass | A | Speed | Asking each time | The owner revokes |
| D-29 | 17 Dec | macOS CI jobs that sit queued do not block merges; Linux + Windows + crawl are the signal (macOS runners worked again by 18 Dec) | AG | GitHub queue | Waiting | — |
| D-30 | 18 Dec | **Supersedes D-29.** GitHub billed usage is exhausted permanently: hosted CI is not the signal. Local verification (`scripts/verify-local.sh`) is the merge and release gate | A | Billing exhausted | Waiting for or buying runners | Never without the owner |
