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
import { prepare, readCondition, sideMatch, strategyById, TF_MINUTES, timeframesOf, barsNeeded, usesLiquidations, type Timeframe } from "../domain/strategy.ts";
import type { Bar } from "../domain/indicator-math.ts";
import { forcedCloseDistancePct, type AveragingSettings, type TradeSide } from "../domain/averaging-bot.ts";
import type { BarSource } from "./candles.ts";
import type { DealRecord } from "./deal-manager.ts";
import { bandEdges, pastEdge, type BotBandSource, type BandState } from "./bot-bands.ts";
import type { LiqRing } from "../feed/ring.ts";
import { scanPrices, scannerTimeframe, SCANNER_LOOKBACK, SCANNER_MINUTES } from "../domain/price-scanner.ts";

export type StartWhen = AveragingSettings["startWhen"];

export function startWhenOf(settings: Partial<AveragingSettings> & Record<string, any>): StartWhen {
  return settings.startWhen === "rules" || settings.startWhen === "alert" || settings.startWhen === "liquidation" || settings.startWhen === "bands" || settings.startWhen === "qfl" || settings.startWhen === "resistance" ? settings.startWhen : "now";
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
  liveSources?(sources: readonly string[]): readonly string[];
  /** The newest forced closes the feed still holds, any pair. */
  recent(): readonly ForcedClose[];
  readonly ring?: LiqRing;
}

export interface LiquidationReading {
  readonly at: number;
  readonly met: boolean;
  /** Null when the feed is on; a sentence when the bot cannot hear forced closes. */
  readonly error: string | null;
  readonly seenUsd: number;
  readonly needUsd: number;
  readonly windowSec: number;
  readonly percentile?: { readonly rank: number; readonly thresholdUsd: number | null; readonly met: boolean };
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

function percentileClose(ring: LiqRing | undefined, sources: readonly string[], symbol: string, side: TradeSide, since: number, now: number, rank: number) {
  let thresholdUsd: number | null = null;
  let print: ForcedClose | null = null;
  let total = 0;
  if (!ring) return { thresholdUsd, print, total };
  for (const { row, freshAt } of ring.entryCandidates(sources, 0)) {
    if (freshAt <= since || freshAt > now || row.symbol !== symbol || row.side !== side || row.sizeEstimated) continue;
    total += row.sizeUsd;
    // This print and later prints cannot teach the threshold it is judged against.
    const floor = ring.sizes.threshold(row.src, symbol, side, rank, freshAt);
    if (floor === null) continue;
    if (row.sizeUsd >= floor && (!print || freshAt > print.ts)) {
      thresholdUsd = floor;
      print = { symbol, side, ts: freshAt, price: row.price, sizeUsd: row.sizeUsd };
    } else if (!print) {
      thresholdUsd = floor;
    }
  }
  return { thresholdUsd, print, total };
}

/* ---------------------------------------------------------------- alerts */

interface BotSignals {
  secret: string;
  alerts: AlertRecord[];
  seen?: string[];
  paused?: boolean;
  exits?: NonNullable<AlertRecord["command"]>;
}

export interface SignalStore {
  secret(botId: string): string;
  rotate(botId: string): string;
  check(botId: string, presented: string): boolean;
  alerts(botId: string): AlertRecord[];
  seen(botId: string, alertId: string): boolean;
  room(botId: string): boolean;
  paused(botId: string): boolean;
  exits(botId: string): BotSignals["exits"];
  add(botId: string, alert: AlertRecord): void;
  update(botId: string, alert: AlertRecord): void;
  forget(botId: string): void;
}

const KEEP_ALERTS = 50;
const KEEP_COMMAND_IDS = 10_000;

function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function makeStore(load: () => Record<string, BotSignals>, save: (all: Record<string, BotSignals>) => void): SignalStore {
  let all = load();
  const put = (id: string, row: BotSignals) => {
    const next = { ...all, [id]: row };
    save(next);
    all = next;
  };
  const of = (id: string): BotSignals => {
    if (!Object.hasOwn(all, id)) put(id, { secret: randomBytes(18).toString("base64url"), alerts: [] });
    return all[id];
  };
  return {
    secret: (id) => of(id).secret,
    rotate: (id) => {
      const row = of(id);
      const secret = randomBytes(18).toString("base64url");
      put(id, { ...row, secret, seen: [], alerts: row.alerts.map((alert) => alert.command && alert.state === "received"
        ? moveAlert(structuredClone(alert), "ignore", Date.now(), "The alert secret was changed.") : alert) });
      return secret;
    },
    check: (id, presented) => Object.hasOwn(all, id) && !!presented && sameSecret(presented, all[id].secret),
    alerts: (id) => structuredClone(all[id]?.alerts ?? []),
    seen: (id, alertId) => all[id]?.seen?.includes(alertId) ?? false,
    room: (id) => (all[id]?.seen?.length ?? 0) < KEEP_COMMAND_IDS,
    paused: (id) => all[id]?.paused ?? false,
    exits: (id) => structuredClone(all[id]?.exits),
    add: (id, alert) => {
      const s = of(id);
      const taken = alert.state === "taken";
      const pause = taken && alert.action === "pause";
      const resume = taken && alert.action === "resume";
      const exits = taken && alert.action === "set-exits" && alert.command;
      const previous = s.exits;
      const sameTrade = exits && previous?.account === exits.account && previous.seq === exits.seq && previous.symbol === exits.symbol;
      const alerts = pause ? s.alerts.map((row) => row.state === "received" && (row.action === "open" || row.action === "reverse")
        ? moveAlert(structuredClone(row), "ignore", alert.at, "The bot was paused by an alert.") : row) : s.alerts;
      put(id, { ...s, alerts: [...alerts, structuredClone(alert)].slice(-KEEP_ALERTS),
        ...(alert.command ? { seen: [...(s.seen ?? []), alert.command.alertId] } : {}),
        ...(pause || resume ? { paused: pause } : {}),
        ...(exits ? { exits: { ...(sameTrade ? previous : {}), ...exits } } : {}),
      });
    },
    update: (id, alert) => {
      const s = of(id);
      const i = s.alerts.findIndex((a) => a.id === alert.id);
      if (i >= 0) put(id, { ...s, alerts: s.alerts.map((row, index) => index === i ? structuredClone(alert) : row) });
    },
    forget: (id) => { const next = { ...all }; delete next[id]; save(next); all = next; },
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
  readonly account?: string;
  readonly deal?: { readonly seq: number; readonly side: TradeSide; readonly account?: string; readonly symbol: string; readonly leverage?: number; readonly earlyTargetPct?: number };
  readonly settings: AveragingSettings & Record<string, any>;
}

export type Received = { status: number; body: Record<string, unknown> };

/**
 * An alert at the door. The secret is checked first; a wrong one says nothing
 * about the bot. Everything else is stored, so the bot page shows why an alert
 * was or was not used.
 */
export function receiveAlert(store: SignalStore, bot: AlertBot | null, botId: string, body: Record<string, unknown>, now: number, testOnly = false): Received {
  if (typeof body.secret !== "string" || !store.check(botId, body.secret) || !bot) return { status: 401, body: { ok: false, error: "unauthorized" } };
  const parsed = parseAlert(body, bot.settings.side, bot.settings.symbol);
  const command = parsed.ok ? parsed.command : undefined;
  if (command && store.seen(botId, command.alertId)) return { status: 200, body: { ok: true, duplicate: true, note: "This alertId was already processed." } };
  if (command && !store.room(botId)) return { status: 429, body: { ok: false, error: "This alert secret has reached its command limit. Rotate it before sending more commands." } };
  const recent = store.alerts(botId).filter((a) => now - a.at < 60_000).length;
  if (recent >= 20) return { status: 429, body: { ok: false, error: "Too many alerts in the last minute." } };
  const alert: AlertRecord = { id: `${now.toString(36)}-${randomBytes(6).toString("hex")}`, at: now, action: null, state: "received", note: "", history: [{ state: "received", at: now }] };
  if (!parsed.ok) moveAlert(alert, "ignore", now, parsed.reason);
  else if (testOnly) {
    alert.action = parsed.action;
    moveAlert(alert, "ignore", now, "Test alert recorded on this desk.");
  } else {
    alert.action = parsed.action;
    const { deal } = bot;
    const action = parsed.action;
    const entry = action === "open" || action === "reverse";
    const close = action === "close" || action === "close-all";
    const owned = !!(deal?.account && deal.account === bot.account && deal.symbol === parsed.symbol);
    const marginLimit = command?.stopPct !== undefined && deal ? forcedCloseDistancePct({ ...bot.settings, side: deal.side, leverage: deal.leverage ?? bot.settings.leverage }) : null;
    if (command) alert.command = { ...command, account: bot.account ?? "", symbol: parsed.symbol ?? "",
      ...(owned ? { seq: deal.seq, side: deal.side } : {}) };
    if (startWhenOf(bot.settings) !== "alert") moveAlert(alert, "ignore", now, "This bot doesn't start trades from alerts. Set it to start on a TradingView alert.");
    else if (command && !bot.account) moveAlert(alert, "ignore", now, "The alert could not be tied to this bot's account.");
    else if (entry && (!bot.running || store.paused(botId))) moveAlert(alert, "ignore", now, "The bot is switched off or paused, so it doesn't open trades.");
    else if (action === "open" && bot.hasTrade) moveAlert(alert, "ignore", now, "The bot already has a trade open.");
    else if (command && (close || action === "reverse" || action === "set-exits" || action === "add") && (!bot.hasTrade || !owned)) {
      moveAlert(alert, "ignore", now, "This bot has no managed trade on that account and symbol.");
    } else if (close && !bot.hasTrade) moveAlert(alert, "ignore", now, "No trade was open to close.");
    else if (action === "reverse" && (bot.settings.side !== "both" || command?.direction === deal?.side)) {
      moveAlert(alert, "ignore", now, "A reversal needs a two-way bot and the direction opposite its current trade.");
    } else if (entry && command?.firstOrderPct !== undefined && (bot.settings.orders !== 1 || command.firstOrderPct > bot.settings.firstOrderPct)) {
      moveAlert(alert, "ignore", now, "An alert size needs a one-order bot and cannot exceed its configured first order.");
    } else if (action === "add") moveAlert(alert, "ignore", now, "Adding size from an alert is unavailable on this bot.");
    else if (action === "set-exits" && command?.stopPct !== undefined && marginLimit !== null && command.stopPct >= marginLimit) {
      moveAlert(alert, "ignore", now, "The stop must be nearer than the exchange's estimated liquidation distance for this trade.");
    } else if (action === "set-exits" && command?.tpPct !== undefined && (bot.settings.trailingTpPct > 0 || bot.settings.targetMode === "atr")) {
      moveAlert(alert, "ignore", now, "Set-exits can change the take profit only on a fixed percentage target.");
    } else if (action === "set-exits" && command?.tpPct !== undefined && command.tpPct <= (deal?.earlyTargetPct ?? 0)) {
      moveAlert(alert, "ignore", now, "The last take profit must be above the earlier targets for this trade.");
    } else if (action === "pause" || action === "resume") {
      moveAlert(alert, "take", now, action === "pause" ? "New trades are paused. Existing trades keep their protection." : "Alerts can open new trades when the bot is running.");
    } else if (action === "set-exits") moveAlert(alert, "take", now, "Exit settings saved for this managed trade. The bot applies them on its next protection check.");
    else alert.note = close ? "The bot will close its trade." : "Waiting for the bot's next round.";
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
  allows(bot: { id: string; settings: AveragingSettings & Record<string, any> }, now: number, ctx?: string): Promise<boolean | TradeSide>;
  /** A trade opened for this bot. */
  opened(botId: string, now: number): void;
  /** A waiting close alert for this bot: taken when it has a trade to close, let go when it has none. */
  /**
   * A waiting close alert, for a trade that is: "none" (the alert is not used),
   * "closable" (taken: the caller closes it) or "settling" (still entering or
   * already closing, so the alert keeps waiting for the next round).
   */
  takeClose(botId: string, now: number, trade: "none" | "closable" | "settling"): boolean;
  signalEntry?(bot: AlertMarketBot, now: number, deal: DealRecord | null): AlertRecord | null;
  takeSignalEntry?(bot: AlertMarketBot, now: number, deal: DealRecord | null, id: string): boolean;
  signalClose?(bot: AlertMarketBot, now: number, deal: DealRecord | null, trade: "none" | "closable" | "settling"): boolean;
  signalExits?(bot: AlertMarketBot, deal: DealRecord): Partial<Pick<AveragingSettings, "stopPct" | "tpPct">>;
  /** The last rules check for a bot, for its page. */
  reading(botId: string): RulesReading | null;
  /** The last forced-close check for a bot that starts on liquidations. */
  liquidationReading?(botId: string): LiquidationReading | null;
}

interface AlertMarketBot {
  readonly id: string;
  readonly account: string;
  readonly mayOpen: boolean;
  readonly settings: AveragingSettings;
}

export interface GateOptions {
  readonly settings: () => Record<string, any>;
  readonly signals: SignalStore;
  readonly bars: BarSource;
  /** The liquidation feed, or a function answering null while it is off. */
  readonly liquidations?: () => LiquidationSource | null;
  readonly liquidationSources?: (ctx: string) => readonly string[];
  readonly lastTradeAt?: (botId: string) => number | undefined;
  /** Liquidation bands for bots that start on them, or null while switched off. */
  readonly bands?: () => BotBandSource | null;
}

/** The newest waiting alert of an action, expiring older open ones on the way. */
function waiting(store: SignalStore, botId: string, action: "open" | "close", now: number): AlertRecord | null {
  return latestSignal(store, botId, [action], now);
}

function latestSignal(store: SignalStore, botId: string, actions: readonly NonNullable<AlertRecord["action"]>[], now: number): AlertRecord | null {
  let found: AlertRecord | null = null;
  for (const alert of store.alerts(botId)) {
    if (alert.state !== "received" || !alert.action || !actions.includes(alert.action)) continue;
    if ((alert.command || alert.action === "open") && now - alert.at > ALERT_FRESH_MS) {
      store.update(botId, moveAlert(alert, "expire", now, "Not used within two minutes, so it was let go."));
      continue;
    }
    if (found) store.update(botId, moveAlert(found, "ignore", now, "A newer alert replaced it."));
    found = alert;
  }
  return found;
}

function matchesMarket(command: NonNullable<AlertRecord["command"]>, bot: AlertMarketBot): boolean {
  return command.account === bot.account && command.symbol === bot.settings.symbol;
}

function matchesDeal(command: NonNullable<AlertRecord["command"]>, bot: AlertMarketBot, deal: DealRecord | null): boolean {
  return !!deal && matchesMarket(command, bot) && deal.account === command.account && deal.symbol === command.symbol &&
    deal.seq === command.seq && deal.side === command.side;
}

export function createStartGate(options: GateOptions): StartGate {
  const signals = options.signals;
  const signalEntry = (bot: AlertMarketBot, now: number, deal: DealRecord | null) => {
    if (startWhenOf(bot.settings) !== "alert" || !bot.mayOpen || signals.paused(bot.id)) return null;
    const alert = latestSignal(signals, bot.id, ["open", "reverse"], now);
    if (!alert) return null;
    const { command } = alert;
    if (command && (!matchesMarket(command, bot) || (command.direction && bot.settings.side !== "both" && bot.settings.side !== command.direction) ||
        (command.firstOrderPct !== undefined && (bot.settings.orders !== 1 || command.firstOrderPct > bot.settings.firstOrderPct)))) {
      signals.update(bot.id, moveAlert(alert, "ignore", now, "The bot's account, pair, direction or size limit changed."));
      return null;
    }
    if (alert.action === "reverse" && (!command?.closing || !deal || deal.account !== command.account || deal.seq !== command.seq ||
        !deal?.trades?.some((trade) => trade.seq === command.seq && trade.side === command.side && trade.symbol === command.symbol))) return null;
    if (bot.settings.side === "both" && !command?.direction) return null;
    return alert;
  };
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
    async allows(bot, now, ctx) {
      const mode = startWhenOf(bot.settings);
      if (mode === "now") return true;
      if (mode === "alert") return !signals.paused(bot.id) && waiting(signals, bot.id, "open", now) !== null;
      if (mode === "qfl" || mode === "resistance") {
        const side = mode === "qfl" ? "long" : "short";
        const tf = scannerTimeframe(bot.settings.scannerTimeframe ?? "15m");
        if (bot.settings.side !== side || bot.settings.category !== "linear" || !tf) return false;
        try {
          const bars = await barsFor(bot.settings.symbol, "linear", tf, SCANNER_LOOKBACK, now);
          const reading = scanPrices(mode, bars, SCANNER_MINUTES[tf], now);
          const used = Math.max(options.lastTradeAt?.(bot.id) ?? 0, liqUsed.get(bot.id) ?? 0);
          const met = reading.signal && reading.at !== null && reading.at > used;
          readings.set(bot.id, { at: now, met, error: reading.at === null ? `Waiting for contiguous ${tf} candles.` : null,
            conditions: [{ group: 0, side, text: mode === "qfl" ? "Closed back above support" : "Closed back below resistance", value: reading.level, met }] });
          return met;
        } catch {
          readings.set(bot.id, { at: now, met: false, error: "The scanner could not read closed candles.", conditions: [] });
          return false;
        }
      }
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
        const side = oneWay(bot.settings);
        const sizeMode = bot.settings.liqSizeMode ?? "usd";
        const rank = bot.settings.liqPercentile ?? 90;
        const selected = ctx ? options.liquidationSources?.(ctx) ?? [] : [];
        const sources = feed.liveSources?.(selected) ?? selected;
        const percentile = sizeMode === "usd" ? null : percentileClose(feed.ring, sources, bot.settings.symbol, side, since, now, rank);
        const seenUsd = percentile?.total ?? forcedCloseUsd(closes, bot.settings.symbol, side, since, now);
        const burst = sizeMode === "usd" ? seenUsd >= needUsd : !!percentile?.print && (sizeMode === "percentile" || (sizeMode === "both" && seenUsd >= needUsd));
        const error = !feed.live() ? "The liquidation feed is reconnecting. The bot waits until it is live again."
          : percentile && percentile.thresholdUsd === null ? "Waiting for a liquidation with enough measured history for this pair and side." : null;
        const reading = { at: now, seenUsd, needUsd, windowSec, error,
          ...(percentile ? { percentile: { rank, thresholdUsd: percentile.thresholdUsd, met: !!percentile.print } } : {}) };
        if (!band) {
          liqReadings.set(bot.id, { ...reading, met: burst && !error });
          return burst && !error;
        }
        const price = percentile ? percentile.print?.price ?? null : newestClosePrice(closes, bot.settings.symbol, side, since, now);
        const edges = band.record && band.state === "ready" ? bandEdges(band.record) : null;
        const past = !!(band.record && band.state === "ready" && price !== null && pastEdge(band.record, oneWay(bot.settings), price));
        const met = burst && past;
        liqReadings.set(bot.id, { ...reading, met: met && !error,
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
        const outcomes = sides.map((side) => ({ side, match: sideMatch(strategy.def[side] ?? [], prepared, now) }));
        const ways = outcomes.filter(({ match }) => match === true);
        const waiting = outcomes.some(({ match }) => match === null);
        // A two-way bot also needs enough data to rule out the other direction.
        const met = ways.length === 1 && (!both || (!missing && !waiting));
        readings.set(bot.id, {
          at: now, met, error: !met && missing ? `Waiting for the latest closed ${missing} candle.`
            : liqError ?? (!met && waiting ? "Waiting for enough data to check the strategy." : null),
          conditions: sides.flatMap((side) => (strategy.def[side] ?? []).flatMap((g, i) => g.conditions.map((c) => ({ group: i + 1, side, ...readCondition(c, prepared, now) })))),
        });
        return met ? (both ? ways[0].side : true) : false;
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
    signalEntry,
    takeSignalEntry(bot, now, deal, id) {
      const alert = signalEntry(bot, now, deal);
      if (!alert || alert.id !== id) return false;
      signals.update(bot.id, moveAlert(alert, "take", now, "Starting the trade on this alert."));
      return true;
    },
    signalClose(bot, now, deal, trade) {
      if (startWhenOf(bot.settings) !== "alert") return false;
      const alert = latestSignal(signals, bot.id, ["close", "close-all", "reverse"], now);
      if (!alert) return false;
      const { command } = alert;
      if (alert.action === "reverse" && trade === "none") return false;
      if (command && !matchesDeal(command, bot, deal)) {
        signals.update(bot.id, moveAlert(alert, "ignore", now, "The managed trade for this alert changed."));
        return false;
      }
      if (alert.action === "reverse") {
        if (!command || trade !== "closable" || !bot.mayOpen || signals.paused(bot.id) || bot.settings.side !== "both" || command.direction === deal?.side) return false;
        command.closing = true;
        alert.note = "Closing the original trade before the reversal.";
        signals.update(bot.id, alert);
        return true;
      }
      if (command && trade === "closable") {
        command.closing = true;
        alert.note = "Closing the managed trade on this alert.";
        signals.update(bot.id, alert);
        return true;
      }
      if (command?.closing && (deal?.state === "closing" || trade === "none")) {
        signals.update(bot.id, moveAlert(alert, "take", now, "The managed trade is closing or has closed."));
        return false;
      }
      if (trade === "settling") return false;
      signals.update(bot.id, trade === "closable" ? moveAlert(alert, "take", now, "Closing the trade.") : moveAlert(alert, "ignore", now, "No trade was open to close."));
      return trade === "closable";
    },
    signalExits(bot, deal) {
      const exits = signals.exits(bot.id);
      if (!exits || !matchesDeal(exits, bot, deal)) return {};
      return { ...(exits.stopPct === undefined ? {} : { stopPct: exits.stopPct }), ...(exits.tpPct === undefined ? {} : { tpPct: exits.tpPct }) };
    },
    reading: (botId) => readings.get(botId) ?? null,
    liquidationReading: (botId) => liqReadings.get(botId) ?? null,
  };
}
