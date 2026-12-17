# Currents Desk

Currents Desk is an independent reimplementation of a perpetual-futures
trading control plane and its decision engine. It was written by studying the
behaviour and the shipped builds of the product it reimplements; source comments
cite the material each part was derived from. It is not affiliated with or
endorsed by that product's vendor.

The visible product name is Currents Desk, following the Currents Trading Desk
Brand and Design Guide v1.0 dated 11 December 2026. The code is MIT licensed;
the Currents name and mark are not covered by MIT, as recorded in
`rebuild/ui/assets/NOTICE.md`.

## What is in the box

Two programs and one page.

| Part | Language | State |
|---|---|---|
| `rebuild/server` | TypeScript on Node 22.13 or newer, using Node's built-in type stripping and SQLite | the control plane: HTTP surface, gate chain, state document, catalogues |
| `rebuild/engine` | Go, standard library only | the decision core: stdio frame protocol and the `bands` op |
| `rebuild/ui` | one HTML file, inline styles and script, no build step | the operator interface: dashboard, bots, accounts, deals, positions, terminal, screener, bands, hedge, grids, strategy builder, indicator catalogue, settings, diagnostics, help and getting started |
| `rebuild/install.sh`, `rebuild/install.ps1` | bash, PowerShell | single-file installers, idempotent, with rollback |

The server answers most of the product's read surface, with the recorded answers
as the test. The engine speaks the protocol and implements one op. Everything else
refuses in the words the original uses, on purpose: a compatible implementation
has to answer with the same sentences, and a refusal is an answer. The interface
renders whatever the API answers, refusals included, so what it shows today is an
honest picture of what is wired.

## What it does not do

This matters more than the list above, so it is not buried:

- **No licence of any kind.** Currents Desk is free and open source. There is
  no trial lock, signed lease, attestation, licence route or exit-only mode, in
  the engine, the server or the interface. There is nothing to activate and
  nothing to phone home to. The one thing it adds to outside traffic is a
  Bybit broker ID: every request to Bybit carries the header
  `X-Referer: Jf000991`, which credits that trading volume to the project's
  Bybit broker account. It sends no keys, account data or usage data.
- **No paid-hub screens.** Earn, Marketplace, AI credits, the community
  strategy gallery and support chat depended on a vendor hub and are removed.
  Help points to the project's issue tracker instead.
- **No updater and no hub.** The signed release manifest and the hosted
  marketplace are not implemented. `install.sh` is the upgrade path.
- **Order adapters exist, but the bot cannot manage a trade yet.** The server
  has signed order adapters for Binance, Bitget, Bitunix, WEEX, BloFin and
  Aster, and the terminal order route sends real orders to them. Bybit is listed
  but has no order adapter. When the bot loop is switched on (`CURRENTS_TICK_MS`) it
  can open positions, but it does not yet place a stop-loss or take-profit, set
  leverage or margin mode, or close what it opened. Do not run the bot loop
  with real keys.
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
- **Little live data behind the screens.** The market feeds are off unless
  `CURRENTS_LIQ_FEED`, `CURRENTS_UNIVERSE` or `CURRENTS_BANDS` is set to `1`, so most trading
  screens render the API's refusal rather than a chart, an order book or a
  position.

`coverage-*.md` at the repository root records how much of the original surface is
reproduced, route by route, and `rebuild/server/README.md` states the same thing
from inside the code.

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
./install.sh                    # ~/.local/share/currents-desk, starts at login, health check
./install.sh --prefix DIR       # somewhere else
./install.sh --port 8790        # choose the port
./install.sh --no-service       # files only; start it with: currents-desk start
./install.sh --at-boot          # Linux: also start at boot, keep running after logout
./install.sh --uninstall        # stop and remove the program, keep the data folder
```

```powershell
./install.ps1                   # %LOCALAPPDATA%\currents-desk, hidden task at logon
./install.ps1 -Port 8790
./install.ps1 -NoTask
./install.ps1 -Uninstall
```

How it starts at login: a launchd agent (`com.currents.desk`) on macOS, a
systemd user service (`currents-desk.service`) on Linux, a scheduled task
(`currents-desk`) on Windows. Where none is available (a container, WSL without
systemd) it runs in the background and `currents-desk start` starts it again.

The installer stages the new files beside the old ones, swaps them, keeps the
previous copy until the new one answers `/api/health`, and puts it back if it
does not. Running it twice is a repair. It writes `desk.env` (port, paths) in
the install folder and, once, `data/install.secret`, the random secret that
seals your exchange keys on disk; keep it with the data, because keys saved
under one secret cannot be opened with another. An earlier `data/state.json`
is renamed to `data/desk.json`.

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
| `CURRENTS_DATA` | `./data/desk.json` | state file location |
| `CURRENTS_PUBLIC_ORIGIN` | unset | the address people open (`https://desk.example.com`); turns on server mode with sign-in |
| `CURRENTS_ALLOW_INSECURE_HTTP` | unset | required when the public origin is `http://` |
| `CURRENTS_LOGIN_PASSWORD`, `CURRENTS_LOGIN_PASSWORD_HASH` | unset | the sign-in password, plain or as an scrypt record; normally `data/login.hash` written by `currents-desk password` instead |
| `CURRENTS_TLS_CERT`, `CURRENTS_TLS_KEY` | unset | serve HTTPS directly with this certificate; must be set together |
| `CURRENTS_GRID_CREATE_TEST` | unset | opens the grid creation path in tests |
| `CURRENTS_VERSION` | `0.1.0` | the version the health route reports |


## Tests

Each file under `rebuild/server/test/` is a standalone program. Most replay
recorded corpus cases against a fresh settings document and compare the answer on
status, content type and JSON tree; the rest walk a route's refusal ladder
directly. There is no test runner to install.

```sh
for f in rebuild/server/test/*.test.mjs; do node --experimental-strip-types "$f"; done
```

```powershell
Get-ChildItem rebuild/server/test/*.test.mjs | ForEach-Object { node --experimental-strip-types $_.FullName }
```

One suite (`marketplace-support.test.mjs`) needs the reference data directory
that the recorded baseline came from, because the refusal it checks carries an
OS path. It stops with a sentence when the baseline does not contain that
recording, rather than passing quietly.

Against the original, when a reference build is available:

```sh
python3 harness/http_diff.py compare --base http://127.0.0.1:8792
python3 harness/engine_diff.py compare --ref /path/to/reference/currents-engine --cand rebuild/engine/currents-engine
```

## Pointing it at a fake venue

There is no venue adapter to point anywhere yet, and that is what makes this
easy: nothing in the server opens a socket except the listener. A "venue" is an
entry in the state document, and an account is a row that names one.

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

Set `CURRENTS_DATA` to a scratch path if you want to keep an experiment away
from the default location. Persistence is not implemented, so the document you
edit is the only input, and a change needs a restart to take effect.

## Architecture

```
client, curl, or the harness
        |
        v
  ui/index.html              the whole interface, one file, served by the server at /
        |
        v
  server/src/server.ts       Node listener: security headers, gates, dispatch, one writer
    http/pipeline.ts         the gate chain: target parse, Host, cross-site, cross-origin
    http/dispatch.ts         one ordered route table; order is part of the contract
    http/routes/*.ts         one module per route family, each answer citing its spec
    domain/*.ts              static content: indicator catalogue, venue registry, seed
    state/store.ts           one JSON document, seeded at boot, read through one module

  engine/  (Go)              stdio frames: 4-byte length prefix, one handshake, then ops
```

The bridge between the last two boxes is not written: the server does not start
the engine, and the engine is exercised directly by its own differential test.

## Repository layout

```
spec/            what the product does, recorded from the shipped build
harness/         the differential rigs: HTTP, engine, probes, fixtures
corpus/          recorded inputs and answers used by the tests
rebuild/         this project
  server/        the control plane
  engine/        the decision core
  ui/            the interface, one HTML file
  install.sh     the installer, and install.ps1 for Windows
  LICENSE        MIT, for this code
  NOTICE.md      what is ours and what came from the product
```

`rebuild/` never imports from `vendor/` or `ghidra-out/`. That separation is the
point of the exercise, and `rebuild/NOTICE.md` is where the line is drawn.

## Licence

MIT, for the code in `rebuild/`. See `LICENSE`.

The Currents name, the Currents mark and Currents Desk branding are owned by
Currents and are not covered by MIT; see `rebuild/ui/assets/NOTICE.md`.

The rebuild reproduces an interface: route paths, field names, numeric
constants, and the sentences the original uses when it refuses. Those are
recorded behaviour, not authored text, and `rebuild/NOTICE.md` explains why they
are treated as interface and what was deliberately left out.

## Provenance

This is an independent reimplementation, built for personal use, from behaviour
observed and recorded in `spec/`. It is not affiliated with, endorsed by, or
supported by the vendor of the product it replaces, and it is not a
redistribution of that product: no binary, no bundle, no UI asset and no prose
from it is included.

If you publish this rather than keep it, read `rebuild/NOTICE.md` first and have
somebody qualified look at the whole question. The file was written by the
person who did the work, and it is a map of where the risk sits, not legal
advice.
