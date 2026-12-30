# Second copy sweep verification

| Check | Evidence |
|---|---|
| Independent review | A fresh agent reviewed the clean `91e2025` source and six phone screens using Better Writing and Impeccable Clarify. Reviewed account setup, bot choice, order review, Dashboard, Help and the Stop all bots confirmation. |
| Baseline and local gate | `bash scripts/verify-local.sh` with Go 1.24.13, Node 24.22.3, Playwright Chromium and `TRELLIS_OFFLINE=1`. Engine vet, tests and build passed. 72 server test files passed, with no missing fixtures. The 20-screen browser crawl passed with zero warnings. |
| Browser comparison | Fresh desk at 1440, 1024, 390 and 320 CSS pixels. No horizontal overflow or page errors. At 390px the 20 route bodies went from 6,723 to 6,144 visible words (8.6% fewer), excluding navigation and closed disclosures. The initial API key field moved from y=623 to y=439, and the first bot choice from y=491 to y=292. |
| Disclosure | Demo is selected by default. On switching to real money, key permissions stay visible while the key guide is closed. The guide and FAQ answers open with the keyboard. |
| Local practice exchange | Preview sent no order request, showed the account and expiry, and displayed a warning for an order without a stop. Two practice orders filled. Interception verified both Disconnect choices and both Stop all bots choices, including `close: false` on Cancel. |
| API snapshot | All 132 routes matched. Only the FAQ and the starter descriptions in `GET /api/bots/averaging` changed in the snapshot. The one-way reduction and Preview exchange warnings passed their venue tests. |
| Gallery | Regenerated and validated 49 relevant Chromium PNGs using sample data and local practice exchanges. |
| Native and live | Native installers and the live Demo matrix remain pending. |
