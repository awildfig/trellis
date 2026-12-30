# Next

The [v1.3.1 GitHub archive prerelease](https://github.com/awildfig/trellis/releases/tag/v1.3.1) is published and verified. The next stable milestone is **Stage 2 native installer and Demo verification** on the owner's Mac and Windows PC. See [the latest handover](docs/handovers/LATEST.md).

1. Build and test the Mac disk images and Windows setup from `652e7749811e8368aab261fbcbfa40d5909f5ccb`. Verify install, update and restart on both platforms and keep the receipts.
2. Set up one isolated, empty Trellis desk with one Bybit Demo futures account. Run the [live matrix](docs/verification/VERIFICATION.md#b-live-matrix-the-owners-computer-bybit-demo-first-then-each-other-exchange) and [extra checks](docs/verification/LIVE-SITTING-EXTRA.md). Prioritise Hedge resizing and stop replacement, Manual split take profit on a reopened side, break-even after a partial fill, and a ready-made short.
3. Repeat the relevant checks on Binance, Bitget and BloFin Demo. Keep Bitunix, Aster and WEEX in Preview unless separately verified and approved. Turn failures into practice-copy regressions, fix them and rerun the affected live rows.
4. Prepare and seal a complete stable release draft. Follow the publishing and indexing steps in [ROADMAP.md](ROADMAP.md) and preserve the archive prereleases and historical 1.0.0 draft.

The next Manual bot feature is venue-by-venue support. Start by verifying user-placed protection and stable position identity before enabling an adapter. [Audit follow-up](ROADMAP.md#code-audit-follow-up)
