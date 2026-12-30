# Page dropdown verification

| Check | Evidence |
|---|---|
| Local gate | `bash scripts/verify-local.sh` with Go 1.24.13, Node 24.22.3, Playwright Chromium and `TRELLIS_OFFLINE=1`. Engine vet, tests and build passed. 72 server test files passed with no missing fixtures. The 20-screen browser crawl passed with zero warnings. |
| Responsive layout | Measured the rendered header at 320, 390, 1024, 1440 and 1920 CSS pixels. The dropdown appeared at the first four widths with the default pages and direct tabs at 1920. Both open and closed layouts stayed inside the viewport. At 320 by 568, Diagnostics was reachable by scrolling the menu without moving the page. |
| Interaction | Keyboard opened the disclosure, moved to its links, selected Help and closed with Escape. Outside clicks dismissed it. The trigger stayed visible after vertical scroll. Resizing in either direction transferred focus to visible navigation. A Manual bot deep link selected My bots. Forced-colour focus stayed visible. |
| Touch and visual review | Chromium mobile emulation opened the dropdown and selected a destination at 390px. Reviewed the open menu at 320 and 390 and the wide tab layout. Refreshed 53 app screenshots and added the open-menu phone capture. |
| Release | Native installers and live Demo verification are pending. |
