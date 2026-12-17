/**
 * Testing a strategy on real past prices.
 *
 * Every timeframe the rules use is read on its own candles, with enough
 * earlier history for its indicators to settle, exactly as the live bot reads
 * them. The rules are judged at each close of the finest one. The averaging
 * bot's own replay (`backtest` in
 * `domain/averaging-bot.ts`) then runs over the same candles, opening a trade
 * only at the open of the candle after the rules were met, which is the
 * earliest the live bot could act.
 *
 * Finer candles cover fewer days, so the read stays at most a few dozen pages.
 */

import { backtest, type AveragingSettings, type BacktestResult } from "../domain/averaging-bot.ts";
import { barsNeeded, prepare, sideMet, TF_MINUTES, timeframesOf, type Bar, type Group, type Timeframe } from "../domain/strategy.ts";
import type { BarSource } from "./candles.ts";

/** Days of history read for a base timeframe. */
export function testDays(base: Timeframe): number {
  const minutes = TF_MINUTES[base];
  return minutes <= 1 ? 14 : minutes <= 3 ? 30 : minutes <= 5 ? 45 : 90;
}

export interface StrategyTest {
  readonly base: Timeframe;
  readonly days: number;
  /** Candles on which the rules were met. */
  readonly signals: number;
  /** When the rules were met, newest last (at most 200), for the chart. */
  readonly signalTimes: number[];
  readonly result: BacktestResult;
  /** The price path the test ran over, thinned to at most 400 closes, for the chart. */
  readonly path: { t: number; c: number }[];
}

export async function testStrategy(
  settings: AveragingSettings, groups: readonly Group[], bars: BarSource, now: number,
): Promise<StrategyTest> {
  const tfs = timeframesOf(groups);
  if (!tfs.length) throw new Error(`The strategy has no ${settings.side} rules.`);
  const base = tfs[0];
  const minutes = TF_MINUTES[base];
  const days = testDays(base);
  const start = now - days * 86_400_000;
  const frames: Partial<Record<Timeframe, Bar[]>> = {};
  for (const tf of tfs) {
    const warm = barsNeeded(groups, tf) * TF_MINUTES[tf] * 60_000;
    frames[tf] = await bars(settings.symbol, settings.category, TF_MINUTES[tf], start - warm, now);
  }
  // The replay runs over the test window only; earlier candles just warm the indicators up.
  const candles = (frames[base] ?? []).filter((c) => c.t >= start);
  if (candles.length < 50) throw new Error(`Not enough price history for ${settings.symbol} to test on.`);
  const prepared = prepare(groups, frames);
  const fires = candles.map((c) => sideMet(groups, prepared, c.t + minutes * 60_000));
  // A rule met when candle i closed can open a trade at the open of candle i + 1.
  const result = backtest(settings, candles, minutes, (i) => i > 0 && fires[i - 1]);
  const times = candles.filter((_, i) => fires[i]).map((c) => c.t + minutes * 60_000);
  const every = Math.max(1, Math.ceil(candles.length / 400));
  return {
    base, days: result.days, signals: times.length, signalTimes: times.slice(-200), result,
    path: candles.filter((_, i) => i % every === 0 || i === candles.length - 1).map((c) => ({ t: c.t, c: c.c })),
  };
}
