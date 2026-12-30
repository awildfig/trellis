/**
 * The start gate: whether an averaging bot may open its next trade now.
 *
 * Every averaging bot has a "start when" setting:
 *   - `now`: straight away, as soon as it is flat (the original behaviour).
 *   - `rules`: when a saved Strategy builder strategy's rules for the bot's
 *     direction are met on its pair.
 *   - `alert`: when a TradingView alert arrives for it.
 *   - `liquidation`: when enough positions on its pair were forcibly closed
 *     within a short window (a long bot counts longs closed, a short bot
 *     shorts), read from the public liquidation feed. One burst opens one trade.
 *   - `bands`: the same burst, and the forced closes happened past the bot's
 *     liquidation band around the rolling VWAP (below it for a long, above it
 *     for a short). The band comes from `runtime/bot-bands.ts`.
 *
 * The deal manager does everything after that. The gate only answers "may
 * this flat bot open?", hears when a trade opened so an alert is used once,
 * and hands over "close" alerts.
 *
 * Alerts and each bot's alert secret are kept in `signals.json` beside the
 * data file, written atomically, never in the settings (so a settings export
 * never carries a secret).
 */

import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { readRecordBook, writeFileAtomic } from "../state/files.ts";
import { dirname, join } from "node:path";
import { ALERT_FRESH_MS, moveAlert, parseAlert, type AlertRecord } from "../domain/signal.ts";
import { prepare, readCondition, sideMet, strategyById, TF_MINUTES, timeframesOf, barsNeeded, usesLiquidations, type Timeframe } from "../domain/strategy.ts";
import type { Bar } from "../domain/indicator-math.ts";
import type { AveragingSettings, TradeSide } from "../domain/averaging-bot.ts";
import type { BarSource } from "./candles.ts";
import { bandEdges, pastEdge, type BotBandSource, type BandState } from "./bot-bands.ts";

export type StartWhen = "now" | "rules" | "alert" | "liquidation" | "bands";

export function startWhenOf(settings: Partial<AveragingSettings> & Record<string, any>): StartWhen {
  return settings.startWhen === "rules" || settings.startWhen === "alert" || settings.startWhen === "liquidation" || settings.startWhen === "bands" ? settings.startWhen : "now";
}

/** The direction of a bot whose start does not come from a strategy: only strategies trade both ways. */
const oneWay = (settings: Pick<AveragingSettings, "side">): TradeSide => (settings.side === "short" ? "short" : "long");

/* ----------------------------------------------------------- liquidations */

/** One forced close as the feed saw it. `side` is the side that was closed. */
export interface ForcedClose {
  readonly symbol: string;
  readonly side: "long" | "short";
  readonly sizeUsd: number;
  readonly ts: number;
  /** The price the position was closed at, when the feed gave one. */
  readonly price?: number;
}

/** Where the gate reads forced closes. Absent when the feed is switched off. */
export interface LiquidationSource {
  /** The feed is connected and would deliver a forced close if one happened. */
  live(): boolean;
  /** The newest forced closes the feed still holds, any pair. */
  recent(): readonly ForcedClose[];
}

export interface LiquidationReading {
  readonly at: number;
  readonly met: boolean;
  /** Null when the feed is on; a sentence when the bot cannot hear forced closes. */
  readonly error: string | null;
  readonly seenUsd: number;
  readonly needUsd: number;
  readonly windowSec: number;
  /** Bands only: the band's state and where the price stood against it. */
  readonly band?: {
    readonly state: BandState;
    readonly vwap: number | null;
    readonly lower: number | null;
    readonly upper: number | null;
    /** The newest forced close's price on the bot's side, the price measured against the band. */
    readonly price: number | null;
    readonly past: boolean;
    readonly note: string | null;
  };
}

/** The newest forced close of the bot's side on its pair since `since`, with a price. */
export function newestClosePrice(closes: readonly ForcedClose[], symbol: string, side: "long" | "short", since: number, now: number): number | null {
  let best: ForcedClose | null = null;
  for (const close of closes) {
    if (close.symbol !== symbol || close.side !== side || !(close.ts > since && close.ts <= now)) continue;
    if (!(Number(close.price) > 0)) continue;
    if (!best || close.ts > best.ts) best = close;
  }
  return best ? Number(best.price) : null;
}

/** Forced closes of the bot's side on its pair, in USD, newer than `since`. */
export function forcedCloseUsd(closes: readonly ForcedClose[], symbol: string, side: "long" | "short", since: number, now: number): number {
  let total = 0;
  for (const close of closes) {
    if (close.symbol === symbol && close.side === side && close.ts > since && close.ts <= now && close.sizeUsd > 0) total += close.sizeUsd;
  }
  return total;
}

/* ---------------------------------------------------------------- alerts */

interface BotSignals {
  secret: string;
  alerts: AlertRecord[];
}

export interface SignalStore {
  secret(botId: string): string;
  rotate(botId: string): string;
  check(botId: string, presented: string): boolean;
  alerts(botId: string): AlertRecord[];
  add(botId: string, alert: AlertRecord): void;
  update(botId: string, alert: AlertRecord): void;
  forget(botId: string): void;
}

const KEEP_ALERTS = 50;

function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function makeStore(load: () => Record<string, BotSignals>, save: (all: Record<string, BotSignals>) => void): SignalStore {
  const all = load();
  const of = (id: string): BotSignals => {
    if (!all[id]) { all[id] = { secret: randomBytes(18).toString("base64url"), alerts: [] }; save(all); }
    return all[id];
  };
  return {
    secret: (id) => of(id).secret,
    rotate: (id) => { of(id).secret = randomBytes(18).toString("base64url"); save(all); return all[id].secret; },
    check: (id, presented) => !!all[id] && !!presented && sameSecret(presented, all[id].secret),
    alerts: (id) => structuredClone(all[id]?.alerts ?? []),
    add: (id, alert) => { const s = of(id); s.alerts = [...s.alerts, structuredClone(alert)].slice(-KEEP_ALERTS); save(all); },
    update: (id, alert) => {
      const s = of(id);
      const i = s.alerts.findIndex((a) => a.id === alert.id);
      if (i >= 0) { s.alerts[i] = structuredClone(alert); save(all); }
    },
    forget: (id) => { delete all[id]; save(all); },
  };
}

export function fileSignalStore(dataFile: string): SignalStore {
  const path = join(dirname(dataFile), "signals.json");
  return makeStore(
    // An unreadable file is kept aside: it holds the secrets people pasted into TradingView.
    () => readRecordBook<BotSignals>(path),
    (all) => writeFileAtomic(path, JSON.stringify(all)),
  );
}

export function memorySignalStore(): SignalStore {
  return makeStore(() => ({}), () => {});
}

const stores = new Map<string, SignalStore>();
/** The one alert store for a data file in this process, shared by the webhook, the routes and the runner. */
export function signalStoreFor(dataFile: string): SignalStore {
  let store = stores.get(dataFile);
  if (!store) { store = fileSignalStore(dataFile); stores.set(dataFile, store); }
  return store;
}

export interface AlertBot {
  readonly id: string;
  readonly running: boolean;
  /** The bot has a trade open on the exchange. */
  readonly hasTrade: boolean;
  readonly settings: AveragingSettings & Record<string, any>;
}

export type Received = { status: number; body: Record<string, unknown> };

/**
 * An alert at the door. The secret is checked first; a wrong one says nothing
 * about the bot. Everything else is stored, so the bot page shows why an alert
 * was or was not used.
 */
export function receiveAlert(store: SignalStore, bot: AlertBot | null, botId: string, body: Record<string, unknown>, now: number): Received {
  if (!store.check(botId, String(body.secret ?? "")) || !bot) return { status: 401, body: { ok: false, error: "unauthorized" } };
  const recent = store.alerts(botId).filter((a) => now - a.at < 60_000).length;
  if (recent >= 20) return { status: 429, body: { ok: false, error: "Too many alerts in the last minute." } };
  const alert: AlertRecord = { id: `${now.toString(36)}-${randomBytes(3).toString("hex")}`, at: now, action: null, state: "received", note: "", history: [{ state: "received", at: now }] };
  const parsed = parseAlert(body, oneWay(bot.settings), bot.settings.symbol);
  if (!parsed.ok) moveAlert(alert, "ignore", now, parsed.reason);
  else {
    alert.action = parsed.action;
    if (startWhenOf(bot.settings) !== "alert") moveAlert(alert, "ignore", now, "This bot doesn't start trades from alerts. Set it to start on a TradingView alert.");
    else if (parsed.action === "open" && !bot.running) moveAlert(alert, "ignore", now, "The bot is switched off or paused, so it doesn't open trades.");
    else if (parsed.action === "open" && bot.hasTrade) moveAlert(alert, "ignore", now, "The bot already has a trade open.");
    else if (parsed.action === "close" && !bot.hasTrade) moveAlert(alert, "ignore", now, "No trade was open to close.");
    else alert.note = parsed.action === "open" ? "Waiting for the bot's next round." : "The bot will close its trade.";
  }
  store.add(botId, alert);
  return { status: 200, body: { ok: true, state: alert.state, note: alert.note } };
}

/* ----------------------------------------------------------------- rules */

export interface RulesReading {
  readonly at: number;
  readonly met: boolean;
  readonly error: string | null;
  readonly conditions: { group: number; side: TradeSide; text: string; value: number | null; met: boolean }[];
}

export interface StartGate {
  /**
   * May this flat bot open a trade now? A bot that trades both ways is told
   * which direction its strategy's rules are met for.
   */
  allows(bot: { id: string; settings: AveragingSettings & Record<string, any> }, now: number): Promise<boolean | TradeSide>;
  /** A trade opened for this bot. */
  opened(botId: string, now: number): void;
  /** A waiting close alert for this bot: taken when it has a trade to close, let go when it has none. */
  /**
   * A waiting close alert, for a trade that is: "none" (the alert is not used),
   * "closable" (taken: the caller closes it) or "settling" (still entering or
   * already closing, so the alert keeps waiting for the next round).
   */
  takeClose(botId: string, now: number, trade: "none" | "closable" | "settling"): boolean;
  /** The last rules check for a bot, for its page. */
  reading(botId: string): RulesReading | null;
  /** The last forced-close check for a bot that starts on liquidations. */
  liquidationReading?(botId: string): LiquidationReading | null;
}

export interface GateOptions {
  readonly settings: () => Record<string, any>;
  readonly signals: SignalStore;
  readonly bars: BarSource;
  /** The liquidation feed, or a function answering null while it is off. */
  readonly liquidations?: () => LiquidationSource | null;
  /** Liquidation bands for bots that start on them, or null while switched off. */
  readonly bands?: () => BotBandSource | null;
}

/** The newest waiting alert of an action, expiring older open ones on the way. */
function waiting(store: SignalStore, botId: string, action: "open" | "close", now: number): AlertRecord | null {
  let found: AlertRecord | null = null;
  for (const alert of store.alerts(botId)) {
    if (alert.state !== "received" || alert.action !== action) continue;
    if (action === "open" && now - alert.at > ALERT_FRESH_MS) {
      store.update(botId, moveAlert(alert, "expire", now, "Not used within two minutes, so it was let go."));
      continue;
    }
    if (found) store.update(botId, moveAlert(found, "ignore", now, "A newer alert replaced it."));
    found = alert;
  }
  return found;
}

export function createStartGate(options: GateOptions): StartGate {
  const readings = new Map<string, RulesReading>();
  const cache = new Map<string, { at: number; bars: Bar[] }>();
  const liqReadings = new Map<string, LiquidationReading>();
  /** When each bot last opened a trade: forced closes before it are spent. */
  const liqUsed = new Map<string, number>();

  const barsFor = async (symbol: string, category: "linear" | "inverse", tf: Timeframe, count: number, now: number) => {
    const minutes = TF_MINUTES[tf];
    const span = minutes * 60_000;
    const newestClosedAt = Math.floor(now / span) * span - span;
    const key = `${category}:${symbol}:${tf}`;
    const hit = cache.get(key);
    if (hit && hit.at === newestClosedAt && hit.bars.length >= count) return hit.bars;
    const bars = await options.bars(symbol, category, minutes, now - (count + 2) * span, now);
    // Wait for the candle that just closed. An unfinished candle can arrive before it.
    const latest = bars.findLastIndex((bar) => bar.t === newestClosedAt);
    if (latest < 0) return [];
    const closed = latest === bars.length - 1 ? bars : bars.slice(0, latest + 1);
    cache.set(key, { at: newestClosedAt, bars: closed });
    return closed;
  };

  return {
    async allows(bot, now) {
      const mode = startWhenOf(bot.settings);
      if (mode === "now") return true;
      if (mode === "alert") return waiting(options.signals, bot.id, "open", now) !== null;
      if (mode === "liquidation" || mode === "bands") {
        const needUsd = Number(bot.settings.liqMinUsd) > 0 ? Number(bot.settings.liqMinUsd) : 25_000;
        const windowSec = Number(bot.settings.liqWindowSec) > 0 ? Number(bot.settings.liqWindowSec) : 30;
        // A band bot's band starts warming as soon as it is asked for, feed or not.
        const source = mode === "bands" ? options.bands?.() ?? null : null;
        const band = mode === "bands"
          ? (source ? source.bandFor(bot) : { state: "off" as const, record: null, note: "Bands are switched off on this install, so this bot cannot open a trade." })
          : null;
        const feed = options.liquidations?.() ?? null;
        if (!feed) {
          liqReadings.set(bot.id, { at: now, met: false, error: "The liquidation feed is switched off on this install, so this bot cannot see forced closes.", seenUsd: 0, needUsd, windowSec,
            ...(band ? { band: { state: band.state, vwap: band.record?.vwap ?? null, lower: null, upper: null, price: null, past: false, note: band.note } } : {}) });
          return false;
        }
        const since = Math.max(now - windowSec * 1000, liqUsed.get(bot.id) ?? 0);
        const closes = feed.recent();
        const seenUsd = forcedCloseUsd(closes, bot.settings.symbol, oneWay(bot.settings), since, now);
        const burst = seenUsd >= needUsd;
        const error = feed.live() ? null : "The liquidation feed is reconnecting. The bot waits until it is live again.";
        if (!band) {
          liqReadings.set(bot.id, { at: now, met: burst, seenUsd, needUsd, windowSec, error });
          return burst && !error;
        }
        const price = newestClosePrice(closes, bot.settings.symbol, oneWay(bot.settings), since, now);
        const edges = band.record && band.state === "ready" ? bandEdges(band.record) : null;
        const past = !!(band.record && band.state === "ready" && price !== null && pastEdge(band.record, oneWay(bot.settings), price));
        const met = burst && past;
        liqReadings.set(bot.id, { at: now, met, seenUsd, needUsd, windowSec, error,
          band: { state: band.state, vwap: band.record?.vwap ?? null, lower: edges?.lower ?? null, upper: edges?.upper ?? null, price, past, note: band.note } });
        return met && !error;
      }
      const strategy = strategyById(options.settings(), bot.settings.strategyId);
      const both = bot.settings.side === "both";
      const sides: TradeSide[] = both ? ["long", "short"] : [bot.settings.side as TradeSide];
      const groups = strategy ? sides.flatMap((side) => strategy.def[side] ?? []) : [];
      if (!strategy || !groups.length) {
        readings.set(bot.id, { at: now, met: false, conditions: [], error: strategy ? `The strategy has no ${both ? "" : `${bot.settings.side} `}rules.` : "Choose a saved strategy for this bot." });
        return false;
      }
      try {
        const frames: Partial<Record<Timeframe, Bar[]>> = {};
        let missing: Timeframe | undefined;
        for (const tf of timeframesOf(groups)) {
          frames[tf] = await barsFor(bot.settings.symbol, bot.settings.category, tf, barsNeeded(groups, tf), now);
          if (!frames[tf].length) missing ??= tf;
        }
        const feed = usesLiquidations(groups) ? options.liquidations?.() ?? null : null;
        const liqError = !usesLiquidations(groups) ? null
          : !feed ? "The liquidation feed is switched off on this install, so liquidation rules are never met."
          : feed.live() ? null : "The liquidation feed is reconnecting. Liquidation rules read what it heard before.";
        const prepared = prepare(groups, frames, feed ? { prints: feed.recent(), symbol: bot.settings.symbol } : null);
        const ways = sides.filter((side) => sideMet(strategy.def[side] ?? [], prepared, now));
        // A two-way bot also needs enough data to rule out the other direction.
        const met = ways.length === 1 && (!both || !missing);
        readings.set(bot.id, {
          at: now, met, error: !met && missing ? `Waiting for the latest closed ${missing} candle.` : liqError,
          conditions: sides.flatMap((side) => (strategy.def[side] ?? []).flatMap((g, i) => g.conditions.map((c) => ({ group: i + 1, side, ...readCondition(c, prepared, now) })))),
        });
        return met ? (both ? ways[0] : true) : false;
      } catch (error) {
        readings.set(bot.id, { at: now, met: false, conditions: [], error: `Prices could not be read: ${(error as Error).message}` });
        return false;
      }
    },
    opened(botId, now) {
      liqUsed.set(botId, now);
      const alert = waiting(options.signals, botId, "open", now);
      if (alert) options.signals.update(botId, moveAlert(alert, "take", now, "Opened a trade."));
    },
    takeClose(botId, now, trade) {
      const alert = waiting(options.signals, botId, "close", now);
      if (!alert || trade === "settling") return false;
      options.signals.update(botId, trade === "closable" ? moveAlert(alert, "take", now, "Closing the trade.") : moveAlert(alert, "ignore", now, "No trade was open to close."));
      return trade === "closable";
    },
    reading: (botId) => readings.get(botId) ?? null,
    liquidationReading: (botId) => liqReadings.get(botId) ?? null,
  };
}
