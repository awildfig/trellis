/**
 * The band cache: the record the entry gate reads, warmed through the core.
 *
 * `runTick` refuses every print while `bands[symbol]` is missing or not ready,
 * and the scheduler hands it whatever its source says. Before this module the
 * answer was always "nothing", so the bot was correct and inert. This module is
 * the missing producer: candles from the venue, one `bands` request per pair,
 * one record per pair, and the ready/stale arithmetic the product applies to it.
 *
 *   1. the settings sanitiser and its eight-part key   spec/bot-liq-scalper.md §2.2
 *   2. the candle window and the refresh schedule     spec/bot-liq-scalper.md §2.3
 *   3. the `bands` request and its reply              spec/bands.md §2.1, §3
 *   4. the rolling VWAP the band is measured against  spec/bands.md §4.1
 *   5. ready, stale, and the refusal sentences        spec/bot-liq-scalper.md §2.3
 *
 * The cache is per context, and it owns no socket and no timer of its own: the
 * worker in `runtime/bands.ts` calls `warmDue` on a clock and the scheduler reads
 * `snapshot` when it builds a tick. That split is what makes every rule here
 * testable without a venue or a core.
 *
 * One rule is load-bearing and easy to lose: a band is never trusted because it
 * was stored. `ready` is recomputed against the clock and the key on every read,
 * and a key change un-readies every record, which is what stops a settings edit
 * from trading on bands computed for the previous settings (spec §2.3).
 */

import type { EngineClient } from "../index.ts";
import type { BandRecord } from "../../runtime/tick.ts";

/* -------------------------------------------------------------------------- */
/* The timeframes the settings may name                                        */
/* -------------------------------------------------------------------------- */

/** One timeframe: its id, its length, and the word a venue wants for it. */
export interface BandTimeframe {
  readonly id: string;
  readonly ms: number;
  /** Bybit's kline interval for this span (`1`, `3`, `60`, `D`, ...). */
  readonly venue: string;
}

/**
 * `EHt` (`:9345`): the closed list of accepted spans. Anything else is replaced
 * by 5m plus the fail-closed sentence, and the raw value stays in the key so the
 * replacement cannot pass for a supported setting (spec §2.2).
 */
export const BAND_TIMEFRAMES: Readonly<Record<string, BandTimeframe>> = {
  "1m": { id: "1m", ms: 60_000, venue: "1" },
  "3m": { id: "3m", ms: 180_000, venue: "3" },
  "5m": { id: "5m", ms: 300_000, venue: "5" },
  "15m": { id: "15m", ms: 900_000, venue: "15" },
  "30m": { id: "30m", ms: 1_800_000, venue: "30" },
  "1h": { id: "1h", ms: 3_600_000, venue: "60" },
  "2h": { id: "2h", ms: 7_200_000, venue: "120" },
  "3h": { id: "3h", ms: 10_800_000, venue: "180" },
  "4h": { id: "4h", ms: 14_400_000, venue: "240" },
  "6h": { id: "6h", ms: 21_600_000, venue: "360" },
  "12h": { id: "12h", ms: 43_200_000, venue: "720" },
  "1d": { id: "1d", ms: 86_400_000, venue: "D" },
};

export const FALLBACK_TIMEFRAME = "5m";
export const DAY_MS = 86_400_000;

/** `kA` clamps the read path to 1..500 and then to `windowCap-1` (`:9076`). */
export const PERIOD_MIN = 1;
export const PERIOD_MAX = 500;

/** The risk levels are clamped 1..100 (`:9077`, `:9078`). */
export const RISK_MIN = 1;
export const RISK_MAX = 100;

/** The lookback is clamped 1..90 days (`:9079`). */
export const LOOKBACK_MIN_DAYS = 1;
export const LOOKBACK_MAX_DAYS = 90;

/** `WHt = 3` and the 15-minute floor (`spec/bot-liq-scalper.md` §2.3). */
export const BAND_STALE_CANDLES = 3;
export const BAND_STALE_FLOOR_MS = 15 * 60 * 1000;

/** `W(tfMs) = max(tfMs, 5 min)`, plus 2 s slack and 0..29 s of jitter (`JHt`). */
export const REFRESH_FLOOR_MS = 5 * 60 * 1000;
export const REFRESH_SLACK_MS = 2_000;
export const REFRESH_JITTER_STEPS = 30;
export const REFRESH_JITTER_MS = 1_000;

/**
 * The most candles this build will fetch for one pair.
 *
 * The product refuses an over-budget install at save time, sizing the budget
 * from the machine's RAM (`LHt`); a rebuild that warms lazily has to make the
 * same choice somewhere, and it makes it here, per pair, with a sentence rather
 * than by quietly computing a band over a short window. 12,000 covers the
 * shipped default (7 days at 1m is 10,080) and 41 days at 5m; `CURRENTS_BANDS_MAX_CANDLES`
 * raises it on a big machine, and the 90-day 1m case stays refused with its
 * sentence rather than fetched 129,600 rows at a time.
 */
export const DEFAULT_MAX_CANDLES = 12_000;

/* -------------------------------------------------------------------------- */
/* The settings block                                                          */
/* -------------------------------------------------------------------------- */

/** `sy(entry)`: every value the key and the request read, already sanitised. */
export interface BandSettings {
  /** `vwmaTimeframe` as configured, before the fail-closed replacement. */
  readonly rawTimeframe: string;
  /** The span that actually runs. */
  readonly timeframe: string;
  readonly timeframeMs: number;
  /** The venue's word for the span. */
  readonly venueInterval: string;
  /** The fail-closed sentence when the configured span is not supported. */
  readonly refusal: string | null;
  readonly period: number;
  readonly longRisk: number;
  readonly shortRisk: number;
  /** Days, as stored. */
  readonly lookback: number;
  /** `olbMinLongVwapPct` as a fraction, which is what the core floors with. */
  readonly minLong: number;
  readonly minShort: number;
  /** Candles the window needs: `max(period + 1, lookback days at this span)`. */
  readonly target: number;
  /** The eight-part `configRevision` (`spec/bot-liq-scalper.md` §2.2). */
  readonly cfgKey: string;
  /** A refusal other than the timeframe one, when the window cannot be served. */
  readonly targetRefusal: string | null;
}

function numberOf(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * Read the band block a context's liq-scalper runs with.
 *
 * Defaults are the read-path defaults in spec/bot-config.md §4: period 5,
 * risks 2, lookback 7 days, floors 0, timeframe 1m as stored, 5m when the stored
 * span is not one the product serves.
 */
export function bandSettings(
  document: Record<string, any> | undefined,
  options: { readonly maxCandles?: number } = {},
): BandSettings {
  const entry = document?.entry ?? {};
  const rawTimeframe = String(entry.vwmaTimeframe ?? "1m").trim() || "1m";
  const known = BAND_TIMEFRAMES[rawTimeframe];
  const timeframe = known ? known.id : FALLBACK_TIMEFRAME;
  const frame = BAND_TIMEFRAMES[timeframe];

  const period = clamp(Math.trunc(numberOf(entry.vwmaPeriod, 5)), PERIOD_MIN, PERIOD_MAX);
  const longRisk = clamp(Math.trunc(numberOf(entry.olbLongRisk, 2)), RISK_MIN, RISK_MAX);
  const shortRisk = clamp(Math.trunc(numberOf(entry.olbShortRisk, 2)), RISK_MIN, RISK_MAX);
  const lookback = clamp(Math.trunc(numberOf(entry.olbLookbackDays, 7)), LOOKBACK_MIN_DAYS, LOOKBACK_MAX_DAYS);
  const minLong = clamp(numberOf(entry.olbMinLongVwapPct, 0), 0, 100) / 100;
  const minShort = clamp(numberOf(entry.olbMinShortVwapPct, 0), 0, 100) / 100;

  // `max(period + 1, lookback days at this span)`: the stored lookback is raised
  // so the period always has candles to look at (spec/bot-config.md §4).
  const target = Math.max(period + 1, Math.ceil((lookback * DAY_MS) / frame.ms));

  const cap = options.maxCandles ?? DEFAULT_MAX_CANDLES;
  const targetRefusal =
    target > cap
      ? `the ${lookback}-day lookback at ${timeframe} needs ${target} candles per pair, above this build's ${cap}-candle cap; shorten the lookback, choose a longer timeframe, or raise CURRENTS_BANDS_MAX_CANDLES`
      : null;

  return {
    rawTimeframe,
    timeframe,
    timeframeMs: frame.ms,
    venueInterval: frame.venue,
    refusal: known
      ? null
      : `configured Optimized VWMA timeframe "${rawTimeframe}" is unsupported; 5m is retained only for safe plumbing and this bot remains fail-closed until corrected`,
    period,
    longRisk,
    shortRisk,
    lookback,
    minLong,
    minShort,
    target,
    cfgKey: [rawTimeframe, timeframe, period, longRisk, shortRisk, lookback, minLong, minShort].join("|"),
    targetRefusal,
  };
}

/** `RX(refreshMs) = max(3 x tfMs, 15 min)` (spec §2.3). */
export function bandStaleWindowMs(settings: BandSettings): number {
  return Math.max(BAND_STALE_CANDLES * settings.timeframeMs, BAND_STALE_FLOOR_MS);
}

/** `W(tfMs) = max(tfMs, 5 min)`. */
export function refreshWindowMs(settings: BandSettings): number {
  return Math.max(settings.timeframeMs, REFRESH_FLOOR_MS);
}

/** `qGt`: the epsilon every band carries (`0x617fe8`). */
export const BAND_EPSILON = 1e-4;

/* -------------------------------------------------------------------------- */
/* Candles and the rolling VWAP                                                */
/* -------------------------------------------------------------------------- */

/** `WireCandle` (spec/bands.md §2.1): five fields, and no `open` on the wire. */
export interface BandCandle {
  readonly openTime: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

/** What one pair's window fetcher is asked for. */
export interface CandleRequest {
  readonly symbol: string;
  readonly timeframe: string;
  readonly venueInterval: string;
  readonly count: number;
  /** The clock, so a paging fetcher knows where "now" is. */
  readonly now: number;
}

export type CandleFetcher = (request: CandleRequest) => Promise<readonly BandCandle[]>;

/**
 * `CalculateRollingVWAP` (spec/bands.md §4.1), transcribed rather than improved.
 *
 * The two clamps are strict `<`, `0.01 / close` is allowed to be `Infinity`, and
 * the fallback is the candle's own close. A "cleaner" version changes answers on
 * flat or zero-volume candles, which is exactly the corner a band test uses.
 */
export function rollingVwap(candles: readonly BandCandle[], period: number): number[] {
  const window = Math.max(1, Math.trunc(period));
  let sumVolume = 0;
  let sumPV = 0;
  const out: number[] = [];
  for (let index = 0; index < candles.length; index += 1) {
    const candle = candles[index];
    const volume = Number(candle.volume);
    const typical = (Number(candle.low) + Number(candle.high) + Number(candle.close)) / 3;
    sumVolume += volume;
    sumPV += typical * volume;
    if (index >= window) {
      const gone = candles[index - window];
      const goneVolume = Number(gone.volume);
      const goneTypical = (Number(gone.low) + Number(gone.high) + Number(gone.close)) / 3;
      sumVolume -= goneVolume;
      sumPV -= goneTypical * goneVolume;
    }
    if (sumVolume < 0.01 / Number(candle.close)) sumVolume = 0;
    if (sumPV < 1e-4) sumPV = 0;
    out.push(sumPV === 0 || sumVolume === 0 ? Number(candle.close) : sumPV / sumVolume);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* The request and the record                                                  */
/* -------------------------------------------------------------------------- */

export interface BandRequestInput {
  readonly botId: string;
  readonly symbol: string;
  readonly settings: BandSettings;
  readonly candles: readonly BandCandle[];
}

/**
 * The `bands` body (spec/bands.md §2.1), version 1: no `window`, because the
 * delta cache is a performance path whose absence cannot change an answer.
 *
 * `inputRevision` is `count + "@" + lastOpenTime` for this op, not the
 * `cfgKey@computedAt` spelling `trigger` uses (spec §2.2). The two are sent as
 * two fields and never reconciled.
 */
export function bandRequest(input: BandRequestInput): Record<string, unknown> {
  const { botId, symbol, settings, candles } = input;
  const last = candles[candles.length - 1];
  const observedAtMs = last ? Number(last.openTime) : 0;
  return {
    contextKey: botId,
    botId,
    symbol,
    configRevision: settings.cfgKey,
    inputRevision: `${candles.length}@${observedAtMs}`,
    observedAtMs,
    candles: candles.map((candle) => ({
      openTime: Number(candle.openTime),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume),
    })),
    period: settings.period,
    longRisk: settings.longRisk,
    shortRisk: settings.shortRisk,
    minLong: settings.minLong,
    minShort: settings.minShort,
  };
}

/** The fields of `OlbBandsResult` this cache keeps (spec/bands.md §3). */
export interface BandReply {
  readonly longVWAP: number;
  readonly shortVWAP: number;
  readonly rawLongVWAP: number;
  readonly rawShortVWAP: number;
  readonly lastLongVWAPUpdateTimestamp: number;
  readonly lastShortVWAPUpdateTimestamp: number;
}

/** A reply that is not a result: the sentence the caller logs, never a record. */
export class BandRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BandRefusal";
  }
}

export function readBandReply(reply: Record<string, unknown>): BandReply {
  const kind = typeof reply.kind === "string" ? reply.kind : "";
  const message =
    [reply.message, reply.detail, reply.reason].find((value) => typeof value === "string" && value) ??
    "the core refused the bands request without a sentence";
  if (kind === "error" || reply.ok === false) throw new BandRefusal(String(message));
  const number = (key: string): number => {
    const value = Number(reply[key]);
    if (!Number.isFinite(value)) throw new BandRefusal(`the core answered bands without a usable "${key}"`);
    return value;
  };
  return {
    longVWAP: number("longVWAP"),
    shortVWAP: number("shortVWAP"),
    rawLongVWAP: number("rawLongVWAP"),
    rawShortVWAP: number("rawShortVWAP"),
    lastLongVWAPUpdateTimestamp: Number(reply.lastLongVWAPUpdateTimestamp ?? 0),
    lastShortVWAPUpdateTimestamp: Number(reply.lastShortVWAPUpdateTimestamp ?? 0),
  };
}

/** One stored record, before ready/stale is evaluated for a reader. */
interface StoredBand {
  readonly symbol: string;
  long: number;
  short: number;
  rawLong: number;
  rawShort: number;
  lastLongTs: number;
  lastShortTs: number;
  computedAt: number;
  candles: number;
  target: number;
  period: number;
  cfgKey: string;
  /** The newest closed candle in the window, for the `candles <n>m old` reason. */
  newestCandleAt: number;
  /** Ready as stored; `snapshot` re-checks the key and the age. */
  ready: boolean;
  /** The rolling VWAP price of the newest candle. */
  vwap: number | null;
  /** A refusal other than age. */
  note: string | null;
  nextRefreshAt: number;
}

/* -------------------------------------------------------------------------- */
/* The cache                                                                   */
/* -------------------------------------------------------------------------- */

export interface BandCacheOptions {
  readonly engine: EngineClient;
  readonly fetchCandles: CandleFetcher;
  readonly botId?: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly maxCandles?: number;
}

/** What one warm pass did: how many pairs were asked and what came back. */
export interface WarmResult {
  readonly asked: number;
  readonly warmed: number;
  readonly refused: number;
}

/** `hash(symbol) % 30` (`JHt`). FNV-1a: any stable spread is equivalent. */
export function symbolHash(symbol: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < symbol.length; index += 1) {
    hash ^= symbol.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * `nextRefreshAt = floor(now / W) * W + W + 2 s + (hash(symbol) % 30) s`.
 *
 * Each pair refreshes just after its candle closes, with 2 s of slack for the
 * venue to publish and up to 29 s of per-symbol jitter so 600 pairs do not all
 * ask in the same second.
 */
export function nextRefreshAt(settings: BandSettings, symbol: string, now: number): number {
  const window = refreshWindowMs(settings);
  return (
    Math.floor(now / window) * window +
    window +
    REFRESH_SLACK_MS +
    (symbolHash(symbol) % REFRESH_JITTER_STEPS) * REFRESH_JITTER_MS
  );
}

export class BandCache {
  readonly engine: EngineClient;
  private readonly fetchCandles: CandleFetcher;
  private readonly botId: string;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly maxCandles: number;

  private records = new Map<string, StoredBand>();
  private settings: BandSettings | null = null;
  private cursor = 0;

  constructor(options: BandCacheOptions) {
    this.engine = options.engine;
    this.fetchCandles = options.fetchCandles;
    this.botId = options.botId ?? "bot1";
    this.clock = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line) => console.log(line));
    this.maxCandles = options.maxCandles ?? DEFAULT_MAX_CANDLES;
  }

  /** The key currently in force, "" before the first sync. */
  get cfgKey(): string {
    return this.settings?.cfgKey ?? "";
  }

  /** The sanitised settings in force, or null before the first sync. */
  get current(): BandSettings | null {
    return this.settings;
  }

  /**
   * `syncConfig` (`:9390`): a new key un-readies every record and resets the
   * refresh clock, so a settings edit cannot trade on an old band. The records
   * are kept rather than dropped: the UI still shows what was computed, and the
   * next warm replaces it.
   */
  syncConfig(document: Record<string, any> | undefined): BandSettings {
    const next = bandSettings(document, { maxCandles: this.maxCandles });
    const previous = this.settings;
    if (!previous || previous.cfgKey !== next.cfgKey) {
      for (const record of this.records.values()) {
        record.ready = false;
        record.cfgKey = next.cfgKey;
        record.nextRefreshAt = 0;
      }
      if (previous && previous.cfgKey !== next.cfgKey) {
        this.log(`[bands] settings changed: ${previous.cfgKey} -> ${next.cfgKey}; every band is re-warming`);
      }
      this.cursor = 0;
    }
    this.settings = next;
    return next;
  }

  /** The records a tick reads, with ready and the staleness sentence evaluated. */
  snapshot(): Record<string, BandRecord> {
    const now = this.clock();
    const settings = this.settings;
    const out: Record<string, BandRecord> = {};
    if (!settings) return out;
    const windowMs = bandStaleWindowMs(settings);
    for (const [symbol, record] of this.records) {
      const stale = this.staleReason(record, settings, now, windowMs);
      const ready = record.ready && record.cfgKey === settings.cfgKey && stale === null;
      out[symbol] = {
        symbol,
        ready,
        long: record.long,
        short: record.short,
        candles: record.candles,
        target: record.target,
        computedAt: record.computedAt,
        cfgKey: record.cfgKey,
        // `liveVwap` (`:9422`): no price when the band is not ready or is stale.
        vwap: ready ? record.vwap : null,
        staleReason: stale,
      };
    }
    return out;
  }

  /**
   * The staleness sentence, in the product's order (`spec §2.3`).
   *
   * Reasons 5 and 6 are not reachable from a closed-candle window this build
   * fetches: there is no 1m tail to be incomplete, and a short multi-minute
   * history is already the `candles <n>m old` case, so both are left to the
   * places that own them rather than approximated here.
   */
  private staleReason(record: StoredBand, settings: BandSettings, now: number, windowMs: number): string | null {
    // 1: the configured span is unsupported.
    if (settings.refusal) return settings.refusal;
    // 2: the window itself cannot be served.
    if (settings.targetRefusal) return settings.targetRefusal;
    if (record.note) return record.note;
    if (!record.ready || record.computedAt <= 0) {
      // A record that has never been computed is warming, not stale; the core
      // words this itself from `candles` and `target`.
      return null;
    }
    // 3: the band itself is older than the window.
    const age = now - record.computedAt;
    if (age > windowMs) return `bands ${Math.floor(age / 60_000)}m old`;
    // 4: the newest candle is older than the window.
    if (record.newestCandleAt > 0) {
      const candleAge = now - record.newestCandleAt;
      if (candleAge > windowMs) return `candles ${Math.floor(candleAge / 60_000)}m old`;
    }
    return null;
  }

  /**
   * The pairs whose refresh is due, in watch order from a cursor, capped.
   *
   * `nextRefreshAt = 0` marks a pair that has never been warmed or was
   * un-readied, which is why it is due whatever the clock says.
   */
  due(watched: readonly string[], limit: number): string[] {
    const settings = this.settings;
    if (!settings) return [];
    const now = this.clock();
    const due: string[] = [];
    if (watched.length === 0) return due;
    for (let step = 0; step < watched.length && due.length < limit; step += 1) {
      const symbol = watched[this.cursor % watched.length];
      this.cursor = (this.cursor + 1) % watched.length;
      const record = this.records.get(symbol);
      if (!record || record.nextRefreshAt <= now) due.push(symbol);
    }
    return due;
  }

  /**
   * Fetch, ask, store: one pair.
   *
   * A failure never throws at the caller, because a venue that is down must not
   * stop the clock. It leaves the record un-ready with a note and a retry on the
   * next window, which is the same shape a refused core request has.
   */
  async warmSymbol(symbol: string): Promise<BandRecord | null> {
    const settings = this.settings;
    if (!settings) return null;
    if (settings.refusal || settings.targetRefusal) {
      this.place(symbol, settings, { ready: false, note: settings.refusal ?? settings.targetRefusal });
      return this.snapshot()[symbol] ?? null;
    }

    let candles: readonly BandCandle[];
    try {
      candles = await this.fetchCandles({
        symbol,
        timeframe: settings.timeframe,
        venueInterval: settings.venueInterval,
        count: settings.target,
        now: this.clock(),
      });
    } catch (error) {
      const note = `candles unavailable: ${messageOf(error)}`;
      this.place(symbol, settings, { ready: false, note });
      this.log(`[bands] ${symbol}: ${note}`);
      return this.snapshot()[symbol] ?? null;
    }

    // Oldest first, and only closed candles: the newest openTime is the read's
    // own bucket when a venue includes it, and an open candle changes every
    // second, so it is not a window a band can be keyed on.
    const window = [...candles].sort((left, right) => Number(left.openTime) - Number(right.openTime));
    const closed = window.filter((candle) => Number(candle.openTime) + settings.timeframeMs <= this.clock());
    if (closed.length < settings.period) {
      this.place(symbol, settings, {
        ready: false,
        candles: closed.length,
        newestCandleAt: closed.length > 0 ? Number(closed[closed.length - 1].openTime) : 0,
        note: null,
      });
      return this.snapshot()[symbol] ?? null;
    }

    let reply: BandReply;
    try {
      const frame = await this.engine.call<Record<string, unknown>>("bands", bandRequest({
        botId: this.botId,
        symbol,
        settings,
        candles: closed,
      }));
      reply = readBandReply(frame);
    } catch (error) {
      const note = `the core refused the bands request: ${(error as Error)?.message ?? String(error)}`;
      this.place(symbol, settings, { ready: false, candles: closed.length, note });
      this.log(`[bands] ${symbol}: ${note}`);
      return this.snapshot()[symbol] ?? null;
    }

    const vwapSeries = rollingVwap(closed, settings.period);
    const last = closed[closed.length - 1];
    this.place(symbol, settings, {
      ready: true,
      long: reply.longVWAP,
      short: reply.shortVWAP,
      rawLong: reply.rawLongVWAP,
      rawShort: reply.rawShortVWAP,
      lastLongTs: reply.lastLongVWAPUpdateTimestamp,
      lastShortTs: reply.lastShortVWAPUpdateTimestamp,
      candles: closed.length,
      newestCandleAt: Number(last.openTime),
      vwap: vwapSeries.length > 0 ? vwapSeries[vwapSeries.length - 1] : null,
      note: null,
      computedAt: this.clock(),
      nextRefreshAt: nextRefreshAt(settings, symbol, this.clock()),
    });
    return this.snapshot()[symbol] ?? null;
  }

  /** Warm up to `limit` due pairs. Sequential on purpose: a venue rate limit is real. */
  async warmDue(watched: readonly string[], limit = 4): Promise<WarmResult> {
    const due = this.due(watched, limit);
    let warmed = 0;
    let refused = 0;
    for (const symbol of due) {
      const record = await this.warmSymbol(symbol);
      if (record?.ready) warmed += 1;
      else refused += 1;
    }
    return { asked: due.length, warmed, refused };
  }

  /** Write one record, keeping the fields the caller did not name. */
  private place(
    symbol: string,
    settings: BandSettings,
    fields: Partial<
      Pick<
        StoredBand,
        | "ready"
        | "long"
        | "short"
        | "rawLong"
        | "rawShort"
        | "lastLongTs"
        | "lastShortTs"
        | "candles"
        | "newestCandleAt"
        | "vwap"
        | "note"
        | "computedAt"
        | "nextRefreshAt"
      >
    >,
  ): void {
    const previous = this.records.get(symbol);
    const merged: StoredBand = {
      symbol,
      long: previous?.long ?? 0,
      short: previous?.short ?? 0,
      rawLong: previous?.rawLong ?? 0,
      rawShort: previous?.rawShort ?? 0,
      lastLongTs: previous?.lastLongTs ?? 0,
      lastShortTs: previous?.lastShortTs ?? 0,
      computedAt: previous?.computedAt ?? 0,
      candles: previous?.candles ?? 0,
      target: settings.target,
      period: settings.period,
      cfgKey: settings.cfgKey,
      newestCandleAt: previous?.newestCandleAt ?? 0,
      // A record is never ready on the strength of an old computation: every
      // write says whether it is ready now, and a failed write says no.
      ready: false,
      vwap: previous?.vwap ?? null,
      note: null,
      nextRefreshAt: previous?.nextRefreshAt ?? 0,
      ...fields,
      symbol,
      target: settings.target,
      period: settings.period,
      cfgKey: settings.cfgKey,
    };
    this.records.set(symbol, merged);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
