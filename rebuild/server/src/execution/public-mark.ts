/**
 * The mark price of a pair, read from each exchange's public pages. No key is
 * used. The order adapters have no price read of their own, and a bot needs
 * one to size its orders and to know when a stop or target has been passed.
 *
 * Checked against the real exchanges on 18 Dec 2026: Bitget, Bitunix, BloFin
 * (live and demo), Aster and WEEX answer as read here. Binance turned the
 * checking computer's location away, so its address is still as documented only.
 */

import type { FetchLike } from "./wire.ts";

export type MarkVenue = "binance" | "bitget" | "bitunix" | "blofin" | "aster" | "weex";
export type MarkReader = (symbol: string) => Promise<number | null>;

export interface MarkOptions {
  readonly env?: "mainnet" | "demo";
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

interface Recipe {
  readonly host: string;
  readonly demoHost?: string;
  path(symbol: string): string;
  /** The mark price in the answer, or undefined when it is not there. */
  pick(body: any, symbol: string): unknown;
}

const first = (rows: unknown): any => (Array.isArray(rows) ? rows[0] : rows);

const RECIPES: Record<MarkVenue, Recipe> = {
  binance: {
    host: "https://fapi.binance.com",
    demoHost: "https://demo-fapi.binance.com",
    path: (symbol) => `/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`,
    pick: (body) => first(body)?.markPrice,
  },
  aster: {
    host: "https://fapi.asterdex.com",
    path: (symbol) => `/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`,
    pick: (body) => first(body)?.markPrice,
  },
  bitget: {
    host: "https://api.bitget.com",
    path: (symbol) => `/api/v2/mix/market/symbol-price?productType=USDT-FUTURES&symbol=${encodeURIComponent(symbol)}`,
    pick: (body) => (body?.code === "00000" ? first(body.data)?.markPrice : undefined),
  },
  bitunix: {
    host: "https://fapi.bitunix.com",
    path: (symbol) => `/api/v1/futures/market/tickers?symbols=${encodeURIComponent(symbol)}`,
    pick: (body, symbol) => (Number(body?.code) === 0
      ? (Array.isArray(body.data) ? body.data.find((row: any) => row?.symbol === symbol) : body.data)?.markPrice
      : undefined),
  },
  blofin: {
    host: "https://openapi.blofin.com",
    demoHost: "https://demo-trading-openapi.blofin.com",
    path: (symbol) => `/api/v1/market/mark-price?instId=${encodeURIComponent(symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}-USDT` : symbol)}`,
    pick: (body) => (String(body?.code) === "0" ? first(body.data)?.markPrice : undefined),
  },
  weex: {
    host: "https://api-contract.weex.com",
    // Checked against WEEX itself on 18 Dec 2026: the answer is a list with one row.
    path: (symbol) => `/capi/v3/market/premiumIndex?symbol=${encodeURIComponent(symbol)}`,
    pick: (body) => first(body?.data ?? body)?.markPrice,
  },
};

export function isMarkVenue(venue: string): venue is MarkVenue {
  return Object.hasOwn(RECIPES, venue);
}

/**
 * A mark-price read for one exchange. It answers null when the exchange has
 * no such pair or its answer holds no usable price, and throws when the
 * exchange could not be reached, so "no price" is never mistaken for a price.
 */
export function markPriceReader(venue: MarkVenue, options: MarkOptions = {}): MarkReader {
  const recipe = RECIPES[venue];
  const base = (options.baseUrl ?? (options.env === "demo" && recipe.demoHost ? recipe.demoHost : recipe.host)).replace(/\/+$/, "");
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 8_000;
  return async (symbol) => {
    let response: Response;
    try {
      response = await fetchFn(`${base}${recipe.path(symbol)}`, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new Error(`${venue} did not answer the price read: ${(error as Error).message}`);
    }
    // An exchange that turns this computer's location away has not said the pair is unknown.
    if (response.status === 451 || response.status === 403) throw new Error(`${venue} does not serve this computer's location, so its prices could not be read (HTTP ${response.status})`);
    if (response.status >= 500 || response.status === 429) throw new Error(`${venue} did not answer the price read (HTTP ${response.status})`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return null;
    }
    const mark = Number(recipe.pick(body, symbol));
    return Number.isFinite(mark) && mark > 0 ? mark : null;
  };
}
