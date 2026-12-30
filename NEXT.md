# Next

The next milestone is **Stage 2 native installer and Demo verification** on the owner's Mac and Windows PC. Use the version and checkpoint in [PROJECT-STATE.json](PROJECT-STATE.json) and [the latest handover](docs/handovers/LATEST.md). The [roadmap](ROADMAP.md) lists the full release requirements.

1. The [v1.3.0 prerelease](https://github.com/awildfig/trellis/releases/tag/v1.3.0) contains the verified archives, Debian packages and receipt from `f3d32cf0021e1656733e7038181c30fa4f2c8748`. Use that commit for the Mac disk images and Windows setup. Test install, update and restart on both platforms and keep the receipts. [Release procedure](docs/operations/INFRASTRUCTURE.md#releases-without-github-runners)
2. Set up one isolated, empty Trellis desk with one Bybit Demo futures account. Run the [live matrix](docs/verification/VERIFICATION.md#b-live-matrix-the-owners-computer-bybit-demo-first-then-each-other-exchange) and [extra checks](docs/verification/LIVE-SITTING-EXTRA.md). Prioritise Manual split take profit on a reopened side, break-even after a partial fill, and a short from a ready-made trend bot. Save the version, commit and exchange evidence. Leave market-dependent rows pending until observed.
3. Repeat the relevant checks on Binance, Bitget and BloFin Demo. Keep Bitunix, Aster and WEEX in Preview unless separately verified and approved. Convert failures into practice-copy regressions, fix them and rerun the affected live rows.
4. Prepare a complete draft for the stable release, seal its assets and follow the publishing and indexing steps in [ROADMAP.md](ROADMAP.md). Preserve the 1.3.0 prerelease and the historical 1.0.0 draft.

Manual bot follow-ups remain in [the developer guide](rebuild/README.md#what-is-in-the-box). Stage 3 items and owner decisions are in [ROADMAP.md](ROADMAP.md).
