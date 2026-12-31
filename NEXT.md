# Next

The [v1.4.0 GitHub archive prerelease](https://github.com/awildfig/trellis/releases/tag/v1.4.0) is published and verified. Trellis 1.5.0 is the TA-Lib and Smart Money Concepts candidate. The next stable milestone is **Stage 2 native installer and Demo verification** on the owner's Mac and Windows PC. See [the latest handover](docs/handovers/LATEST.md).

1. Build from the merged 1.5.0 version commit using the [version procedure](docs/operations/VERSIONING.md). Test the Mac disk images and Windows setup from that commit. Verify install, update and restart on both platforms and keep the receipts.
2. Set up one isolated, empty Trellis desk with one Bybit Demo futures account. Run the [live matrix](docs/verification/VERIFICATION.md#b-live-matrix-the-owners-computer-bybit-demo-first-then-each-other-exchange) and [extra checks](docs/verification/LIVE-SITTING-EXTRA.md). Prioritise Hedge resizing and stop replacement, Manual split take profit on a reopened side, break-even after a partial fill, and a ready-made short.
3. Repeat the relevant checks on Binance, Bitget and BloFin Demo. Keep Bitunix, Aster and WEEX in Preview unless separately verified and approved. Turn failures into practice-copy regressions, fix them and rerun the affected live rows.
4. Prepare and seal a complete stable release draft. Follow the publishing and indexing steps in [ROADMAP.md](ROADMAP.md) and preserve the archive prereleases and historical 1.0.0 draft.

The verified public replacement holds the clean history and both prereleases. The original repository and its pull requests are private. [History cleanup](docs/operations/INFRASTRUCTURE.md#history-scrub-stage-4-owners-go-only)

Add the BloFin Demo Manual bot to the practice-to-Demo checks. Verify independent long and short exits, untouched user protection and the same-side reopen path. Expand other venues after verifying position identity and order evidence. [Trading feature completion](ROADMAP.md#trading-feature-completion)
