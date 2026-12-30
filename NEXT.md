# Next

The next milestone is **Stage 2 native installer and Demo verification** on the owner's Mac and Windows PC. Use the verified source in [the latest handover](docs/handovers/LATEST.md) and version it before building. The [roadmap](ROADMAP.md) lists the full release requirements.

1. The [v1.3.0 prerelease](https://github.com/awildfig/trellis/releases/tag/v1.3.0) contains the verified archives, Debian packages and receipt from `f3d32cf0021e1656733e7038181c30fa4f2c8748`. Use the [version procedure](docs/operations/VERSIONING.md) to number a new build containing the audit fixes. Build the Mac disk images and Windows setup from that exact version commit. Test install, update and restart on both platforms and keep the receipts. [Release procedure](docs/operations/INFRASTRUCTURE.md#releases-without-github-runners)
2. Set up one isolated, empty Trellis desk with one Bybit Demo futures account. Run the [live matrix](docs/verification/VERIFICATION.md#b-live-matrix-the-owners-computer-bybit-demo-first-then-each-other-exchange) and [extra checks](docs/verification/LIVE-SITTING-EXTRA.md). Prioritise Hedge resizing and stop replacement, Manual split take profit on a reopened side, break-even after a partial fill, and a ready-made short. Save the version, commit and exchange evidence. Leave market-dependent rows pending until observed.
3. Repeat the relevant checks on Binance, Bitget and BloFin Demo. Keep Bitunix, Aster and WEEX in Preview unless separately verified and approved. Convert failures into practice-copy regressions, fix them and rerun the affected live rows.
4. Prepare a complete draft for the stable release, seal its assets and follow the publishing and indexing steps in [ROADMAP.md](ROADMAP.md). Preserve the 1.3.0 prerelease and the historical 1.0.0 draft.

The next Manual bot feature is venue-by-venue support. Start by verifying user-placed protection and stable position identity before enabling an adapter. [Audit follow-up](ROADMAP.md#code-audit-follow-up)
