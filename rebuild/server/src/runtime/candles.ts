/**
 * Finished candles from Bybit's public market data, with volume, for the
 * Strategy builder's live check and its test on past prices. No key needed.
 */

import { BYBIT_REST, defaultFetchJson, type FetchJson } from "../feed/universe.ts";
import type { Bar } from "../domain/indicator-math.ts";

const INTERVAL: Record<number, string> = { 1: "1", 3: "3", 5: "5", 15: "15", 30: "30", 60: "60", 240: "240", 1440: "D" };
const PAGE = 1000;

export type BarSource = (symbol: string, category: "linear" | "inverse", minutes: number, from: number, to: number) => Promise<Bar[]>;

/**
 * Candles that opened in [from, to) and have closed by `to`, oldest first,
 * paging backwards. At most 60 pages.
 */
export function bybitBars(fetchJson: FetchJson = defaultFetchJson, baseUrl = process.env.TRELLIS_BYBIT_REST || BYBIT_REST): BarSource {
  return async (symbol, category, minutes, from, to) => {
    const interval = INTERVAL[minutes];
    if (!interval) throw new Error(`Bybit has no ${minutes}-minute candles.`);
    const step = minutes * 60_000;
    const last = Math.floor(to / step) * step - step; // newest finished candle
    const rows = new Map<number, Bar>();
    let cursor = last;
    for (let page = 0; page < 60 && cursor >= from; page++) {
      const query = new URLSearchParams({
        category, symbol, interval,
        start: String(Math.max(from, cursor - (PAGE - 1) * step)), end: String(cursor), limit: String(PAGE),
      });
      const result = await fetchJson(`${baseUrl}/v5/market/kline?${query}`);
      const list: string[][] = Array.isArray(result?.list) ? result.list : [];
      if (!list.length) break;
      let oldest = cursor;
      // Volume is in the base coin: linear rows carry it in [5]; inverse rows
      // carry USD contracts in [5] and the coin amount (turnover) in [6].
      const volAt = category === "inverse" ? 6 : 5;
      for (const row of list) {
        const t = Number(row[0]);
        if (!(t >= from && t <= last)) continue;
        rows.set(t, { t, o: Number(row[1]), h: Number(row[2]), l: Number(row[3]), c: Number(row[4]), v: Number(row[volAt]) || 0 });
        oldest = Math.min(oldest, t);
      }
      if (oldest >= cursor) break;
      cursor = oldest - step;
    }
    return [...rows.values()].sort((a, b) => a.t - b.t);
  };
}
