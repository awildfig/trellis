/**
 * Candle-based Smart Money Concepts readings. Swing points are only published
 * on their confirmation candle. A rule never gets an event backdated to the
 * pivot, the centre of a gap, or the candle which forms an order block.
 */
import type { Bar } from "./indicator-math.ts";

const strengthParam = { key: "strength", label: "Candles on each side", def: 3, min: 1, max: 20, int: true };
const historyParam = { key: "history", label: "Maximum age (candles)", def: 64, min: 20, max: 200, int: true };
const toleranceParam = { key: "tolerancePct", label: "Equal-level tolerance (%)", def: 0.15, min: 0.01, max: 5, int: false };
const structureParams = [strengthParam, historyParam];
const liquidityParams = [...structureParams, toleranceParam];
const directions = "1 means bullish, -1 bearish and 0 no event. Read on closed candles.";

const definitions = [
  ["smc_swing", "Confirmed swing", [strengthParam], "A swing low or high confirmed by candles on both sides of the pivot."],
  ["smc_bos", "Break of structure (BOS)", structureParams, "The first close beyond a confirmed swing in the direction of the last recent break, or the first break when there is no recent direction."],
  ["smc_choch", "Change of character (CHoCH)", structureParams, "The first close beyond a confirmed swing in the opposite direction to the last recent break."],
  ["smc_sweep", "Swing liquidity sweep", structureParams, "The first wick through a confirmed swing, with a close back on the other side of that same level."],
  ["smc_equal_levels", "Equal highs or lows", liquidityParams, "Two consecutive confirmed highs or lows within the chosen percentage of each other. Equal lows read as bullish and equal highs as bearish."],
  ["smc_pool_sweep", "Equal-level liquidity sweep", liquidityParams, "The first wick through the outside edge of a confirmed equal-high or equal-low pair, with a close back inside that edge."],
  ["smc_fvg", "Fair value gap", [], "A three-candle gap between the outer wicks, in the direction of the middle candle body."],
  ["smc_fvg_fill", "Fair value gap fill", [historyParam], "The first full wick fill of the most recent gap in each direction, within its maximum age."],
  ["smc_ob", "Order block confirmed", structureParams, "On a structure break, the last opposite-coloured candle in the preceding swing window defines a zone from its low to its high."],
  ["smc_ob_retest", "Order block retest", structureParams, "The first trade back into the most recent order block in each direction, without the candle closing through its far edge."],
] as const;

type SmcId = (typeof definitions)[number][0];
type Direction = 1 | -1;

export const smcIndicators = definitions.map(([id, name, params, what]) => ({
  id,
  name,
  cat: "smc",
  groupLabel: "Smart Money Concepts",
  unit: "",
  defThreshold: 0,
  event: "directional",
  params,
  edu: { what: `${what} ${directions}` },
  liq: false,
}));

const ids = new Set<string>(definitions.map(([id]) => id));
export const isSmcIndicator = (id: string): id is SmcId => ids.has(id);

/** Each relevant piece of state expires. This covers both the detected level
 * and its later break, retest or fill when a live bot reads a rolling window. */
export function smcLookback(id: SmcId, params: Record<string, number>): number {
  if (id === "smc_fvg") return 2;
  if (id === "smc_fvg_fill") return params.history + 2;
  if (id === "smc_swing") return 2 * params.strength;
  return 3 * params.history + 2 * params.strength + 1;
}

interface Level {
  price: number;
  confirmed: number;
  used: boolean;
  swept: boolean;
}

interface Zone {
  low: number;
  high: number;
  confirmed: number;
}

const directionsOf = (bullish: boolean, bearish: boolean): number => Number(bullish) - Number(bearish);

function valid(bar: Bar): boolean {
  return [bar.t, bar.o, bar.h, bar.l, bar.c].every(Number.isFinite)
    && bar.l <= Math.min(bar.o, bar.c)
    && bar.h >= Math.max(bar.o, bar.c);
}

function pivot(bars: readonly Bar[], centre: number, strength: number): number {
  let high = true;
  let low = true;
  for (let k = centre - strength; k <= centre + strength; k++) {
    if (k === centre) continue;
    high &&= bars[centre].h > bars[k].h;
    low &&= bars[centre].l < bars[k].l;
  }
  return directionsOf(low, high);
}

function newLevel(price: number, confirmed: number): Level {
  return { price, confirmed, used: false, swept: false };
}

function near(level: Level | undefined, price: number, maxDifference: number): level is Level {
  return !!level && Math.abs(level.price - price) <= Math.max(Math.abs(level.price), Math.abs(price)) * maxDifference;
}

function block(bars: readonly Bar[], i: number, first: number, direction: Direction): Zone | undefined {
  for (let k = i - 1; k >= first; k--) {
    if ((bars[k].c - bars[k].o) * direction < 0) {
      return { low: bars[k].l, high: bars[k].h, confirmed: i };
    }
  }
  return undefined;
}

export function smcSeries(id: SmcId, bars: readonly Bar[], params: Record<string, number>, stepMs: number): number[] {
  const strength = params.strength ?? strengthParam.def;
  const history = params.history ?? historyParam.def;
  const tolerance = (params.tolerancePct ?? toleranceParam.def) / 100;
  const initial = id === "smc_fvg" || id === "smc_fvg_fill" ? 2 : strength * 2;
  let first = 0;
  let step = stepMs;
  let high: Level | undefined;
  let low: Level | undefined;
  let equalHigh: Level | undefined;
  let equalLow: Level | undefined;
  let upGap: Zone | undefined;
  let downGap: Zone | undefined;
  let upBlock: Zone | undefined;
  let downBlock: Zone | undefined;
  let prior: { direction: Direction; candle: number } | undefined;

  return bars.map((bar, i) => {
    const spacing = i > 0 ? bar.t - bars[i - 1].t : 0;
    const good = valid(bar);
    if (!good || (i >= first + 1 && (spacing <= 0 || (step > 0 && step !== spacing)))) {
      first = good ? i : i + 1;
      if (!stepMs && spacing > 0 && spacing < step) step = spacing;
      high = low = equalHigh = equalLow = undefined;
      upGap = downGap = upBlock = downBlock = undefined;
      prior = undefined;
      return NaN;
    }
    if (!step && i > first && spacing > 0) step = spacing;
    if (i - first < initial) return NaN;

    const current = <T extends Zone | Level>(item: T | undefined): T | undefined =>
      item && i - item.confirmed <= history ? item : undefined;
    high = current(high);
    low = current(low);
    equalHigh = current(equalHigh);
    equalLow = current(equalLow);
    upGap = current(upGap);
    downGap = current(downGap);
    upBlock = current(upBlock);
    downBlock = current(downBlock);

    const sweptHigh = !!high && !high.used && !high.swept && bar.h > high.price && bar.c < high.price;
    const sweptLow = !!low && !low.used && !low.swept && bar.l < low.price && bar.c > low.price;
    const sweptPoolHigh = !!equalHigh && !equalHigh.swept && bar.h > equalHigh.price && bar.c < equalHigh.price;
    const sweptPoolLow = !!equalLow && !equalLow.swept && bar.l < equalLow.price && bar.c > equalLow.price;
    if (high && sweptHigh) high.swept = true;
    if (low && sweptLow) low.swept = true;
    if (equalHigh && (sweptPoolHigh || bar.c > equalHigh.price)) equalHigh = undefined;
    if (equalLow && (sweptPoolLow || bar.c < equalLow.price)) equalLow = undefined;

    const filledUpGap = !!upGap && bar.l <= upGap.low;
    const filledDownGap = !!downGap && bar.h >= downGap.high;
    if (filledUpGap) upGap = undefined;
    if (filledDownGap) downGap = undefined;

    const retestedUp = !!upBlock && bar.l <= upBlock.high && bar.h >= upBlock.low && bar.c >= upBlock.low;
    const retestedDown = !!downBlock && bar.h >= downBlock.low && bar.l <= downBlock.high && bar.c <= downBlock.high;
    if (upBlock && (retestedUp || bar.c < upBlock.low)) upBlock = undefined;
    if (downBlock && (retestedDown || bar.c > downBlock.high)) downBlock = undefined;

    const breakUp = !!high && !high.used && bar.c > high.price && bars[i - 1].c <= high.price;
    const breakDown = !!low && !low.used && bar.c < low.price && bars[i - 1].c >= low.price;
    const trend = directionsOf(breakUp, breakDown) as Direction | 0;
    let choch = false;
    let orderBlock = 0;
    if (trend) {
      if (high && breakUp) high.used = true;
      if (low && breakDown) low.used = true;
      choch = !!prior && i - prior.candle <= history && prior.direction !== trend;
      prior = { direction: trend, candle: i };
      const zone = block(bars, i, Math.max(first, i - 2 * strength - 1), trend);
      if (zone) {
        if (trend === 1) upBlock = zone;
        else downBlock = zone;
        orderBlock = trend;
      }
    }

    const centre = i - strength;
    const swing = i - first >= 2 * strength ? pivot(bars, centre, strength) : 0;
    let equals = 0;
    if (swing > 0) {
      const price = bars[centre].l;
      if (near(low, price, tolerance)) {
        equalLow = newLevel(Math.min(price, low.price), i);
        equals = 1;
      }
      low = newLevel(price, i);
    } else if (swing < 0) {
      const price = bars[centre].h;
      if (near(high, price, tolerance)) {
        equalHigh = newLevel(Math.max(price, high.price), i);
        equals = -1;
      }
      high = newLevel(price, i);
    }

    const candle = bars[i - 1];
    const earlier = bars[i - 2];
    const gapUp = candle.c > candle.o && bar.l > earlier.h;
    const gapDown = candle.c < candle.o && bar.h < earlier.l;
    if (gapUp) upGap = { low: earlier.h, high: bar.l, confirmed: i };
    if (gapDown) downGap = { low: bar.h, high: earlier.l, confirmed: i };

    // Output a single signed event per closed candle. Simultaneous opposite
    // events cancel instead of choosing an arbitrary trade direction.
    switch (id) {
      case "smc_swing": return swing;
      case "smc_bos": return choch ? 0 : trend;
      case "smc_choch": return choch ? trend : 0;
      case "smc_sweep": return directionsOf(sweptLow, sweptHigh);
      case "smc_equal_levels": return equals;
      case "smc_pool_sweep": return directionsOf(sweptPoolLow, sweptPoolHigh);
      case "smc_fvg": return directionsOf(gapUp, gapDown);
      case "smc_fvg_fill": return directionsOf(filledUpGap, filledDownGap);
      case "smc_ob": return orderBlock;
      case "smc_ob_retest": return directionsOf(retestedUp, retestedDown);
    }
  });
}
