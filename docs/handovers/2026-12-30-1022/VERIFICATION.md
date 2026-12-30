# Verification on 30 December 2026

| Check | Evidence | Result |
|---|---|---|
| Local gate in a clean clone | `bash scripts/verify-local.sh`, Linux, Go 1.24.13, Node 24.22.3, Chromium, at `822b213` | Engine vet, tests and build passed. 72 server test files passed, 0 failed or skipped. 19 screens, 0 warnings. |
| Manual order freshness | `node --experimental-strip-types --test rebuild/server/test/manual-bot.test.mjs`, offline | 48 passed. Includes replacement before split placement, resize during lookup and remaining quantity after a partial fill. |
| Strategy readiness | `node rebuild/server/test/run.mjs strategy-signals`, offline | Passed with stale, unfinished and missing opposite-side candle cases, plus recovery when the latest completed candles arrive. |
| Live-check safeguards | `node --test rebuild/server/test/live-check.test.mjs` and full offline integration on 1.2.1 | 16 tests passed. All six automated checks and account preflight passed against a local fake Bybit using the real Trellis API. |
| Packaging in a clean clone | `bash scripts/release-draft.sh build 1.2.1` at `3f07668`, Linux with umask 077. `node scripts/release-assets.mjs verify 1.2.1 "$(git rev-parse HEAD)" dist/* packages/*` | Five archives and two Debian packages passed receipt checks. Every archive carried the correct version and commit. Ignored data stayed outside the archives. Linux x64 booted offline and reported 1.2.1. |
| Draft failure paths | `node rebuild/server/test/run.mjs release-assets` | Passed mismatched version, wrong commit, missing setup, different Windows input, modified asset and mismatched checksum cases. |
| Native Disk Images and Windows Setup | Owner's Mac and Windows PC | Pending |
| Demo exchanges and first public release | [Live matrix](../../verification/VERIFICATION.md#b-live-matrix-the-owners-computer-bybit-demo-first-then-each-other-exchange) | Pending |

The source-snapshot packaging initially exposed an automatic Go VCS lookup outside the checkout. The packaging build now disables that lookup and stamps the full Git commit separately in BUILD-COMMIT. The rebuilt archives and Debian packages passed.
