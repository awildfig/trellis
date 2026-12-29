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
import { applyManualDraft, covers, MANUAL_DEFAULT, MANUAL_TRADE, planLevel, type LevelOwner, type LevelPlan, type ManualSettings, type ManualTradeEvent, type ManualTradeState } from "../domain/manual-bot.ts";
import { botStateOf, opensTrades, step } from "../domain/lifecycle.ts";
import { dealIsOpen, dealStoreFor } from "./deal-manager.ts";
import { otherBotsOwn } from "./bot-safety.ts";
import { stepDecimals } from "./leg-venue.ts";
import type { ManualFeed, ManualPosition, ManualVenue } from "./bybit-manual-venue.ts";

export type Side = "long" | "short";

export interface ManualTrade {
  seq: number;
  symbol: string;
  side: Side;
  state: ManualTradeState;
  /** The percentages it was picked up with. */
  tpPct: number;
  slPct: number;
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
  openedAt: number;
  closedAt: number;
  lastSeenAt: number;
  entry: number;
  /** As the exchange booked it, after fees; null until it has been read. */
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
  readonly kind: "protected" | "attention" | "warning" | "closing" | "closed" | "result";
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
const RESULT_FOR_MS = 60 * 60_000;

const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "\u2212" : ""}${Math.abs(value).toFixed(2)} USDT`;
const notModified = (error: unknown) => (error as { retCode?: number })?.retCode === 34040 || /not modified/i.test(String((error as Error)?.message));
const refused = (error: unknown) => (error as { outcome?: string })?.outcome === "rejected" || Number((error as { retCode?: number })?.retCode) > 0;
const reason = (error: unknown) => String((error as Error)?.message ?? error).replace(/^bybit \d+: /i, "Bybit said: ");

export function newManualTrade(seq: number, pos: ManualPosition, settings: ManualSettings, now: number, late: boolean): ManualTrade {
  return {
    seq, symbol: pos.symbol, side: pos.side, state: MANUAL_TRADE.initial, tpPct: settings.tpPct, slPct: settings.slPct,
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
    Object.assign(trade, { tpPct: settings.tpPct, slPct: settings.slPct, late: true, failures: 0, retryAt: 0, announced: false, note: null, warning: null });
  } else trade.note = "You told the bot to leave it alone. Any take profit or stop loss already on it stays.";
  store.put(book);
  return trade;
}

/** The newest word from the live feed on each trade; null once it is gone. */
export type Heard = Map<string, { pos: ManualPosition | null; at: number }>;
/** How long a pushed position is good enough to act on without reading it again. */
const FRESH_MS = 1_000;

/** Remembers, per process, when a bot was last seen holding a pair and side. */
export type BotSeen = Map<string, number>;

/**
 * One round on one account. With `pushed`, only those trades are looked at,
 * straight away and without reading the account first.
 */
export async function tickManual(
  ctx: string, bot: Record<string, any>, venue: ManualVenue, options: ManualRunnerOptions, seen: BotSeen, heard: Heard = new Map(), pushed: string[] = [],
): Promise<void> {
  const clock = options.now ?? Date.now;
  const settings = applyManualDraft(MANUAL_DEFAULT, bot.settings);
  const name = String(bot.name || "Manual bot");
  const takesFrom = Number(bot.takesFrom) || 0;
  // The first look after switching on is always at the whole account.
  const quickRound = pushed.length > 0 && options.store.get(ctx)?.baseline === takesFrom;
  const told = quickRound ? pushed.map((key) => heard.get(key)).filter((row) => !!row?.pos) as { pos: ManualPosition; at: number }[] : [];
  if (quickRound && !told.length) return;
  const positions = quickRound ? told.map((row) => row.pos) : await venue.positions();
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
    dirty = true;
    if (trade.state === "left") return;
    moveTrade(trade, "gone", now);
    book.closed = [...book.closed.slice(-199), {
      seq: trade.seq, symbol: trade.symbol, side: trade.side, openedAt: trade.openedAt ?? trade.foundAt, closedAt: at,
      lastSeenAt: trade.lastSeenAt, entry: trade.entry, pnl: null, tries: 0, nextTry: 0,
    }];
    tell("closed", `Your ${trade.symbol} ${trade.side} closed. The result follows once the exchange has booked it.`);
  };

  const firstLook = book.baseline !== takesFrom;
  const present = new Set<string>();
  for (const pos of positions) {
    const key = tradeKey(pos.symbol, pos.side);
    const seenKey = `${ctx}|${key}`;
    present.add(key);
    let trade: ManualTrade | undefined = book.trades[key];
    if (options.ownedByBot(ctx, pos.symbol, pos.side)) {
      seen.set(seenKey, now);
      if (trade) { delete book.trades[key]; dirty = true; }
      continue;
    }
    if (!trade && now - (seen.get(seenKey) ?? -Infinity) < BOT_QUIET_MS) continue;

    if (trade && pos.openedAt !== null && trade.openedAt !== null && pos.openedAt !== trade.openedAt) {
      // Closed and opened again between two looks: a new trade starts with a clean
      // position. One that still carries this bot's own levels is the same trade.
      const same = planned(trade, pos, 1e-9).some((level) => level.ours);
      if (same) trade.openedAt = pos.openedAt;
      else { finish(key, trade, Math.min(now, pos.openedAt)); trade = undefined; }
      dirty = true;
    }
    if (!trade) {
      if (!covers(settings, pos.symbol, pos.side)) continue;
      const before = pos.openedAt !== null ? pos.openedAt < takesFrom : firstLook;
      const late = pos.openedAt !== null ? now - pos.openedAt > LATE_MS : firstLook;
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
      const trade = book.trades[tradeKey(pos.symbol, pos.side)];
      if (!isManaged(trade)) return;
      try {
        await lookAfter(trade!, pos);
      } catch (error) {
        // One trade that cannot be read must not hold up the others.
        options.log?.(`${pos.symbol} ${pos.side}: ${(error as Error).message}`);
      }
      if (dirty) save();
    }));
  }
  await settle();
  if (dirty) save();

  async function lookAfter(trade: ManualTrade, first: ManualPosition): Promise<void> {
    if (trade.state === "closing") return sendClose(trade, first);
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
    if (!pos) return;
    const own = await venue.ownExits(pos);
    trade.ownCheckedAt = clock();
    // Something newer came in while that was being read.
    const newer = heard.get(key);
    if (newer && newer.at >= posAt && newer !== word) pos = newer.pos;
    if (!pos) return;
    const plan = plans(trade, pos, tick, own);
    if (!plan.stop.send && !plan.target.send) return settled(trade, pos, plan);
    const passed = plan.stop.past ? "stop loss" : plan.target.past ? "take profit" : null;
    // While that was being read you may have switched the bot off or told it to leave this trade.
    if (!stillOn() || !isManaged(trade) || book.trades[tradeKey(trade.symbol, trade.side)] !== trade) return;
    if (options.ownedByBot(ctx, trade.symbol, trade.side)) return;

    if (passed && !trade.late) {
      moveTrade(trade, "close", clock());
      trade.note = `The price had already passed the ${passed}, so the trade is being closed at the market.`;
      dirty = true;
      tell("closing", `${name}: ${trade.symbol} ${trade.side} had already passed its ${passed} before it could be placed, so Trellis is closing the trade.`);
      return sendClose(trade, pos);
    }

    const send: { stop?: number; target?: number } = {};
    if (plan.stop.send && !plan.stop.past) send.stop = plan.stop.want!;
    if (plan.target.send && !plan.target.past) send.target = plan.target.want!;
    if (send.stop === undefined && send.target === undefined) return attention(trade, passedNote(passed!));

    if (trade.state === "protected") moveTrade(trade, "moved", clock());
    if (send.stop !== undefined) { trade.stopBefore = pos.stopLoss; trade.stop = send.stop; }
    if (send.target !== undefined) { trade.targetBefore = pos.takeProfit; trade.target = send.target; }
    trade.stopOwner = plan.stop.owner;
    trade.targetOwner = plan.target.owner;
    save(); // written before sending: a crash never makes this bot's stop look like yours

    let error = await attempt(pos, send);
    if (error && refused(error) && send.stop !== undefined && send.target !== undefined) {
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
    if (passed) attention(trade, passedNote(passed));
  }

  async function attempt(pos: ManualPosition, levels: { stop?: number; target?: number }): Promise<unknown | null> {
    try {
      await venue.setLevels(pos, levels);
      return null;
    } catch (error) {
      return notModified(error) ? null : error;
    }
  }

  function passedNote(level: string): string {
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
  function settled(trade: ManualTrade, pos: ManualPosition, plan: { stop: LevelPlan; target: LevelPlan }): void {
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
    const id = createHash("sha256").update(`manual|${ctx}`).digest("hex").slice(0, 8);
    try {
      await venue.close(pos, `tr-${id}-${trade.seq}-x${trade.closeAttempts}`);
    } catch (error) {
      trade.note = `The close did not go through yet. ${reason(error)}. Trying again.`;
      dirty = true;
    }
  }

  /** Read what the exchange booked for trades that closed without a result yet. */
  async function settle(): Promise<void> {
    for (const row of book.closed) {
      if (row.pnl !== null || now < row.nextTry || now - row.closedAt > RESULT_FOR_MS) continue;
      row.tries += 1;
      row.nextTry = now + Math.min(60_000, 2_000 * 2 ** Math.min(row.tries, 6));
      try {
        const rows = (await venue.closes(row.symbol, row.side, row.openedAt - 1_000)).filter((close) => close.closedAt <= row.closedAt + 5_000);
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

function plans(trade: ManualTrade, pos: ManualPosition, tick: number, own: { stop: boolean; target: boolean }): { stop: LevelPlan; target: LevelPlan } {
  const round = (price: number) => Number((Math.round(price / tick) * tick).toFixed(stepDecimals(tick)));
  const base = { side: trade.side, avgPrice: pos.avgPrice, mark: pos.markPrice, priceStep: tick, round };
  return {
    stop: planLevel({ ...base, kind: "stop", pct: trade.slPct, current: pos.stopLoss, placed: trade.stop, before: trade.stopBefore, ownOrder: own.stop }),
    target: planLevel({ ...base, kind: "target", pct: trade.tpPct, current: pos.takeProfit, placed: trade.target, before: trade.targetBefore, ownOrder: own.target }),
  };
}

function planned(trade: ManualTrade, pos: ManualPosition, slack: number): { ours: boolean }[] {
  const ours = (now: number | null, ...asked: (number | null)[]) => ({ ours: now !== null && asked.some((price) => price !== null && Math.abs(price - now) <= slack) });
  return [ours(pos.stopLoss, trade.stop, trade.stopBefore), ours(pos.takeProfit, trade.target, trade.targetBefore)];
}

/** True while a runner is going in this process. */
export let manualRunnerActive = false;

interface Slot {
  busy: boolean;
  /** A read of the whole account is owed. */
  full: boolean;
  lastFull: number;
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

/** Start the runner. Rounds on one account never overlap, and a slow account holds up no other. */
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
    if (slot.queue.size || slot.full) run(ctx);
  };

  /** One round, then another at once when the feed said something meanwhile. */
  const run = (ctx: string) => {
    const slot = slots.get(ctx);
    const bot = manualBotOf(options.settings(), ctx);
    if (stopped || !slot || slot.busy || !bot || !manualRunning(bot)) return;
    slot.busy = true;
    // What was just pushed goes first: that is the trade without a stop.
    const pushed = [...slot.queue];
    slot.queue.clear();
    if (!pushed.length) { slot.full = false; slot.lastFull = Date.now(); }
    void (async () => {
      const venue = options.venueFor(ctx);
      if (!venue) throw new Error("the account could not be opened");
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
      await tickManual(ctx, structuredClone(bot), venue, options, seen, slot.heard, pushed);
    })().then(() => { failing.delete(ctx); }, (error) => {
      // Said once per reason, not on every round.
      const line = (error as Error).message;
      if (failing.get(ctx) !== line) { failing.set(ctx, line); options.log?.(`could not check the account: ${line}`); }
    }).finally(() => {
      slot.busy = false;
      if (slot.queue.size || slot.full) run(ctx);
    });
  };

  const round = () => {
    if (stopped) return;
    const settings = options.settings();
    for (const ctx of slots.keys()) if (!manualRunning(manualBotOf(settings, ctx))) release(ctx);
    for (const ctx of Object.keys(settings.contexts ?? {})) {
      if (!manualRunning(manualBotOf(settings, ctx))) continue;
      let slot = slots.get(ctx);
      if (!slot) slots.set(ctx, slot = { busy: false, full: false, lastFull: 0, queue: new Set(), heard: new Map(), feed: null, source: undefined });
      if (manualFeedLive(ctx) && Date.now() - slot.lastFull < FULL_EVERY_MS) continue;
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
