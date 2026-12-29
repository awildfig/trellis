/**
 * Backfilled results for averaging bots: each one replayed over the exchange's
 * real price history, so a starter shows what it would actually have done.
 *
 * A bot that opens on a strategy's rules is replayed with them, over 12 months
 * as well as the last 90 days: one quarter says little about a trend bot.
 *
 * Candles and funding come from Bybit's public market data (no key needed). Results are
 * kept in `backfill.json` next to the data file for 12 hours, so opening the
 * Create screen does not refetch 90 days of candles every time.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { backtest, type AveragingSettings, type BacktestResult, type Candle } from "../domain/averaging-bot.ts";
import { readyStrategy } from "../domain/strategy.ts";
import { bybitBars } from "./candles.ts";
import { bybitFunding, fundingOrNull } from "./funding.ts";
import { prepareTest } from "./strategy-test.ts";
import { BYBIT_REST, defaultFetchJson, type FetchJson } from "../feed/universe.ts";

export const BACKFILL_DAYS = 90;
export const YEAR_DAYS = 365;
export const CANDLE_MINUTES = 15;
const KEEP_MS = 12 * 3_600_000;
const PAGE = 1000;

export interface Backfill {
  readonly ok: boolean;
  readonly at: number;
  readonly result?: BacktestResult;
  /** The same bot over the last 12 months, for bots that open on a ready-made strategy. */
  readonly year?: BacktestResult;
  readonly error?: string;
}

/** Read `days` of candles, oldest first, paging backwards from now. */
export async function bybitCandles(
  symbol: string, category: "linear" | "inverse", days: number, now: number,
  fetchJson: FetchJson = defaultFetchJson, baseUrl = process.env.TRELLIS_BYBIT_REST || BYBIT_REST,
): Promise<Candle[]> {
  const step = CANDLE_MINUTES * 60_000;
  const end = Math.floor(now / step) * step - 1; // last finished candle
  const start = end - days * 86_400_000;
  const rows = new Map<number, Candle>();
  let cursor = end;
  for (let page = 0; page < 100 && cursor > start; page++) {
    const query = new URLSearchParams({
      category, symbol, interval: String(CANDLE_MINUTES),
      start: String(Math.max(start, cursor - PAGE * step)), end: String(cursor), limit: String(PAGE),
    });
    const result = await fetchJson(`${baseUrl}/v5/market/kline?${query}`);
    const list: string[][] = Array.isArray(result?.list) ? result.list : [];
    if (!list.length) break;
    let oldest = cursor;
    for (const row of list) {
      const t = Number(row[0]);
      if (!(t >= start && t <= end)) continue;
      rows.set(t, { t, o: Number(row[1]), h: Number(row[2]), l: Number(row[3]), c: Number(row[4]) });
      oldest = Math.min(oldest, t);
    }
    if (oldest >= cursor) break;
    cursor = oldest - 1;
  }
  return [...rows.values()].sort((a, b) => a.t - b.t);
}

/** Raised when the replay itself changes, so results it worked out before are not shown. */
const REPLAY_VERSION = 2;

function key(settings: AveragingSettings): string {
  return createHash("sha256").update(JSON.stringify([REPLAY_VERSION, settings])).digest("hex").slice(0, 16);
}

function cachePath(dataFile: string): string {
  return join(dirname(dataFile), "backfill.json");
}

function readCache(dataFile: string): Record<string, Backfill> {
  try {
    const value = JSON.parse(readFileSync(cachePath(dataFile), "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function writeCache(dataFile: string, cache: Record<string, Backfill>): void {
  const path = cachePath(dataFile);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
  renameSync(temp, path);
}

const running = new Map<string, Promise<Backfill>>();

/**
 * The backfilled result for one set of settings: from the cache when fresh,
 * otherwise fetched and replayed. Failures are cached too, for a short while,
 * so a blocked exchange does not get asked on every page load.
 */
export async function backfill(
  dataFile: string, settings: AveragingSettings,
  options: { now?: number; fetchJson?: FetchJson; refresh?: boolean } = {},
): Promise<Backfill> {
  const now = options.now ?? Date.now();
  const id = key(settings);
  const cached = readCache(dataFile)[id];
  const fresh = cached && now - cached.at < (cached.ok ? KEEP_MS : 10 * 60_000);
  if (cached && fresh && !options.refresh) return cached;
  const pending = running.get(id);
  if (pending) return pending;
  const job = (async (): Promise<Backfill> => {
    let entry: Backfill;
    try {
      const ready = settings.startWhen === "rules" ? readyStrategy(settings.strategyId) : null;
      const funding = bybitFunding(options.fetchJson);
      if (ready) {
        const test = await prepareTest(settings, ready.def, bybitBars(options.fetchJson), now, { days: YEAR_DAYS, funding });
        entry = { ok: true, at: now, result: test.replay(now - BACKFILL_DAYS * 86_400_000), year: test.replay() };
      } else {
        const candles = await bybitCandles(settings.symbol, settings.category, BACKFILL_DAYS, now, options.fetchJson);
        if (candles.length < 96) throw new Error(`only ${candles.length} candles came back for ${settings.symbol}`);
        const paid = await fundingOrNull(funding, settings.symbol, settings.category, candles[0].t, now);
        entry = { ok: true, at: now, result: backtest(settings, candles, CANDLE_MINUTES, undefined, paid) };
      }
    } catch (error) {
      entry = { ok: false, at: now, error: `Price history for ${settings.symbol} could not be read from Bybit: ${(error as Error).message}` };
    }
    try {
      const cache = readCache(dataFile);
      cache[id] = entry;
      writeCache(dataFile, cache);
    } catch {
      // A cache that cannot be written only costs a refetch next time.
    }
    return entry;
  })().finally(() => running.delete(id));
  running.set(id, job);
  return job;
}

/**
 * What is known now, without waiting: the cached result when there is one,
 * otherwise `pending` while a fetch starts in the background. Pages poll this,
 * so opening a screen never waits on 90 days of candles.
 */
export function backfillNow(dataFile: string, settings: AveragingSettings, now = Date.now()): Backfill & { pending?: boolean } {
  const id = key(settings);
  const cached = readCache(dataFile)[id];
  const fresh = cached && now - cached.at < (cached.ok ? KEEP_MS : 10 * 60_000);
  if (!fresh && !running.has(id)) void backfill(dataFile, settings, { now }).catch(() => undefined);
  if (cached) return { ...cached, pending: !fresh };
  return { ok: false, at: now, pending: true };
}
