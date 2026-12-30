# Trading controls and app design

Trellis now supports one stop and one target on BloFin Demo in standard hedge mode. The Bybit Manual bot can also trail its own stop. Automated Bybit bots use reduce-only split exits, optional break-even, and a funding adjustment based on confirmed settlements. The shared averaging engine supports custom steps, timed steps and hourly ATR plans with a saved-bot preview.

Grid ranges can grow or shift within bounds. Whole-grid exits count partial fills and restart from a fresh P&L baseline. Automatic hedging requires an allowlisted pair and a position linked to the managed entry by exchange sequence. Its shared exit goes through that deal's runner. Target hand-off rechecks the live target and keeps the existing stop. Percentile triggers learn from measured live liquidations. QFL and Resistance Fade use completed candles. TradingView control commands are scoped and deduplicated after restart.

The app design pass used Impeccable and Better UI. The responsive page header, account and bot controls, and trading screens were updated in the application. The README and gallery use practice-account captures.

## Boundaries and next checks

- Bybit cannot require an existing position identity when a new size-increasing order fills. Practice checks reproduced an attempted add opening a replacement position. Manual averaging of adopted positions and TradingView add-size remain disabled. Resume those with a position-bound submission and durable ownership evidence.
- BloFin split and trailing need evidence of position-bound partial closes in Demo. Automated split exits and actual funding adjustments are currently Bybit-only. Keep venue restrictions explicit.
- The clean public repository retains both prereleases. The original and its historical pull requests are private. Native Mac and Windows installers and real Demo evidence are pending. Start from [NEXT.md](../../NEXT.md) and the [Demo checks](../../docs/verification/LIVE-SITTING-EXTRA.md).
