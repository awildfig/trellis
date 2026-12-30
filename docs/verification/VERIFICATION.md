# Verification and acceptance

Local verification is the gate (GitHub-hosted runners are not available; see [INFRASTRUCTURE](../operations/INFRASTRUCTURE.md)). Run `bash scripts/verify-local.sh` and report its result line.

## 1.3.1 prerelease

The 30 December build at `652e7749811e8368aab261fbcbfa40d5909f5ccb` passed the engine gate, 73 server test files and the 20-screen Chromium crawl with zero warnings. The Linux x64 archive started offline on Node 22.13.1 and 24.22.3. It rejected a second server on the same data folder. All public downloads matched the verified draft, checksums and build receipt. Native Mac disk images, Windows setup and live Demo checks remain pending. [GitHub prerelease](https://github.com/awildfig/trellis/releases/tag/v1.3.1)

## 1.3.0 prerelease

The 30 December build at `f3d32cf0021e1656733e7038181c30fa4f2c8748` passed the engine gate, 72 server test files and the 20-screen Chromium crawl with zero warnings. The Linux x64 archive started offline, reported 1.3.0 and rendered the quick navigation at desktop and phone widths. All public downloads matched the posted checksums and build receipt. Native Mac disk images, Windows setup and live Demo verification remain pending. [GitHub prerelease](https://github.com/awildfig/trellis/releases/tag/v1.3.0) · [Navigation evidence](../handovers/2026-12-30-1241/VERIFICATION.md)

## Definition of done

Trellis v1 is done when all of these are true, with evidence:

1. `bash scripts/verify-local.sh` passes on final `main` with engine vet, test and build, 0 server test failures and a completed Chromium screen crawl.
2. Every row of the live matrix (section B) has passed on Bybit Demo on the owner's own computer, with screenshots in `docs/screenshots/live/`.
3. The six other exchanges have each passed the live matrix with a demo or real key, or the owner has decided which stay "Preview" for v1.
4. Every bot kind the landing page sells is switched on in `main` and has a live check.
5. No screen shows a control that cannot work; READMEs match the code.
6. Branches, tags and GitHub pull-request views clear of the old product names. GitHub About text updated.
7. The first public release is built from final `main` and published as a normal release on the owner's go.

## Practice exchange recipe

Verified again 21 Dec 2026. Run from the repository root:

```sh
(cd rebuild/engine && CGO_ENABLED=0 go build -o trellis-engine .)
node rebuild/server/test/fake-bybit/server.mjs 9911 &          # practice Bybit
cd rebuild/server && TRELLIS_OFFLINE=1 TRELLIS_BYBIT_REST=http://127.0.0.1:9911 \
  PORT=8791 node --experimental-strip-types src/server.ts &
# open http://127.0.0.1:8791, Accounts > Bybit, key FAKEKEY0000000001,
# secret FAKESECRET00000000000000000000001 (public test values, practice copy only)
```

Expected: the account connects with equity 10000. Practice liquidation feed: `node rebuild/server/test/fake-liq/server.mjs <port>` and start the desk with `TRELLIS_BYBIT_WS=ws://127.0.0.1:<port>`. The other six exchanges have practice copies in `rebuild/server/test/conformance/fake-*.mjs` (point the desk at one with `TRELLIS_<EXCHANGE>_REST`). Stop the processes you started when done.

Status: PASS (with date), FAIL, NOT_RUN, BLOCKED. "Practice" = against `fake-bybit` / conformance fakes.

## A. Automated (cloud)

| Test ID | Requirement | Procedure | Expected | Evidence | Status |
|---|---|---|---|---|---|
| A-01 | Engine correct | `cd rebuild/engine && go vet ./... && go test ./...` | ok | part of A-00 | PASS 21 Dec |
| A-00 | Everything local | `bash scripts/verify-local.sh` | "Result: PASS" | 21 Dec, on Linux | PASS 21 Dec |
| A-02 | Server behaviour | build engine (`CGO_ENABLED=0 go build -o trellis-engine .`), then `node rebuild/server/test/run.mjs` from repo root | 0 failed | 59/0/4 on Linux 21 Dec | PASS 21 Dec |
| A-03 | Every screen renders | `node rebuild/ui/test/smoke.cjs` (Playwright preinstalled in cloud) | "ok 17 screens"; offline 503 warnings on Terminal only | evidence | PASS 18 Dec |
| A-04 | API surface unchanged unless intended | `node rebuild/server/test/surface.test.mjs` (`--update` after an intended change, review diff) | ok | part of A-02 | PASS 18 Dec |
| A-05 | Install, repair, roll back, uninstall | `node rebuild/server/test/run.mjs audit-install` (Linux and macOS); on Windows by hand, following the steps in `.github/workflows/install-test.yml` | ok | Linux 21 Dec, without a login service; `install.ps1` run on Linux PowerShell with stand-ins for the Windows parts | PARTIAL: login services, macOS and Windows not run on this code |
| A-06 | Packages build | `bash scripts/release-draft.sh build <version>` on a Mac; the .exe on Windows | five archives, two .dmg, two .deb, one .exe | Archives and .deb on Linux 21 Dec | PARTIAL: .dmg and .exe not built from this code |
| A-07 | Server mode sign-in | `node rebuild/server/test/run.mjs server-mode` and `audit-install`; container: `bash scripts/verify-local.sh --docker` | ok | Tests 21 Dec; container last built 18 Dec | PASS 21 Dec (tests); container NOT_RUN on this code |
| A-08 | Practice Bybit connect | [Practice exchange recipe](#practice-exchange-recipe); `POST /api/accounts` with practice key | `connection: connected`, equity 10000 | Re-run by handover agent 18 Dec | PASS 18 Dec |
| A-09 | Conformance on all six fakes | part of A-02 (`conformance-*.test.mjs`, `adapter-deal-venue.test.mjs`) | ok | A-02 | PASS 18 Dec |
| A-10 | No old names in tree | Scan tracked file contents and paths using the private pattern | No matches | 30 Dec tracked files, screenshot OCR and published archives | PASS |
| A-11 | No old names in history | Scan all reachable objects from a fresh GitHub mirror | No matches | 30 Dec branches and tags clear, 78 pre-existing pull-request refs still reach old objects | PARTIAL: GitHub ref cleanup pending |
| A-12 | Broker header on every Bybit call | `grep -rn Jf000991 rebuild/server/src`; fake-bybit refuses calls without `X-Referer` | present | 18 Dec grep | PASS (C) |

## B. Live matrix (the owner's computer, Bybit Demo first, then each other exchange)

All NOT_RUN. Each row: screenshot + exchange order id + note. Use demo money; trade-only keys.

Run the automated checks in a fresh, isolated desk with exactly one demo futures account. The whole account must be flat, with no working orders, pre-existing bots or configured Discord alerts. Keep this desk and account idle apart from the check. Stop All acts across the desk and Close Everything acts across the account. Record the commit from the tested archive's `BUILD-COMMIT`.

```sh
node scripts/live-check.mjs --url http://127.0.0.1:8790 --account "Bybit Demo" --commit "$source_commit"
```

The script runs account, order, averaging, grid setup, Hedge attachment and Stop All checks through the desk API. It refuses real-money accounts. Each attempt writes JSON evidence under `docs/screenshots/live/` with the version, source commit, automated results and order IDs. The report marks manual checks and screenshots as pending. After a failed or interrupted run, verify the account is flat and the desk is clear before retrying.

Finish L-06 by moving a stop, L-08 by observing a ready-made short and its stop, L-13 by observing a grid cell cycle and L-14 by observing the Hedge leg open and unwind. Verify the Manual bot's split take profit and break-even on Bybit Demo. The remaining by-hand rows include native installers, service restarts, alerts and exchange-specific checks in [LIVE-SITTING-EXTRA.md](LIVE-SITTING-EXTRA.md). Record market-dependent rows as pending until the event occurs.

When an exchange's run is green, add a `key-checked` step to its history in `rebuild/server/src/domain/readiness.ts` with the evidence file's path; a failed run adds a step back to `practice`. Dropping the Preview label (`offered`) needs the owner's go.

| Test ID | Requirement | Procedure | Expected |
|---|---|---|---|
| L-01 | Install | Install from the fresh draft archive (or one-liner after publish) on the Mac | Desk opens at http://127.0.0.1:8790 |
| L-02 | Connect | Accounts > Bybit Demo > paste trade-only key | Connected, real demo balance shown |
| L-03 | Withdraw-key refusal | Paste a key with withdraw permission (live account only; demo cannot tell) | Refused with a sentence |
| L-04 | Manual market order with stop and target | Terminal preview, place 1 small order | Fill; stop/target visible on Bybit Demo's position; Positions shows it |
| L-05 | Limit order, cancel | Place limit away from price, cancel | Order appears then disappears on Bybit |
| L-06 | Close, halve, move stop | From Positions | Exchange matches |
| L-07 | Broker attribution | Check Bybit broker reporting (the owner) or request headers in logs | `X-Referer: Jf000991` |
| L-08 | Averaging bot | Start an averaging bot at minimum size, and a ready-made trend bot (it may wait days for its rules; check that a short opens with its stop above) | Deal opens, averaging orders, stop (if set) on exchange, closes, result booked |
| L-09 | Strategy bot | Rule that is true now | Opens per rule |
| L-10 | TradingView signal bot | Server mode or tunnel; send a TradingView alert | Alert "taken", deal opens |
| L-11 | Liquidation scalper | Live liquidation feed | Starts on a burst |
| L-12 | Liquidation bands bot | Band warm-up then trigger | Bands screen shows real band; deal on trigger |
| L-13 | Grid | Small grid on a liquid pair | Orders on exchange, cells cycle |
| L-14 | Hedge bot | Attach to a losing manual trade | Hedge leg opens and unwinds |
| L-15 | Stop all bots | Press with "close everything" | All flat, nothing new opens |
| L-16 | Restart safety | Kill the desk mid-deal, restart | Deal re-adopted, no duplicate order, stop still on exchange |
| L-17 | Reconcile | Open a position on Bybit's site directly | Desk lists it as owned by no bot within 30 s |
| L-18 | Disconnect guard | Try to disconnect with a bot running | Refused |
| L-19 | Discord alert | Configure webhook | Trade alert arrives |
| L-20 | Server install | `install.sh --server` or Docker on a VPS with HTTPS | Password sign-in; all above work remotely |
| L-21..L-26 | Each other exchange (Binance, Bitget, BloFin demos; Bitunix, Aster, WEEX per the owner's decision) | L-02, L-04, L-06, L-08, L-13, L-15, L-16 on each | Same as Bybit; correct own prices on Terminal |
| L-27 | Starter replay on real data | Bot builder replay on the owner's computer (Bybit candles reachable) | Real 90-day result shown |

## C. Known defects with reproduction

1. ~~**`botTrading` flag false** (G-19)~~ fixed 18 Dec: the flag and the legacy slot loop are gone; `/api/bots/builder`, `/create`, `/preflight` answer 410 and point to Create a bot.
2. ~~**Stale README** (G-08)~~ fixed: both READMEs, SECURITY.md and CONTRIBUTING.md were checked line by line against the code on 21 Dec.
3. ~~**Stop-limit refused** (G-12)~~ fixed 21 Dec (D-34): the option is gone; every stop is a market order. A bot saved earlier with a stop-limit stop is refused in words until it is saved again.
4. **Stale release draft** (G-02). The unpublished `v1.0.0` draft holds assets from 18 December. Prepare a new version-matched draft using the [release procedure](../operations/INFRASTRUCTURE.md#releases-without-github-runners).

## D. Final release checklist

- [ ] All PRs merged; `bash scripts/verify-local.sh` passes on final main (D-30); the archive, .dmg and .exe each installed, opened and removed once on a real Mac and a real Windows computer
- [ ] Live matrix B passed on Bybit Demo; exchanges' status agreed with the owner
- [ ] READMEs and CHANGELOG match the code; screenshots re-captured (including live ones)
- [ ] Broker IDs: Bybit present; others filled or noted as absent in README
- [ ] History scrubbed (A-11 empty); About text fixed; vulnerability reporting on
- [ ] `rebuild/server/package.json` carries the release version
- [ ] Release rebuilt from final main; the owner says publish; published as normal release
- [ ] One-liner verified on the owner's computer from the published release
- [ ] Landing page claims verified; the owner's go to index
