/**
 * Candles and the order book of a pair, read from each of the six other
 * exchanges' public pages, so the Terminal's chart and book show the exchange
 * the order goes to. No key is used.
 *
 * Checked against the real exchanges on 18 Dec 2026 (BTCUSDT, 5m, depth 5):
 * Bitget, Bitunix, BloFin, Aster and WEEX answer as read here. Binance turns
 * the checking computer's location away; its paths are the same as Aster's
 * (Aster copies Binance's futures pages), so they are read the same way.
 *
 * BloFin counts in contracts: its book sizes are turned into coins with the
 * pair's contract value, read once from its instrument list.
 */

import type { Candle, OrderBook } from "./bybit-public.ts";
import type { FetchLike } from "./wire.ts";
import type { MarkVenue } from "./public-mark.ts";

export interface PublicMarket {
  candles(symbol: string, timeframe: string, limit?: number): Promise<Candle[]>;
  book(symbol: string, depth?: number): Promise<OrderBook>;
}

export interface PublicMarketOptions {
  readonly env?: "mainnet" | "demo";
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

type Level = [number, number];

const num = (value: unknown): number => Number(value);
const levels = (rows: unknown, scale = 1): Level[] =>
  (Array.isArray(rows) ? rows : [])
    .map((row) => (Array.isArray(row) ? [num(row[0]), num(row[1]) * scale] as Level : null))
    .filter((row): row is Level => row !== null && row.every(Number.isFinite) && row[0] > 0);
const blofinId = (symbol: string) => (symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}-USDT` : symbol);

/** The candle lengths each exchange names, by the Terminal's own names. A missing one is not offered there. */
const BINANCE_TF: Record<string, string> = { "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "2h": "2h", "4h": "4h", "6h": "6h", "12h": "12h", "1d": "1d", "1w": "1w" };
const UPPER_TF: Record<string, string> = { "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1H", "2h": "2H", "4h": "4H", "6h": "6H", "12h": "12H", "1d": "1D", "1w": "1W" };
const BITGET_TF: Record<string, string> = { ...UPPER_TF };
delete BITGET_TF["2h"];
const BITUNIX_TF: Record<string, string> = { "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "2h": "2h", "4h": "4h", "6h": "6h", "12h": "12h", "1d": "1d", "1w": "1w" };

interface Recipe {
  readonly host: string;
  readonly demoHost?: string;
  readonly tf: Record<string, string>;
  candlePath(symbol: string, tf: string, limit: number): string;
  /** Candles in the answer, any order; null when the answer is a refusal. */
  candles(body: any): Candle[] | null;
  bookPath(symbol: string, depth: number): string;
  book(body: any): { bids: Level[]; asks: Level[]; ts: number | null; contracts?: boolean } | null;
}

/** Binance's futures pages, which Aster copies. Depth comes in fixed steps. */
const binanceLike = (host: string, demoHost?: string): Recipe => ({
  host,
  demoHost,
  tf: BINANCE_TF,
  candlePath: (symbol, tf, limit) => `/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=${tf}&limit=${limit}`,
  candles: (body) => (Array.isArray(body)
    ? body.map((row: any) => ({ t: num(row[0]), o: num(row[1]), h: num(row[2]), l: num(row[3]), c: num(row[4]), v: num(row[5]) }))
    : null),
  bookPath: (symbol, depth) => `/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=${[5, 10, 20, 50, 100].find((step) => step >= depth) ?? 100}`,
  book: (body) => (body && Array.isArray(body.bids) ? { bids: levels(body.bids), asks: levels(body.asks), ts: num(body.T ?? body.E) || null } : null),
});

const RECIPES: Record<MarkVenue, Recipe> = {
  binance: binanceLike("https://fapi.binance.com", "https://demo-fapi.binance.com"),
  aster: binanceLike("https://fapi.asterdex.com"),
  weex: {
    ...binanceLike("https://api-contract.weex.com"),
    candlePath: (symbol, tf, limit) => `/capi/v3/market/klines?symbol=${encodeURIComponent(symbol)}&interval=${tf}&limit=${limit}`,
    // WEEX takes only some depths; 15 and 200 are accepted, 5 and 20 are not.
    bookPath: (symbol, depth) => `/capi/v3/market/depth?symbol=${encodeURIComponent(symbol)}&limit=${depth <= 15 ? 15 : 200}`,
  },
  bitget: {
    host: "https://api.bitget.com",
    tf: BITGET_TF,
    candlePath: (symbol, tf, limit) => `/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=${tf}&limit=${limit}`,
    candles: (body) => (body?.code === "00000" && Array.isArray(body.data)
      ? body.data.map((row: any) => ({ t: num(row[0]), o: num(row[1]), h: num(row[2]), l: num(row[3]), c: num(row[4]), v: num(row[5]) }))
      : null),
    bookPath: (symbol, depth) => `/api/v2/mix/market/merge-depth?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&limit=${[1, 5, 15, 50, 100].find((step) => step >= depth) ?? 100}`,
    book: (body) => (body?.code === "00000" && body.data ? { bids: levels(body.data.bids), asks: levels(body.data.asks), ts: num(body.data.ts) || null } : null),
  },
  bitunix: {
    host: "https://fapi.bitunix.com",
    tf: BITUNIX_TF,
    candlePath: (symbol, tf, limit) => `/api/v1/futures/market/kline?symbol=${encodeURIComponent(symbol)}&interval=${tf}&limit=${limit}`,
    candles: (body) => (Number(body?.code) === 0 && Array.isArray(body.data)
      ? body.data.map((row: any) => ({ t: num(row.time), o: num(row.open), h: num(row.high), l: num(row.low), c: num(row.close), v: num(row.baseVol) }))
      : null),
    bookPath: (symbol, depth) => `/api/v1/futures/market/depth?symbol=${encodeURIComponent(symbol)}&limit=${[1, 5, 15, 50, 100].find((step) => step >= depth) ?? 100}`,
    book: (body) => (Number(body?.code) === 0 && body.data ? { bids: levels(body.data.bids), asks: levels(body.data.asks), ts: null } : null),
  },
  blofin: {
    host: "https://openapi.blofin.com",
    demoHost: "https://demo-trading-openapi.blofin.com",
    tf: UPPER_TF,
    candlePath: (symbol, tf, limit) => `/api/v1/market/candles?instId=${encodeURIComponent(blofinId(symbol))}&bar=${tf}&limit=${limit}`,
    // Row: time, open, high, low, close, contracts, coins, quote, finished. Volume in coins.
    candles: (body) => (String(body?.code) === "0" && Array.isArray(body.data)
      ? body.data.map((row: any) => ({ t: num(row[0]), o: num(row[1]), h: num(row[2]), l: num(row[3]), c: num(row[4]), v: num(row[6]) }))
      : null),
    bookPath: (symbol, depth) => `/api/v1/market/books?instId=${encodeURIComponent(blofinId(symbol))}&size=${Math.max(1, Math.min(100, depth))}`,
    book: (body) => {
      const row = String(body?.code) === "0" && Array.isArray(body.data) ? body.data[0] : null;
      return row ? { bids: levels(row.bids), asks: levels(row.asks), ts: num(row.ts) || null, contracts: true } : null;
    },
  },
};

/** The candle lengths an exchange's chart can show. */
export function chartTimeframes(venue: MarkVenue): string[] {
  return Object.keys(RECIPES[venue].tf);
}

export function publicMarket(venue: MarkVenue, options: PublicMarketOptions = {}): PublicMarket {
  const recipe = RECIPES[venue];
  const base = (options.baseUrl ?? (options.env === "demo" && recipe.demoHost ? recipe.demoHost : recipe.host)).replace(/\/+$/, "");
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 8_000;
  const contractValues = new Map<string, number>();

  const get = async (path: string): Promise<any> => {
    let response: Response;
    try {
      response = await fetchFn(`${base}${path}`, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new Error(`${venue} did not answer: ${(error as Error).message}`);
    }
    if (response.status === 451 || response.status === 403) throw new Error(`${venue} does not serve this computer's location (HTTP ${response.status})`);
    if (response.status >= 500 || response.status === 429) throw new Error(`${venue} did not answer (HTTP ${response.status})`);
    try {
      return await response.json();
    } catch {
      return null;
    }
  };

  const contractValue = async (symbol: string): Promise<number> => {
    const known = contractValues.get(symbol);
    if (known) return known;
    const body = await get(`/api/v1/market/instruments?instId=${encodeURIComponent(blofinId(symbol))}`);
    const value = num(Array.isArray(body?.data) ? body.data[0]?.contractValue : NaN);
    if (!(value > 0)) throw new Error(`${venue} did not say how big one ${symbol} contract is`);
    contractValues.set(symbol, value);
    return value;
  };

  return {
    async candles(symbol, timeframe, limit = 200) {
      const tf = recipe.tf[timeframe];
      if (!tf) throw new Error(`${venue} has no ${timeframe} candles. Pick one of ${Object.keys(recipe.tf).join(", ")}.`);
      const body = await get(recipe.candlePath(symbol.toUpperCase(), tf, Math.max(10, Math.min(200, Math.trunc(limit)))));
      const rows = recipe.candles(body);
      if (!rows) throw new Error(`${venue} has no candles for ${symbol}`);
      return rows
        .filter((row) => [row.t, row.o, row.h, row.l, row.c].every((value) => Number.isFinite(value) && value > 0))
        .sort((a, b) => a.t - b.t);
    },
    async book(symbol, depth = 12) {
      const want = Math.max(1, Math.min(100, Math.trunc(depth)));
      const body = await get(recipe.bookPath(symbol.toUpperCase(), want));
      const read = recipe.book(body);
      if (!read) throw new Error(`${venue} has no order book for ${symbol}`);
      const scale = read.contracts ? await contractValue(symbol.toUpperCase()) : 1;
      const scaled = (rows: Level[]) => rows.slice(0, want).map(([price, size]) => [price, size * scale] as Level);
      const bids = scaled([...read.bids].sort((a, b) => b[0] - a[0]));
      const asks = scaled([...read.asks].sort((a, b) => a[0] - b[0]));
      return { symbol: symbol.toUpperCase(), bids, asks, ts: read.ts };
    },
  };
}
