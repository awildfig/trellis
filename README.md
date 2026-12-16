# Currents Desk

Currents Desk is an independent, clean-room rebuild of a perpetual-futures trading control plane and decision engine, written for personal use. The code is MIT licensed; see [LICENSE](LICENSE), [rebuild/LICENSE](rebuild/LICENSE) and [rebuild/NOTICE.md](rebuild/NOTICE.md).

The product name and visual identity follow the Currents Trading Desk Brand and Design Guide v1.0 dated 11 December 2026. The Currents name, the Currents mark and Currents Desk branding are not covered by MIT; see [rebuild/ui/assets/NOTICE.md](rebuild/ui/assets/NOTICE.md).

## Screenshots

The interface uses the Currents Desk brand guide: an ink header with the Currents Desk lock-up, unboxed trading facts, paper-folder tabs, an explicit focal card on every screen, and a fixed phone tab bar. These captures come from the local-only review build with disposable data, so the blocked and exit-only banners reflect that test state.

| Desktop | Phone |
| --- | --- |
| [![Currents Desk dashboard on desktop](docs/screenshots/dashboard-desktop.png)](docs/screenshots/dashboard-desktop.png) | [![Currents Desk dashboard on a phone](docs/screenshots/dashboard-phone.png)](docs/screenshots/dashboard-phone.png) |

More views of strategy building, accounts, terminal, the indicator catalogue and sign-in are in [docs/SCREENSHOTS.md](docs/SCREENSHOTS.md).

## What this is

This public snapshot contains only the rebuild code from the signed-off revision `cccd71c05b28d1507f6e27832d019f5f2d0db518`. It does not include vendor binaries, the vendor server bundle, reverse-engineering outputs, licence tokens, recorded reference corpora or the private differential harness. It is not affiliated with, endorsed by or supported by the vendor of the product it reimplements.

The rebuild needs no vendor licence, lease, account or vendor service to build or run. It is not a 10/10 parity claim and is not approved for live trading, venue orders or production deployment. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before running it.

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
