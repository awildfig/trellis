/**
 * Bybit public market data for the Terminal: pairs, prices, candles and the
 * order book. No key is needed, so the Terminal shows live prices before an
 * account is connected. Public data is the same for Demo and Real accounts, so
 * it is always read from Bybit's main host.
 *
 * Answers are cached briefly so a page that redraws does not hammer Bybit.
 */

import { asNumber, asText, encodeQuery, type FetchLike, Transport } from "./wire.ts";
import { BYBIT_MAINNET, parseRules, type BybitRules } from "./bybit.ts";

export interface BybitTicker {
  readonly symbol: string;
  readonly last: number | null;
  readonly mark: number | null;
  readonly index: number | null;
  readonly change24hPct: number | null;
  readonly high24h: number | null;
  readonly low24h: number | null;
  readonly turnover24h: number | null;
  readonly fundingRate: number | null;
  readonly nextFundingTime: number | null;
  readonly bid: number | null;
  readonly ask: number | null;
}

export interface Candle {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly v: number;
}

export interface OrderBook {
  readonly symbol: string;
  readonly bids: Array<[number, number]>;
  readonly asks: Array<[number, number]>;
  readonly ts: number | null;
}

/** The candle lengths the Terminal offers, mapped to Bybit's interval codes. */
export const INTERVALS: Readonly<Record<string, string>> = {
  "1m": "1", "3m": "3", "5m": "5", "15m": "15", "30m": "30",
  "1h": "60", "2h": "120", "4h": "240", "6h": "360", "12h": "720",
  "1d": "D", "1w": "W",
};

export class BybitPublicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BybitPublicError";
  }
}

function rowOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

interface Cached<T> {
  at: number;
  value: T;
}

export class BybitPublic {
  private readonly transport: Transport;
  private readonly now: () => number;
  private readonly cache = new Map<string, Cached<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(options: { baseUrl?: string; fetch?: FetchLike; now?: () => number; timeoutMs?: number } = {}) {
    this.transport = new Transport({
      venue: "bybit",
      baseUrl: options.baseUrl ?? BYBIT_MAINNET,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs ?? 10_000,
    });
    this.now = options.now ?? Date.now;
  }

  private async get(path: string, params: Record<string, unknown>, ttlMs: number): Promise<unknown> {
    const key = `${path}?${encodeQuery(params)}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttlMs) return hit.value;
    const running = this.inflight.get(key);
    if (running) return running;
    const load = (async () => {
      let answer;
      try {
        answer = await this.transport.json({ method: "GET", path, query: encodeQuery(params) });
      } catch {
        throw new BybitPublicError("Bybit did not answer. Prices will come back when the connection does.");
      }
      const body = rowOf(answer.body);
      if (answer.status === 403) {
        throw new BybitPublicError("Bybit refused this computer's internet address. Bybit blocks some countries.");
      }
      if (answer.status < 200 || answer.status >= 300 || asNumber(body.retCode) !== 0) {
        const message = asText(body.retMsg) || `HTTP ${answer.status}`;
        throw new BybitPublicError(`Bybit refused the price request: ${message}`);
      }
      this.cache.set(key, { at: this.now(), value: body.result });
      return body.result;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, load);
    return load;
  }

  /** Every live USDT perpetual and its trading rules. */
  async rules(): Promise<Map<string, BybitRules>> {
    const out = new Map<string, BybitRules>();
    let cursor = "";
    for (let page = 0; page < 10; page += 1) {
      const result = rowOf(await this.get("/v5/market/instruments-info", {
        category: "linear", limit: 1000, ...(cursor ? { cursor } : {}),
      }, 10 * 60_000));
      const list = Array.isArray(result.list) ? result.list.map(rowOf) : [];
      for (const row of list) {
        const rules = parseRules(row);
        if (rules) out.set(rules.symbol, rules);
      }
      cursor = asText(result.nextPageCursor);
      if (!cursor) break;
    }
    if (!out.size) throw new BybitPublicError("Bybit sent an empty list of pairs.");
    return out;
  }

  async rulesFor(symbol: string): Promise<BybitRules | null> {
    return (await this.rules()).get(symbol.toUpperCase()) ?? null;
  }

  /** Prices for every USDT perpetual, read once and shared. */
  async tickers(): Promise<Map<string, BybitTicker>> {
    const result = rowOf(await this.get("/v5/market/tickers", { category: "linear" }, 3_000));
    const list = Array.isArray(result.list) ? result.list.map(rowOf) : [];
    const out = new Map<string, BybitTicker>();
    for (const row of list) {
      const symbol = asText(row.symbol);
      if (!symbol.endsWith("USDT")) continue;
      const pct = asNumber(row.price24hPcnt);
      out.set(symbol, {
        symbol,
        last: asNumber(row.lastPrice),
        mark: asNumber(row.markPrice),
        index: asNumber(row.indexPrice),
        change24hPct: pct === null ? null : pct * 100,
        high24h: asNumber(row.highPrice24h),
        low24h: asNumber(row.lowPrice24h),
        turnover24h: asNumber(row.turnover24h),
        fundingRate: asNumber(row.fundingRate),
        nextFundingTime: asNumber(row.nextFundingTime),
        bid: asNumber(row.bid1Price),
        ask: asNumber(row.ask1Price),
      });
    }
    return out;
  }

  async ticker(symbol: string): Promise<BybitTicker | null> {
    return (await this.tickers()).get(symbol.toUpperCase()) ?? null;
  }

  /** Candles, oldest first. */
  async candles(symbol: string, timeframe: string, limit = 200): Promise<Candle[]> {
    const interval = INTERVALS[timeframe];
    if (!interval) throw new BybitPublicError(`There is no ${timeframe} candle. Pick one of ${Object.keys(INTERVALS).join(", ")}.`);
    const result = rowOf(await this.get("/v5/market/kline", {
      category: "linear", symbol: symbol.toUpperCase(), interval, limit: Math.max(10, Math.min(1000, limit)),
    }, 5_000));
    const list = Array.isArray(result.list) ? result.list : [];
    const candles: Candle[] = [];
    for (const row of list) {
      if (!Array.isArray(row)) continue;
      const [t, o, h, l, c, v] = row.map((cell) => Number(cell));
      if ([t, o, h, l, c].every(Number.isFinite)) candles.push({ t, o, h, l, c, v: Number.isFinite(v) ? v : 0 });
    }
    return candles.sort((a, b) => a.t - b.t);
  }

  async book(symbol: string, depth = 25): Promise<OrderBook> {
    const result = rowOf(await this.get("/v5/market/orderbook", {
      category: "linear", symbol: symbol.toUpperCase(), limit: Math.max(1, Math.min(200, depth)),
    }, 1_000));
    const side = (value: unknown): Array<[number, number]> =>
      (Array.isArray(value) ? value : [])
        .map((level) => (Array.isArray(level) ? [Number(level[0]), Number(level[1])] as [number, number] : null))
        .filter((level): level is [number, number] => level !== null && level.every(Number.isFinite));
    return { symbol: asText(result.s) || symbol.toUpperCase(), bids: side(result.b), asks: side(result.a), ts: asNumber(result.ts) };
  }
}
