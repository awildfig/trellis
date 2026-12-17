# Currents Desk

Currents Desk is a free, open source desk for running trading bots on perpetual futures. It runs on your own computer, needs no licence key, account or subscription, and every feature is available to everyone. The code is MIT licensed; see [LICENSE](LICENSE), [rebuild/LICENSE](rebuild/LICENSE) and [rebuild/NOTICE.md](rebuild/NOTICE.md).

The product name and visual identity follow the Currents Trading Desk Brand and Design Guide v1.0 dated 11 December 2026. The Currents name, the Currents mark and Currents Desk branding are not covered by MIT; see [rebuild/ui/assets/NOTICE.md](rebuild/ui/assets/NOTICE.md).

## Use at your own risk

Currents Desk can sign and send real orders to real exchanges with your API keys. It is unfinished, it is not financial advice, and you can lose money with it, including more than you meant to risk on a leveraged position. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before you give it a key, start with a small sub-account, and never give it a key that can withdraw funds. The software is provided as is, without warranty of any kind; see [LICENSE](LICENSE).

## Screenshots

Currents Desk while it is trading. These use made-up sample data, so none of the figures are real results. Every screen, on desktop and phone, is in [docs/SCREENSHOTS.md](docs/SCREENSHOTS.md).

| | |
| --- | --- |
| **Dashboard** [![Dashboard](docs/screenshots/dashboard-desktop.png)](docs/screenshots/dashboard-desktop.png) | **My bots** [![My bots](docs/screenshots/bots-desktop.png)](docs/screenshots/bots-desktop.png) |
| **Terminal** [![Terminal](docs/screenshots/terminal-desktop.png)](docs/screenshots/terminal-desktop.png) | **Create a bot** [![Create a bot](docs/screenshots/create-desktop.png)](docs/screenshots/create-desktop.png) |
| **Deals** [![Deals](docs/screenshots/deals-desktop.png)](docs/screenshots/deals-desktop.png) | **Positions and P&L** [![Positions and P&L](docs/screenshots/positions-desktop.png)](docs/screenshots/positions-desktop.png) |
| **One bot** [![One bot](docs/screenshots/bots-bot1-desktop.png)](docs/screenshots/bots-bot1-desktop.png) | **Screener** [![Screener](docs/screenshots/liquidity-desktop.png)](docs/screenshots/liquidity-desktop.png) |

On a phone:

| Dashboard | My bots | Terminal | Create a bot |
| --- | --- | --- | --- |
| [![Dashboard on a phone](docs/screenshots/dashboard-phone.png)](docs/screenshots/dashboard-phone.png) | [![My bots on a phone](docs/screenshots/bots-phone.png)](docs/screenshots/bots-phone.png) | [![Terminal on a phone](docs/screenshots/terminal-phone.png)](docs/screenshots/terminal-phone.png) | [![Create a bot on a phone](docs/screenshots/create-phone.png)](docs/screenshots/create-phone.png) |

## What this is

This public snapshot contains only the rebuild code from the signed-off revision `cccd71c05b28d1507f6e27832d019f5f2d0db518`. It does not include vendor binaries, the vendor server bundle, reverse-engineering outputs, recorded reference corpora or the private differential harness. It is not affiliated with, endorsed by or supported by the vendor of the product it reimplements.

There is no licence check anywhere: no key, lease, account or outside service is needed to build or run it. Requests to Bybit carry the project's Bybit broker ID; see [rebuild/README.md](rebuild/README.md). It is not a 10/10 parity claim and is not approved for live trading, venue orders or production deployment. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before running it.

## Layout

- [rebuild/README.md](rebuild/README.md): what the rebuild does, what it deliberately does not do, and how to run or install it.
- [rebuild/NOTICE.md](rebuild/NOTICE.md): what is original to this rebuild and which interface details came from the product.
- [rebuild/REBRAND.md](rebuild/REBRAND.md): the Currents Desk naming decision, the brand surfaces adopted and the internal compatibility strings that remain.
- [rebuild/ui/assets/NOTICE.md](rebuild/ui/assets/NOTICE.md): the Currents brand assets and their licence.
- `rebuild/server`: TypeScript control plane on Node 22.13 or newer.
- `rebuild/engine`: Go decision core, standard library only.
- `rebuild/ui`: one self-contained HTML interface.
- `rebuild/install.sh` and `rebuild/install.ps1`: installers for Linux and Windows.

## Limits

Signed off for the verified scope of this rebuild at the revision above. This is not a 10/10 parity claim and is not approved for live trading, venue orders or production deployment. Much of the original control surface is implemented or refuses in the recorded interface wording; several trading, account, protection and venue paths remain incomplete. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before running it.

Some internal strings still use inherited names from the signed-off snapshot for compatibility. See [rebuild/REBRAND.md](rebuild/REBRAND.md) for the remaining technical naming.

## Quick start

```sh
cd rebuild
node --experimental-strip-types server/src/server.ts
```

Then open `http://127.0.0.1:8790`. For installation and configuration, see [rebuild/README.md](rebuild/README.md).

The Go engine tests run from `rebuild/engine` with `go test ./...`.
