import { CRUISER, CruiserSignalBook, type CruiserSignal, validCruiserBar } from "../domain/cruiser.ts";
import type { Bar } from "../domain/indicator-math.ts";
import { BYBIT_REST, defaultFetchJson, readBybitInstruments, type FetchJson } from "../feed/universe.ts";
import { bybitBars, type BarSource } from "./candles.ts";

const minute = CRUISER.minuteMs;
const historyMs = 7 * 24 * 60 * minute;
const refreshMs = 5 * minute;
const staleRosterMs = 15 * minute;

/** Only continuous USDT perpetuals in Bybit's current trading census. */
export interface CruiserMarket {
  symbol: string;
  listedAt: number;
  supportsLeverage: boolean;
}

export async function cruiserMarkets(base: string, fetchJson: FetchJson): Promise<CruiserMarket[]> {
  const rows = await readBybitInstruments("linear", base, async (url) => {
    const page = await fetchJson(url);
    if (!Array.isArray(page?.list) || page.list.some((row) => !row || typeof row !== "object")) {
      throw new Error("Bybit returned an incomplete perpetuals catalogue.");
    }
    return page;
  }, (line) => { throw new Error(line); });
  return [...new Map(rows.flatMap((row) => {
    const symbol = String(row.symbol ?? "");
    if (!/^[A-Z0-9]{1,26}USDT$/.test(symbol) || row.status !== "Trading"
      || row.contractType !== "LinearPerpetual" || row.settleCoin !== "USDT") return [];
    const launch = Number(row.launchTime);
    return [[symbol, { symbol, listedAt: Number.isSafeInteger(launch) && launch > 0 ? launch : 0,
      supportsLeverage: Number(row.leverageFilter?.maxLeverage) >= CRUISER.leverage }] as const];
  })).values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

interface MarketState extends CruiserMarket {
  book?: CruiserSignalBook;
  retryAt: number;
}

export interface CruiserFeedStatus {
  phase: "off" | "starting" | "scanning" | "waiting";
  markets: number;
  ready: number;
  tradable: number;
  lastCensus: number | null;
  error: string | null;
}

export interface CruiserFeedOptions {
  readonly now?: () => number;
  readonly census?: () => Promise<CruiserMarket[]>;
  readonly bars?: BarSource;
}

/**
 * Shared, opt-in price scanner. Fresh reads and backfill have separate pools;
 * all new REST calls share one pace, so restarting doesn't flood the exchange.
 * Only a newly closed candle on a warmed, uninterrupted stream can open a trade.
 */
export class CruiserFeed {
  private readonly now: () => number;
  private readonly census: () => Promise<CruiserMarket[]>;
  private readonly bars: BarSource;
  private readonly markets = new Map<string, MarketState>();
  private readonly signals = new Map<string, CruiserSignal>();
  private active = false;
  private generation = 0;
  private lastCensus: number | null = null;
  private nextCensus = 0;
  private nextRead = 0;
  private warming = false;
  private reading = false;
  private refreshing = false;
  private error: string | null = null;

  constructor(options: CruiserFeedOptions = {}) {
    this.now = options.now ?? Date.now;
    const base = process.env.TRELLIS_BYBIT_REST || BYBIT_REST;
    let nextRequest = 0;
    const paced: FetchJson = async (url) => {
      const generation = this.generation;
      const at = Math.max(performance.now(), nextRequest);
      nextRequest = at + 38; // about 26 requests/s for the entire desk
      const wait = at - performance.now();
      if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait).unref());
      if (!this.current(generation)) throw new Error("Cruiser is paused.");
      const result = await defaultFetchJson(url);
      const request = new URL(url);
      if (request.pathname === "/v5/market/kline" && (result.symbol !== request.searchParams.get("symbol") || result.category !== "linear")) {
        throw new Error("The exchange returned candles for a different market.");
      }
      return result;
    };
    this.census = options.census ?? (() => cruiserMarkets(base, paced));
    this.bars = options.bars ?? bybitBars(paced, base);
  }

  private current(generation: number): boolean { return this.active && generation === this.generation; }

  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    this.generation++;
    if (!active) {
      this.signals.clear();
      this.nextRead = 0;
      // Keep warmed indicators during a pause. A later read repairs the gap
      // using closed history, without trading an old setup.
    } else {
      this.nextCensus = 0;
    }
  }

  status(): CruiserFeedStatus {
    const ready = [...this.markets.values()].filter(({ book }) => !!book && book.lastBar === this.closedBar(this.now())).length;
    return {
      phase: !this.active ? "off" : !this.freshRoster(this.now()) ? (this.error ? "waiting" : "starting") : ready ? "scanning" : "starting",
      markets: this.markets.size,
      ready,
      tradable: [...this.markets.values()].filter(({ supportsLeverage }) => supportsLeverage).length,
      lastCensus: this.lastCensus,
      error: this.error,
    };
  }

  candidates(now = this.now()): Array<{ symbol: string; signal: CruiserSignal }> {
    if (!this.active || !this.freshRoster(now)) return [];
    const fresh = [];
    for (const [symbol, signal] of this.signals) {
      if (signal.at + minute <= now) {
        this.signals.delete(symbol);
      } else if (this.markets.get(symbol)?.supportsLeverage) {
        fresh.push({ symbol, signal });
      }
    }
    return fresh;
  }

  isCurrent(symbol: string, signal: CruiserSignal, now = this.now()): boolean {
    return this.active && this.freshRoster(now) && !!this.markets.get(symbol)?.supportsLeverage
      && this.signals.get(symbol) === signal && signal.at <= now && now < signal.at + minute;
  }

  private closedBar(now: number): number { return Math.floor(now / minute) * minute - minute; }
  private freshRoster(now: number): boolean { return this.lastCensus !== null && now - this.lastCensus < staleRosterMs; }

  /** A coordinator tick never blocks the order runner. The returned work is available to tests. */
  async poll(): Promise<void> {
    if (!this.active) return;
    const now = this.now(), generation = this.generation;
    if (!this.refreshing && now >= this.nextCensus) {
      this.refreshing = true;
      this.nextCensus = now + minute;
      try {
        const rows = await this.census();
        if (!rows.length) throw new Error("Bybit returned no trading USDT perpetuals.");
        if (!this.current(generation)) return;
        const live = new Set(rows.map((row) => row.symbol));
        for (const symbol of this.markets.keys()) if (!live.has(symbol)) {
          this.markets.delete(symbol);
          this.signals.delete(symbol);
        }
        for (const row of rows) {
          const existing = this.markets.get(row.symbol);
          if (existing && existing.listedAt === row.listedAt) {
            existing.supportsLeverage = row.supportsLeverage;
          } else {
            this.markets.set(row.symbol, { ...row, retryAt: 0 });
            this.signals.delete(row.symbol);
          }
        }
        this.lastCensus = this.now();
        this.nextCensus = this.lastCensus + refreshMs;
        this.error = null;
      } catch (error) {
        if (this.current(generation)) this.error = (error as Error).message;
      } finally { this.refreshing = false; }
    }
    if (!this.current(generation) || !this.freshRoster(this.now())) return;

    const work: Promise<void>[] = [];
    if (!this.reading && now >= this.nextRead) {
      this.reading = true;
      // Read shortly after the minute ends; retry missing candles on later ticks.
      this.nextRead = now + 3_000;
      const due = [...this.markets.values()].filter((row) =>
        row.book && row.retryAt <= now && row.book.lastBar !== this.closedBar(now));
      work.push(pool(due, 14, (row) => this.readMarket(row, generation)).finally(() => { this.reading = false; }));
    }
    if (!this.warming) {
      const cold = [...this.markets.values()].filter((row) => !row.book && row.retryAt <= now);
      if (cold.length) {
        this.warming = true;
        // Small batches keep a newly listed market or a retry from being stuck
        // behind the complete startup warm-up queue.
        work.push(pool(cold.slice(0, 12), 4, (row) => this.warmMarket(row, generation)).finally(() => { this.warming = false; }));
      }
    }
    await Promise.all(work);
  }

  private async warmMarket(row: MarketState, generation: number): Promise<void> {
    if (!this.current(generation)) return;
    const now = this.now(), last = this.closedBar(now);
    try {
      const first = Math.max(last + minute - historyMs, Math.floor(row.listedAt / minute) * minute);
      const bars = await this.bars(row.symbol, "linear", 1, first, last + minute);
      if (!this.current(generation) || this.markets.get(row.symbol) !== row) return;
      const tail = contiguousTail(bars, last);
      if (tail.length < 60) throw new Error("Waiting for 60 consecutive closed candles.");
      const book = new CruiserSignalBook();
      for (const bar of tail) book.observe(bar);
      row.book = book;
      row.retryAt = 0;
    } catch {
      if (this.current(generation)) row.retryAt = this.now() + 2 * minute;
    }
  }

  private async readMarket(row: MarketState, generation: number): Promise<void> {
    if (!this.current(generation) || !row.book) return;
    const now = this.now(), last = this.closedBar(now), from = row.book.lastBar! + minute;
    if (from > last) return;
    const book = row.book;
    if (last - from >= historyMs) { delete row.book; this.signals.delete(row.symbol); return; }
    try {
      const bars = await this.bars(row.symbol, "linear", 1, from, last + minute);
      if (!this.current(generation) || this.markets.get(row.symbol) !== row || row.book !== book) return;
      if (!bars.length || bars.at(-1)!.t !== last) {
        row.retryAt = this.now() + 4_000;
        return;
      }
      if (bars.length !== (last - from) / minute + 1 || bars.some((bar, index) => bar.t !== from + index * minute || !validCruiserBar(bar))) {
        delete row.book;
        this.signals.delete(row.symbol);
        return;
      }
      // A catch-up can warm the model but must never act on its old candles.
      let signal: CruiserSignal | null = null;
      for (const bar of bars) signal = book.observe(bar);
      this.signals.delete(row.symbol);
      if (signal && bars.length === 1 && signal.at <= this.now() && signal.at + minute > this.now()) {
        this.signals.set(row.symbol, signal);
      }
      row.retryAt = 0;
    } catch {
      if (this.current(generation)) row.retryAt = this.now() + 5_000;
    }
  }
}

function contiguousTail(bars: readonly Bar[], last: number): Bar[] {
  let start = bars.length;
  let expected = last;
  while (start && bars[start - 1].t === expected && validCruiserBar(bars[start - 1])) {
    start--;
    expected -= minute;
  }
  return bars.slice(start);
}

async function pool<T>(rows: readonly T[], concurrency: number, work: (row: T) => Promise<void>): Promise<void> {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(rows.length, concurrency) }, async () => {
    while (index < rows.length) await work(rows[index++]);
  }));
}
