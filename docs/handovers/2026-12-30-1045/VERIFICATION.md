# Design and local verification

| Check | Evidence |
|---|---|
| Rendered routes | Chromium inspected 20 desk screens at 1440, 1024, 390 and 320 CSS pixels. The document had no horizontal overflow or page exceptions in those runs. |
| Persistent tabs | On Accounts, after 420px of page scroll, the rail was at 0px from the viewport top on the phone and at 57px under the status row on the laptop. The current route remained fully visible. |
| Keyboard and first run | `rebuild/ui/test/smoke.cjs` covers overflow controls, route focus, skip navigation, expandable Help answers and the initial account form at 1024 and 390. The crawl passed 20 screens with zero warnings. |
| Sign-in | Rendered the password form on a local server desk at 1440 and 320. The phone password field was 16px with no horizontal overflow. |
| Contrast | Tab text on ink 9.62:1, selected text on paper 15.79:1, and input border on white 3.71:1. These checks cover the tested surfaces and states. |
| Design methods | Impeccable context and detector, Better UI interaction polish, Better Layout and Better Accessibility. Warm paper is the existing brand surface. The two detected looping busy lines were replaced by steady cues. |
| Release tests | The local gate ran 72 server test files with 0 failures and no missing fixtures; the updated visual crawl passed 20 screens. Practice-Bybit and packaging evidence are in the [earlier record](../2026-12-30-1022/VERIFICATION.md). |
| Release acceptance | Native installers, live Demo exchanges and the owner's publication approval remain pending. |
