# Currents Desk

Currents Desk is a free, open source desk for running trading bots on perpetual futures. It runs on your own computer or your own server, with no licence key, account, subscription or fee of any kind, and every feature is available to everyone. Everything in this repository, code and branding alike, is MIT licensed; see [LICENSE](LICENSE), [rebuild/LICENSE](rebuild/LICENSE) and [rebuild/NOTICE.md](rebuild/NOTICE.md).

The product name and visual identity follow the Currents Trading Desk Brand and Design Guide v1.0 dated 11 December 2026.

## Use at your own risk

Currents Desk can sign and send real orders to real exchanges with your API keys. It is unfinished, it is not financial advice, and you can lose money with it, including more than you meant to risk on a leveraged position. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before you give it a key, start with a small sub-account, and never give it a key that can withdraw funds. The software is provided as is, without warranty of any kind; see [LICENSE](LICENSE).

## Screenshots

Currents Desk while it is trading. These use made-up sample data, so none of the figures are real results. The Terminal, Positions and Accounts pictures come from a practice copy of Bybit that `docs/screenshots/capture-trading.cjs` runs. Every screen, on desktop and phone, is in [docs/SCREENSHOTS.md](docs/SCREENSHOTS.md).

| | |
| --- | --- |
| **Dashboard** [![Dashboard](docs/screenshots/dashboard-desktop.png)](docs/screenshots/dashboard-desktop.png) | **My bots** [![My bots](docs/screenshots/bots-desktop.png)](docs/screenshots/bots-desktop.png) |
| **Terminal** [![Terminal](docs/screenshots/terminal-desktop.png)](docs/screenshots/terminal-desktop.png) | **Create a bot** [![Create a bot](docs/screenshots/create-desktop.png)](docs/screenshots/create-desktop.png) |
| **Deals** [![Deals](docs/screenshots/deals-desktop.png)](docs/screenshots/deals-desktop.png) | **Positions and P&L** [![Positions and P&L](docs/screenshots/positions-desktop.png)](docs/screenshots/positions-desktop.png) |
| **Accounts** [![Accounts](docs/screenshots/accounts-desktop.png)](docs/screenshots/accounts-desktop.png) | **Your first trade** [![Your first trade](docs/screenshots/first-trade-desktop.png)](docs/screenshots/first-trade-desktop.png) |
| **One bot** [![One bot](docs/screenshots/bots-bot1-desktop.png)](docs/screenshots/bots-bot1-desktop.png) | **Screener** [![Screener](docs/screenshots/liquidity-desktop.png)](docs/screenshots/liquidity-desktop.png) |

On a phone:

| Dashboard | My bots | Terminal | Create a bot |
| --- | --- | --- | --- |
| [![Dashboard on a phone](docs/screenshots/dashboard-phone.png)](docs/screenshots/dashboard-phone.png) | [![My bots on a phone](docs/screenshots/bots-phone.png)](docs/screenshots/bots-phone.png) | [![Terminal on a phone](docs/screenshots/terminal-phone.png)](docs/screenshots/terminal-phone.png) | [![Create a bot on a phone](docs/screenshots/create-phone.png)](docs/screenshots/create-phone.png) |

## What this is

Currents Desk runs bots, a manual order terminal and market screens for perpetual futures on several exchanges, from one page in your browser. There is no licence check anywhere: no key, lease, account or outside service is needed to build or run it. Requests to Bybit carry the project's Bybit broker ID; see [rebuild/README.md](rebuild/README.md). No Bybit account yet? [Open one with the project's link](https://partner.bybit.com/b/JOINCURRENTS); Demo Trading is included. It is not approved for live trading or production deployment. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before running it.

## Layout

- [rebuild/README.md](rebuild/README.md): what Currents Desk does, what it does not do yet, and how to run or install it.
- [rebuild/NOTICE.md](rebuild/NOTICE.md): licence, brand and broker ID notices.
- [rebuild/ui/assets/NOTICE.md](rebuild/ui/assets/NOTICE.md): the Currents mark and how to use it.
- `rebuild/server`: TypeScript control plane on Node 22.13 or newer.
- `rebuild/engine`: Go decision core, standard library only.
- `rebuild/ui`: one self-contained HTML interface.
- `rebuild/install.sh` and `rebuild/install.ps1`: installers for Linux and Windows.

## Quick start

```sh
cd rebuild
node --experimental-strip-types server/src/server.ts
```

Then open `http://127.0.0.1:8790`. For installation and configuration, see [rebuild/README.md](rebuild/README.md).

The server tests run with `node rebuild/server/test/run.mjs`. The Go engine tests run from `rebuild/engine` with `go test ./...`.
