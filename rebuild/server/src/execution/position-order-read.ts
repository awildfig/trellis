import { compareNonnegativeDecimals, executionQuoteMatches, multiplyNonnegativeDecimals } from "./format.ts";
import { VenueOrderUnreadable, type OrderState, type PositionOrderRead, type WeexOrderOwnership } from "./types.ts";

export function orderEcho(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && value.length && value.trim() === value ? value : null;
}

type OrderRow = Record<string, unknown>;

/** Every supplied alias must agree. An absent alias supplies no evidence. */
export function matchingOrderEcho(
  row: OrderRow, keys: readonly string[], expected: string, required: boolean,
  read: (value: unknown) => string | null = orderEcho,
): boolean {
  const values = keys.filter((key) => Object.hasOwn(row, key));
  return (!required || values.length > 0) && values.every((key) => read(row[key]) === expected);
}

export function stringEcho(value: unknown): string | null {
  return typeof value === "string" ? orderEcho(value) : null;
}

export function lowerEcho(value: unknown): string | null {
  return stringEcho(value)?.toLowerCase() ?? null;
}

export function preserveOrderId(value: unknown, context?: { source?: string }): unknown {
  return typeof value === "number" && context?.source && /^[1-9][0-9]*$/.test(context.source) ? context.source : value;
}

/** Inspect readable JSON for repeated members within the same object. */
export function hasRepeatedJsonMembers(text: string, watched: ReadonlySet<string>): boolean {
  const containers: Array<Set<string> | null> = [];
  for (const match of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]]/g)) {
    const token = match[0];
    if (token === "{") containers.push(new Set());
    else if (token === "[") containers.push(null);
    else if (token === "}" || token === "]") containers.pop();
    else if (text.slice(match.index + token.length).trimStart().startsWith(":")) {
      const fields = containers.at(-1);
      const key = JSON.parse(token);
      if (fields && watched.has(key)) {
        if (fields.has(key)) return true;
        fields.add(key);
      }
    }
  }
  return false;
}

export function matchingWeexOwnership(
  proof: WeexOrderOwnership | undefined, symbol: string, orderId: string | undefined, position: PositionOrderRead,
): proof is WeexOrderOwnership {
  return Boolean(proof && orderId && (proof.source === "complete-lists" || proof.source === "detail-client") &&
    proof.symbol === symbol && proof.orderId === orderId && proof.clientId === position.clientId &&
    proof.side === position.side && proof.leg === position.leg);
}

export function decimalEcho(value: unknown, allowExponent: boolean): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let text = String(value);
  const scientific = allowExponent && /^(\d+)(?:\.(\d+))?[eE]([+-]?\d{1,4})$/.exec(text);
  if (scientific && text.length <= 1024) {
    const [, whole, fraction = "", exponent] = scientific;
    const shift = Number(exponent);
    if (Math.abs(shift) > 1024) return null;
    const digits = whole + fraction;
    const point = whole.length + shift;
    text = point <= 0 ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length ? digits + "0".repeat(point - digits.length)
      : `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  if (text.length > 1024 || !/^\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(Number(text))) return null;
  if (Number(text) === 0 && /[1-9]/.test(text)) return null;
  return text;
}

export function exactOrderAmount(row: OrderRow, keys: readonly string[], venue: string, allowExponent = false): string | null {
  let first: string | null = null;
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) continue;
    const value = decimalEcho(row[key], allowExponent);
    if (value === null || (first !== null && compareNonnegativeDecimals(first, value) !== 0)) {
      throw new VenueOrderUnreadable(`${venue}: bot entry has an invalid or conflicting ${key}`);
    }
    first ??= value;
  }
  return first;
}

/** Read only fields that represent actual execution. A present bad value cannot be inferred away. */
export function withPositionExecution(
  state: OrderState, row: OrderRow, venue: string,
  fields: { base: readonly string[]; quote: readonly string[]; average: readonly string[]; size: readonly string[] },
): OrderState {
  const base = exactOrderAmount(row, fields.base, venue);
  let quote = exactOrderAmount(row, fields.quote, venue);
  const average = exactOrderAmount(row, fields.average, venue);
  const size = exactOrderAmount(row, fields.size, venue);
  if (base === null || (size !== null && Number(size) <= 0)) {
    throw new VenueOrderUnreadable(`${venue}: bot entry has no exact executed quantity or has an invalid order size`);
  }
  const filledBase = Number(base);
  if (filledBase > 0) {
    if ((quote !== null && Number(quote) <= 0) || (average !== null && Number(average) <= 0) ||
        (average !== null && quote !== null && !executionQuoteMatches(base, quote, average))) {
      throw new VenueOrderUnreadable(`${venue}: bot entry execution quote and average contradict the executed quantity`);
    }
    if (quote === null && average !== null) quote = multiplyNonnegativeDecimals(base, average);
    if (quote === null || !(Number(quote) > 0 && Number.isFinite(Number(quote)))) {
      throw new VenueOrderUnreadable(`${venue}: bot entry has no proven positive execution quote or average`);
    }
  } else if (Number(quote) || Number(average) || state.status === "filled" || state.status === "partial") {
    throw new VenueOrderUnreadable(`${venue}: bot entry execution amounts contradict a zero executed quantity`);
  }
  const filledQuote = Number(quote);
  const avgPrice = average === null && filledBase > 0 ? filledQuote / filledBase : Number(average);
  if (!Number.isFinite(avgPrice) || (filledBase > 0 && avgPrice <= 0)) {
    throw new VenueOrderUnreadable(`${venue}: bot entry execution average is out of range`);
  }
  return {
    ...state, filledBase, filledQuote, avgPrice, filledBaseStated: true,
    ...(size === null ? {} : { orderQty: Number(size) }),
    positionExecution: {
      base, quote,
      ...(average === null ? {} : { average }),
      ...(size === null ? {} : { orderBase: size }),
    },
  };
}
