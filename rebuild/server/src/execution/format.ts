/**
 * The number-formatting policies, kept apart because collapsing them is how a
 * trading bot loses money.
 *
 * There are four policies. They are not spellings of one
 * rule; they disagree about what to do when the number does not fit the venue's
 * grid, and two of them move the order **silently**:
 *
 *   PLAIN_DECIMAL     Bitunix, Bitget, WEEX and BloFin. No rounding at
 *                     all: expand exponent notation and send the number the
 *                     caller sized, even when that is `0.30000000000000004`.
 *   GRID_ASSERT       Binance. Exact BigInt grid test; refuses
 *                     off-grid, and the only tolerated correction is an
 *                     ulp-sized float artefact — which it applies silently.
 *   PRECISION_RENDER  Aster. `toFixed(dp)` then a tolerance test
 *                     of half a step; refuses when the render moved the number
 *                     to a different notch, and refuses when it renders a zero.
 *   NEAREST_LOT       BloFin contract sizing. Rounds to the nearest lot,
 *                     half **up**, and clamps up to one lot — so a dust close
 *                     becomes a full contract with no error anywhere.
 *
 * The three step primitives underneath (floor, ceil, nearest) are shared and each carries the deliberate `1e-9` epsilon:
 * without it `0.3 / 0.1 === 2.9999999999999996` floors to two steps instead of
 * three and every third rung of a DCA ladder loses a lot.
 */

/** The policy names, as exported constants so a caller can log which one ran. */
export const PLAIN_DECIMAL = "plain-decimal";
export const GRID_ASSERT = "grid-assert";
export const PRECISION_RENDER = "precision-render";
export const NEAREST_LOT = "nearest-lot";

export const FORMATTING_POLICIES = [
  PLAIN_DECIMAL,
  GRID_ASSERT,
  PRECISION_RENDER,
  NEAREST_LOT,
] as const;

export type FormattingPolicy = (typeof FORMATTING_POLICIES)[number];

/** A refusal raised by a formatter, before anything reaches the wire. */
export class FormatRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormatRefusal";
  }
}

/* -------------------------------------------------------------------------- */
/* Policy 1: PLAIN_DECIMAL                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The plain-decimal stringifier used by Bitunix, Bitget, WEEX and BloFin.
 *
 * It does no rounding. `1e-7` becomes `"0.0000001"` (good: venues reject
 * `1e-7`), and `0.30000000000000004` stays `"0.30000000000000004"` (ugly, but
 * exact). Tidy it and you are no longer sending the number that was sized.
 */
export function plainDecimal(value: number): string {
  if (!Number.isFinite(value)) {
    throw new FormatRefusal(
      `order number ${String(value)} is not finite; no order was submitted`,
    );
  }
  const text = String(value);
  if (!/[eE]/.test(text)) return text;

  // Exponent expansion: sign, mantissa, shift.
  const [mantissa, exponentText] = text.toLowerCase().split("e");
  const exponent = Number(exponentText);
  const negative = mantissa.startsWith("-");
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const [whole, fraction = ""] = unsigned.split(".");
  const digits = `${whole}${fraction}`;
  const point = whole.length + exponent;
  const rendered =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length
        ? `${digits}${"0".repeat(point - digits.length)}`
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${rendered}` : rendered;
}

/* -------------------------------------------------------------------------- */
/* Policy 2: GRID_ASSERT                                                       */
/* -------------------------------------------------------------------------- */

interface Decimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

/** A decimal as coefficient + scale, trailing zeros dropped. */
function parseDecimal(text: string): Decimal | null {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) return null;
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  return {
    coefficient: BigInt(`${match[1] === "-" ? "-" : ""}${match[2]}${fraction}`),
    scale: fraction.length,
  };
}

/** Align two decimals to one scale before comparing. */
function alignScales(a: Decimal, b: Decimal): [bigint, bigint] {
  const scale = Math.max(a.scale, b.scale);
  const TEN = 10n;
  return [
    a.coefficient * TEN ** BigInt(scale - a.scale),
    b.coefficient * TEN ** BigInt(scale - b.scale),
  ];
}

/** Compare nonnegative plain-decimal quantities without rounding their wire values. */
export function compareNonnegativeDecimals(left: string, right: string): -1 | 0 | 1 | null {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  if (!a || !b || a.coefficient < 0n || b.coefficient < 0n) return null;
  const [aCoefficient, bCoefficient] = alignScales(a, b);
  if (aCoefficient === bCoefficient) return 0;
  return aCoefficient < bCoefficient ? -1 : 1;
}

/** Multiply wire decimals before converting to the numeric booking format. */
export function multiplyNonnegativeDecimals(left: string, right: string): string | null {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  if (!a || !b || a.coefficient < 0n || b.coefficient < 0n) return null;
  return renderDecimal({ coefficient: a.coefficient * b.coefficient, scale: a.scale + b.scale });
}

function decimalPlaces(text: string): number {
  return text.split(".")[1]?.length ?? 0;
}

/** Compare an exact quotient to a reported decimal rounded half up at its wire precision. */
function roundsTo(numerator: Decimal, denominator: Decimal, reported: Decimal, places: number): boolean {
  const shift = places + denominator.scale - numerator.scale;
  const dividend = numerator.coefficient * 10n ** BigInt(Math.max(0, shift));
  const divisor = denominator.coefficient * 10n ** BigInt(Math.max(0, -shift));
  const coefficient = (2n * dividend + divisor) / (2n * divisor);
  return coefficient === reported.coefficient * 10n ** BigInt(places - reported.scale);
}

/** Check wire execution valuation without rounding the recorded base or quote. */
export function executionQuoteMatches(baseText: string, quoteText: string, averageText: string): boolean {
  const base = parseDecimal(baseText);
  const quote = parseDecimal(quoteText);
  const average = parseDecimal(averageText);
  if (!base || !quote || !average || base.coefficient <= 0n || quote.coefficient <= 0n || average.coefficient <= 0n) return false;
  const product = { coefficient: base.coefficient * average.coefficient, scale: base.scale + average.scale };
  const [exact, stated] = alignScales(product, quote);
  if (exact === stated) return true;
  if (roundsTo(product, { coefficient: 1n, scale: 0 }, quote, decimalPlaces(quoteText))) return true;

  // A rounded average can also explain a precise quote. Do not accept new
  // significant quote digits beyond the combined precision of the wire amounts.
  const averagePlaces = decimalPlaces(averageText);
  return quote.scale <= decimalPlaces(baseText) + averagePlaces && roundsTo(quote, base, average, averagePlaces);
}

/** Add nonnegative wire quantities without converting them to numbers. */
export function sumNonnegativeDecimals(values: Iterable<string>): string | null {
  let total: Decimal = { coefficient: 0n, scale: 0 };
  for (const value of values) {
    const amount = parseDecimal(value);
    if (!amount || amount.coefficient < 0n) return null;
    const [left, right] = alignScales(total, amount);
    total = { coefficient: left + right, scale: Math.max(total.scale, amount.scale) };
  }
  return renderDecimal(total);
}

/** Render a coefficient + scale back to plain text. */
function renderDecimal(value: Decimal): string {
  const negative = value.coefficient < 0n;
  const digits = (negative ? -value.coefficient : value.coefficient)
    .toString()
    .padStart(value.scale + 1, "0");
  const body = value.scale
    ? `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`
        .replace(/\.0+$/, "")
        .replace(/(\.\d*?)0+$/, "$1")
    : digits;
  return negative ? `-${body}` : body;
}

/**
 * Binance's grid assertion — value, step, label, symbol.
 *
 * Two properties that must hold:
 *  - the grid test runs on BigInt coefficients after a scale alignment, so it
 *    is exact and not subject to float error;
 *  - the only tolerated correction is a float artefact smaller than
 *    `8 * Number.EPSILON * max(1, |v|, |snapped|)`, i.e. an ulp-level snap,
 *    never a real rounding. That snap is **silent**: `0.1 + 0.2` is sent as
 *    `"0.3"`.
 *
 * The returned string is `toLocaleString("en-US", {useGrouping: false,
 * maximumFractionDigits: 20})`: a plain decimal with no exponent and no
 * separators, not the caller's original text. That is how Binance avoids
 * receiving `1e-7` while still sending the exact value the caller sized.
 */
export function gridAssert(
  value: number,
  stepText: string,
  label: string,
  symbol: string,
): string {
  if (!Number.isFinite(value) || value <= 0) {
    throw new FormatRefusal(`binance: invalid ${label} ${value} for ${symbol}`);
  }
  const step = parseDecimal(stepText);
  const text = value.toLocaleString("en-US", {
    useGrouping: false,
    maximumFractionDigits: 20,
  });
  const observed = parseDecimal(text);
  if (!step || step.coefficient <= 0n || !observed) {
    throw new FormatRefusal(`binance: unreadable ${label} grid for ${symbol}`);
  }
  const [observedCoefficient, stepCoefficient] = alignScales(observed, step);
  if (observedCoefficient % stepCoefficient === 0n) return text;

  const stepNumber = Number(stepText);
  const lots = Math.round(value / stepNumber);
  if (Number.isSafeInteger(lots) && lots > 0) {
    const snapped = lots * stepNumber;
    const tolerance = Math.max(
      Number.EPSILON * Math.max(1, Math.abs(value), Math.abs(snapped)) * 8,
      Math.abs(stepNumber) * 1e-12,
    );
    if (Math.abs(value - snapped) <= tolerance) {
      return renderDecimal({
        coefficient: step.coefficient * BigInt(lots),
        scale: step.scale,
      });
    }
  }
  throw new FormatRefusal(
    `binance: ${label} ${text} is off the ${stepText} grid for ${symbol}`,
  );
}

/* -------------------------------------------------------------------------- */
/* Policy 3: PRECISION_RENDER                                                  */
/* -------------------------------------------------------------------------- */

export interface RenderResult {
  readonly ok: boolean;
  readonly text: string;
  readonly delta: number;
  readonly note: string | null;
}

/**
 * Aster's precision render — value, decimal precision, options.
 *
 * Four refusals, each naming a distinct money bug: not a number, no published
 * precision (it will not guess), a render that is a ZERO, and a render that
 * moved more than half the venue's own increment. The tolerance is `step / 2`
 * when the step is known, else `max(|v| * 1e-9, 1e-12)`.
 *
 * The distinction is the point: a render may snap to the grid, it may not move
 * the order to a different notch of it.
 */
export function precisionRender(
  value: number,
  dp: number | null,
  options: { step: number | null; what: string; symbol: string },
): RenderResult {
  const { what, symbol } = options;
  const usable = (candidate: unknown): candidate is number =>
    typeof candidate === "number" && Number.isFinite(candidate);

  if (!usable(value) || value < 0) {
    return {
      text: "",
      ok: false,
      delta: Number.NaN,
      note: `aster: ${symbol} ${what} is ${value}, which is not a number this app will send. Nothing was submitted.`,
    };
  }
  if (!usable(dp) || dp < 0 || dp > 12) {
    return {
      text: "",
      ok: false,
      delta: Number.NaN,
      note:
        `aster: this app has no published ${what} precision for ${symbol}, so it will not guess one. ` +
        `Nothing was submitted. The precision comes from exchangeInfo, which either has not been read yet ` +
        `or does not list this symbol as a TRADING USDT perpetual — sending a guessed number is how an order ` +
        `is silently accepted at the wrong size.`,
    };
  }

  const text = value.toFixed(dp);
  const rendered = Number(text);
  const delta = Math.abs(rendered - value);
  const step = usable(options.step) && options.step > 0 ? options.step : 0;

  if (value > 0 && rendered === 0) {
    return {
      text: "",
      ok: false,
      delta,
      note:
        `aster: ${symbol} ${what} ${value} renders as "${text}" at the venue's ${dp}-decimal precision — a ZERO. ` +
        `Nothing was submitted. This is the venue's precision and this app's own sizing disagreeing; the order ` +
        `would either be refused or, worse, accepted as nothing.`,
    };
  }
  const tolerance = step > 0 ? step / 2 : Math.max(Math.abs(value) * 1e-9, 1e-12);
  if (delta > tolerance) {
    return {
      text: "",
      ok: false,
      delta,
      note:
        `aster: ${symbol} ${what} ${value} renders as "${text}" at the venue's ${dp}-decimal precision — ` +
        `a change of ${delta}, which is more than half of the venue's own ${step > 0 ? `${step} increment` : "increment"}. ` +
        `Nothing was submitted. A render may snap to the venue's grid; it may not move the order to a different ` +
        `notch of it, and an order that arrives smaller than the one that was sized is accepted by the venue ` +
        `with nothing anywhere saying so.`,
    };
  }
  return { text, ok: true, delta, note: null };
}

/* -------------------------------------------------------------------------- */
/* Policy 4: NEAREST_LOT                                                       */
/* -------------------------------------------------------------------------- */

/**
 * BloFin: base quantity -> contract count.
 *
 * Four decisions, each of which changes the position size:
 *  1. `Math.round`, not floor: half a lot rounds **up**.
 *  2. `Math.max(lot, ...)`: a quantity below one lot becomes one lot, so a
 *     "close everything" of a dust remainder **opens** a contract instead of
 *     closing zero. Bounded elsewhere, not here.
 *  3. `a + 2` decimals, two more than the lot's magnitude, so fractional lots
 *     are permitted and preserved.
 *  4. `contractValue` returns `x || 1`, so a missing `ctVal` on a linear symbol
 *     is silently `1`.
 */
export function nearestLot(
  baseQty: number,
  contractValue: number,
  lotSize: number,
): number {
  const perContract = contractValue || 1;
  const lot = lotSize || 1;
  const contracts = baseQty / perContract;
  const nearest = Math.max(lot, Math.round(contracts / lot) * lot);
  const decimals = lot >= 1 ? 0 : Math.max(0, -Math.floor(Math.log10(lot)));
  return Number(nearest.toFixed(decimals + 2));
}

/* -------------------------------------------------------------------------- */
/* The shared step primitives                                                 */
/* -------------------------------------------------------------------------- */

/** Floor to the step, epsilon before flooring. */
export function stepFloor(step: number, dp: number, value: number): number {
  return step > 0 ? Number((Math.floor(value / step + 1e-9) * step).toFixed(dp)) : value;
}

/** Ceil to the step, epsilon before ceiling. */
export function stepCeil(step: number, dp: number, value: number): number {
  return step > 0 ? Number((Math.ceil(value / step - 1e-9) * step).toFixed(dp)) : value;
}

/** Nearest step. No epsilon; `Math.round` is already safe. */
export function stepNearest(step: number, dp: number, value: number): number {
  return step > 0 ? Number((Math.round(value / step) * step).toFixed(dp)) : value;
}

/** The decimal count a step implies, exponent notation included. */
export function decimalCountOfStep(step: number): number {
  if (!(step > 0)) return 0;
  const text = String(step).toLowerCase();
  const [mantissa, exponentText] = text.split("e");
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const fractionLength = mantissa.split(".")[1]?.length ?? 0;
  return Math.max(0, fractionLength - exponent);
}

/** A decimal count back to a step, valid for 0..12. */
export function stepFromDecimals(decimals: number): number {
  return Number(`1e-${Math.round(decimals)}`);
}

/**
 * The only side-aware rounder, used
 * for quantity limits rather than pricing. `"Buy"` floors, anything else ceils.
 */
export function sideAwareStep(
  step: number,
  dp: number,
  value: number,
  side: string,
): number {
  if (!(step > 0)) return value;
  const rounded =
    side === "Buy"
      ? Math.floor(value / step + 1e-9) * step
      : Math.ceil(value / step - 1e-9) * step;
  return Number(rounded.toFixed(dp));
}

/**
 * The ladder rung snapper. Floor first, ceil if the floor breaches a minimum, and **zero**
 * if neither fits — which is how a DCA ladder loses a rung without an error.
 */
export function ladderRung(
  step: number,
  dp: number,
  minQty: number,
  minNotional: number,
  value: number,
  price: number,
): number {
  const fits = (candidate: number) =>
    candidate > 0 &&
    (!(minQty > 0) || candidate >= minQty) &&
    (!(minNotional > 0) || !(price > 0) || candidate * price >= minNotional);
  const floored = stepFloor(step, dp, value);
  if (fits(floored)) return floored;
  const ceiled = stepCeil(step, dp, value);
  return fits(ceiled) ? ceiled : 0;
}
