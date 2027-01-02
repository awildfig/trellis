# Top Ten paper replay

Top Ten has a quote-driven paper engine and a local historical runner. Open **Create a bot → Top Ten paper replay** to load a historical results file. The screen needs no exchange account. It reads the selected file in the browser.

## Run a historical study

From a Trellis source checkout with Node 22.13 or newer:

```sh
node --experimental-strip-types rebuild/server/src/top-ten-backtest.mjs /path/to/study.json > top-ten-results.json
```

A study lists UTC millisecond `start` and exclusive `end`, `startingEquity` per market, `feeBps` per fill and optional `entryCaps` (defaults to 50 and 250). Its `markets` array holds entries such as `{"file":"markets/BTCUSDT.json","sha256":"<64 hex digits>"}`. Paths are relative to the study file and input hashes are checked before use.

To let baskets run to their own exits, set `seedEnd` to a UTC millisecond minute boundary after the start and use `end` for the last available history boundary. Seed orders are cancelled at `seedEnd`. Open baskets can still recover, accrue funding and exit at target. Each scenario stops when flat or at the final available quote. `runOff.flatAt` stays null while a basket is still open. `runOff.closedReturnPct` includes only completed baskets and the costs booked to them. The app shows that return alongside the number still open. The JSON also records marked equity.

Each market JSON object has `symbol`, `qtyStep`, `priceStep`, `bars` and `funding`. Minute bars use `[openTimeMs, open, high, low, close, baseVolume]` and must be continuous from one day before the scored start. Funding uses `[settlementTimeMs, rate]`. The runner rejects missing candles, funding gaps, duplicate settlements and malformed inputs.

Without a `rankings` array the study uses a fixed panel. To replay market-cap membership, pass timestamped snapshots of all considered assets. Each row contains `asset`, `capUsd`, `stablecoin` and a `market` object with the market rules, or `null` if Bybit has no eligible USDT perpetual for that asset. Stablecoins are excluded before taking ten. Unsupported assets keep their rank slots. Snapshots expire after one hour and held baskets continue to run through rotations. Missing markets or changed contract rules are counted in the report.

The candle runner uses value-area re-entry as an explicitly defined seed approximation. It forms a developing 96-bar, 15-minute profile with 48 price bins and a 70% value area. A candle's traded volume enters the profile only after that minute closes. A quote beyond the value area prepares a seed, which fills at an observed return through the frozen edge. Unfilled preparations expire at the next 15-minute boundary. Two paths evaluate the minute high and low in opposite orders. They assume fills on successive synthetic quotes, independent paper equity, fees, historical funding and end-of-window marks. Exchange minimum notional, order-book depth, liquidation, collateral and venue latency are outside this study.

## Compare recorded paper decisions

The same command accepts a `top-ten-quote-tape` file. Set `kind`, `startingEquity`, `feeBps`, a `markets` array of contract rules and an ordered `events` array. A `ranking` event supplies an `at` timestamp and the market-cap rows described above. A `quote` supplies `symbol`, `at`, `price`, optional `receivedAt`, and any recorded `preparation` (`side`, `reference`, `trigger`) or `cancelSeed`. `funding` and `market` events supply the observed rate and contract availability respectively. The output reports decisions, closed results and any still-open basket. A tape must supply the original paper feed's preparations for a seed-parity comparison.

The deterministic tests cover long and short target recalculation, rank rotation, stale or duplicate quotes, restart from a pending recovery, gaps, one fill per quote, exit priority and a refusal at entry 251. A recorded paper parity run and a position-bound exchange add remain open. The paper engine has no order transport.

## First historical study

**1 October to 31 December 2026 UTC.** 1,059,840 scored Bybit minute candles and 2,208 funding observations across BTC, ETH, BNB, SOL, XRP, ADA, DOGE and TRX USDT perpetuals. Fixed instruments, 100,000 USDT of independent starting equity per market and 6.5 basis points per fill. Open baskets are marked at the last close.

| Entry cap | Intraminute path | Net return | Max drawdown at minute closes | Closed baskets | Deepest basket | Open at end |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 50 | High first | −0.53% | 0.91% | 1,185 | 50 | 6 |
| 50 | Low first | −1.39% | 1.72% | 516 | 50 | 8 |
| 250 | High first | −0.96% | 1.70% | 1,416 | 229 | 5 |
| 250 | Low first | −3.12% | 4.27% | 1,154 | 250 | 6 |

Both 250-entry runs ended down after open inventory was marked. The spread between the two paths shows how much the candle execution assumption affected this study.
