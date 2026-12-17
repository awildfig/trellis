/**
 * The market facts a band needs from Bybit's public REST: candles and tickers.
 *
 * The band cache is deliberately blind to the network (`engine/bands/cache.ts`
 * takes a fetcher), so everything Bybit-shaped lives here: the interval words,
 * the paging, the ticker fields, and the small caches that keep a 600-pair warm
 * pass from asking for the same ticker 600 times.
 *
 * Two properties are the point:
 *
 *   - **Off unless asked.** Nothing dials until a caller calls `candles` or
 *     `tickers`; the module has no timer of its own. The server only constructs
 *     it behind `CURRENTS_BANDS=1`, so the corpus and every test stay offline.
 *   - **A failure is reported, never thrown into a clock.** `tickers` keeps its
 *     last good snapshot when a read fails, and `candles` rejects with the real
 *     reason so the cache can record it on the pair.
 *
 * `turnover24h` is quote-denominated on a linear contract, which is exactly the
 * `volume24h` Gate A reads (`minRolling24hVolumeUsdt`), so no conversion is done.
 */

import type { BandCandle, CandleRequest } from "../engine/bands/cache.ts";
import { BYBIT_REST, defaultFetchJson, type FetchJson } from "./universe.ts";

type Row = Record<string, any>;

/** The ticker fields Gate A and the order size read. */
export interface TickerSnapshot {
  /** `lastPrice` per symbol: the `mark` on the wire. */
  readonly marks: Readonly<Record<string, number>>;
  /** `turnover24h` per symbol, in quote currency. */
  readonly volume24h: Readonly<Record<string, number>>;
  readonly at: number;
}

export interface MarketDataOptions {
  readonly fetchJson?: FetchJson;
  readonly baseUrl?: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** How long a ticker snapshot is reused. Ten seconds is one funding tick. */
  readonly tickerTtlMs?: number;
  /** The page size a venue serves (Bybit: 200..1000). */
  readonly pageLimit?: number;
  /** Pages per pair, so one mis-set lookback cannot page forever. */
  readonly maxPages?: number;
}

export class BybitMarketData {
  private readonly fetchJson: FetchJson;
  private readonly baseUrl: string;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly ttlMs: number;
  private readonly pageLimit: number;
  private readonly maxPages: number;

  private cached: TickerSnapshot | null = null;
  private inflight: Promise<TickerSnapshot | null> | null = null;

  constructor(options: MarketDataOptions = {}) {
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.baseUrl = options.baseUrl ?? BYBIT_REST;
    this.clock = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line) => console.log(line));
    this.ttlMs = options.tickerTtlMs ?? 10_000;
    this.pageLimit = Math.min(1000, Math.max(200, options.pageLimit ?? 1000));
    // Sixteen pages of 1,000 is 16,000 candles, above the 12,000-candle window
    // cap the band cache defaults to, so a full window never stops at a page seam.
    this.maxPages = Math.max(1, options.maxPages ?? 16);
  }

  /** The last good snapshot, for a reader that may not wait. Null until one lands. */
  lastTickers(): TickerSnapshot | null {
    return this.cached;
  }

  /**
   * Marks and 24 h turnover, refreshed at most once per TTL.
   *
   * One in-flight read is shared by every caller, so a tick loop and a band pass
   * do not turn into two requests. A failed read returns the previous snapshot
   * and logs once: a stale mark is a fact with an age, and refusing every entry
   * because a ticker endpoint blinked is worse than trading on a 10 s old price
   * the venue will re-price at the order anyway.
   */
  async tickers(): Promise<TickerSnapshot | null> {
    const now = this.clock();
    if (this.cached && now - this.cached.at < this.ttlMs) return this.cached;
    if (this.inflight) return this.inflight;
    this.inflight = this.readTickers().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async readTickers(): Promise<TickerSnapshot | null> {
    const url = `${this.baseUrl}/v5/market/tickers?category=linear`;
    try {
      const result = await this.fetchJson(url);
      const rows = Array.isArray(result?.list) ? (result.list as Row[]) : [];
      const marks: Record<string, number> = {};
      const volume24h: Record<string, number> = {};
      for (const row of rows) {
        const symbol = String(row.symbol ?? "").trim().toUpperCase();
        if (!symbol) continue;
        const mark = Number(row.lastPrice);
        if (Number.isFinite(mark) && mark > 0) marks[symbol] = mark;
        const turnover = Number(row.turnover24h);
        if (Number.isFinite(turnover) && turnover >= 0) volume24h[symbol] = turnover;
      }
      this.cached = { marks, volume24h, at: this.clock() };
      return this.cached;
    } catch (error) {
      const reason = messageOf(error);
      this.log(`[market] tickers unavailable: ${reason}${this.cached ? "; keeping the previous snapshot" : ""}`);
      return this.cached;
    }
  }

  /**
   * Closed candles, oldest first, up to `count`.
   *
   * Bybit serves newest first and pages backwards from `end`, so each page is
   * reversed and the next `end` is one millisecond before the oldest row this
   * page carried. Paging stops when the venue returns a short page (no more
   * history) or the request is full.
   */
  async candles(request: CandleRequest): Promise<readonly BandCandle[]> {
    const wanted = Math.max(1, Math.trunc(request.count));
    const rows: BandCandle[] = [];
    let end = Math.trunc(request.now);
    for (let page = 0; page < this.maxPages && rows.length < wanted; page += 1) {
      const limit = Math.min(this.pageLimit, wanted - rows.length);
      const url =
        `${this.baseUrl}/v5/market/kline?category=linear` +
        `&symbol=${encodeURIComponent(request.symbol)}` +
        `&interval=${encodeURIComponent(request.venueInterval)}` +
        `&limit=${limit}&end=${end}`;
      const result = await this.fetchJson(url);
      const list = Array.isArray(result?.list) ? (result.list as unknown[]) : [];
      if (list.length === 0) break;
      let oldest = Number.POSITIVE_INFINITY;
      // The venue sends newest first; this loop keeps that page's own order and
      // reverses it below, so an out-of-order row cannot shift the window.
      for (const entry of list) {
        const candle = readCandle(entry);
        if (!candle) continue;
        rows.push(candle);
        if (candle.openTime < oldest) oldest = candle.openTime;
      }
      if (list.length < limit || !Number.isFinite(oldest)) break;
      end = oldest - 1;
    }
    rows.sort((left, right) => left.openTime - right.openTime);
    return rows.length > wanted ? rows.slice(rows.length - wanted) : rows;
  }

  /** The shape the band cache wants, bound to this venue. */
  fetcher(): (request: CandleRequest) => Promise<readonly BandCandle[]> {
    return (request) => this.candles(request);
  }
}

/** `[startTime, open, high, low, close, volume, turnover]`, all strings. */
export function readCandle(entry: unknown): BandCandle | null {
  if (!Array.isArray(entry) || entry.length < 6) return null;
  const openTime = Number(entry[0]);
  const high = Number(entry[2]);
  const low = Number(entry[3]);
  const close = Number(entry[4]);
  const volume = Number(entry[5]);
  if (![openTime, high, low, close, volume].every((value) => Number.isFinite(value))) return null;
  if (!(openTime > 0) || !(high > 0) || !(low > 0) || !(close > 0)) return null;
  return { openTime, high, low, close, volume };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
