# Trellis

An independent, clean-room rebuild of a perpetual-futures trading control plane and decision engine, written for personal use. The code is MIT licensed; see [LICENSE](LICENSE) and [rebuild/NOTICE.md](rebuild/NOTICE.md).

This public snapshot contains only the rebuild code from the signed-off revision `cccd71c05b28d1507f6e27832d019f5f2d0db518`. It does not include vendor binaries, the vendor server bundle, reverse-engineering outputs, licence tokens, recorded reference corpora or the private differential harness. It is not affiliated with, endorsed by or supported by the vendor of the product it reimplements.

## Layout

- [rebuild/README.md](rebuild/README.md): what the rebuild does, what it deliberately does not do, and how to run or install it.
- [rebuild/NOTICE.md](rebuild/NOTICE.md): what is original to this rebuild and which interface details came from the product.
- [rebuild/REBRAND.md](rebuild/REBRAND.md): the working-title names and decisions still pending before a standalone brand is chosen.
- `rebuild/server`: TypeScript control plane on Node 22.13 or newer.
- `rebuild/engine`: Go decision core, standard library only.
- `rebuild/ui`: one self-contained HTML interface.
- `rebuild/install.sh` and `rebuild/install.ps1`: installers for Linux and Windows.

## Status

Signed off for the verified scope of this rebuild at the revision above. This is not a 10/10 parity claim and is not approved for live trading, venue orders or production deployment. Much of the original control surface is implemented or refuses in the recorded interface wording; several trading, account, protection and venue paths remain incomplete. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before running it.

The rebuild needs no vendor licence, lease, account or vendor service to build or run. Some internal strings still use the inherited working-title names from the signed-off snapshot; see [rebuild/REBRAND.md](rebuild/REBRAND.md) for the rename checklist.

## Quick start

```sh
cd rebuild
node --experimental-strip-types server/src/server.ts
```

Then open `http://127.0.0.1:8790`. For installation and configuration, see [rebuild/README.md](rebuild/README.md).

The Go engine tests run from `rebuild/engine` with `go test ./...`.
