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

import { backtest, type AveragingSettings, type BacktestResult, type TradeSide } from "../domain/averaging-bot.ts";
import { barsNeeded, prepare, sideMet, TF_MINUTES, timeframesOf, type Group, type StrategyDef, type Timeframe } from "../domain/strategy.ts";
import type { Bar } from "../domain/indicator-math.ts";
import type { BarSource } from "./candles.ts";
import { fundingOrNull, type FundingSource } from "./funding.ts";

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

export interface TestOptions {
  /** Days to replay; by default what suits the timeframe. */
  readonly days?: number;
  /** Past funding payments. Without it, or when it cannot be read, funding is not counted. */
  readonly funding?: FundingSource | null;
}

/** A strategy's rules over a stretch of past prices, ready to replay any part of it. */
export interface PreparedTest {
  readonly base: Timeframe;
  readonly candles: readonly Bar[];
  /** Per candle, the direction the rules were met for when it closed. */
  readonly fires: readonly (TradeSide | null)[];
  /** Replay from the first candle at or after `from`. */
  replay(from?: number): BacktestResult;
}

export async function prepareTest(
  settings: AveragingSettings, rules: readonly Group[] | StrategyDef, bars: BarSource, now: number, options: TestOptions = {},
): Promise<PreparedTest> {
  const both = settings.side === "both";
  const def: StrategyDef = Array.isArray(rules)
    ? { long: settings.side === "long" ? rules : [], short: settings.side === "short" ? rules : [] }
    : rules as StrategyDef;
  const sides: TradeSide[] = both ? ["long", "short"] : [settings.side as TradeSide];
  const groups = sides.flatMap((side) => def[side] ?? []);
  const tfs = timeframesOf(groups);
  if (!tfs.length) throw new Error(`The strategy has no ${both ? "" : `${settings.side} `}rules.`);
  // Stops and targets are met inside a candle, so slow rules are still replayed on hourly candles.
  const base: Timeframe = TF_MINUTES[tfs[0]] > 60 ? "1h" : tfs[0];
  const minutes = TF_MINUTES[base];
  const days = options.days ?? testDays(base);
  const start = now - days * 86_400_000;
  const frames: Partial<Record<Timeframe, Bar[]>> = {};
  for (const tf of new Set([base, ...tfs])) {
    const warm = barsNeeded(groups, tf) * TF_MINUTES[tf] * 60_000;
    frames[tf] = await bars(settings.symbol, settings.category, TF_MINUTES[tf], start - (tfs.includes(tf) ? warm : 0), now);
  }
  // The replay runs over the test window only; earlier candles just warm the indicators up.
  const candles = (frames[base] ?? []).filter((c) => c.t >= start);
  if (candles.length < 50) throw new Error(`Not enough price history for ${settings.symbol} to test on.`);
  const prepared = prepare(groups, frames);
  const fires = candles.map((c): TradeSide | null => {
    const met = sides.filter((side) => sideMet(def[side] ?? [], prepared, c.t + minutes * 60_000));
    return met.length === 1 ? met[0] : null;
  });
  const funding = await fundingOrNull(options.funding, settings.symbol, settings.category, candles[0].t, now);
  return {
    base, candles, fires,
    replay(from = -Infinity) {
      const first = Math.max(0, candles.findIndex((c) => c.t >= from));
      // A rule met when candle i closed can open a trade at the open of candle i + 1.
      return backtest(settings, first ? candles.slice(first) : candles, minutes, (i) => (first + i > 0 ? fires[first + i - 1] : null),
        funding && (first ? funding.filter((f) => f.t >= candles[first].t) : funding));
    },
  };
}

export async function testStrategy(
  settings: AveragingSettings, rules: readonly Group[] | StrategyDef, bars: BarSource, now: number, options: TestOptions = {},
): Promise<StrategyTest> {
  const { base, candles, fires, replay } = await prepareTest(settings, rules, bars, now, options);
  const result = replay();
  const times = candles.filter((_, i) => fires[i]).map((c) => c.t + TF_MINUTES[base] * 60_000);
  const every = Math.max(1, Math.ceil(candles.length / 400));
  return {
    base, days: result.days, signals: times.length, signalTimes: times.slice(-200), result,
    path: candles.filter((_, i) => i % every === 0 || i === candles.length - 1).map((c) => ({ t: c.t, c: c.c })),
  };
}
