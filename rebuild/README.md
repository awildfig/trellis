# Trellis

Trellis is a perpetual-futures trading desk that runs on your own
computer: a control plane that serves the API and the interface, and a decision
engine that the bots ask before they trade.

The visible product name is Trellis, following the Currents Trading Desk
Brand and Design Guide v1.0 dated 11 December 2026.

## What is in the box

Two programs and one page.

| Part | Language | State |
|---|---|---|
| `rebuild/server` | TypeScript on Node 22.13 or newer, using Node's built-in type stripping and SQLite | the control plane: HTTP surface, gate chain, state document, catalogues |
| `rebuild/engine` | Go, standard library only | the decision core: a stdio frame protocol and the liquidation-band, trigger, hedge and lifecycle decisions |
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
- **No automatic updates and no hub.** Nothing updates by itself, and there is
  no hosted marketplace. `trellis update` downloads the latest release, checks
  it against its published SHA-256 list, swaps it in and rolls back if it does
  not start.
- **Manual trading.** Connect a Bybit Demo or Bybit
  account on the Accounts screen; the key is checked with Bybit first, and a
  key that can withdraw is refused. The Terminal previews every order before
  it is sent, sets leverage, and attaches a stop and target to the position.
  Positions can be closed, halved or have their stop changed. Orders and
  account connections are state machines with named states and allowed moves
  (`server/src/trading/lifecycle.ts`), and every order is written to
  `data/manual-orders.json` before it is sent, so a lost answer is looked up
  rather than sent twice. The six other exchanges work the same way in
  preview (below). A key that can withdraw is refused on every exchange that
  says so; Bitunix, BloFin and Aster do not say, so the desk tells you to check
  that yourself.
- **Bots look after their own trades.** Averaging bots, strategy bots,
  TradingView signal bots, the liquidation scalper and the liquidation bands
  bot all run on one deal engine (`server/src/runtime/deal-manager.ts`): entry, averaging orders, a
  stop and target placed on the exchange, close, and the booked result. Grids
  and the Hedge bot have their own engines. The older one-per-account scalper
  loop is retired: the server never starts it, and an old one can only be
  switched off and deleted. For a saved deal, use Positions and P&L to close
  the position and cancel its waiting orders. Then verify and archive it in Deals.
- **Top Ten paper replay.** Replay timestamped paper quotes or test Bybit
  minute histories locally. Under Create a bot, open Top Ten paper replay
  to inspect a historical results file. [Run a replay](../docs/verification/TOP-TEN-PAPER.md).
- **Cruiser scans Bybit USDT perpetuals for short reversals.** Add it under
  Create a bot → Ready-made bots. It starts off. Switch it on with a Bybit
  Futures account in regular cross margin. It uses 10× leverage and posts 2%
  of current account equity as margin per entry, rounded to the exchange step.
  It scans closed one-minute candles and only enters markets that allow 10×.
  Each short has four take-profit levels and a stop. Pausing stops new entries
  while the desk continues to manage open trades. Open Cruiser under My bots
  to see scan progress, positions and exchange-reported results.
- **The Manual bot looks after your trades.** On Bybit it listens to the private
  feed, with polling as a fallback, and can split targets and trail a stop.
  It polls BloFin Demo in standard hedge mode for one stop and one target. The
  bot preserves user orders and leaves other bots' trades alone. Settings export
  includes the Manual bot and import creates it switched off.
- **Automated bots can split take profit on Bybit.** Averaging, strategy,
  TradingView and liquidation bots use the same execution rules. Earlier
  targets are reduce-only limit orders. The position stop remains in place.
- **Everything is kept on disk.** Settings, bots, deal books, grids, hedges,
  pending submits, protective orders and the encrypted key store are written to
  the data folder and survive a restart. One Trellis server can use a folder at
  a time. This lock is released when the server exits.
- **Two ways to run it.** Installed for one computer, it listens only on
  127.0.0.1 with no sign-in, and refuses any other address. Installed as a
  server (`--server`, or Docker), it needs a password for every page and call;
  see "Run it on a server" in the root README and `server/src/http/auth.ts`.
  Either way, browser requests are accepted only from the desk's own page.
- **Liquidation percentiles learn from the live feed.** An entry can use a
  dollar total, a percentile threshold or both. Thresholds require at least 30
  measured prints on the chosen feed, pair and side. The sample warms up again
  after a restart. QFL and Resistance Fade check closed candles in the Screener.
- **Background market data is opt-in.** Set `TRELLIS_LIQ_FEED=1` for public
  liquidation feeds, `TRELLIS_UNIVERSE=1` for automatic public pair refreshes,
  or `TRELLIS_BANDS=1` for Bybit liquidation-band candles.
  `TRELLIS_OFFLINE=1` takes precedence over these background settings.
- **Bybit comes first; six more exchanges are in preview.** Everything on Bybit
  is checked against a practice copy of it, and the check on Bybit's own Demo
  Trading comes before the first release. Binance,
  Bitget, Bitunix, BloFin, Aster and WEEX can be connected in Accounts. Bots,
  grids, the Hedge bot and trading by hand work on them. They
  pass the same checks as Bybit against practice copies, and the public
  price and pair reads of all but Binance have been checked against the real
  exchanges, but no order has been placed on them with a real key yet. They are marked "Preview"
  everywhere and are at your own risk. `TRELLIS_PREVIEW_EXCHANGES=0` hides them.

[server/README.md](server/README.md) lists what the server implements and what is still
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
./install.sh --server https://trellis.example.com   # a server desk with a password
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
the install folder, `install.state` (how far the last run got) and, once, `data/install.secret`, the random secret that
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

The install folder has to be its own: a folder that already holds something else
is refused, because an update replaces and an uninstall removes the program
inside it. A second copy in another folder needs `--no-service` (`-NoTask`) and
its own port, and leaves the first copy's login service alone.

Releases are built on the maintainer's own computer by
`scripts/release-draft.sh`, which runs `rebuild/release.sh` (every system and
processor from one Linux or macOS machine, since the engine is pure Go), uploads
the files to a draft and writes the checksum list; a maintainer publishes the
draft by hand. The workflows in `.github/workflows/` describe the same build and
an install test on each system, but the project has no GitHub-hosted runners, so
they are not what a release is checked by. See
[docs/operations/INFRASTRUCTURE.md](../docs/operations/INFRASTRUCTURE.md).

## Run it from a checkout

```sh
(cd rebuild/engine && CGO_ENABLED=0 go build -o trellis-engine .)   # once
cd rebuild/server
PORT=8790 node --experimental-strip-types src/server.ts
```

Then `curl http://127.0.0.1:8790/api/health` and open the same address in a
browser for the desk.

Configuration is read from the environment once, at boot, and a contradictory
combination stops the process with a sentence rather than half working.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8790` | listen port |
| `HOST` | `127.0.0.1` | listen address |
| `TRELLIS_DATA` | `./data/trellis.json` | state file location |
| `TRELLIS_PUBLIC_ORIGIN` | unset | the address people open (`https://trellis.example.com`); turns on server mode with sign-in |
| `TRELLIS_ALLOW_INSECURE_HTTP` | unset | required when the public origin is `http://` |
| `TRELLIS_LOGIN_PASSWORD`, `TRELLIS_LOGIN_PASSWORD_HASH` | unset | the sign-in password, plain or as an scrypt record; normally `data/login.hash` written by `trellis password` instead. The scrypt record wins over that file, and the file wins over the plain password |
| `TRELLIS_TLS_CERT`, `TRELLIS_TLS_KEY` | unset | serve HTTPS directly with this certificate; must be set together |
| `TRELLIS_VERSION` | the one in `server/package.json` | the version the desk shows and the health route reports; the installer sets it |
| `TRELLIS_BOTS` | on | `0` stops the server looking after bots, grids and hedges |
| `TRELLIS_LIQ_FEED`, `TRELLIS_UNIVERSE`, `TRELLIS_BANDS` | off | `1` enables the selected public-data worker |
| `TRELLIS_OFFLINE` | unset | `1` disables those three background workers even if enabled individually |
| `TRELLIS_PREVIEW_EXCHANGES` | on | `0` hides the six preview exchanges |
| `TRELLIS_SECRET` | `install.secret` beside the data file | the secret that seals exchange keys |
| `TRELLIS_ACCOUNTS` | `accounts.json` beside the data file | where the sealed exchange keys are kept |
| `TRELLIS_ORDER_TIMEOUT_MS` | unset | how long one request to an exchange may take |
| `TRELLIS_BANDS_MAX_CANDLES` | `12000` | most candles kept per pair for the bands |
| `TRELLIS_ENGINE_BIN` | `engine/trellis-engine` | the decision core; its other `TRELLIS_ENGINE_` settings are in [server/src/engine/README.md](server/src/engine/README.md) |

Setting `TRELLIS_LOGIN_PASSWORD` or its hash also turns on server mode, so it
needs `TRELLIS_PUBLIC_ORIGIN` too.

`TRELLIS_<EXCHANGE>_REST` and the feed addresses such as `TRELLIS_BYBIT_WS` point
the desk at a practice copy; leave them unset for real use. The installers also
read `TRELLIS_NODE` (the Node to use), `TRELLIS_REPO` and `TRELLIS_RELEASE_BASE`
(where to download from), and `install.sh` reads `TRELLIS_PREFIX`.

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

## Pointing it at a practice exchange

To try every screen without real keys, run the practice Bybit that the tests
use and point the server at it. It keeps orders, positions and balances in
memory and never reaches a real exchange.

```sh
cd rebuild/server
node test/fake-bybit/server.mjs 8799 &
TRELLIS_OFFLINE=1 TRELLIS_BYBIT_REST=http://127.0.0.1:8799 \
  TRELLIS_DATA=/tmp/trellis-try/trellis.json node --experimental-strip-types src/server.ts
```

In Accounts, connect Bybit, Demo, with key `FAKEKEY0000000001` and secret
`FAKESECRET00000000000000000000001`. To see liquidations too, start
`test/fake-liq/server.mjs 8797`, drop `TRELLIS_OFFLINE=1`, and add
`TRELLIS_BYBIT_WS=ws://127.0.0.1:8797`; push one with
`curl -X POST 127.0.0.1:8797/push -d '{"s":"ETHUSDT","S":"Buy","v":"20","p":"3000"}'`.
`docs/screenshots/capture-bots.cjs` (from the repository root, with Playwright) does all of this and takes the screenshots.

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
  packaging/     the double-click installers (.dmg, setup .exe, .deb)
  docker/        the container's start script, used by the root Dockerfile
  LICENSE        MIT, for this code
  NOTICE.md      licence, brand and broker ID notices
```

## Licence

Trellis code, the Currents name, mark and branding use the [MIT licence](LICENSE).
See the [third-party notices](NOTICE.md) for bundled software.
