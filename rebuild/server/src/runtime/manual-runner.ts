/**
 * Runs the Manual bot: it hears from the exchange the moment a position
 * changes (`execution/bybit-private-stream.ts`), finds the trades you opened
 * yourself and keeps your take profit and stop loss on them. It also reads the
 * whole account every three seconds, and every second while the live feed is
 * away, so a missed message never leaves a trade without its stop. Decisions are in `domain/manual-bot.ts`; this module
 * carries them out and remembers each trade in `manual-trades.json`.
 *
 * Safe by design:
 *   - It never opens a trade and never touches one that another bot holds.
 *   - A trade already open when the bot is switched on is left alone until you
 *     say otherwise.
 *   - What is about to be sent is written down first, so after a crash the bot
 *     still knows its own stop from one you set.
 *   - Before anything is sent the bot works from what the exchange said within
 *     the last second, or reads the position again, and it takes any newer
 *     message that came in meanwhile: a stop you just set is not overwritten.
 *   - A price that ran past the stop or target in the first moments closes the
 *     trade, as the level would have. A trade found late (Trellis was off) is
 *     never closed for that: it says so and waits for you.
 */

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readRecordBook, writeFileAtomic } from "../state/files.ts";
import {
  applyManualDraft, breakEvenOf, covers, MANUAL_DEFAULT, MANUAL_TRADE, planBreakEven, planLevel, planOwnedTrail, planSplit, SPLIT, splitsOf, stopGoal, trailingStopOf, type BreakEven, type SplitEvent, type SplitState, type TrailingStop,
  type LevelOwner, type LevelPlan, type ManualSettings, type ManualTradeEvent, type ManualTradeState,
} from "../domain/manual-bot.ts";
import { botStateOf, opensTrades, step } from "../domain/lifecycle.ts";
import { dealIsOpen, dealStoreFor } from "./deal-manager.ts";
import { otherBotsOwn } from "./bot-safety.ts";
import { stepDecimals } from "./leg-venue.ts";
import type { ManualFeed, ManualOwnExits, ManualPosition, ManualPositionIdentity, ManualVenue } from "./bybit-manual-venue.ts";

export type Side = "long" | "short";

/** One take profit level before the last: a reduce-only limit order of this bot's. */
export interface ManualSplit {
  pct: number;
  share: number;
  state: SplitState;
  /** How many orders it has had; part of the order's id. */
  n: number;
  id: string | null;
  price: number | null;
  qty: number;
  sentAt: number;
  /** Closed by the order it has now, and by the ones before it. */
  filled: number;
  done: number;
  /** You moved it on the exchange: it stays where you put it. */
  moved: boolean;
  /** Too small a part for the exchange to take. */
  small: boolean;
  /** Since when the order no longer matches the trade. */
  offAt?: number | null;
  /** Times in a row it was turned away, and when to try again. */
  failures?: number;
  retryAt?: number;
}

export interface ManualTrade {
  seq: number;
  symbol: string;
  side: Side;
  positionId?: string;
  state: ManualTradeState;
  /** The percentages it was picked up with. */
  tpPct: number;
  slPct: number;
  /** The levels before the last one, and how the stop follows. Absent on trades from before these existed. */
  splits?: ManualSplit[];
  even?: BreakEven | null;
  /** Levels passed so far, and whether the price has moved far enough. */
  passed?: number;
  movedPct?: number;
  /** Where the stop has been moved to, in percent past the entry; null until it has. */
  stopAt?: number | null;
  /** Trailing settings, the best mark after activation and the last confirmed stop. */
  trail?: TrailingStop | null;
  trailPeak?: number | null;
  trailFloor?: number | null;
  splitNote?: string | null;
  /** When the exchange says it opened; null when it does not say. */
  openedAt: number | null;
  foundAt: number;
  /** Found long after it opened: never closed for having passed a level. */
  late: boolean;
  /** What this bot last asked for, and what it had on the position before that. */
  stop: number | null;
  stopBefore: number | null;
  target: number | null;
  targetBefore: number | null;
  stopOwner: LevelOwner | null;
  targetOwner: LevelOwner | null;
  /** How long the levels took to be accepted, from the moment the trade was seen. */
  placedMs?: number | null;
  failures: number;
  retryAt: number;
  /** When your own exit orders were last looked for. */
  ownCheckedAt: number;
  closeAttempts: number;
  closeSentAt: number;
  note: string | null;
  warning: string | null;
  /** As last read from the exchange. */
  lastSeenAt: number;
  missed: number;
  size: number;
  entry: number;
  mark: number | null;
  pnl: number | null;
  stopNow: number | null;
  targetNow: number | null;
  announced: boolean;
  history: { state: ManualTradeState; at: number }[];
}

export interface ManualClosed {
  seq: number;
  symbol: string;
  side: Side;
  positionId?: string;
  openedAt: number;
  /** The exchange said when it opened; otherwise `openedAt` is when it was found. */
  openKnown?: boolean;
  closedAt: number;
  lastSeenAt: number;
  entry: number;
  /** The exchange's booked result. Null until confirmed. */
  pnl: number | null;
  tries: number;
  nextTry: number;
}

export interface ManualBook {
  ctx: string;
  seq: number;
  /** The `takesFrom` this book's first look was made for. */
  baseline: number;
  trades: Record<string, ManualTrade>;
  /** Orders of trades that are over, to be taken off the exchange. */
  sweep?: { symbol: string; id: string; at: number }[];
  retired?: (ManualPositionIdentity & { at: number })[];
  closed: ManualClosed[];
}

export interface ManualStore {
  get(ctx: string): ManualBook | null;
  put(book: ManualBook): void;
  remove(ctx: string): void;
}

const stores = new Map<string, ManualStore>();
/** The one store for a data file in this process, shared by the runner and the routes. */
export function manualStoreFor(dataFile: string): ManualStore {
  const known = stores.get(dataFile);
  if (known) return known;
  const path = join(dirname(dataFile), "manual-trades.json");
  const books = readRecordBook<ManualBook>(path);
  const save = () => writeFileAtomic(path, JSON.stringify(books));
  const store: ManualStore = {
    get: (ctx) => books[ctx] ?? null,
    put: (book) => { books[book.ctx] = book; save(); },
    remove: (ctx) => { if (books[ctx]) { delete books[ctx]; save(); } },
  };
  stores.set(dataFile, store);
  return store;
}

export const tradeKey = (symbol: string, side: Side) => `${symbol}|${side}`;

/** A trade the bot looks after now (not one it was told to leave). */
export const isManaged = (trade: ManualTrade | undefined): boolean => !!trade && trade.state !== "left" && trade.state !== "closed";

/** The saved bot of an account, or null when it has none. */
export function manualBotOf(settings: Record<string, any> | null | undefined, ctx: string): Record<string, any> | null {
  const bot = settings?.contexts?.[ctx]?.manualBot;
  return bot && typeof bot === "object" && !Array.isArray(bot) ? bot : null;
}

export function manualRunning(bot: Record<string, any> | null): boolean {
  return !!bot && opensTrades(botStateOf({ created: true, enabled: bot.enabled, state: bot.state }));
}

/** Whether the Manual bot looks after this position right now. */
export function manualHolds(dataFile: string, settings: Record<string, any>, ctx: string, symbol: string, side?: Side): boolean {
  if (!manualRunning(manualBotOf(settings, ctx))) return false;
  const trades = manualStoreFor(dataFile).get(ctx)?.trades ?? {};
  return (side ? [side] : ["long", "short"] as const).some((s) => isManaged(trades[tradeKey(symbol, s)]));
}

/** Positions that belong to a bot that opens its own trades. */
export function tradingBotsOwn(dataFile: string): (ctx: string, symbol: string, side: Side) => boolean {
  const others = otherBotsOwn(dataFile);
  return (ctx, symbol, side) => others(ctx, symbol, side)
    || dealStoreFor(dataFile).all().some((deal) => dealIsOpen(deal) && (deal.account ?? ctx) === ctx && deal.symbol === symbol && deal.side === side);
}

export interface ManualEvent {
  readonly kind: "protected" | "attention" | "warning" | "closing" | "closed" | "result" | "level" | "stop";
  readonly ctx: string;
  readonly sentence: string;
}

export interface ManualRunnerOptions {
  readonly settings: () => Record<string, any>;
  readonly venueFor: (ctx: string) => ManualVenue | null;
  readonly store: ManualStore;
  readonly ownedByBot: (ctx: string, symbol: string, side: Side) => boolean;
  readonly halted: () => boolean;
  readonly now?: () => number;
  readonly onEvent?: (event: ManualEvent) => void;
  readonly log?: (line: string) => void;
}

/** A trade first seen this long after it opened was found late. */
const LATE_MS = 60_000;
/** After a bot's own trade leaves a pair, wait this long before calling a position there yours. */
const BOT_QUIET_MS = 10_000;
/** How often a level covered by an order of your own is checked again. */
const OWN_CHECK_MS = 15_000;
/** How long an order must have been wrong for the trade before it is replaced. */
const RESIZE_AFTER_MS = 1_500;
/** A level that stays on this long has been accepted; one gone sooner was turned away. */
const SETTLED_MS = 10_000;
const RESULT_FOR_MS = 60 * 60_000;
const TRAIL_POSITION_WAIT = "The stop remains in place. Trellis is waiting for Bybit to identify this position before it starts trailing.";

const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "\u2212" : ""}${Math.abs(value).toFixed(2)} USDT`;
const notModified = (error: unknown) => (error as { retCode?: number })?.retCode === 34040 || /not modified/i.test(String((error as Error)?.message));
const refused = (error: unknown) => (error as { outcome?: string })?.outcome === "rejected" || Number((error as { retCode?: number })?.retCode) > 0;
const reason = (error: unknown) => String((error as Error)?.message ?? error).replace(/^bybit \d+: /i, "Bybit said: ");

const exitsFor = (settings: ManualSettings): Pick<ManualTrade, "splits" | "even" | "passed" | "movedPct" | "stopAt" | "trail" | "trailPeak" | "trailFloor" | "splitNote"> => ({
  splits: splitsOf(settings).map((level) => ({ ...level, state: SPLIT.initial, n: 0, id: null, price: null, qty: 0, sentAt: 0, filled: 0, done: 0, moved: false, small: false })),
  even: breakEvenOf(settings), passed: 0, movedPct: 0, stopAt: null, splitNote: null,
  trail: trailingStopOf(settings), trailPeak: null, trailFloor: null,
});

/** Orders of a trade that are, or may be, on the exchange. */
const openIds = (trade: ManualTrade) => (trade.splits ?? []).filter((level) => level.id && (level.state === "sending" || level.state === "resting")).map((level) => level.id!);
function sweepUp(book: ManualBook, trade: ManualTrade, now: number): void {
  const ids = openIds(trade);
  if (ids.length) book.sweep = [...(book.sweep ?? []), ...ids.map((id) => ({ symbol: trade.symbol, id, at: now }))];
}

/** Every order of this bot on this account starts with this. */
const orderPrefix = (ctx: string) => `tr-${createHash("sha256").update(`manual|${ctx}`).digest("hex").slice(0, 8)}-`;

export function newManualTrade(seq: number, pos: ManualPosition, settings: ManualSettings, now: number, late: boolean): ManualTrade {
  return {
    seq, symbol: pos.symbol, side: pos.side, ...(pos.positionId ? { positionId: pos.positionId } : {}),
    state: MANUAL_TRADE.initial, tpPct: settings.tpPct, slPct: settings.slPct, ...exitsFor(settings),
    openedAt: pos.openedAt, foundAt: now, late, stop: null, stopBefore: null, target: null, targetBefore: null, stopOwner: null, targetOwner: null,
    failures: 0, retryAt: 0, ownCheckedAt: 0, closeAttempts: 0, closeSentAt: 0, note: null, warning: null, lastSeenAt: now, missed: 0,
    size: pos.size, entry: pos.avgPrice, mark: pos.markPrice, pnl: pos.pnl, stopNow: pos.stopLoss, targetNow: pos.takeProfit,
    announced: false, history: [{ state: MANUAL_TRADE.initial, at: now }],
  };
}

/** Move a trade along its machine. */
export function moveTrade(trade: ManualTrade, event: ManualTradeEvent, now: number): void {
  trade.state = step(MANUAL_TRADE, trade.state, event);
  trade.history = [...trade.history.slice(-20), { state: trade.state, at: now }];
}

/** "Look after it" and "Leave it alone", from the bot's page. */
export function askTrade(store: ManualStore, ctx: string, key: string, action: "take" | "leave", settings: ManualSettings, now: number): ManualTrade | null {
  const book = store.get(ctx);
  const trade = book?.trades[key];
  if (!book || !trade) return null;
  moveTrade(trade, action, now);
  if (action === "take") {
    // Picked up on request, with today's settings. Never closed for a level the price already passed.
    sweepUp(book, trade, now);
    // A new number, so its orders get ids that were never used before.
    Object.assign(trade, exitsFor(settings), { seq: ++book.seq, tpPct: settings.tpPct, slPct: settings.slPct, late: true, failures: 0, retryAt: 0, announced: false, note: null, warning: null });
  } else trade.note = "You told the bot to leave it alone. Any take profit or stop loss already on it stays.";
  store.put(book);
  return trade;
}

type PositionReading = { pos: ManualPosition | null; at: number };
/** The newest word from the live feed on each trade; null once it is gone. */
export type Heard = Map<string, PositionReading>;
/** How long a pushed position is good enough to act on without reading it again. */
const FRESH_MS = 1_000;

function samePosition(before: ManualPosition, current: ManualPosition | null): current is ManualPosition {
  return current !== null && current.positionIdx === before.positionIdx && current.openedAt === before.openedAt &&
    current.positionId === before.positionId;
}

export function manualCapabilityProblems(venue: ManualVenue | null | undefined, settings: ManualSettings): { path: string; message: string }[] {
  const support = venue?.support;
  if (!support) return [];
  const problems = [];
  if (!support.split && splitsOf(settings).length) problems.push({ path: "targets", message: "BloFin Demo supports one take-profit level." });
  if (!support.followStop && (settings.breakEven === "move" || settings.breakEven === "trail")) problems.push({ path: "breakEven", message: "The stop cannot follow price on BloFin Demo." });
  return problems;
}

/** Trades a round is working on right now. No two rounds ever work on the same one. */
export interface Hands { readonly held: Set<string>; readonly freed: () => void }

/** Remembers, per process, when a bot was last seen holding a pair and side. */
export type BotSeen = Map<string, number>;

/**
 * One round on one account. With `pushed`, only those trades are looked at,
 * straight away and without reading the account first.
 */
export async function tickManual(
  ctx: string, bot: Record<string, any>, venue: ManualVenue, options: ManualRunnerOptions, seen: BotSeen, heard: Heard = new Map(), pushed: string[] = [], hands: Hands = { held: new Set(), freed: () => {} },
): Promise<void> {
  const clock = options.now ?? Date.now;
  const settings = applyManualDraft(MANUAL_DEFAULT, bot.settings);
  const [unsupported] = manualCapabilityProblems(venue, settings);
  if (unsupported) throw new Error(unsupported.message);
  if (settings.breakEven === "trail" && (!(settings.slPct > 0) || !(settings.bePct > 0) || !(settings.trailGapPct > 0 && settings.trailGapPct <= 25))) {
    throw new Error("The Manual bot needs a valid initial stop, activation and gap to trail.");
  }
  const name = String(bot.name || "Manual bot");
  const takesFrom = Number(bot.takesFrom) || 0;
  // The first look after switching on is always at the whole account.
  const quickRound = pushed.length > 0 && options.store.get(ctx)?.baseline === takesFrom;
  const told = new Map<ManualPosition, number>();
  if (quickRound) for (const key of pushed) {
    const word = heard.get(key);
    if (word?.pos) told.set(word.pos, word.at);
  }
  if (quickRound && !told.size) return;
  const askedAt = clock();
  // What the feed said after a read was asked for is newer than its answer.
  const newest = (pos: ManualPosition) => { const word = heard.get(tradeKey(pos.symbol, pos.side)); return word && word.at > askedAt ? word.pos : pos; };
  const positions = quickRound ? [...told.keys()] : (await venue.positions()).map(newest).filter((pos) => pos !== null);
  const now = clock();
  // Switched off, or deleted, while the exchange was answering: change nothing.
  if (!stillOn()) return;
  const book: ManualBook = options.store.get(ctx) ?? { ctx, seq: 0, baseline: -1, trades: {}, closed: [] };
  let dirty = false;
  const tell = (kind: ManualEvent["kind"], sentence: string) => { try { options.onEvent?.({ kind, ctx, sentence }); } catch { /* an alert never stops a bot */ } };
  // A bot deleted while a round was under way leaves nothing behind.
  const save = () => { if (manualBotOf(options.settings(), ctx)) options.store.put(book); dirty = false; };

  function stillOn(): boolean {
    const live = manualBotOf(options.settings(), ctx);
    return manualRunning(live) && live!.takesFrom === bot.takesFrom;
  }

  const finish = (key: string, trade: ManualTrade, at: number) => {
    delete book.trades[key];
    sweepUp(book, trade, now);
    if (venue.retireLevels && trade.positionId && trade.openedAt !== null) {
      const { symbol, side, positionId, openedAt } = trade;
      book.retired = [...(book.retired ?? []), { symbol, side, positionId, openedAt, at: now }];
    }
    dirty = true;
    if (trade.state === "left") return;
    moveTrade(trade, "gone", now);
    book.closed = [...book.closed.slice(-199), {
      seq: trade.seq, symbol: trade.symbol, side: trade.side, positionId: trade.positionId,
      openedAt: trade.openedAt ?? trade.foundAt, openKnown: trade.openedAt !== null, closedAt: at,
      lastSeenAt: trade.lastSeenAt, entry: trade.entry, pnl: null, tries: 0, nextTry: 0,
    }];
    tell("closed", `Your ${trade.symbol} ${trade.side} closed. The result follows once the exchange has booked it.`);
  };

  const prefix = orderPrefix(ctx);
  const isOurs = (clientId: string) => clientId.startsWith(prefix);
  const firstLook = book.baseline !== takesFrom;
  // A trade whose age the exchange does not say is fresh only when the account was being watched just before.
  const lookKey = `${ctx}|`;
  const watching = !firstLook && now - (seen.get(lookKey) ?? -Infinity) <= LATE_MS;
  if (!quickRound) seen.set(lookKey, now);
  const present = new Set<string>();
  for (const pos of positions) {
    const key = tradeKey(pos.symbol, pos.side);
    const seenKey = `${ctx}|${key}`;
    present.add(key);
    let trade: ManualTrade | undefined = book.trades[key];
    if (options.ownedByBot(ctx, pos.symbol, pos.side)) {
      seen.set(seenKey, now);
      if (trade) { sweepUp(book, trade, now); delete book.trades[key]; dirty = true; }
      continue;
    }
    if (!trade && now - (seen.get(seenKey) ?? -Infinity) < BOT_QUIET_MS) continue;

    const identityChanged = trade && (pos.positionId !== undefined || trade.positionId !== undefined) && pos.positionId !== trade.positionId;
    const timeChanged = trade && pos.openedAt !== null && trade.openedAt !== null && pos.openedAt !== trade.openedAt;
    if (trade && (identityChanged || timeChanged)) {
      // Closed and opened again between two looks: a new trade starts with a clean
      // position. One that still carries this bot's own levels is the same trade.
      const same = !pos.positionId && !trade.positionId && planned(trade, pos, 1e-9).some((level) => level.ours);
      if (same) trade.openedAt = pos.openedAt;
      else { finish(key, trade, Math.min(now, pos.openedAt ?? now)); trade = undefined; }
      dirty = true;
    }
    if (!trade) {
      if (!covers(settings, pos.symbol, pos.side)) continue;
      const before = pos.openedAt !== null ? pos.openedAt < takesFrom : firstLook;
      const late = pos.openedAt !== null ? now - pos.openedAt > LATE_MS : !watching;
      trade = newManualTrade(++book.seq, pos, settings, now, late);
      if (quickRound) trade.foundAt = heard.get(key)?.at ?? now;
      book.trades[key] = trade;
      dirty = true;
      if (before || options.halted()) {
        moveTrade(trade, "leave", now);
        trade.note = before ? "It was open before the bot was switched on." : "It was opened while all bots were stopped.";
      } else moveTrade(trade, "take", now);
    }
    Object.assign(trade, { lastSeenAt: now, missed: 0, size: pos.size, entry: pos.avgPrice, mark: pos.markPrice, pnl: pos.pnl, stopNow: pos.stopLoss, targetNow: pos.takeProfit });
    if (trade.openedAt === null && pos.openedAt !== null) trade.openedAt = pos.openedAt;
  }
  if (firstLook) { book.baseline = takesFrom; dirty = true; }

  for (const [key, trade] of Object.entries(book.trades)) {
    if (quickRound || present.has(key)) continue;
    // One empty answer is not a close: it must be gone twice in a row.
    trade.missed += 1;
    if (trade.missed >= 2) finish(key, trade, now);
  }
  if (dirty) save();

  // Side by side, a few at a time: a second trade never waits for the first one's stop.
  for (let i = 0; i < positions.length; i += 4) {
    await Promise.all(positions.slice(i, i + 4).map(async (pos) => {
      const key = tradeKey(pos.symbol, pos.side);
      const trade = book.trades[key];
      if (!isManaged(trade) || hands.held.has(key)) return;
      hands.held.add(key);
      try {
        await lookAfter(trade!, pos, told.get(pos) ?? askedAt);
      } catch (error) {
        // One trade that cannot be read must not hold up the others.
        const message = (error as Error).message;
        options.log?.(`${pos.symbol} ${pos.side}: ${message}`);
        if (venue.support?.venue === "blofin" && trade && holding(trade)) attention(trade, message);
      } finally {
        hands.held.delete(key);
      }
      if (dirty) save();
      hands.freed();
    }));
  }
  await settle();
  if (dirty) save();

  function latestReading(key: string, checked: PositionReading): PositionReading {
    const word = heard.get(key);
    return word && word.at >= checked.at ? word : checked;
  }

  async function lookAfter(trade: ManualTrade, first: ManualPosition, at: number): Promise<void> {
    if (trade.state === "closing") return sendClose(trade, first);
    if (first.staleProtection) {
      return attention(trade, "BloFin still shows an older Manual exit on this side. Trellis waits for it to clear before sending another exit.");
    }
    const seq = trade.seq;
    if (first.overlappingProtection) {
      await venue.reconcileLevels?.(first, { stop: trade.stop ?? undefined, target: trade.target ?? undefined });
    }
    follow(trade, first);
    await levels(trade, first); // the stop loss first, always
    if (!trade.splits?.length || trade.seq !== seq || !holding(trade)) return;
    const before = goalOf(trade);
    const peakBefore = trade.trailPeak;
    const checked = { pos: first, at };
    await ladder(trade, first, checked);
    const current = latestReading(tradeKey(trade.symbol, trade.side), checked).pos;
    if (trade.seq !== seq || !holding(trade) || !samePosition(first, current)) return;
    follow(trade, current);
    // A level has just filled: the stop follows at once.
    if (goalOf(trade) !== before || trade.trailPeak !== peakBefore) await levels(trade, current);
  }

  /** Still this bot's to change, after whatever was awaited. */
  function holding(trade: ManualTrade): boolean {
    return stillOn() && isManaged(trade) && trade.state !== "closing" && book.trades[tradeKey(trade.symbol, trade.side)] === trade
      && !options.ownedByBot(ctx, trade.symbol, trade.side);
  }

  /** Remember how far the trade has come. It never counts backwards. */
  function follow(trade: ManualTrade, pos: ManualPosition): void {
    if (pos.markPrice === null || !(pos.markPrice > 0) || (!trade.even && !trade.trail)) return;
    const moved = ((pos.markPrice - pos.avgPrice) / pos.avgPrice) * (trade.side === "long" ? 100 : -100);
    if (trade.trail && pos.openedAt !== null && (trade.trailPeak != null || moved >= trade.trail.activationPct)) {
      const best = trade.side === "long" ? Math.max : Math.min;
      const peak = best(trade.trailPeak ?? pos.markPrice, pos.markPrice);
      if (peak !== trade.trailPeak) { trade.trailPeak = peak; dirty = true; }
    }
    if (!trade.even) return;
    // Kept only once it matters, so an ordinary tick writes nothing.
    if (trade.even.after === "move" && moved >= trade.even.pct && (trade.movedPct ?? 0) < trade.even.pct) { trade.movedPct = moved; dirty = true; }
    (trade.splits ?? []).forEach((level, i) => {
      if ((level.state === "filled" || (level.small && moved >= level.pct)) && (trade.passed ?? 0) < i + 1) { trade.passed = i + 1; dirty = true; }
    });
  }

  function moveSplit(level: ManualSplit, event: SplitEvent): void {
    level.state = step(SPLIT, level.state, event);
    dirty = true;
  }

  /** A level was turned away: wait before the next try, and say so once after three. */
  function levelFailed(trade: ManualTrade, level: ManualSplit, why: string): void {
    level.failures = (level.failures ?? 0) + 1;
    level.retryAt = clock() + 15_000;
    dirty = true;
    if (level.failures !== 3) return;
    trade.splitNote = `An earlier take profit level could not be placed. ${why}. Trellis keeps trying.`;
    tell("attention", `${name}: your ${trade.symbol} ${trade.side} needs a look. ${trade.splitNote}`);
  }

  /** Keep the earlier take profit levels on the exchange. */
  async function ladder(trade: ManualTrade, pos: ManualPosition, checked: PositionReading): Promise<void> {
    const splits = trade.splits!;
    const seq = trade.seq;
    const key = tradeKey(trade.symbol, trade.side);
    let refreshing: Promise<void> | undefined;
    const currentPosition = () => {
      const current = latestReading(key, checked).pos;
      if (!holding(trade) || trade.seq !== seq || !samePosition(pos, current)) return null;
      // A newer size may be from a fill that the order lookup has not seen yet.
      if (current.size !== pos.size || current.avgPrice !== pos.avgPrice) return null;
      if (current.takeProfit !== pos.takeProfit && current.takeProfit !== trade.target) return null;
      return current;
    };
    const refreshPosition = () => {
      if (clock() - latestReading(key, checked).at < FRESH_MS) return;
      const at = clock();
      // Concurrent levels share a fresh position read when the last one is old.
      refreshing ??= venue.positions(pos.symbol).then((positions) => {
        checked.pos = positions.find((row) => row.symbol === pos.symbol && row.side === pos.side) ?? null;
        checked.at = at;
      }).finally(() => { refreshing = undefined; });
      return refreshing;
    };
    const nth = (level: ManualSplit) => ["First", "Second", "Third"][splits.indexOf(level)];
    const closedBy = () => splits.reduce((sum, level) => sum + level.done + level.filled, 0);
    const takenBefore = closedBy();
    const live = splits.filter((level) => level.state === "sending" || level.state === "resting");
    if (live.length) {
      const open = await venue.openLevels(trade.symbol, isOurs);
      for (const level of live) {
        const order = open.find((row) => row.clientId === level.id);
        if (order) {
          if (level.state === "sending") moveSplit(level, "seen");
          if (level.failures && clock() - level.sentAt > SETTLED_MS) { level.failures = 0; dirty = true; }
          if (order.filled !== level.filled) { level.filled = order.filled; dirty = true; }
          if (!level.moved && order.price !== null && level.price !== null && Math.abs(order.price - level.price) > level.price * 1e-9) { level.moved = true; level.price = order.price; dirty = true; }
          continue;
        }
        const found = await venue.findLevel(trade.symbol, level.id!);
        if (found?.status === "filled") {
          level.filled = found.filled;
          level.failures = 0;
          moveSplit(level, "fill");
          tell("level", `${nth(level)} take profit taken on your ${trade.symbol} ${trade.side}: ${level.share}% closed at about ${level.price}.`);
        } else if (found?.status === "gone") {
          // Taken off, by you or by the exchange. What it closed before that counts.
          level.done += found.filled;
          level.filled = 0;
          level.n += 1;
          level.moved = false;
          moveSplit(level, "gone");
          if (!found.filled && clock() - level.sentAt < SETTLED_MS) levelFailed(trade, level, "The exchange took it off again");
        } else if (!found && clock() - level.sentAt > 3_000) {
          moveSplit(level, "gone"); // never arrived: sent again under the same id, so it can only exist once
        }
      }
    }
    if (dirty) save();
    // Your own take profit takes the place of the whole ladder.
    if (trade.targetOwner === "you" && splits.every((level) => level.n === 0 && level.state === "waiting")) return;
    if (!holding(trade)) return;
    // Something just filled: the size in hand may be from before it. The next look has both.
    const taken = closedBy();
    if (taken !== takenBefore) return;
    const rules = await venue.rules(trade.symbol);
    if (!rules || !currentPosition()) return;
    const round = roundTo(rules.priceStep);
    await Promise.all(splits.map(async (level) => {
      if (level.state !== "waiting" && level.state !== "resting") return;
      if (level.state === "resting" && (level.moved || level.filled > 0)) return;
      const want = planSplit(level, trade.side, pos.avgPrice, pos.size, taken, rules, round);
      if (level.small !== !want) { level.small = !want; dirty = true; }
      if (!want && level.failures) { level.failures = 0; dirty = true; }
      if (level.state === "resting") {
        if (want && want.price === level.price && Math.abs(want.qty - level.qty) < rules.qtyStep / 2) { if (level.offAt) { level.offAt = null; dirty = true; } return; }
        // A fill can show on the position before it shows on the order, so a mismatch must last.
        if (!level.offAt) { level.offAt = clock(); dirty = true; return; }
        if (clock() - level.offAt < RESIZE_AFTER_MS) return;
        // The average or the size changed: this order goes, and the next look puts the new one.
        const order = await venue.findLevel(trade.symbol, level.id!);
        await refreshPosition();
        if (!currentPosition()) return;
        level.offAt = null;
        if (order?.status === "resting") await venue.cancelLevel(trade.symbol, order.orderId).catch(() => undefined);
        const after = await venue.findLevel(trade.symbol, level.id!);
        if (after?.status !== "gone") return;
        level.done += after.filled;
        level.n += 1;
        moveSplit(level, "gone");
        if (after.filled > 0) return;
      }
      if (!want || clock() < (level.retryAt ?? 0)) return;
      await refreshPosition();
      const current = currentPosition();
      if (!current) return;
      // A trade found late is not sold into just because the price is already there.
      if (trade.late && current.markPrice !== null && (trade.side === "long" ? current.markPrice >= want.price : current.markPrice <= want.price)) return;
      Object.assign(level, { id: `${prefix}${trade.seq}-${trade.foundAt.toString(36)}-p${splits.indexOf(level) + 1}-${level.n}`, price: want.price, qty: want.qty, sentAt: clock(), filled: 0 });
      moveSplit(level, "send");
      save(); // written before sending
      try {
        await venue.placeLevel(current, { price: want.price, qty: want.qty, clientId: level.id! });
      } catch (error) {
        if (!refused(error)) return; // it may be there: looked up on the next round
        if (/110072|duplicate/i.test(String((error as Error).message))) return; // already there under this id
        level.n += 1;
        moveSplit(level, "gone");
        levelFailed(trade, level, reason(error));
      }
    }));
    const small = splits.filter((level) => level.small && level.state === "waiting").length;
    const note = small ? `The trade is too small to split ${small === splits.length ? "" : "at every level "}on this pair, so the last take profit closes ${small === splits.length ? "all" : "more"} of it.` : null;
    if (splits.every((level) => (level.failures ?? 0) < 3) && trade.splitNote !== note) { trade.splitNote = note; dirty = true; }
  }

  async function levels(trade: ManualTrade, first: ManualPosition): Promise<void> {
    const seq = trade.seq;
    const tick = await venue.priceStep(trade.symbol);
    if (!tick) return;
    const recent = clock() - trade.ownCheckedAt < OWN_CHECK_MS;
    const quick = plans(trade, first, tick, { stop: recent && trade.stopOwner === "you", target: recent && trade.targetOwner === "you" });
    if (!quick.stop.send && !quick.target.send) return settled(trade, first, quick);
    // Still past a level it was found past: nothing can be sent until the price comes back.
    if (trade.late && trade.state === "attention" && [quick.stop, quick.target].every((level) => !level.send || level.past)) return;
    if (trade.failures >= 3 && clock() < trade.retryAt) return;

    // Something has to be sent: look again first, orders of your own included.
    const key = tradeKey(trade.symbol, trade.side);
    const word = heard.get(key);
    let pos: ManualPosition | null | undefined = quickRound && word && clock() - word.at < FRESH_MS ? word.pos : undefined;
    const posAt = pos ? word!.at : clock();
    if (!pos) pos = (await venue.positions(trade.symbol)).find((p) => p.side === trade.side && p.symbol === trade.symbol);
    if (!pos || (trade.trail && !samePosition(first, pos))) return;
    const own = await venue.ownExits(pos, isOurs);
    trade.ownCheckedAt = clock();
    // Something newer came in while that was being read.
    const newer = heard.get(key);
    if (newer && newer.at >= posAt && newer !== word) pos = newer.pos;
    if (!pos || (trade.trail && (trade.seq !== seq || !samePosition(first, pos)))) return;
    let trailCheckedAt = posAt;
    let trailWord = newer;
    if (trade.trail) {
      trailCheckedAt = clock();
      const updated = (await venue.positions(trade.symbol)).find((row) => row.side === trade.side && row.symbol === trade.symbol) ?? null;
      trailWord = heard.get(key);
      pos = trailWord && trailWord !== newer && trailWord.at >= trailCheckedAt ? trailWord.pos : updated;
      if (!pos || !samePosition(first, pos) || trade.seq !== seq || !holding(trade)) return;
      follow(trade, pos);
    }
    const plan = plans(trade, pos, tick, own);
    if (!plan.stop.send && !plan.target.send) return settled(trade, pos, plan);
    // A stop that has moved up and is already behind the price waits for it: the one before stays on.
    const passed = plan.stop.past ? "stop loss" : plan.target.past ? "take profit" : null;
    // While that was being read you may have switched the bot off or told it to leave this trade.
    if (!stillOn() || !isManaged(trade) || book.trades[tradeKey(trade.symbol, trade.side)] !== trade) return;
    if (options.ownedByBot(ctx, trade.symbol, trade.side)) return;

    const crossedTrail = plan.stop.past && !!trade.trail;
    if (passed && !crossedTrail && !trade.late && venue.marketExitOnPassed !== false) {
      moveTrade(trade, "close", clock());
      trade.note = `The price had already passed the ${passed}, so the trade is being closed at the market.`;
      dirty = true;
      tell("closing", `${name}: ${trade.symbol} ${trade.side} had already passed its ${passed} before it could be placed, so Trellis is closing the trade.`);
      return sendClose(trade, pos);
    }

    const send: { stop?: number; target?: number } = {};
    if (plan.stop.send && !plan.stop.past) send.stop = plan.stop.want!;
    if (plan.target.send && !plan.target.past) send.target = plan.target.want!;
    const wait = passed && (crossedTrail ? "The trailing stop cannot be placed at the current mark. Set a stop on Bybit or close the trade yourself." : passedNote(passed));
    if (send.stop === undefined && send.target === undefined) return attention(trade, wait ?? "The exit level could not be placed.");

    if (trade.state === "protected") moveTrade(trade, "moved", clock());
    if (send.stop !== undefined) { trade.stopBefore = pos.stopLoss; trade.stop = send.stop; }
    if (send.target !== undefined) { trade.targetBefore = pos.takeProfit; trade.target = send.target; }
    trade.stopOwner = plan.stop.owner;
    trade.targetOwner = plan.target.owner;
    save(); // written before sending: a crash never makes this bot's stop look like yours

    const checked = pos;
    const guard = trade.trail ? () => {
      const next = heard.get(key);
      const freshest = next && next !== trailWord && next.at >= trailCheckedAt ? next.pos : checked;
      if (!holding(trade) || trade.seq !== seq || !samePosition(checked, freshest) ||
        freshest.stopLoss !== checked.stopLoss || freshest.takeProfit !== checked.takeProfit ||
        freshest.avgPrice !== checked.avgPrice || freshest.markPrice !== checked.markPrice) {
        throw new Error("The Bybit position changed while its trailing exit was being sent.");
      }
    } : undefined;
    let error = await attempt(pos, send, guard);
    if (error && refused(error) && send.stop !== undefined && send.target !== undefined && !trade.trail) {
      // One bad level must not keep the other off: the stop first, then the target.
      const stopError = await attempt(pos, { stop: send.stop });
      const targetError = await attempt(pos, { target: send.target });
      error = stopError ?? targetError;
    }
    dirty = true;
    if (error) {
      trade.failures += 1;
      trade.retryAt = clock() + 15_000;
      if (trade.failures >= 3) attention(trade, `A level could not be placed. ${reason(error)}. Trellis keeps trying.`);
      return;
    }
    if (!trade.late && trade.placedMs == null) trade.placedMs = Math.max(0, clock() - trade.foundAt);
    // The next look at the position confirms them.
    if (wait) attention(trade, wait);
  }

  async function attempt(pos: ManualPosition, levels: { stop?: number; target?: number }, beforeSend?: () => void): Promise<unknown | null> {
    try {
      await venue.setLevels(pos, levels, beforeSend);
      return null;
    } catch (error) {
      return notModified(error) ? null : error;
    }
  }

  function passedNote(level: string): string {
    if (venue.marketExitOnPassed === false) return `The mark is already past the ${level}. Trellis is waiting and leaves the position open. Set a level on BloFin or close it yourself if needed.`;
    return `The price was already past the ${level} when Trellis found this trade, so it was not placed and the trade was left open. Close it or set your own.`;
  }

  function attention(trade: ManualTrade, note: string): void {
    const fresh = trade.state !== "attention";
    if (fresh) { if (trade.state === "protected") moveTrade(trade, "moved", clock()); moveTrade(trade, "failed", clock()); }
    if (trade.note !== note || fresh) dirty = true;
    trade.note = note;
    if (fresh) tell("attention", `${name}: your ${trade.symbol} ${trade.side} needs a look. ${note}`);
  }

  /** Everything the bot wants is on the position. */
  function settled(trade: ManualTrade, pos: ManualPosition, plan: Plans): void {
    const goal = goalOf(trade);
    if (trade.trail && plan.stop.owner === "bot" && pos.stopLoss !== null) {
      const tighter = trade.side === "long" ? Math.max : Math.min;
      const floor = tighter(trade.trailFloor ?? pos.stopLoss, pos.stopLoss);
      if (floor !== trade.trailFloor) { trade.trailFloor = floor; dirty = true; }
    }
    if (goal !== null && plan.reached && trade.stopAt !== goal) {
      trade.stopAt = goal;
      dirty = true;
      if (plan.stop.owner === "bot") tell("stop", `Stop loss moved to ${pos.stopLoss} on your ${trade.symbol} ${trade.side}, ${goal === trade.even!.offset ? "just past your entry" : "up one level"}.`);
    }
    if (trade.stopOwner !== plan.stop.owner || trade.targetOwner !== plan.target.owner) {
      trade.stopOwner = plan.stop.owner; trade.targetOwner = plan.target.owner; dirty = true;
    }
    if (trade.state !== "protected") {
      moveTrade(trade, "placed", clock());
      trade.failures = 0;
      trade.note = null;
      dirty = true;
      if (!trade.announced) {
        trade.announced = true;
        const level = (label: string, owner: LevelOwner, price: number | null) => owner === "off" ? null : owner === "you" ? `your own ${label} kept` : `${label} at ${price}`;
        const parts = [level("take profit", plan.target.owner, pos.takeProfit), level("stop loss", plan.stop.owner, pos.stopLoss)].filter(Boolean).join(", ");
        tell("protected", `${name} is looking after your ${trade.symbol} ${trade.side}: ${parts}.`);
      }
    }
    if (trade.trail && pos.openedAt === null && trade.note === null) {
      trade.note = TRAIL_POSITION_WAIT;
      dirty = true;
    } else if (pos.openedAt !== null && trade.note === TRAIL_POSITION_WAIT) {
      trade.note = null;
      dirty = true;
    }
    // A stop beyond the forced-close price never gets its turn.
    const beyond = pos.stopLoss !== null && pos.liqPrice !== null && (trade.side === "long" ? pos.stopLoss <= pos.liqPrice : pos.stopLoss >= pos.liqPrice);
    const warning = beyond ? "At this leverage the exchange would force-close the trade before its stop loss. Use less leverage or a closer stop." : null;
    if (Boolean(warning) !== Boolean(trade.warning)) {
      trade.warning = warning;
      dirty = true;
      if (warning) tell("warning", `${name}: your ${trade.symbol} ${trade.side} has its stop loss beyond the forced-close price. ${warning}`);
    }
  }

  async function sendClose(trade: ManualTrade, pos: ManualPosition): Promise<void> {
    if (clock() - trade.closeSentAt < 6_000) return;
    trade.closeAttempts += 1;
    trade.closeSentAt = clock();
    save();
    try {
      await venue.close(pos, `${prefix}${trade.seq}-x${trade.closeAttempts}`);
    } catch (error) {
      trade.note = `The close did not go through yet. ${reason(error)}. Trying again.`;
      dirty = true;
    }
  }

  /**
   * The time in which a close belongs to this trade. The spans of trades that
   * follow each other on a pair never overlap: one ends where the next opened.
   */
  function spanOf(row: ManualClosed): [number, number] {
    const twin = (other: { symbol: string; side: Side }) => other.symbol === row.symbol && other.side === row.side;
    const justBefore = book.closed.some((other) => twin(other) && other.seq < row.seq && other.closedAt >= row.openedAt - 6_000);
    const later = [...book.closed, ...Object.values(book.trades)].filter((other) => twin(other) && other.seq > row.seq)
      .map((other) => other.openedAt ?? (other as ManualTrade).foundAt);
    return [row.openKnown || justBefore ? row.openedAt : row.openedAt - 1_000, Math.min(row.closedAt + 5_000, ...later)];
  }

  /** Read what the exchange booked for trades that closed without a result yet. */
  async function settle(): Promise<void> {
    for (const position of [...(book.retired ?? [])]) {
      try {
        if (await venue.retireLevels?.(position) && now - position.at >= 10_000) {
          book.retired = book.retired!.filter((row) => row !== position);
          dirty = true;
        }
      } catch {
        // A read or cancel that could not be confirmed is tried again.
      }
    }
    // A level left behind by a trade that is over must not close part of the next one.
    for (const row of [...(book.sweep ?? [])]) {
      try {
        const order = await venue.findLevel(row.symbol, row.id);
        if (order && (order.status === "resting" || order.status === "partial")) { await venue.cancelLevel(row.symbol, order.orderId); continue; } // read back on the next round
        if (!order && now - row.at < 10_000) continue; // it may still be arriving
        book.sweep = book.sweep!.filter((other) => other !== row);
        dirty = true;
      } catch {
        // Tried again on the next round.
      }
    }
    for (const row of book.closed) {
      if (row.pnl !== null || now < row.nextTry || now - row.closedAt > RESULT_FOR_MS) continue;
      row.tries += 1;
      row.nextTry = now + Math.min(60_000, 2_000 * 2 ** Math.min(row.tries, 6));
      try {
        const [from, to] = row.positionId ? [row.openedAt, Infinity] : spanOf(row);
        const rows = (await venue.closes(row.symbol, row.side, from, row.positionId)).filter((close) =>
          close.closedAt <= to && (row.positionId ? close.closedAt >= from : close.closedAt > from));
        // Parts closed earlier are booked long before the last one: wait for the close itself.
        const last = Math.max(0, ...rows.map((close) => close.closedAt));
        if (!rows.length || last < row.lastSeenAt - 5_000) continue;
        row.pnl = rows.reduce((sum, close) => sum + close.pnl, 0);
        row.closedAt = Math.min(row.closedAt, last);
        dirty = true;
        tell("result", `Your ${row.symbol} ${row.side} was booked at ${signed(row.pnl)}.`);
      } catch {
        // Asked again later.
      }
    }
  }
}

interface Plans { stop: LevelPlan; target: LevelPlan; reached: boolean }

/** Where the stop belongs once the trade has come far enough, in percent past the entry. */
const goalOf = (trade: ManualTrade): number | null => stopGoal(trade.even, trade.splits ?? [], trade.passed ?? 0, trade.movedPct ?? 0);

const roundTo = (tick: number) => (price: number) => Number((Math.round(price / tick) * tick).toFixed(stepDecimals(tick)));

function plans(trade: ManualTrade, pos: ManualPosition, tick: number, own: ManualOwnExits): Plans {
  const base = { side: trade.side, avgPrice: pos.avgPrice, mark: pos.markPrice, priceStep: tick, round: roundTo(tick) };
  const stopNow = { current: pos.stopLoss, placed: trade.stop, before: trade.stopBefore };
  const target = planLevel({ ...base, kind: "target", pct: trade.tpPct, current: pos.takeProfit, placed: trade.target, before: trade.targetBefore, ownOrder: own.target });
  const goal = goalOf(trade);
  if (goal !== null) {
    const moved = planBreakEven({ ...base, ...stopNow, offset: goal, done: trade.stopAt === goal });
    if (!moved.past) return { stop: moved, target, reached: moved.reached };
    // The price fell back before the stop could follow. The stop that is on stays on, and moves when the price is back.
    if (pos.stopLoss !== null) return { stop: { ...moved, send: false, past: false }, target, reached: false };
  }
  const initial = planLevel({ ...base, ...stopNow, kind: "stop", pct: trade.slPct, ownOrder: own.stop });
  if (!trade.trail) return { stop: initial, target, reached: false };
  if (own.separateStop || (trade.stopOwner === "you" && pos.stopLoss !== null)) {
    return { stop: { owner: "you", want: null, send: false, past: false }, target, reached: false };
  }
  const stop = planOwnedTrail(initial, trade.side, pos.stopLoss, pos.markPrice, trade.trailPeak ?? null, trade.trail.gapPct,
    trade.trailFloor ?? trade.stop, tick, base.round);
  return { stop, target, reached: false };
}

function planned(trade: ManualTrade, pos: ManualPosition, slack: number): { ours: boolean }[] {
  const ours = (now: number | null, ...asked: (number | null)[]) => ({ ours: now !== null && asked.some((price) => price !== null && Math.abs(price - now) <= slack) });
  return [ours(pos.stopLoss, trade.stop, trade.stopBefore), ours(pos.takeProfit, trade.target, trade.targetBefore)];
}

/** True while a runner is going in this process. */
export let manualRunnerActive = false;

interface Slot {
  /** A round over the whole account is under way. */
  busy: boolean;
  hands: Hands;
  /** A read of the whole account is owed. */
  full: boolean;
  lastFull: number;
  pollEveryMs: number;
  /** Trades the feed spoke about that no round has looked at yet. */
  queue: Set<string>;
  heard: Heard;
  feed: ManualFeed | null;
  source: object | undefined;
}

const feeds = new Map<string, ManualFeed>();
/** Whether an account's trades are heard about live, or only read on a timer. */
export function manualFeedLive(ctx: string): boolean {
  return feeds.get(ctx)?.state === "listening";
}

/** While the live feed is up the whole account is still read this often. */
const FULL_EVERY_MS = 3_000;

/**
 * Start the runner. One round at a time reads the whole account; a trade the
 * feed speaks about gets a round of its own at once, so no trade waits for
 * another. Two rounds never work on the same trade.
 */
export function startManualRunner(options: ManualRunnerOptions & { intervalMs?: number }): () => void {
  let stopped = false;
  manualRunnerActive = true;
  const slots = new Map<string, Slot>();
  const seen: BotSeen = new Map();
  const failing = new Map<string, string>();
  const clock = options.now ?? Date.now;

  const release = (ctx: string) => {
    slots.get(ctx)?.feed?.stop();
    slots.delete(ctx);
    feeds.delete(ctx);
  };

  const hear = (ctx: string, slot: Slot, rows: ManualPosition[]) => {
    const at = clock();
    const trades = options.store.get(ctx)?.trades ?? {};
    for (const pos of rows) {
      // In one-way mode a closed position no longer says which side it was.
      const sides: Side[] = pos.size > 0 || pos.positionIdx !== 0 ? [pos.side] : ["long", "short"];
      for (const side of sides) {
        const key = tradeKey(pos.symbol, side);
        slot.heard.set(key, { pos: pos.size > 0 ? pos : null, at });
        if (pos.size > 0) slot.queue.add(key);
        else { slot.queue.delete(key); if (trades[key]) slot.full = true; }
      }
    }
    flush(ctx);
  };

  const flush = (ctx: string) => {
    const slot = slots.get(ctx);
    if (stopped || !slot) return;
    for (const key of [...slot.queue]) {
      if (slot.hands.held.has(key)) continue; // looked at again when that round lets go of it
      slot.queue.delete(key);
      run(ctx, [key]);
    }
    if (slot.full && !slot.busy) run(ctx);
  };

  /** One round: over the whole account, or over the trades just heard about. */
  const run = (ctx: string, pushed: string[] = []) => {
    const slot = slots.get(ctx);
    const bot = manualBotOf(options.settings(), ctx);
    if (stopped || !slot || (!pushed.length && slot.busy) || !bot || !manualRunning(bot)) return;
    if (!pushed.length) { slot.busy = true; slot.full = false; slot.lastFull = Date.now(); }
    void (async () => {
      const venue = options.venueFor(ctx);
      if (!venue) throw new Error("the account could not be opened");
      slot.pollEveryMs = venue.pollEveryMs ?? 0;
      if (venue.source !== slot.source || !slot.feed) {
        slot.feed?.stop();
        slot.source = venue.source;
        slot.heard.clear();
        slot.feed = venue.listen?.({
          positions: (rows) => { if (!stopped && slots.get(ctx) === slot) hear(ctx, slot, rows); },
          listening: () => { slot.full = true; run(ctx); },
          log: (line) => options.log?.(line),
        }) ?? null;
        if (slot.feed) feeds.set(ctx, slot.feed);
      }
      if (!pushed.length) await venue.warm?.().catch(() => undefined);
      // A copy: a settings save replaces the live one while a round is under way.
      await tickManual(ctx, structuredClone(bot), venue, options, seen, slot.heard, pushed, slot.hands);
    })().then(() => { failing.delete(ctx); }, (error) => {
      // Said once per reason, not on every round.
      const line = (error as Error).message;
      if (failing.get(ctx) !== line) { failing.set(ctx, line); options.log?.(`could not check the account: ${line}`); }
    }).finally(() => {
      if (!pushed.length) slot.busy = false;
      if (slots.get(ctx) === slot) flush(ctx);
    });
  };

  const round = () => {
    if (stopped) return;
    const settings = options.settings();
    for (const ctx of slots.keys()) if (!manualRunning(manualBotOf(settings, ctx))) release(ctx);
    for (const ctx of Object.keys(settings.contexts ?? {})) {
      if (!manualRunning(manualBotOf(settings, ctx))) continue;
      let slot = slots.get(ctx);
      if (!slot) slots.set(ctx, slot = { busy: false, hands: { held: new Set(), freed: () => flush(ctx) }, full: false, lastFull: 0, pollEveryMs: 0, queue: new Set(), heard: new Map(), feed: null, source: undefined });
      if (Date.now() - slot.lastFull < (manualFeedLive(ctx) ? FULL_EVERY_MS : slot.pollEveryMs)) continue;
      run(ctx);
    }
  };
  // The runner never keeps the process alive on its own: the HTTP server does.
  const timer = setInterval(round, options.intervalMs ?? 1_000);
  timer.unref?.();
  round();
  return () => {
    stopped = true;
    manualRunnerActive = false;
    clearInterval(timer);
    for (const ctx of [...slots.keys()]) release(ctx);
  };
}
