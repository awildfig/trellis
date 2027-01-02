# Top Ten bot discovery

**2 January 2027 · Bybit USDT perpetuals · Paper replay**

The [paper replay](../verification/TOP-TEN-PAPER.md) implements the quote-driven basket rules and reports simulated results. The exchange execution integration remains a proposal.

Trellis could reproduce the Top Ten paper bot's decisions on identical inputs. Build a dedicated basket strategy using the existing deal manager. Keep paper, simulated execution and exchange results separate. Matching decisions cannot guarantee matching fills, latency, fees or returns.

## Why a dedicated strategy

The existing Discord signal projects ten entries and one fixed take-profit (TP). [Cornix Smart DCA](https://help.cornix.io/en/articles/6164330-create-your-own-smart-dca-bot) can update a percentage TP from the filled average, but documents 50 total orders per trade. Its active order setting controls simultaneous orders. [TradingView bots](https://help.cornix.io/en/articles/6248036-create-a-trading-view-bot) offer alert triggers and also document 50 in DCA mode. Separate trades would have separate averages.

Depth matters. An exploratory 93-day paper comparison across eight fixed contracts reached 219 entries. With funding, open inventory and 6.5 basis points of cost per side, mean returns at 250 entries were +0.114% and +0.125% under two intrabar price paths. At 50 they were −0.331% and −0.476%. These results overlap parameter selection, omit live market-cap rotation and have yet to be reproduced in Trellis. Use them to design tests, never as a forecast.

| Existing Trellis component | Proposed change |
|---|---|
| [Averaging settings](../../rebuild/server/src/domain/averaging-bot.ts) allow 100 orders and custom offsets from the first entry | Give Top Ten its own 250-entry counter and calculate one recovery at a time from the latest fill. Preserve existing presets. |
| [Bot runner](../../rebuild/server/src/runtime/bot-runner.ts) schedules bots and coordinates pair ownership | Feed the strategy ordered quote events and timestamped universe snapshots. Measure missed crossings between polls. |
| [Deal manager](../../rebuild/server/src/runtime/deal-manager.ts) tracks pending orders and uses the exchange average for protection | Add a fixed-distance whole-position target, reconcile each execution and verify the acknowledged target and remaining size. |

## Paper reference rules

1. Rank by USD market cap hourly, excluding stablecoins before taking ten. Record unsupported Bybit linear USDT contracts without backfilling. Block new seeds on stale inputs. Keep managing existing baskets through rank changes. Flag stale quotes or delisting for reconciliation.
2. Use the 96-bar volume profile including the developing 15-minute bar, 70% value area, 01:15–22:00 UTC seed window and two-second rearm. Capture the paper feed's refresh timing, pending trigger and cancellation decisions in fixtures.
3. At preparation freeze scale `s = reference price / 3000`. Size the seed at 0.1% of that symbol's paper equity divided by reference price, rounded down to the quantity step. Repeat the same base quantity on each recovery. Paper uses independent equity per symbol. A shared account needs a separate collateral assessment.
4. Allow the seed plus 249 adds. Trigger the first two adds after an adverse move of `26 × s` each, then use `6 × s`. Measure from the last fill. Paper fills a pending add on the next observed quote, with exit taking priority. A price gap must never cause a burst of inferred fills.
5. After each fill, round the whole-basket TP to the nearest price tick at `average + 15 × s` for longs or `average − 15 × s` for shorts. Keep the original scale. The model has no stop-loss. Record any safety refusal as a divergence.

**Long example.** At reference 3,000, four equal fills at 3,000, 2,974, 2,948 and 2,942 give an average of 2,966. The new TP is 2,981 and the next recovery threshold is 2,936. A 0.5% TP from that average would give 2,980.83 before tick rounding.

## Execution safety and recovery

The [Bybit practice findings](../handovers/2026-12-30-1909/HANDOVER.md) show that a size-increasing order can open a replacement position after the original closes. A pre-submit position check alone leaves a race. Keep unattended execution blocked until the team can demonstrate that late adds cannot reopen a closed basket. Preserve the existing restrictions on manual and TradingView adds.

- Persist basket identity, side, frozen scale, base quantity, entry sequence, outstanding client IDs, execution IDs, cumulative quantity, average, last fill and desired and acknowledged TP. Save intent before sending. Reconcile ambiguous responses before any retry.
- Permit one pending recovery. Recalculate protection on confirmed partial fills using actual size and weighted average. Count a logical entry once. Resolve partial cancellation and the last-fill basis explicitly before arming another recovery.
- On exit, block new adds, reconcile outstanding orders and verify flatness. On restart, reconcile orders, fills and position ownership before resuming. Quarantine unknown exposure, rejected protection or conflicting ownership. Never silently start another basket.
- Keep one paper card per basket and a separate execution record. Compare timing, quantity, average, target revisions, final reason, costs and realised results. A Discord post alone supplies no fill evidence.

## Verification plan

| Stage | Evidence required to proceed |
|---|---|
| Offline replay | First build deterministic long and short fixtures for the example, skipped levels, an exit racing an add, and entries 10, 50, 100, 219, 250 and refused 251. Compare every decision and rounded level against the paper reference on identical inputs. Reproduce the historical study separately from tick-level tests. |
| Read-only shadow | Feed both implementations the same ranked universe and quote sequence. Log the first difference per basket. Require zero unexplained decision differences, including after restart, with order submission disabled. |
| Isolated Bybit Demo | With separate authorisation, test partial fills, duplicate and delayed events, stale data, lost acknowledgements, target amendments, restart and closure during an add. Require confirmed protection, zero duplicate orders and zero reopened positions. Report execution slippage separately. |

A funded rollout requires a separate decision on collateral, liquidation exposure, loss limits and the unresolved order race.
