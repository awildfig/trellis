# Live sitting: extra checks from the 21-22 Dec audit

Ten agents read the code against the exchanges' public documents (PR 54). Everything they fixed is proven on practice
copies only. These are the things only a real exchange can settle. Run them after the rows in
[VERIFICATION.md](VERIFICATION.md); write what the exchange answered next to each. A surprise becomes a failing
practice-copy test first, then a fix (Stage 3).

## Bybit Demo (first)
- A bot's first order: the stop is on the position straight after the fill (D-35), then moves to the exact distance.
- A closed bot trade shows the exchange's own result. If a trade can be left open more than seven days, check it too.
- Hedge step stop: when it fires, Untriggered → Triggered → Filled keeps the same order id and our id; a cancelled one reads Deactivated.
- How many conditional orders one pair accepts (believed about 10): a hedge with many small steps can reach it.
- A reduce-only market close worth under 5 USDT (a part fill can leave one): accepted or refused?
- An order more than seven days old: still found by our id in order history with no start time?
- Moving a hedge step's stop puts the new stop on before the old comes off: are two part-size stops that briefly add up to more than the position accepted?
- Partly close the main position of a running Hedge bot. Check that only the hedge is reduced proportionally and its stop is resized. Restart during the resize and check the same order is reconciled once. Record how the exchange handles the old and new stops overlapping.
- `trellis stop` just after a bot opens: the position has its stop, and the restart carries on the same trade with no second order.
- Close half of a position already at the smallest size; the sentence shown matches Bybit's position list.
- A bot's page shows its trade within about six seconds of opening.

## Binance Demo
- Place and cancel a resting ETHUSDT limit order; the order id in Trellis matches Binance's to the last digit (19-digit ids).
- Whole-side stop: place, change, remove, let one fire. `workingType` reads MARK_PRICE; `actualOrderId` is filled in after firing.
- Cancelling a stop that already fired: expected answer -2011. A second whole-side stop on one side: expected -4130.
- The demo host serves `/fapi/v1/accountConfig` and the algo-order routes (`algoOrder`, `openAlgoOrders`).
- Closing a position worth under 5 USDT in hedge mode (does -4164 appear?). Cancel-all does not falsely say orders remain.

## Bybit Demo: Manual bot
- Switch it on; its page says "Listening to the exchange live". Open a small market trade in Bybit's own app: both levels appear, and the page shows how long it took (aim: under a second).
- Open one with your own stop attached: yours stays, only the take profit is added. Repeat with a stop on part of the position.
- Add to the trade: both levels move. Drag the stop on Bybit's chart: it stays where you put it.
- Two-sided mode: a long and a short on one pair each get their own levels.
- Three levels: both earlier orders show on Bybit as reduce-only. Let the first fill: the stop moves just past the entry (aim: under a second). Close the trade by hand: the waiting orders are gone.
- Close and reopen the same side at a different size and entry. The replacement has its own stop and correctly sized split orders. Record separate order IDs and sizes for each position.
- Close the trade: the result shows on the bot's page. Leave it on for ten minutes with no trades: the feed is still up.
- `openTime` on a position is this trade's opening time, not the pair's first ever.

## Bybit Demo: ready-made strategies

- Leave a ready-made bot on Demo until its short rule qualifies on a closed candle. Confirm the order is short and the stop is above entry. Record the time and order evidence. Keep this row pending if the signal has yet to occur.

## Bybit Demo: automated exits and Hedge

- Split exits: record the earlier reduce-only targets and the native stop. Confirm a complete earlier target moves the configured break-even stop. Restart between a partial fill and reconciliation and check remaining quantities.
- Check custom levels, timed adds and ATR plans at minimum size. When using funding adjustment, compare the reported settlement and target against the signed transaction log for the position's side.
- Confirm the entry's execution sequence identifies the managed position before enabling automatic hedging on its pair. Record the managed position identity, the target hand-off and restoration. Close and reopen the main side and confirm the previous hedge leaves the new position alone.
- Shift a grid by one step. Confirm its old entry is cancelled before the new one rests. Confirm a partial fill contributes to the whole-grid loss limit and Restart starts from a fresh P&L baseline.

## Bitget Demo
- Account type first: a unified demo account is refused by design; a classic one must connect. Note what the signed `/api/v3/account/settings` answers.
- What `authorities` lists for a demo key, and whether a futures-only key may read `/api/v2/spot/account/info` (if not, connecting fails).
- Stops: is our `clientOid` echoed in the pending and history lists; `planStatus` word (`live` or `not_trigger`); what a second `pos_loss` on one side does.
- A cancelled order still listed for a moment (would show as "still open").
- Order detail: is `tradeSide` filled in for two-sided orders. Closed trades: does `startTime` filter by open or close time.

## BloFin Demo
- Standard hedge mode with Multi-Position off: open both sides manually, then check each side's independent stop and one target. Edit a target yourself and verify Trellis preserves it. Close and reopen that side and verify the old orders retire without affecting the new position.
- Leverage on a cross and on an isolated account: the rows `batch-leverage-info` returns; whether `set-leverage` takes `positionSide` on cross.
- `order-detail` with a made-up client id (error or empty?). An order cancelled unfilled, looked up hours later.
- More than 20 waiting orders: `limit=100`, `after` pages to older rows, 20 is the batch-cancel limit.
- A reduce-only close with no position, then a repeated id: note the envelope and codes.
- Stops: state names after firing, cancelling, failing; trigger on last or mark price; does a cancelled stop leave the list at once.
- `positions-history` paging id and whether `realizedPnl` includes fees. Roughly 30 requests per 10 s: watch a large grid being placed.
- "USDT free" may be overstated while margin is in use: compare with BloFin's own available figure.

## All six: stops and targets
- Try a second whole-side stop while one is on. Where it is accepted, the short gap when a stop is replaced could be removed.
- After the exchange closes a position by its stop, the leftover target is gone after the next account read.
- Time between a market fill and the position showing (allowance: 15 s for bots, about 2 s for manual trades).

## No demo: Bitunix, Aster, WEEX (Preview; only if the owner chooses a tiny real-money check, O-2)
- Bitunix: connect a key with the computer clock a few seconds out; a stop and a full-size target together on one position; cancel a position-wide stop; history status words after a stop fires; close a long with `side: BUY, tradeSide: CLOSE` at minimum size; whether order rows carry `avgPrice`.
- Aster: whether account calls need `user` as well as `signer`; order id length.
- WEEX: its documents name a simulation host (`api-sim.weex.com`), not reachable from the cloud. If it takes ordinary keys, WEEX can be checked like the others (owner decision O-6). First signed read (key, balance, positions); one raw order answer compared with the practice copy; a stop with quantity "0" covers the whole position; pairs in SEPARATED mode.

## Installers
- Mac: open the .dmg downloaded through a browser; Diagnostics shows the engine ready (quarantine); log out and in; `trellis update`.
- Windows 10/11 with PowerShell 5.1: install, `stop`, edit PORT, `restart` (exactly one `node.exe`), `update`, `trellis password` with an accented letter, `uninstall`, the setup .exe.
- Linux server with systemd: `--server`, then reboot. A computer without Node: the real Node download.
