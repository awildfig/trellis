# Currents Desk

Currents Desk is a free, open source desk for running trading bots on perpetual futures. It runs on your own computer, needs no licence key, account or subscription, and every feature is available to everyone. The code is MIT licensed; see [LICENSE](LICENSE), [rebuild/LICENSE](rebuild/LICENSE) and [rebuild/NOTICE.md](rebuild/NOTICE.md).

The product name and visual identity follow the Currents Trading Desk Brand and Design Guide v1.0 dated 11 December 2026. The Currents name, the Currents mark and Currents Desk branding are not covered by MIT; see [rebuild/ui/assets/NOTICE.md](rebuild/ui/assets/NOTICE.md).

## Screenshots

The desk while it is trading. These captures use made-up sample data (one account, three open deals, twelve closed trades), so none of the figures are real results.

| Desktop | Phone |
| --- | --- |
| [![Dashboard while trading, desktop](docs/screenshots/dashboard-desktop.png)](docs/screenshots/dashboard-desktop.png) | [![Dashboard while trading, phone](docs/screenshots/dashboard-phone.png)](docs/screenshots/dashboard-phone.png) |
| [![Deals, desktop](docs/screenshots/deals-desktop.png)](docs/screenshots/deals-desktop.png) | [![Positions and P&L, phone](docs/screenshots/positions-phone.png)](docs/screenshots/positions-phone.png) |
| [![Terminal, desktop](docs/screenshots/terminal-desktop.png)](docs/screenshots/terminal-desktop.png) | [![Terminal, phone](docs/screenshots/terminal-phone.png)](docs/screenshots/terminal-phone.png) |

My bots, a single bot, Create a bot, the screener and the fresh-install screens are in [docs/SCREENSHOTS.md](docs/SCREENSHOTS.md).

## What this is

This public snapshot contains only the rebuild code from the signed-off revision `cccd71c05b28d1507f6e27832d019f5f2d0db518`. It does not include vendor binaries, the vendor server bundle, reverse-engineering outputs, recorded reference corpora or the private differential harness. It is not affiliated with, endorsed by or supported by the vendor of the product it reimplements.

There is no licence check anywhere: no key, lease, account or outside service is needed to build or run it. It is not a 10/10 parity claim and is not approved for live trading, venue orders or production deployment. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before running it.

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
