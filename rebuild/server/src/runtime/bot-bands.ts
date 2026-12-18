/**
 * Liquidation bands for averaging bots that start on them.
 *
 * A bot set to start "on a liquidation band" opens a trade only when two
 * things are true at once: a burst of forced closes on its side has hit its
 * pair (the same rule as the liquidation scalper), and the price has been
 * pushed past the bot's band around the rolling VWAP. The band's width is
 * worked out by the engine from the pair's recent history (`bands` request),
 * so it follows how far that pair usually stretches before it snaps back.
 *
 * One band cache per bot, each warmed by its own small loop on Bybit's public
 * candles (the cache, its settings key and its staleness rules live in
 * `engine/bands/cache.ts`). A worker starts the first time the start gate asks
 * for a bot's band and stops once nothing has asked for it for half an hour,
 * so an install with no band bot runs nothing here.
 *
 * States of one bot's band, as the bot page shows them:
 *   off      the band loop is switched off on this install (offline)
 *   warming  the worker started and no band is ready yet
 *   ready    a band is ready and fresh; the gate measures the price against it
 *   stale    the last band is too old or its settings changed; re-warming
 */

import { BandWorker } from "./bands.ts";
import type { BandRecord } from "./tick.ts";
import type { CandleFetcher } from "../engine/bands/cache.ts";
import type { EngineClient } from "../engine/index.ts";
import { liveDataOn } from "../feed/switches.ts";

type Row = Record<string, any>;

/** The band settings a bot can choose, with their defaults. */
export const BAND_TIMEFRAME_CHOICES = ["1m", "5m", "15m", "1h"] as const;
export const BAND_DEFAULTS = { bandTimeframe: "5m", bandLookbackDays: 7, bandRisk: 2 } as const;

/** What the bands are worked out from. `TRELLIS_BANDS=0` or `TRELLIS_OFFLINE=1` switches the loop off. */
export function botBandsOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return liveDataOn(env.TRELLIS_BANDS, env);
}

/** The settings document the band cache reads, made from one bot's settings. */
export function bandDocumentFor(settings: Row): Row {
  const tf = BAND_TIMEFRAME_CHOICES.includes(settings.bandTimeframe) ? settings.bandTimeframe : BAND_DEFAULTS.bandTimeframe;
  const days = Number(settings.bandLookbackDays) > 0 ? Math.trunc(Number(settings.bandLookbackDays)) : BAND_DEFAULTS.bandLookbackDays;
  const risk = Number(settings.bandRisk) > 0 ? Math.trunc(Number(settings.bandRisk)) : BAND_DEFAULTS.bandRisk;
  return { entry: { vwmaTimeframe: tf, vwmaPeriod: 5, olbLongRisk: risk, olbShortRisk: risk, olbLookbackDays: days } };
}

export type BandState = "off" | "warming" | "ready" | "stale";

export interface BotBand {
  readonly state: BandState;
  readonly record: BandRecord | null;
  /** A sentence when the band cannot be used, for the bot page. */
  readonly note: string | null;
}

export interface BotBandSource {
  /** The bot's band now, starting its worker if needed. */
  bandFor(bot: { id: string; settings: Row }): BotBand;
  /** Every bot with a worker, for the Bands screen. */
  list(): { botId: string; symbol: string; band: BotBand; settings: Row }[];
  readonly enabled: boolean;
  stop(): void;
}

interface Slot {
  worker: BandWorker;
  symbol: string;
  settings: Row;
  askedAt: number;
}

export interface BotBandsOptions {
  readonly engine: EngineClient | null;
  readonly fetchCandles: CandleFetcher | null;
  readonly enabled?: boolean;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** Test hook: build a worker another way. */
  readonly workerFor?: (botId: string, settingsFor: () => Row) => Pick<BandWorker, "start" | "stop" | "snapshot">;
  /** A worker nobody asked about for this long is stopped. */
  readonly idleMs?: number;
}

const OFF_NOTE = "Bands are switched off on this install (TRELLIS_OFFLINE=1 or TRELLIS_BANDS=0), so this bot cannot open a trade.";

export function createBotBands(options: BotBandsOptions): BotBandSource {
  const enabled = options.enabled ?? (botBandsOn() && !!options.engine && !!options.fetchCandles);
  const clock = options.now ?? (() => Date.now());
  const idleMs = options.idleMs ?? 30 * 60_000;
  const log = options.log ?? ((line: string) => console.log(line));
  const slots = new Map<string, Slot>();

  const build = (botId: string, settingsFor: () => Row) => options.workerFor
    ? options.workerFor(botId, settingsFor)
    : new BandWorker({ engine: options.engine!, fetchCandles: options.fetchCandles!, settingsFor, botId, maxPerPass: 1, intervalMs: 5_000, log, ...(options.now ? { now: options.now } : {}) });

  const sweep = (now: number) => {
    for (const [id, slot] of slots) {
      if (now - slot.askedAt > idleMs) { slot.worker.stop(); slots.delete(id); }
    }
  };

  const read = (slot: { worker: Pick<BandWorker, "snapshot">; symbol: string }): BotBand => {
    const record = slot.worker.snapshot()[slot.symbol] ?? null;
    if (!record || (!record.ready && !record.computedAt)) {
      return { state: "warming", record, note: record?.staleReason ?? "Working out this pair's band from recent prices. This takes a minute or two after the bot is switched on." };
    }
    if (!record.ready || record.vwap === null) {
      return { state: "stale", record, note: record.staleReason ?? "The band is being worked out again." };
    }
    return { state: "ready", record, note: null };
  };

  return {
    enabled,
    bandFor(bot) {
      if (!enabled) return { state: "off", record: null, note: OFF_NOTE };
      const now = clock();
      sweep(now);
      const symbol = String(bot.settings.symbol ?? "");
      let slot = slots.get(bot.id);
      if (slot && slot.symbol !== symbol) { slot.worker.stop(); slots.delete(bot.id); slot = undefined; }
      if (!slot) {
        const fresh = { symbol, settings: bot.settings, askedAt: now } as Slot;
        fresh.worker = build(bot.id, () => bandDocumentFor(fresh.settings)) as BandWorker;
        slots.set(bot.id, fresh);
        fresh.worker.start(() => [symbol]);
        slot = fresh;
      }
      slot.settings = bot.settings;
      slot.askedAt = now;
      return read(slot);
    },
    list() {
      sweep(clock());
      return [...slots].map(([botId, slot]) => ({ botId, symbol: slot.symbol, settings: slot.settings, band: read(slot) }));
    },
    stop() {
      for (const slot of slots.values()) slot.worker.stop();
      slots.clear();
    },
  };
}

/** The two edges of a band around its VWAP. */
export function bandEdges(record: BandRecord): { lower: number; upper: number } | null {
  if (record.vwap === null || !(record.vwap > 0)) return null;
  return { lower: record.vwap * (1 - record.long), upper: record.vwap * (1 + record.short) };
}

/** Is the price past the bot's edge: below the lower edge for a long, above the upper for a short. */
export function pastEdge(record: BandRecord, side: "long" | "short", price: number): boolean {
  const edges = bandEdges(record);
  if (!edges || !(price > 0)) return false;
  return side === "long" ? price < edges.lower : price > edges.upper;
}

/** The one source for this process, set at boot, read by the Bands screen's routes. */
let current: BotBandSource | null = null;
export function setBotBands(source: BotBandSource | null): void { current = source; }
export function botBands(): BotBandSource | null { return current; }
