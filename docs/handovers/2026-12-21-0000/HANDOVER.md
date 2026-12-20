# Handover 21 Dec 2026

Checkpoint: the `main` commit that added this folder, built on `a15bd2c`. No tag (cloud sessions cannot push tags).

## What happened
Stage 1 of [ROADMAP.md](../../../ROADMAP.md) was finished in PRs 43-50: Hedge bot on the six other exchanges, the live-check script, closed-trade history on the six, stop-limit removed (D-34), `liq_*` strategy rules, the exchange readiness machine, the history-scrub script and rehearsal, and a brand pass with fresh screenshots.

## Open
- G-15: the four "need" test files. The owner was asked whether to delete them (recommended yes). Deleting needs the owner's go.
- Stage 2: the owner's live sitting (Mac and PC, demo keys for Bybit, Binance, Bitget and BloFin, about 2 hours). Asked 21 Dec.
- The release draft v1.0.0 still holds files from before PR 40; refresh it in Stage 2 with `scripts/release-draft.sh`.

## Facts a successor needs
- Endpoint shapes added for the six (partial stops, closed-trade history) come from public docs and are unchecked live; the live sitting checks them.
- The scrub rules file is private and lives outside the repository; the script prints usage without it.
- `domain/readiness.ts` is where an exchange moves to key-checked after a green live run, with its evidence path.

## Next
[NEXT.md](../../../NEXT.md), first open item.
