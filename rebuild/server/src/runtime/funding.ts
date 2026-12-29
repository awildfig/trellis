/**
 * Past funding payments from Bybit's public market data, so a replay can count
 * what an open trade paid or received. No key needed.
 */

import type { FundingPoint } from "../domain/averaging-bot.ts";
import { BYBIT_REST, defaultFetchJson, type FetchJson } from "../feed/universe.ts";

const PAGE = 200;

export type FundingSource = (symbol: string, category: "linear" | "inverse", from: number, to: number) => Promise<FundingPoint[]>;

/** Payments in [from, to], oldest first, paging backwards. */
export function bybitFunding(fetchJson: FetchJson = defaultFetchJson, baseUrl = process.env.TRELLIS_BYBIT_REST || BYBIT_REST): FundingSource {
  return async (symbol, category, from, to) => {
    const rows = new Map<number, number>();
    let cursor = to;
    for (let page = 0; page < 60 && cursor >= from; page++) {
      const query = new URLSearchParams({ category, symbol, startTime: String(from), endTime: String(cursor), limit: String(PAGE) });
      const result = await fetchJson(`${baseUrl}/v5/market/funding/history?${query}`);
      const list: Record<string, string>[] = Array.isArray(result?.list) ? result.list as any : [];
      let oldest = cursor + 1;
      for (const row of list) {
        const t = Number(row.fundingRateTimestamp), rate = Number(row.fundingRate);
        if (!(t >= from && t <= to) || !Number.isFinite(rate)) continue;
        rows.set(t, rate);
        oldest = Math.min(oldest, t);
      }
      if (list.length < PAGE || oldest > cursor) break;
      cursor = oldest - 1;
    }
    return [...rows].map(([t, rate]) => ({ t, rate })).sort((a, b) => a.t - b.t);
  };
}

/** The same, or null when it cannot be read or is empty: the replay then says funding was not counted. */
export async function fundingOrNull(source: FundingSource | null | undefined, symbol: string, category: "linear" | "inverse", from: number, to: number): Promise<FundingPoint[] | null> {
  if (!source) return null;
  try {
    const points = await source(symbol, category, from, to);
    return points.length ? points : null;
  } catch {
    return null;
  }
}
