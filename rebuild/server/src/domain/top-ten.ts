/** Quote-driven paper rules. This module has no exchange or order transport. */

export const TOP_TEN = Object.freeze({
  maxEntries: 250,
  rankFreshMs: 60 * 60_000,
  quoteFreshMs: 30_000,
  seedStartMinute: 75,
  seedEndMinute: 22 * 60,
  rearmMs: 2000,
  profileBars: 96,
  valueArea: 0.7,
});

export type TopTenSide = "long" | "short";

export interface TopTenMarket {
  symbol: string;
  qtyStep: number;
  priceStep: number;
}

export interface TopTenRankRow {
  asset: string;
  capUsd: number;
  stablecoin: boolean;
  /** Null when Bybit has no live USDT perpetual for this ranked asset. */
  market: TopTenMarket | null;
}

export interface TopTenRanking {
  at: number;
  rows: readonly TopTenRankRow[];
}

function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function validTopTenMarket(market: TopTenMarket): boolean {
  return !!market && typeof market.symbol === "string" && /^[A-Z0-9]{1,26}USDT$/.test(market.symbol)
    && positive(market.qtyStep) && positive(market.priceStep);
}

/** Rank the asset first. Venue coverage must not silently replace a missing market. */
export function rankTopTen(snapshot: TopTenRanking): TopTenRankRow[] {
  const assets = new Set<string>();
  const symbols = new Set<string>();
  if (!Number.isSafeInteger(snapshot.at) || snapshot.at < 0 || !Array.isArray(snapshot.rows)) {
    throw new Error("Invalid Top Ten ranking timestamp or rows.");
  }
  for (const row of snapshot.rows) {
    if (!row || typeof row.asset !== "string" || !row.asset || assets.has(row.asset)
      || typeof row.stablecoin !== "boolean" || !positive(row.capUsd)) {
      throw new Error("Invalid or duplicate asset in Top Ten ranking.");
    }
    assets.add(row.asset);
    if (row.market !== null) {
      if (!validTopTenMarket(row.market) || symbols.has(row.market.symbol)) throw new Error("Invalid or duplicate Top Ten contract.");
      symbols.add(row.market.symbol);
    }
  }
  return snapshot.rows.filter((row) => !row.stablecoin)
    .sort((a, b) => b.capUsd - a.capUsd || a.asset.localeCompare(b.asset, "en")).slice(0, 10);
}

export function topTenSeedWindow(at: number): boolean {
  const minute = Math.floor(at / 60_000) % 1440;
  return minute >= TOP_TEN.seedStartMinute && minute < TOP_TEN.seedEndMinute;
}

/** A volume-profile source prepares a trigger. The basket freezes its reference here. */
export interface TopTenPreparation {
  side: TopTenSide;
  reference: number;
  trigger: number;
}

export interface TopTenQuote {
  at: number;
  price: number;
  /** Receipt time for a delayed feed. Omit it for an ordered historical replay. */
  receivedAt?: number;
  preparation?: TopTenPreparation;
  cancelSeed?: boolean;
}

export interface TopTenPaperConfig extends TopTenMarket {
  startingEquity: number;
  feeBps: number;
  /** Smaller limits are used only as study comparisons. */
  maxEntries?: number;
}

export interface TopTenBasket {
  readonly id: string;
  readonly side: TopTenSide;
  readonly openedAt: number;
  readonly scale: number;
  readonly baseQty: number;
  entries: number;
  average: number;
  lastFill: number;
  target: number;
  addPendingAt: number | null;
  fees: number;
  funding: number;
}

interface Seed extends TopTenPreparation {
  at: number;
  baseQty: number;
}

export interface TopTenPaperState {
  cash: number;
  realised: number;
  fees: number;
  funding: number;
  price: number | null;
  lastQuoteAt: number | null;
  lastFundingAt: number | null;
  rearmAt: number;
  nextBasket: number;
  seed: Seed | null;
  basket: TopTenBasket | null;
  fills: number;
  closed: number;
  wins: number;
  peakEntries: number;
  refusedSeeds: number;
  staleQuotes: number;
}

export type TopTenDecision =
  | { kind: "prepared" | "seed-refused" | "cancelled" | "ignored" | "no-change" }
  | { kind: "seed" | "recovery"; id: string; entries: number; price: number; target: number }
  | { kind: "recovery-pending"; id: string; threshold: number }
  | { kind: "exit"; id: string; price: number; net: number; entries: number };

const unchanged = { kind: "no-change" } as const;
const direction = (side: TopTenSide) => side === "long" ? 1 : -1;

function stepped(value: number, step: number, round: (x: number) => number): number {
  return Number((round(value / step) * step).toPrecision(15));
}

function target(average: number, side: TopTenSide, scale: number, step: number): number {
  return stepped(average + direction(side) * 15 * scale, step, Math.round);
}

export function topTenRecovery(basket: TopTenBasket): number {
  return basket.lastFill - direction(basket.side) * (basket.entries <= 2 ? 26 : 6) * basket.scale;
}

export class TopTenPaper {
  private readonly config: Readonly<TopTenPaperConfig>;
  private readonly limit: number;
  private readonly state: TopTenPaperState;

  constructor(config: TopTenPaperConfig, checkpoint?: TopTenPaperState) {
    this.limit = config.maxEntries ?? TOP_TEN.maxEntries;
    if (!validTopTenMarket(config) || !positive(config.startingEquity)
      || !Number.isFinite(config.feeBps) || config.feeBps < 0
      || !Number.isInteger(this.limit) || this.limit < 1 || this.limit > TOP_TEN.maxEntries) {
      throw new Error("Invalid Top Ten paper settings.");
    }
    this.config = Object.freeze({ ...config });
    const basket = checkpoint?.basket;
    if (basket && (!Number.isInteger(basket.entries) || basket.entries < 1 || basket.entries > this.limit
      || typeof basket.id !== "string" || !basket.id.startsWith(config.symbol + ":")
      || ![basket.baseQty, basket.scale, basket.average, basket.lastFill, basket.target].every(positive)
      || (basket.side !== "long" && basket.side !== "short")
      || (basket.entries === this.limit && basket.addPendingAt !== null))) {
      throw new Error("Top Ten checkpoint does not match this market or entry limit.");
    }
    this.state = checkpoint ? structuredClone(checkpoint) : {
      cash: config.startingEquity, realised: 0, fees: 0, funding: 0, price: null, lastQuoteAt: null, lastFundingAt: null,
      rearmAt: 0, nextBasket: 1, seed: null, basket: null, fills: 0, closed: 0, wins: 0,
      peakEntries: 0, refusedSeeds: 0, staleQuotes: 0,
    };
  }

  checkpoint(): TopTenPaperState { return structuredClone(this.state); }

  get equity(): number {
    const { basket, price, cash } = this.state;
    return basket && price !== null
      ? cash + direction(basket.side) * basket.baseQty * basket.entries * (price - basket.average)
      : cash;
  }

  get canPrepare(): boolean { return !this.state.basket && !this.state.seed; }
  get seedPreparedAt(): number | null { return this.state.seed?.at ?? null; }

  cancelPreparation(at: number): boolean {
    if (!this.state.seed) return false;
    this.state.seed = null;
    this.state.rearmAt = at + TOP_TEN.rearmMs;
    return true;
  }

  /** A known delisting or feed halt retires unfilled paper intent. Keep marked exposure. */
  freeze(at: number): void {
    this.cancelPreparation(at);
    if (this.state.basket) this.state.basket.addPendingAt = null;
  }

  /** This is the last observed price before funding, never a later candle close. */
  fund(at: number, rate: number): void {
    const s = this.state;
    if (!Number.isSafeInteger(at) || at < 0 || !Number.isFinite(rate)) throw new Error("Invalid Top Ten funding event.");
    if (s.lastFundingAt !== null && at <= s.lastFundingAt) return;
    if (s.lastQuoteAt !== null && at < s.lastQuoteAt) throw new Error("Top Ten funding is out of quote order.");
    s.lastFundingAt = at;
    if (!s.basket || s.price === null) return;
    const amount = -direction(s.basket.side) * s.basket.baseQty * s.basket.entries * s.price * rate;
    s.cash += amount;
    s.funding += amount;
    s.basket.funding += amount;
  }

  observe(quote: TopTenQuote, maySeed: boolean): TopTenDecision {
    const s = this.state, { at, price } = quote;
    const received = quote.receivedAt ?? at;
    if (!Number.isSafeInteger(at) || at < 0 || !positive(price) || !Number.isSafeInteger(received) || received < at) {
      throw new Error("Invalid Top Ten quote.");
    }
    if ((s.lastQuoteAt !== null && at <= s.lastQuoteAt) || received - at > TOP_TEN.quoteFreshMs
      || (s.lastFundingAt !== null && at < s.lastFundingAt)) {
      s.staleQuotes++;
      return { kind: "ignored" };
    }
    s.lastQuoteAt = at;
    s.price = price;
    const basket = s.basket;
    if (basket) {
      const sign = direction(basket.side);
      // A crossed exit wins over a pending recovery on the same observation.
      if (sign * (price - basket.target) >= 0) return this.exit(basket, at);
      if (basket.addPendingAt !== null) return this.fillRecovery(basket, price);
      if (basket.entries < this.limit) {
        const threshold = topTenRecovery(basket);
        if (sign * (price - threshold) <= 0) {
          basket.addPendingAt = at;
          return { kind: "recovery-pending", id: basket.id, threshold };
        }
      }
      return unchanged;
    }

    const seedAllowed = maySeed && topTenSeedWindow(at);
    if (s.seed) {
      if (!seedAllowed || quote.cancelSeed) {
        this.cancelPreparation(at);
        return { kind: "cancelled" };
      }
      if (direction(s.seed.side) * (price - s.seed.trigger) >= 0) return this.fillSeed(s.seed, at, price);
      return unchanged;
    }

    const plan = quote.preparation;
    if (!plan || !seedAllowed || quote.cancelSeed || at < s.rearmAt) return unchanged;
    if ((plan.side !== "long" && plan.side !== "short") || !positive(plan.reference) || !positive(plan.trigger)) {
      throw new Error("Invalid Top Ten preparation.");
    }
    const baseQty = stepped(s.cash * 0.001 / plan.reference, this.config.qtyStep, (qty) => Math.floor(qty + 1e-10));
    if (!(baseQty > 0)) {
      s.refusedSeeds++;
      s.rearmAt = at + TOP_TEN.rearmMs;
      return { kind: "seed-refused" };
    }
    s.seed = { ...plan, at, baseQty };
    return { kind: "prepared" };
  }

  private fee(qty: number, price: number): number {
    const fee = qty * price * this.config.feeBps / 10_000;
    this.state.cash -= fee;
    this.state.fees += fee;
    return fee;
  }

  private fillSeed(seed: Seed, at: number, price: number): TopTenDecision {
    const s = this.state, scale = seed.reference / 3000;
    const takeProfit = target(price, seed.side, scale, this.config.priceStep);
    if (takeProfit <= 0 || direction(seed.side) * (takeProfit - price) <= 0) {
      s.seed = null;
      s.refusedSeeds++;
      s.rearmAt = at + TOP_TEN.rearmMs;
      return { kind: "seed-refused" };
    }
    const basket: TopTenBasket = {
      id: `${this.config.symbol}:${s.nextBasket++}`, side: seed.side, openedAt: at, scale, baseQty: seed.baseQty,
      entries: 1, average: price, lastFill: price, target: takeProfit,
      addPendingAt: null, fees: this.fee(seed.baseQty, price), funding: 0,
    };
    s.basket = basket;
    s.seed = null;
    s.fills++;
    s.peakEntries = Math.max(1, s.peakEntries);
    return { kind: "seed", id: basket.id, entries: 1, price, target: basket.target };
  }

  private fillRecovery(basket: TopTenBasket, price: number): TopTenDecision {
    const s = this.state;
    basket.average = (basket.average * basket.entries + price) / (basket.entries + 1);
    basket.entries++;
    basket.lastFill = price;
    basket.target = target(basket.average, basket.side, basket.scale, this.config.priceStep);
    basket.addPendingAt = null;
    basket.fees += this.fee(basket.baseQty, price);
    s.fills++;
    s.peakEntries = Math.max(s.peakEntries, basket.entries);
    return { kind: "recovery", id: basket.id, entries: basket.entries, price, target: basket.target };
  }

  private exit(basket: TopTenBasket, at: number): TopTenDecision {
    const s = this.state;
    const qty = basket.baseQty * basket.entries;
    const gross = direction(basket.side) * qty * (basket.target - basket.average);
    const net = gross - basket.fees - this.fee(qty, basket.target) + basket.funding;
    s.cash += gross;
    s.realised += net;
    s.closed++;
    if (net > 0) s.wins++;
    s.basket = null;
    s.rearmAt = at + TOP_TEN.rearmMs;
    return { kind: "exit", id: basket.id, price: basket.target, net, entries: basket.entries };
  }
}
