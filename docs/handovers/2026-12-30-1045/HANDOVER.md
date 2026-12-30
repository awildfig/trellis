# Trellis 1.2.1 design and release candidate

The [earlier audit handover](../2026-12-30-1022/HANDOVER.md) records the Manual bot, strategy, Demo tooling and packaging fixes. This pass builds on `70f505d503bb6123f7fc75c0cd68cf0e6a51157d`. The commit that added this folder's [manifest](MANIFEST.json) is the combined checkpoint.

The screen rail keeps the current link visible and stays at the top while pages scroll. Keyboard users can move through the rail, skip it and open Help answers. On smaller screens, the status row can scroll away to leave room for the content. The first-run Dashboard and Accounts pages lead with the next task. Shared heading, form, card and empty-state spacing remains within Trellis's ink, warm paper and self-hosted type system.

The [verification record](VERIFICATION.md) covers the desktop and phone designs, scrolled navigation, sign-in and the local release gate. The screenshot gallery uses synthetic data or a local practice exchange.

First open [NEXT.md](../../../NEXT.md). Build and check the native Mac and Windows installers at the verified commit, then run the isolated Bybit Demo matrix before the other Demo exchanges. Prepare the version-matched draft only with the owner's go. The historical v1.0.0 draft stays in place.
