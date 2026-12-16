# Rebuild: operator console

The shipped front end is 26 assets and 2.2 MB, with a 1.6 MB `index.html` at its
centre. This directory is the clean-room replacement: vanilla ES modules, no
build step, no package, no CDN, and no request for anything the rebuilt control
plane does not serve.

It renders what the rebuilt API actually answers, including refusals. Where a
route is unimplemented the panel says so in the server's own sentence; where a
list is genuinely empty it says that instead. Nothing here invents a number.

## Serve it

The control plane serves this directory's `index.html` as its root document, so
there is nothing to install:

```powershell
cd rebuild/server
$env:PORT = "8792"
node --experimental-strip-types src/server.ts
# then open http://127.0.0.1:8792/
```

`GET /` reads `rebuild/ui/index.html` from disk on every request
(`rebuild/server/src/http/routes/general.ts`, `uiDocument`), so an edit is
visible on reload.

### Why this is one document and not a directory of assets

The rebuilt dispatcher serves exactly two documents: `/` and `/earn` (and
`/earn` answers JSON, not a page). Every other path — `/assets/app.js`,
`/login.html`, `/favicon.ico` — falls to the tail, `404 not found` with no
content-type:

```
$ curl -s -o /dev/null -w "%{http_code} %{content_type}\n" http://127.0.0.1:8792/assets/app.js
404
```

A `<script src>` or `<link rel="stylesheet">` pointing anywhere would therefore
fail on the machine this ships to, and a failed subresource is a console error.
So the shell is self-contained by design:

| Piece | Where it lives |
|---|---|
| Theme and layout (all CSS) | one `<style>` block in `index.html` |
| The fetch client, render states, config editor | `<script type="module" id="core">` |
| The router | `route()` / `currentScreen()` in that same core module |
| One module per screen | one `<script type="module" data-screen="…">` block per screen, each calling `WH.screen({…})` |
| Boot | the last module, `WH.start()` |

Inline module scripts execute in document order, so the core registers the
runtime on `globalThis.WH` before any screen reads it, and `start()` runs after
every screen has registered. That keeps the one-module-per-screen structure
without a single network request.

`assets/` holds only a note (see `assets/README.md`).

### `login.html`

A standalone sign-in / first-run page with the same wording and the same three
routes. It is written to be served by whatever static host the installer uses
beside the server. The rebuilt control plane does not serve it (only `/` is a
document route), so on this machine the same panel is at `#/login`; the page
below says so.

To load `login.html` against the rebuilt API during development, serve the
directory from any static host that proxies `/api/*` to the control plane:

```powershell
# any static host on 127.0.0.1:8813 that proxies /api/* to 127.0.0.1:8792
# (a 40-line node script is enough; it is not part of this directory)
```

## Screens, routes and the API behind them

The router is a hash router: `#/bots/bot1` is the detail screen, `#/bots` is
the list. An unknown hash falls back to the dashboard rather than a blank page.

| Screen | Hash | API calls | State on this build |
|---|---|---|---|
| Dashboard | `#/dashboard` | `GET /api/health`, `/api/auth/session`, `/api/accounts`, `/api/license`, `/api/state?ctx=` | live data from the 128-key state document |
| My Bots | `#/bots` | `GET /api/state?ctx=`; `POST /api/bots/update`, `/preflight`, `/retire`, `/delete`, `/order` | registrations render; every lifecycle write refuses; `bots/order` really stores |
| Bot settings | `#/bots/:id` | `GET /api/state?ctx=`; `PATCH /api/config?ctx=`; `POST /api/bots/update`, `/preflight`, `/tv-secret/rotate`, `/retire`, `/delete`; `GET /api/strategy?ctx=`, `/api/dca/atr-preview?ctx=` | config editor really saves through `PATCH /api/config`; lifecycle writes refuse |
| Create a bot | `#/create` | `POST /api/bots/create`; `GET /api/ai/status` | refuses before validation on an install with no account |
| Accounts | `#/accounts` | `GET /api/accounts`, `/api/accounts/connect-info`, `/api/venues`; `POST /api/accounts/adopt`, `/remove`, `/create`, `/update`; `PATCH /api/accounts/active` | registry and connect info live; create/adopt/edit refuse |
| Deals | `#/deals` | `GET /api/state?ctx=`; `POST /api/deals/close?symbol=`, `/dca-now`, `/dca-retry`, `/add-funds`, `/override` | empty document; every action refuses at the identifier or the owner |
| Positions & P&L | `#/positions` | `GET /api/pnl/summary?ctx=`, `/api/pnl/trades?ctx=`, `/api/pnl/trades?ctx=&mkt=futures`, `/api/state?ctx=` | live, with explicit nulls for unread history, funding and fees |
| Terminal | `#/terminal` | `GET /api/terminal/order/owners?ctx=`, `/api/pair-info?ctx=&symbol=`, `/api/kline/<symbol>?ctx=`, `/api/terminal/book?symbol=`; `POST /api/terminal/order/plan`, `/api/terminal/plan`; `GET /api/terminal/deal?dealId=`, `/exchange-position`, `/hedge-position?positionId=` | owners list is real; candles, book, plan and lookups refuse |
| Screener | `#/liquidity` | `GET /api/liq/sources?ctx=`, `/screener?ctx=`, `/percentiles?ctx=` | live empty aggregates, zeroed not missing |
| Optimized bands | `#/bands` | `GET /api/olb/scope?ctx=`, `/values?ctx=`, `/chart?ctx=&pair=` | empty scope; the two chart refusals are distinct |
| Hedge Bot | `#/hedge` | `GET /api/hedge-attach/status?ctx=`, `/tp-owners?ctx=`; `POST /api/hedge-attach/attach`, `/detach`, `/close-tranches`, `/retry-stops`, `/resolve-close-accounting`; `POST /api/hedge/simulate` | status is a 503 with its sentence; the stored ladder renders |
| Grids | `#/grids` | `GET /api/grids`, `/pairs?ctx=`, `/fills?ctx=`, `/editability?ctx=&gridId=`, `/suggest?ctx=&symbol=`; `POST /api/grids/backtest`, `/update`, `/stop`, `/restart`, `/delete` | the list route is not served and the screen says so; pair note is live |
| Strategy Builder | `#/strategies` | `GET /api/strategy?ctx=`, `/api/strategies/gallery`, `/api/strategy/indicators`, `/api/strategy/eval?ctx=`; `POST /api/strategy/save`, `/visualize`, `/backtest`, `/api/strategies/publish`, `/vote`, `/delete` | evaluation is live; save validates and refuses; gallery is hub-sourced and empty |
| Indicators | `#/indicators` | `GET /api/strategy/indicators` | 100 indicators, 6 categories, 8 timeframes, all live |
| Settings | `#/settings` | `GET /api/license`, `/api/auth/session`, `/api/support/release-channel`, `/api/notify/routing?ctx=`, `/api/settings/export-bundle`; `POST /api/license`, `/api/license/portal`, `/api/auth/password`, `/api/notify/test`, `/api/support/release-channel`, `/api/support/self-update`, `/api/support/release-channel/refresh`, `/api/settings/import-bundle`, `/api/contexts/run-markets`, `/api/refresh-universe`, `/api/universe/preview`, `/api/venue/position-mode`; `PATCH /api/config?ctx=`, `/api/notify/routing` | licence, session and channel read live; defaults really save; the rest refuse by name |
| Diagnostics | `#/diagnostics` | `GET /api/health`, `/api/diag/ws?ctx=`, `/api/diag/export?ctx=`, `/api/diag/rate-limits?ctx=`, `/api/logs?ctx=`, `/api/state?ctx=` | socket ring buffer and core counters live; log and exports refuse |
| Marketplace | `#/marketplace` | `GET /api/marketplace/status`, `/api/marketplace/local/status`, `/api/marketplace/catalogue` | every path is the licence-gate envelope |
| Support | `#/support` | `GET /api/support/faq`, `/support/chat`, `/support/revert`, `/support/release-channel`; `POST /api/support/chat`, `/revert`, `/revert/unpin`, `/release-channel/refresh`, `/self-update`, `/api/feedback` | FAQ shelf empty, revert document live, chat and updater refuse |
| Earn | `#/earn` | `GET /api/earn`, `/api/customer/earn` | 503 licence gate; the customer mirror is not served |
| AI & credits | `#/ai` | `GET /api/ai/status`, `/api/credits`, `/api/state?ctx=` | both families are behind the deny branch; stored configuration still renders |
| Sign-in & first run | `#/login` | `GET /api/auth/session`, `/api/health`; `POST /api/auth/login`, `/password`, `/logout`; `/api/accounts`, `/api/license`, `/api/state?ctx=` | loopback install: no login exists, and the page says that instead of showing a fake form |

Screen-level status is also recorded in `spec/ui-inventory.md`.

## How the render states work

Every read goes through one function, `api()` in the core module. It never
throws, and it classifies what came back:

| `kind` | Meaning | What a screen does |
|---|---|---|
| `json` (2xx) | the route answered | render the data |
| `json` (4xx/5xx) | a written refusal envelope | render `refusal()`: status, the server's sentence, the request, and the raw JSON under a disclosure |
| `text` | a plain-sentence refusal | same, with the sentence as answered |
| `denied` | the deny branch answered `not found` as `text/plain` | same, labelled "closed by the deny branch" |
| `tail` | no content-type at all: the dispatcher's tail | labelled "not served by this build" |
| `offline` | no response arrived | labelled "no answer" |

Rules the screens follow:

- **A reading panel shows loading, then data or a refusal.** `loading()` paints
  a status line before any await, so no panel is ever a blank box.
- **An empty state is only for an empty answer.** `empty()` is never used for a
  refusal, and `show()` picks between a renderer and a refusal from `result.ok`.
- **A null is rendered as a null**, with a tooltip saying what null means
  ("nothing has been read yet"), never as `0`.
- **Every action reports its answer** in an inline log under the button that
  sent it. No click is silent, including the ones that succeed.
- **A failed screen still renders.** The router catches a render error and
  paints the failure plus the reason, so the rest of the console stays usable.

### About the browser console

The console will show `Failed to load resource` entries for the API refusals the
screens deliberately render (404/409/501/503). That is the control plane's
refusal contract, not a UI fault: a fetch that receives a non-2xx status is
logged by the browser and cannot be suppressed from JavaScript. There are no
JavaScript errors, no unhandled rejections, no missing assets, no failed
subresources, and no cross-origin requests: the smoke test asserts all of those
separately from the HTTP statuses.

## Gaps this console names rather than hides

- `GET /api/grids` (the grid list) is in the inventory and not in the rebuilt
  dispatcher. The Grids screen renders that tail answer instead of "no grids".
- `POST /api/accounts/create` does not exist in this control plane. The
  add-account form is kept and its submit shows the tail answer, because hiding
  the feature would look like a design choice instead of a missing route.
- `GET /api/auth/login` and `/api/auth/logout` are the tail; only the session
  and password routes answer.
- `GET /api/config` does not exist: the settings document is read from
  `state.settings` and written with `PATCH /api/config`.
- The per-field config validators from `spec/bot-config.md` are still open
  server-side, so the editor can store a value a live install would refuse. The
  screen says so where it matters (the save hint).
- `POST /api/support/release-channel` answers 500 when the process's data
  directory does not exist (it writes a preference file). The UI shows the
  server's own failure sentence; the fix belongs in the server.
- The Earn customer mirror (`/api/customer/earn`) and the diagnostics export and
  rate-limit routes are called by the shipped UI and are not served here.

## Testing

The screens were smoke-tested against the running control plane with headless
Edge over the DevTools protocol: each hash route was loaded, the rendered
structure and text recorded, every button on fifteen screens clicked, and the
console, exceptions and failed requests captured separately. The harness lives
outside this repository; it needs no dependency, only `msedge.exe`.
