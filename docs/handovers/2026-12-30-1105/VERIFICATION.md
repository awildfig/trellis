# Plain-language verification

| Check | Evidence |
|---|---|
| Local gate | `bash scripts/verify-local.sh` with Go 1.24.13, Node 24.22.3, Playwright Chromium and `TRELLIS_OFFLINE=1`. Engine vet, tests and build. 72 server test files passed, no missing fixtures. 20 screens crawled with zero warnings. |
| API snapshot | Regenerated all 132 responses. Only `GET /api/support/faq` changed. Its questions, HTTP status and response structure are identical. |
| Browser comparison | Inspected 20 routes with a fresh desk at 1440, 1024, 390 and 320 CSS pixels. No horizontal overflow or page exceptions. At 390px, visible screen content went from 7,508 to 6,723 whitespace-separated words, excluding navigation, collapsed answers and sign-in. |
| Persistent tabs and sign-in | On Accounts after a 420px scroll, tabs stayed visible on phone and laptop. Verified password sign-in, refusal and retry at 1440 and 320. |
| Practice exchange | Confirmed Demo is selected first and the real account instructions name the permission to leave off. Preview made no order request. Two orders placed and filled on the local Bybit stand-in. Verified Disconnect Cancel made no removal request. Stop all bots posted `close: false` after Cancel and `close: true` after OK, using intercepted responses to exercise both branches. |
| Screenshots | Regenerated the desktop and phone gallery using sample data and local practice exchanges. Verified all 54 PNGs and reviewed representative captures. |
| Release acceptance | Native installers and the live Demo matrix are pending. Commit `2ef5bb2` is the source of the existing 1.2.1 recovery bundle. Cut the next patch to make an installer with the copy changes. |
