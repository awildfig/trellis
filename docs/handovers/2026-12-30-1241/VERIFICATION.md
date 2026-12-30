# Trellis 1.3.0 verification

| Check | Evidence |
|---|---|
| Local gate | `bash scripts/verify-local.sh` with Go 1.24.13, Node 24.22.3, Playwright Chromium and `TRELLIS_OFFLINE=1`. Engine vet, tests and build, 72 server test files, and the 20-screen Chromium crawl. |
| Responsive navigation | Checked at 320, 390, 768, 1024, 1440 and 1920 CSS pixels. Desktop quick links changed from Dashboard to Terminal and Settings. The grouped menu showed the current page and reached destinations outside the quick links. The desktop and phone layouts stayed within the viewport. |
| Keyboard and touch | Keyboard selected a destination outside the quick row, closed the menu with Escape and retained visible focus after resizing. The Manual bot deep link showed My bots. Chromium mobile emulation selected Terminal from the phone dropdown. |
| Visual evidence | Refreshed the gallery and captured the Dashboard and Terminal headers at 1024px. See [screenshots](../../SCREENSHOTS.md). |
| Stable release checks | Native Mac and Windows setup and the live Demo matrix remain pending. |
