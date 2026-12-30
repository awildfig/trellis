# Handover 30 December 2026

Trellis 1.2.1 is prepared for native installer and Demo verification. This session started from `d5a2e68d6204abc14ace1b09c8ac13988654c794` (1.2.0). The commit that added this folder's [manifest](MANIFEST.json) is the continuity checkpoint. See [local verification](VERIFICATION.md) for the evidence.

## Completed

- The Manual bot checks the current position before sending or resizing split take-profit orders. Four new cases cover feed and polling replacements, a size change during resize, and a cancelled partial fill.
- The live strategy gate waits for its expected closed candle, including both sides of a two-way decision. It retries within the period when the exchange omits the candle.
- The live check requires a fresh, isolated demo-only desk. It rechecks before desk-wide or account-wide actions, keeps evidence for each attempt and distinguishes an averaging or hedge attachment test from the remaining manual rows.
- A draft build requires a clean matching commit and version. The archive carries that commit and the build receipt links asset hashes to it. The Windows receipt also pins its input archive. The local gate requires Chromium, and Debian staging handles a restrictive shell umask.
- The 21 December manifest belongs to `12bc757`. Later handover addenda changed the file. This checkpoint uses the manifest's addition as its stable reference.

## Open

- On the owner's Mac and Windows PC, build native installers at the verified commit and exercise install, update and restart. Begin the live matrix with one isolated Bybit Demo account, then Binance, Bitget and BloFin Demo. Keep market-dependent rows pending until observed.
- The unpublished v1.0.0 draft contains 13 assets from 18 December. Prepare a new version-matched draft after verification and with the owner's approval. Publishing, history changes and landing-page indexing require their separate approvals.
- Keep Bitunix, Aster and WEEX in Preview pending live evidence and the owner's decision. Manual bot support beyond Bybit and settings export remain follow-up work.

First action and evidence paths are in [NEXT.md](../../../NEXT.md).
