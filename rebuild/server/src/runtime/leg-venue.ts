/**
 * What the Hedge bot and Grids need from an exchange: USDT perpetuals in hedge
 * mode, where a pair can hold a long and a short at the same time ("legs").
 *
 * Both runners talk only to this interface, so they can be tested against a
 * small fake and so another exchange can join by writing one adapter.
 * `bybit-leg-venue.ts` fits Bybit to it.
 */

export type LegSide = "long" | "short";

export interface LegRules {
  readonly qtyStep: number;
  readonly priceStep: number;
  readonly minQty: number;
  /** Smallest order value the exchange takes, in USDT. */
  readonly minNotional: number | null;
  readonly maxLeverage: number | null;
}

/** One side of a pair as the exchange holds it now. */
export interface Leg {
  readonly side: LegSide;
  readonly size: number;
  readonly avgPrice: number;
  readonly liqPrice: number | null;
  readonly openedAt?: number | null;
}

export interface LegOrder {
  readonly orderId: string;
  readonly clientId: string;
  readonly side: "buy" | "sell";
  /** The leg the order belongs to. */
  readonly leg: LegSide | null;
  readonly price: number | null;
  readonly triggerPrice: number | null;
  readonly qty: number;
  readonly filled: number;
  readonly reduceOnly: boolean;
}

export interface LegLookup {
  readonly orderId: string;
  /** `waiting` is a conditional order whose trigger has not been reached. */
  readonly status: "filled" | "partial" | "resting" | "waiting" | "gone";
  readonly filledQty: number;
  readonly avgPrice: number;
}

export interface LegOrderRequest {
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly leg: LegSide;
  readonly type: "market" | "limit";
  /** Already on the exchange's size step. */
  readonly qty: number;
  /** Already on the exchange's price step. */
  readonly price?: number;
  readonly reduceOnly?: boolean;
  /** A conditional order that waits until the mark rises or falls to `price`. */
  readonly trigger?: { readonly price: number; readonly direction: "rise" | "fall" };
  /** Our own id, so a lost answer is looked up instead of sent again. */
  readonly clientId: string;
}

export interface LegVenue {
  rules(symbol: string): Promise<LegRules | null>;
  /** Mark price. */
  price(symbol: string): Promise<number>;
  mode(symbol: string): Promise<"one-way" | "hedge">;
  /** Switch the pair to hedge mode. Exchanges refuse while it has anything open. */
  useHedgeMode(symbol: string): Promise<void>;
  setLeverage(symbol: string, leverage: number): Promise<void>;
  /** Both legs, absent when flat. */
  legs(symbol: string): Promise<Leg[]>;
  openOrders(symbol: string): Promise<LegOrder[]>;
  place(order: LegOrderRequest): Promise<{ orderId: string }>;
  /**
   * The order carrying our id, or null when the exchange has never seen it.
   * `sentAt` is when it was sent, for exchanges that search their history by time.
   */
  lookup(symbol: string, clientId: string, sentAt?: number): Promise<LegLookup | null>;
  cancel(symbol: string, orderId: string): Promise<void>;
}

/** The exchange said no (as opposed to "maybe": a lost answer). */
export function isRefusal(error: unknown): boolean {
  return (error as { outcome?: string } | null)?.outcome === "rejected";
}

/**
 * How many decimal places a step has: 0.01 has 2, 0.5 has 1, 0.25 has 2, 10 has
 * none. Counted from the step itself, so a step such as 0.25 is not cut to 0.3.
 */
export function stepDecimals(step: number): number {
  if (!(step > 0) || !Number.isFinite(step)) return 0;
  for (let decimals = 0; decimals < 12; decimals++) {
    const scaled = step * 10 ** decimals;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9 * Math.max(1, scaled) && Math.round(scaled) > 0) return decimals;
  }
  return 12;
}

/** Round down onto a step, without float dust. */
export function floorTo(value: number, step: number): number {
  if (!(step > 0)) return value;
  const n = Math.floor(value / step + 1e-9);
  const decimals = stepDecimals(step);
  return Number((n * step).toFixed(Math.min(12, decimals)));
}

/** Round to the nearest step, without float dust. */
export function roundTo(value: number, step: number): number {
  if (!(step > 0)) return value;
  const n = Math.round(value / step);
  const decimals = stepDecimals(step);
  return Number((n * step).toFixed(Math.min(12, decimals)));
}

/** The opening and closing order sides for a leg. */
export function openSide(leg: LegSide): "buy" | "sell" {
  return leg === "long" ? "buy" : "sell";
}
export function closeSide(leg: LegSide): "buy" | "sell" {
  return leg === "long" ? "sell" : "buy";
}
