# Ready-made bots: how they were chosen, and what they did

Measured 29 Dec 2026. Re-run with `node --experimental-strip-types scripts/check-ready-made-bots.mjs`.

## What they are

BTC, ETH, SOL and XRP trend followers, with **the same settings on every coin**. They buy when the price is above its 50-day average (EMA) and in the top fifth of its last 50 four-hour candles, and sell short in the mirror case. One order at 1x with half the balance, a 4% stop, a 4% trailing exit once 6% up, and four hours' rest after a trade.

## Why the first four were replaced

The four averaging bots of 17 Dec only bought and had no stop. The replay was checked and is right: run on Bitget prices it gives the same results the desk showed from Bybit's (-20%, -63%, -40% and -96% against -17%, -62%, -40% and -96%). HYPE fell 22%, BTC 42%, SOL 50% and XRP 50% over those 90 days. These bots do well while prices rise and lose most of the balance when they fall: XRP lost about 95% in four separate 90-day stretches since 2023.

## How the settings were chosen

1. Settings were compared on **2023 to 2025 only**, on nine coins, with fees and funding.
2. Averaging with a trend filter was tried too. It looked good on 2023 to 2025 and then lost money in 2026 when buying, so it was dropped.
3. For the two-way trend bot, 192 combinations were compared; 190 made money on average in 2023 to 2025, so the result does not hang on one lucky setting. The one fixed was sixth by its worst year and had the most coin-years in profit of the leading group (76%).
4. Only then was it run on **2026, which had played no part in choosing the settings**.

## Results

Return on the whole balance, after fees and funding:

| Coin | 2023 (from Mar) | 2024 | 2025 | **2026 (not used to choose)** | Last 90 days | Deepest dip, 2026 | 90-day stretches in profit |
|---|---|---|---|---|---|---|---|
| **BTC** | +20.6% | +13.4% | -10.5% | **+23.5%** | +16.1% | -13% | 50 of 88 |
| **ETH** | +5.3% | -8.0% | +18.0% | **+22.0%** | +1.4% | -18% | 55 of 88 |
| **SOL** | +66.7% | -1.5% | +14.1% | **+20.8%** | +19.8% | -29% | 48 of 88 |
| **XRP** | +2.2% | +40.3% | -2.2% | **+22.2%** | +13.5% | -21% | 52 of 88 |
| BNB | +3.9% | +17.4% | +18.0% | +10.6% | +1.0% | -22% | 60 of 88 |
| DOGE | +4.3% | +51.1% | +21.5% | +0.7% | +5.7% | -25% | 50 of 88 |
| LINK | +27.7% | -6.0% | +0.2% | +16.7% | +9.3% | -23% | 54 of 88 |
| ADA | +17.8% | -17.3% | +27.6% | +20.9% | +2.9% | -13% | 56 of 88 |
| HYPE | - | - | - | -3.1% | -8.9% | -17% | 26 of 40 |

## What this does not show

- **About four in ten 90-day stretches lose money.** The cards on Create a bot are measured afresh and will show a loss at times. That is correct; do not hide it.
- **Each of the four offered coins had at least one losing year.**
- **The coins were picked after the results were seen.** They are the four most traded of the nine (Bitget, 29 Dec 2026), and three of them were ready-made coins before. HYPE was one too and is left out: it has prices only since December 2024, and it was the one coin that lost in 2026.
- Coins move together, so nine coins are much less than nine separate proofs.
- SOL is sensitive to detail: replayed on 15-minute instead of hourly candles, its 2026 result is +11.5%, not +20.8%. The other three change by less than 6 points.
- Prices are Bitget's and funding is Aster's, because Bybit refuses cloud computers. On a person's own computer the desk uses Bybit's.
- Slippage on stops is not counted. Doubling every fee takes 2 to 4 points off the 2026 results.
- No ready-made bot has traded on a live or Demo account yet (live check L-08).

Each bot uses half the balance, so an account can carry at most two open trades from them at once; a third waits.
