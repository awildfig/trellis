# Trellis

Trellis is a perpetual-futures trading desk that runs on your own
computer: a control plane that serves the API and the interface, and a decision
engine that the bots ask before they trade.

The visible product name is Trellis, following the Currents Trading Desk
Brand and Design Guide v1.0 dated 11 December 2026. Everything here, code and
branding, is MIT licensed.

## What is in the box

Two programs and one page.

| Part | Language | State |
|---|---|---|
| `rebuild/server` | TypeScript on Node 22.13 or newer, using Node's built-in type stripping and SQLite | the control plane: HTTP surface, gate chain, state document, catalogues |
| `rebuild/engine` | Go, standard library only | the decision core: stdio frame protocol and the `bands` op |
| `rebuild/ui` | one HTML file, inline styles and script, no build step | the operator interface: dashboard, bots, accounts, deals, positions, terminal, screener, bands, hedge, grids, strategy builder, indicator catalogue, settings, diagnostics, help and getting started |
| `rebuild/install.sh`, `rebuild/install.ps1` | bash, PowerShell | single-file installers, idempotent, with rollback |

The server answers most read routes. The engine speaks its frame protocol and
implements the ops the bots need. Anything that is not built yet refuses with a
sentence that says so, rather than pretending to work. The interface renders
whatever the API answers, refusals included, so what it shows today is an honest
picture of what is wired.

## What it does not do

This matters more than the list above, so it is not buried:

- **No licence of any kind.** Trellis is free and open source. There is
  no trial lock, signed lease, attestation, licence route or exit-only mode, in
  the engine, the server or the interface. There is nothing to activate and
  nothing to phone home to. The one thing it adds to outside traffic is a
  Bybit broker ID: every request to Bybit carries the header
  `X-Referer: Jf000991`, which credits that trading volume to the project's
  Bybit broker account. Bitget and BloFin have broker slots in
  `server/src/exchange-brokers.ts`; they are empty today, so nothing is sent,
  and any ID filled in there will be listed here. It sends no keys, account
  data or usage data.
- **No hosted services.** There is no earn screen, marketplace, AI credits,
  community strategy gallery or support chat, because each would need a hosted
  service. Help points to the project's issue tracker instead.
- **No updater and no hub.** The signed release manifest and the hosted
  marketplace are not implemented. `install.sh` is the upgrade path.
- **Manual trading works on Bybit only.** Connect a Bybit Demo or Bybit
  account on the Accounts screen; the key is checked with Bybit first, and a
  key that can withdraw is refused. The Terminal previews every order before
  it is sent, sets leverage, and attaches a stop and target to the position.
  Positions can be closed, halved or have their stop changed. Orders and
  account connections are state machines with named states and allowed moves
  (`server/src/trading/lifecycle.ts`), and every order is written to
  `data/manual-orders.json` before it is sent, so a lost answer is looked up
  rather than sent twice. The other exchanges have signed order adapters but
  are not offered for connecting yet.
- **Bots look after their own trades.** Averaging bots, strategy bots,
  TradingView signal bots and the liquidation scalper all run on one deal
  engine (`server/src/runtime/deal-manager.ts`): entry, averaging orders, a
  stop and target placed on the exchange, close, and the booked result. Grids
  and the Hedge bot have their own engines. An older scalper loop
  (`TRELLIS_TICK_MS`) is still in the code but is off and not offered in the
  app; it opens positions without a stop, so do not switch it on with real keys.
- **Partial persistence.** Settings, deal books, pending submits, protective
  orders and the encrypted key store are written to `data/` and survive a
  restart. Bots and several saves are not implemented and say so.
- **Two ways to run it.** Installed for one computer, it listens only on
  127.0.0.1 with no sign-in, and refuses any other address. Installed as a
  server (`--server`, or Docker), it needs a password for every page and call;
  see "Run it on a server" in the root README and `server/src/http/auth.ts`.
  Either way, browser requests are accepted only from the desk's own page.
- **No liquidation history.** The print archive only fills from a live feed.
  There is no endpoint to backfill it, so a fresh install starts empty.
- **Live market data is on by default.** The Screener's liquidation feed
  (Bybit, Binance and OKX public streams) and the pair list start with the
  server. `TRELLIS_LIQ_FEED=0` or `TRELLIS_UNIVERSE=0` switches one off, and
  `TRELLIS_OFFLINE=1` switches both off (the tests run that way).
- **Liquidation bands read Bybit's public candles.** A bot set to start "past
  the liquidation band" works out its pair's band from Bybit's public price
  history, whichever exchange it trades on, and only while it is switched on.
  `TRELLIS_BANDS=0` switches bands off.
- **Bybit is fully checked; six more exchanges are in preview.** Binance,
  Bitget, Bitunix, BloFin, Aster and WEEX can be connected in Accounts. Bots,
  grids and trading by hand work on them (the Hedge bot stays on Bybit). They
  pass the same checks as Bybit against practice copies, and their public
  price and pair reads have been checked against the real exchanges, but no
  order has been placed on them with a real key yet. They are marked "Preview"
  everywhere and are at your own risk. `TRELLIS_PREVIEW_EXCHANGES=0` hides them.

`rebuild/server/README.md` lists what the server implements and what is still
open.

## Requirements

- To install: nothing. The installer uses Node 22.13 or newer if you have it and
  otherwise downloads Node 22 into the install folder. Each release archive
  carries a prebuilt engine for its system, so Go is not needed.
- To develop: Node 22.13 or newer with built-in SQLite, and Go 1.24 or newer to
  build the engine.

## Install

See "Install" in the [root README](../README.md) for the one-line install on
macOS, Linux and Windows. From a release archive or a checkout:

```sh
./install.sh                    # ~/.local/share/trellis, starts at login, health check
./install.sh --prefix DIR       # somewhere else
./install.sh --port 8790        # choose the port
./install.sh --no-service       # files only; start it with: trellis start
./install.sh --at-boot          # Linux: also start at boot, keep running after logout
./install.sh --uninstall        # stop and remove the program, keep the data folder
```

```powershell
./install.ps1                   # %LOCALAPPDATA%\trellis, hidden task at logon
./install.ps1 -Port 8790
./install.ps1 -NoTask
./install.ps1 -Uninstall
```

How it starts at login: a launchd agent (`com.currents.trellis`) on macOS, a
systemd user service (`trellis.service`) on Linux, a scheduled task
(`trellis`) on Windows. Where none is available (a container, WSL without
systemd) it runs in the background and `trellis start` starts it again.

The installer stages the new files beside the old ones, swaps them, keeps the
previous copy until the new one answers `/api/health`, and puts it back if it
does not. Running it twice is a repair. It writes `trellis.env` (port, paths) in
the install folder and, once, `data/install.secret`, the random secret that
seals your exchange keys on disk; keep it with the data, because keys saved
under one secret cannot be opened with another. An earlier `data/state.json`
is renamed to `data/trellis.json`.

The double-click installers in `rebuild/packaging/` wrap the same files and the
same `install.sh`/`install.ps1`: the Mac app and the Linux menu entry run
`packaging/launcher.sh`, which sets the desk up for whoever opens it (and again
when a newer package is installed) and then opens it; the Windows setup
(Inno Setup, per user) runs `install.ps1` and adds Start menu shortcuts and an
entry in Settings > Apps. To sign them later, set `MAC_SIGN_IDENTITY` for
`packaging/mac/build-app.sh` and pass `/DSignTool=…` to the Inno Setup compiler.

Releases are built by `rebuild/release.sh` (every system and processor from one
Linux machine, since the engine is pure Go) and published by
`.github/workflows/release.yml` when a `v*` tag is pushed, as a draft that a
maintainer publishes by hand. Every release is installed and uninstalled on
Linux, macOS and Windows by `.github/workflows/install-test.yml` first, and the
same test runs on every pull request.

## Run it from a checkout

```sh
cd rebuild/server
PORT=8790 node --experimental-strip-types src/server.ts
```

Then `curl http://127.0.0.1:8790/api/health` and open the same address in a
browser for the shell page.

Configuration is read from the environment once, at boot, and a contradictory
combination stops the process with a sentence rather than half working.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8790` | listen port |
| `HOST` | `127.0.0.1` | listen address |
| `TRELLIS_DATA` | `./data/trellis.json` | state file location |
| `TRELLIS_PUBLIC_ORIGIN` | unset | the address people open (`https://trellis.example.com`); turns on server mode with sign-in |
| `TRELLIS_ALLOW_INSECURE_HTTP` | unset | required when the public origin is `http://` |
| `TRELLIS_LOGIN_PASSWORD`, `TRELLIS_LOGIN_PASSWORD_HASH` | unset | the sign-in password, plain or as an scrypt record; normally `data/login.hash` written by `trellis password` instead |
| `TRELLIS_TLS_CERT`, `TRELLIS_TLS_KEY` | unset | serve HTTPS directly with this certificate; must be set together |
| `TRELLIS_GRID_CREATE_TEST` | unset | opens the grid creation path in tests |
| `TRELLIS_VERSION` | `0.1.0` | the version the health route reports |


## Tests

From the repository root:

```sh
node rebuild/server/test/run.mjs              # every server test file, one process each
node rebuild/server/test/run.mjs execution    # only files whose name matches
```

Each file under `rebuild/server/test/` is a standalone program; there is no
test runner to install. A few files need fixture directories that are not in
this repository yet; the runner lists them as unavailable instead of failing.

The engine tests run with `go test ./...` from `rebuild/engine`.

## Pointing it at a fake venue

To try the account-dependent screens without real keys, add an account with no
credentials. A "venue" is an entry in the state document, and an account is a
row that names one.

Add an account to the seed document, `rebuild/server/src/state/seed-settings.json`:

```json
"accounts": [
  { "id": "fake-1", "venue": "bybit", "contextId": "env:futures", "label": "Fake Bybit" }
]
```

Restart the server. `GET /api/accounts` now lists one account, `activeId` is
that account's id, and the routes that check for a connected account take the
other branch: `POST /api/bots/create` moves from the "no exchange account"
refusal to the "not implemented" one. No credentials are read, nothing is
signed, and no request leaves the machine.

The `venue` value has to be one of the seven ids in
`rebuild/server/src/domain/venues.ts`, because the registry is what the
capability checks read. `contextId` has to exist in the seed document's
`contexts` map; on a fresh seed that is `env:futures`.

Set `TRELLIS_DATA` to a scratch path if you want to keep an experiment away
from the default location. The seed document is read at boot, so a change needs
a restart to take effect.

## Architecture

```
browser or curl
        |
        v
  ui/index.html              the whole interface, one file, served by the server at /
        |
        v
  server/src/server.ts       Node listener: security headers, gates, dispatch, one writer
    http/pipeline.ts         the gate chain: target parse, Host, cross-site, cross-origin
    http/dispatch.ts         one ordered route table; order is part of the contract
    http/routes/*.ts         one module per route family
    domain/*.ts              static content: indicator catalogue, venue registry, seed
    state/store.ts           one JSON document, seeded at boot, read through one module

  engine/  (Go)              stdio frames: 4-byte length prefix, one handshake, then ops
```

The server starts the engine as a child process and talks to it through
`server/src/engine/` (see the README there).

## Repository layout

```
rebuild/
  server/        the control plane
  engine/        the decision core
  ui/            the interface, one HTML file
  install.sh     the installer, and install.ps1 for Windows
  LICENSE        MIT, for this code
  NOTICE.md      licence, brand and broker ID notices
```

## Licence

MIT, for everything in this repository, the Currents name, mark and branding
included. See `LICENSE`. There is no fee, paid tier or licence key of any kind.
