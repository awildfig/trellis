# Next

The next milestone is **Stage 2 native installer and Demo verification** on the owner's Mac and Windows PC. Use the version and checkpoint in [PROJECT-STATE.json](PROJECT-STATE.json) and [the latest handover](docs/handovers/LATEST.md). The [roadmap](ROADMAP.md) lists the full release requirements.

1. Cut a patch for the Unreleased navigation and copy changes with `node scripts/new-version.mjs patch`. Run the local gate and merge the version commit before building new installers. The 1.2.1 install bundle corresponds to the earlier design checkpoint. Build from the exact versioned commit and test install, update and restart on Mac and Windows. Keep the build receipts. [Release procedure](docs/operations/INFRASTRUCTURE.md#releases-without-github-runners)
2. Set up one isolated, empty Trellis desk with one Bybit Demo futures account. Run the [live matrix](docs/verification/VERIFICATION.md#b-live-matrix-the-owners-computer-bybit-demo-first-then-each-other-exchange) and [extra checks](docs/verification/LIVE-SITTING-EXTRA.md). Prioritise Manual split take profit on a reopened side, break-even after a partial fill, and a short from a ready-made trend bot. Save the version, commit and exchange evidence. Leave market-dependent rows pending until observed.
3. Repeat the relevant checks on Binance, Bitget and BloFin Demo. Keep Bitunix, Aster and WEEX in Preview unless separately verified and approved. Convert failures into practice-copy regressions, fix them and rerun the affected live rows.
4. On the owner's go, prepare and seal a new draft for the verified version. The historical v1.0.0 draft holds older assets. Follow the publishing and indexing approvals in [ROADMAP.md](ROADMAP.md).

Manual bot follow-ups remain in [the developer guide](rebuild/README.md#what-is-in-the-box). Stage 3 items and owner decisions are in [ROADMAP.md](ROADMAP.md).
