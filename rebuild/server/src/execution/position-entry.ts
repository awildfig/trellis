import type { OrderState, PositionExecution, PositionSide, Side, VenueId, WeexExecution, WeexOrderOwnership } from "./types.ts";
import { compareNonnegativeDecimals, executionQuoteMatches, multiplyNonnegativeDecimals, plainDecimal } from "./format.ts";

/** The decision facts that belong to the original order, even after a restart. */
export interface PositionEntryTerms {
  readonly openedAt: number;
  readonly enteredOnPct: number | null;
  readonly enteredOn: string | null;
  readonly entrySizeUsd: number;
  readonly leverage: number | null;
  readonly takerFeePct: number;
  readonly bookExisted: boolean;
}

export interface PositionEntryOwner {
  readonly accountId: string;
  readonly context: string;
  readonly venue: VenueId;
  readonly market: string;
  readonly botId: "bot1";
  readonly side: Side;
  readonly leg: PositionSide;
  readonly qty: number;
  readonly terms: PositionEntryTerms;
}

export interface PositionEntryFill {
  readonly base: number;
  readonly quote: number;
  readonly avgPrice: number;
  readonly execution?: { readonly base: string; readonly quote: string; readonly average?: string };
  readonly identityVerified?: true;
  readonly weexOwnership?: WeexOrderOwnership;
  readonly weexExecution?: WeexExecution;
}

export interface PositionEntryReceipt extends PositionEntryOwner {
  readonly symbol: string;
  readonly clientId: string;
  readonly orderId: string;
  readonly fill: PositionEntryFill;
}

export type BookPositionEntry = (receipt: PositionEntryReceipt) => "booked" | "already-booked";
export type VerifyBookedPositionEntry = (receipt: PositionEntryReceipt) => boolean;

export interface PositionEntryResult {
  readonly receipt: PositionEntryReceipt;
  readonly booking: ReturnType<BookPositionEntry>;
  readonly cleanupPending: boolean;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const positive = (value: unknown): value is number => finite(value) && value > 0;
const text = (value: unknown): value is string => typeof value === "string" && value.trim() === value && value.length > 0;

export function validPositionEntry(owner: PositionEntryOwner): boolean {
  const terms = owner?.terms;
  return Boolean(terms && text(owner.accountId) && text(owner.context) && text(owner.venue) &&
    text(owner.market) && owner.botId === "bot1" &&
    ((owner.leg === "long" && owner.side === "buy") || (owner.leg === "short" && owner.side === "sell")) &&
    positive(owner.qty) && finite(terms.openedAt) && terms.openedAt >= 0 &&
    (terms.enteredOnPct === null || finite(terms.enteredOnPct)) &&
    (terms.enteredOn === null || typeof terms.enteredOn === "string") &&
    positive(terms.entrySizeUsd) && (terms.leverage === null || finite(terms.leverage)) && finite(terms.takerFeePct) &&
    typeof terms.bookExisted === "boolean");
}

/** Readable saved amounts do not make a receipt's valuation usable. */
export function validSavedPositionAmounts(fill: PositionEntryFill, qty: number): boolean {
  return positive(fill?.base) && fill.base <= qty && positive(fill.quote) &&
    (fill.identityVerified === undefined || fill.identityVerified === true);
}

export function validPositionFill(fill: PositionEntryFill, qty: number): boolean {
  return validSavedPositionAmounts(fill, qty) && positive(fill.avgPrice) &&
    (fill.weexExecution === undefined || validWeexExecution(fill, qty)) &&
    (fill.execution === undefined ||
      (validExecutionAmount(fill.execution?.base, fill.base) && validExecutionAmount(fill.execution?.quote, fill.quote)));
}

function validWeexExecution(fill: PositionEntryFill, qty: number): boolean {
  const proof = fill.weexExecution;
  if (!proof || !validExecutionAmount(proof.base, fill.base) ||
      compareNonnegativeDecimals(proof.base, plainDecimal(qty)) === 1 ||
      !validExecutionAmount(proof.quote, Number(proof.quote)) || !positive(Number(proof.quote)) ||
      (proof.average !== undefined && !validExecutionAmount(proof.average, Number(proof.average)))) return false;
  const statedAverage = Number(proof.average);
  if (proof.quoteSource === "supplied") {
    return Number(proof.quote) === fill.quote &&
      fill.avgPrice === (statedAverage > 0 ? statedAverage : fill.quote / fill.base);
  }
  if (proof.quoteSource !== "derived" || !proof.average || statedAverage !== fill.avgPrice || !(statedAverage > 0)) return false;
  const product = multiplyNonnegativeDecimals(proof.base, proof.average);
  return product !== null && compareNonnegativeDecimals(product, proof.quote) === 0 &&
    fill.quote === fill.base * fill.avgPrice;
}

export function bitgetSavedPair(fill: PositionEntryFill | undefined, qty?: number) {
  if (!fill || !validSavedPositionAmounts(fill, qty ?? Infinity)) return undefined;
  const pair = fill.execution;
  return pair && validExecutionAmount(pair.base, fill.base) && validExecutionAmount(pair.quote, fill.quote) &&
    (qty === undefined || compareNonnegativeDecimals(pair.base, plainDecimal(qty)) !== 1) ? pair : undefined;
}

export function matchesBitgetTerminal(fill: PositionEntryFill, terminal: PositionEntryFill, qty: number): boolean {
  const pinned = bitgetSavedPair(fill, qty);
  const client = bitgetSavedPair(terminal, qty);
  return Boolean(pinned && client && comparePositionPair(client.base, client.quote, pinned.base, pinned.quote) === 0);
}

export function validExecutionAmount(text: unknown, amount: number): text is string {
  return typeof text === "string" && text.length <= 2048 && /^\d+(?:\.\d+)?$/.test(text) && Number(text) === amount;
}

export function positionReadProven(venue: VenueId, state: OrderState): boolean {
  if (venue === "binance" || venue === "bitget") return Boolean(state.positionExecution);
  if (venue === "weex") return Boolean(state.weexOwnership);
  return true;
}

export function positionFillProven(venue: VenueId, fill: PositionEntryFill): boolean {
  if (venue === "binance") return executionValuationMatches(fill);
  if (venue === "bitget") return positive(fill.avgPrice) && Boolean(bitgetSavedPair(fill)) && executionValuationMatches(fill);
  if (venue === "weex") return Boolean(fill.weexOwnership);
  return true;
}

function executionValuationMatches(fill: PositionEntryFill): boolean {
  const execution = fill.execution;
  if (!execution) return false;
  const { base, quote, average } = execution;
  if (!validExecutionAmount(base, fill.base) || !validExecutionAmount(quote, fill.quote)) return false;
  if (average !== undefined) return validExecutionAmount(average, fill.avgPrice) && executionQuoteMatches(base, quote, average);
  if (Number(quote) / Number(base) === fill.avgPrice) return true;
  // Before the explicit average token was saved, existing receipts could
  // contain the exact product of a directly reported, representable average.
  const product = multiplyNonnegativeDecimals(base, plainDecimal(fill.avgPrice));
  return product !== null && compareNonnegativeDecimals(product, quote) === 0;
}

/** An earlier terminal receipt constrains the pinned read, even before booking proof exists. */
export function matchesBinanceTerminal(fill: PositionEntryFill, terminal: PositionEntryFill): boolean {
  const earlier = terminal.execution;
  if (earlier && fill.execution) {
    return compareNonnegativeDecimals(fill.execution.base, earlier.base) === 0 &&
      compareNonnegativeDecimals(fill.execution.quote, earlier.quote) === 0;
  }
  const actual = fill.execution?.base ?? plainDecimal(fill.base);
  return compareNonnegativeDecimals(actual, earlier?.base ?? plainDecimal(terminal.base)) === 0;
}

/** Partial progress above a terminal amount for this same pinned order is obsolete. */
export function binanceProgressAboveTerminal(terminal: PositionEntryFill, base: number, text?: string): boolean {
  const finalBase = terminal.execution?.base;
  return compareNonnegativeDecimals(text ?? plainDecimal(base), finalBase ?? plainDecimal(terminal.base)) === 1;
}

export function samePositionFill(left: PositionEntryFill, right: PositionEntryFill): boolean {
  if (left.weexExecution && right.weexExecution) {
    const a = left.weexExecution, b = right.weexExecution;
    return comparePositionPair(a.base, a.quote, b.base, b.quote) === 0 && left.avgPrice === right.avgPrice &&
      (a.average === undefined || b.average === undefined || compareNonnegativeDecimals(a.average, b.average) === 0);
  }
  if (left.execution && right.execution) {
    return comparePositionPair(left.execution.base, left.execution.quote, right.execution.base, right.execution.quote) === 0;
  }
  return left.base === right.base && left.quote === right.quote && left.avgPrice === right.avgPrice;
}

export function comparePositionPair(oldBase: string, oldQuote: string, base: string, quote: string): -1 | 0 | 1 | null {
  const direction = compareNonnegativeDecimals(base, oldBase);
  return direction === compareNonnegativeDecimals(quote, oldQuote) ? direction : null;
}

export function validPositionProgress(oldBase: string, oldQuote: string | undefined, base: string, quote: string | null): boolean {
  if (oldQuote !== undefined) {
    const movement = quote !== null ? comparePositionPair(oldBase, oldQuote, base, quote) : null;
    return movement === 0 || movement === 1;
  }
  const movement = compareNonnegativeDecimals(base, oldBase);
  return movement === 0 || movement === 1;
}

/** WEEX keeps its quote provenance alongside the same exact cumulative amounts. */
export function positionReadAmounts(state: OrderState): PositionExecution | undefined {
  return state.positionExecution ?? (state.weexOwnership ? state.weexExecution : undefined);
}

/** Validate reported quantities before retaining any proof from an order read. */
export function consistentPositionQuantity(state: OrderState, qty: number, observedBase = 0, observedText?: string): boolean {
  const proof = positionReadAmounts(state);
  if (proof && (compareNonnegativeDecimals(proof.base, plainDecimal(qty)) === 1 ||
      (proof.orderBase !== undefined && compareNonnegativeDecimals(proof.orderBase, plainDecimal(qty)) !== 0) ||
      compareNonnegativeDecimals(proof.base, observedText ?? plainDecimal(observedBase)) === -1)) return false;
  return (state.orderQty === undefined || state.orderQty === qty) &&
    finite(state.filledBase) && state.filledBase >= 0 && state.filledBase <= qty &&
    (state.filledBaseStated === false || state.filledBase >= observedBase);
}

/** Only the affirmative filled state proves final amounts in the existing adapter contract. */
export function finalPositionFill(state: OrderState | null, qty: number, venue: VenueId): PositionEntryFill | null {
  if (state?.status !== "filled" || state.filledBaseStated === false ||
      state.filledBase <= 0 || !consistentPositionQuantity(state, qty) ||
      !finite(state.filledQuote) || state.filledQuote < 0 || !finite(state.avgPrice) || state.avgPrice < 0) return null;
  if (state.positionExecution) {
    const { base, quote, average } = state.positionExecution;
    if (quote === null) return null;
    const fill: PositionEntryFill = {
      base: state.filledBase, quote: state.filledQuote, avgPrice: state.avgPrice,
      execution: { base, quote, ...(average !== undefined ? { average } : {}) },
    };
    return validPositionFill(fill, qty) ? fill : null;
  }
  // These parsers can use the order price in the fill fields. If the prices
  // agree, the normalized response alone cannot prove an execution price.
  if ((venue === "bitget" || venue === "blofin" || venue === "bitunix") &&
      positive(state.orderPrice) && state.orderPrice === state.avgPrice) return null;
  const quote = state.filledQuote > 0 ? state.filledQuote : state.filledBase * state.avgPrice;
  const avgPrice = state.avgPrice > 0 ? state.avgPrice : quote / state.filledBase;
  const fill: PositionEntryFill = {
    base: state.filledBase, quote, avgPrice,
    ...(state.weexOwnership ? { weexOwnership: state.weexOwnership } : {}),
    ...(state.weexExecution ? { weexExecution: state.weexExecution } : {}),
  };
  return validPositionFill(fill, qty) ? fill : null;
}
