/**
 * Runs an averaging bot's deals on the exchange.
 *
 * Each call to `tickAveraging` reads what the exchange holds (the position and
 * this bot's open orders) and moves the deal one safe step towards what the
 * settings ask for: open the first order, put the stop and target on the
 * position, keep the next averaging orders resting, follow a trailing target,
 * and notice when the exchange closed the trade.
 *
 * Restart-safe by design:
 *   - Every order carries an id made from the bot, the deal number and the
 *     order's place in the deal, so after a restart the desk finds its own
 *     orders instead of sending them again.
 *   - The deal record is written to disk before an order is sent, so a crash
 *     between the two leaves a record that says "entering", and the next tick
 *     looks the order up by its id rather than guessing.
 *   - The exchange is the source of truth for the position. If the position is
 *     gone, the deal is closed, whoever closed it.
 *
 * The deal moves only along the DEAL machine in `domain/lifecycle.ts`.
 */

import type { CruiserSignal } from "../domain/cruiser.ts";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readRecordBook, writeFileAtomic } from "../state/files.ts";
import { averagingAtrProblem, averagingNeedsAtr, averagingSplitProblems, averagingSplits, averagingStepProblem, averagingTargetPct, fundingAdjustedTarget, ladder, marginShares, type AveragingSettings } from "../domain/averaging-bot.ts";
import { DEAL, step, type DealEvent, type DealState } from "../domain/lifecycle.ts";
import { planSplit, SPLIT, type SplitEvent, type SplitLevel, type SplitState } from "../domain/manual-bot.ts";
import { stepDecimals } from "./leg-venue.ts";

/* ------------------------------------------------------------- the venue */

export interface DealRules {
  readonly qtyStep: number;
  readonly priceStep: number;
  readonly minQty: number;
  /** Smallest order value the exchange takes, in USDT. */
  readonly minNotional?: number | null;
}

export interface DealPosition {
  readonly side: "long" | "short";
  readonly size: number;
  readonly avgPrice: number;
  readonly stopLoss: number | null;
  readonly takeProfit: number | null;
  readonly openedAt?: number | null;
  readonly sequence?: string;
}

export interface DealOrder {
  readonly orderId: string;
  readonly clientId: string;
  readonly side: "buy" | "sell";
  readonly price: number | null;
  readonly qty: number;
  readonly reduceOnly: boolean;
}

export interface DealLookup {
  readonly orderId: string;
  readonly status: "filled" | "partial" | "resting" | "gone";
  readonly filledQty: number;
  readonly avgPrice: number;
  readonly orderQty?: number;
  readonly orderPrice?: number;
}

/**
 * What the deal manager needs from an exchange. One-way positions on USDT
 * perpetuals; the Bybit adapter fits it through `bybitDealVenue`.
 */
export interface DealVenue {
  /** The venue can place and reconcile position-side reduce-only limit orders. */
  readonly splitTakeProfit?: true;
  readonly hedgeExitHandoff?: true;
  confirmsPositionEntry?(symbol: string, leg: "long" | "short", clientId: string, orderId: string, position: DealPosition): Promise<boolean>;
  lookupSplit?(symbol: string, leg: "long" | "short", clientId: string): Promise<DealLookup | null>;
  atrPct?(symbol: string, length: number, now: number): Promise<number | null>;
  settledFunding?(symbol: string, side: "long" | "short", openedAt: number, now: number): Promise<number | null>;
  rules(symbol: string): Promise<DealRules | null>;
  /** Mark price. */
  price(symbol: string): Promise<number>;
  /** USDT the account holds (equity) and could post as new margin (available). */
  balance(): Promise<{ equity: number; available: number }>;
  setLeverage(symbol: string, leverage: number): Promise<void>;
  /** The position on this deal's side (in two-sided mode, that leg alone). */
  position(symbol: string, leg: "long" | "short"): Promise<DealPosition | null>;
  openOrders(symbol: string): Promise<DealOrder[]>;
  /** `leg` is the deal's direction, so two-sided accounts book it on the right side. */
  /**
   * `stopLoss`, on an opening order, asks the exchange to put that stop on the
   * position in the same step as the fill. An exchange that cannot do that
   * ignores it; the stop is then placed on the next round as before.
   */
  place(order: { symbol: string; leg: "long" | "short"; side: "buy" | "sell"; type: "market" | "limit"; qty: number; price?: number; clientId: string; reduceOnly?: boolean; stopLoss?: number; immediateOrCancel?: boolean }, beforeSend?: () => void): Promise<{ orderId: string }>;
  /** Bybit regular cross margin and account-wide equity, specifically for Cruiser. */
  cruiserCross?(): Promise<boolean>;
  cruiserBalance?(): Promise<{ equity: number; available: number }>;
  lookup(symbol: string, clientId: string, sentAfter?: number): Promise<DealLookup | null>;
  cancel(symbol: string, orderId: string): Promise<void>;
  /** Set the stop and target on the position. null removes one; undefined leaves it. */
  protect(input: { symbol: string; leg: "long" | "short"; stopLoss?: number | null; takeProfit?: number | null }): Promise<void>;
  /** Every open position on the account, for the check against the deal book. */
  positions?(): Promise<{ symbol: string; side: "long" | "short"; size: number }[]>;
  /** The account's margin mode, or null when it cannot be read. */
  marginMode?(): Promise<"isolated" | "cross" | null>;
  /**
   * What the exchange booked for closes of this pair and side since a time,
   * after fees; null when it has booked none yet or cannot be read.
   */
  closedResult?(symbol: string, side: "long" | "short", since: number): Promise<number | null>;
}

/** One finished trade of a bot, kept on its deal record so every screen can show it. */
export interface DealTrade {
  seq: number;
  symbol: string;
  side: "long" | "short";
  openedAt: number;
  closedAt: number;
  /** Orders filled, the first one included. */
  orders: number;
  entry: number;
  /** As the exchange booked it, after fees; null until it has been read. */
  pnl: number | null;
}

interface SplitOrder {
  id: string;
  orderId?: string;
  price: number;
  qty: number;
  filled: number;
  sentAt: number;
  unseenSince?: number;
  resizeSince?: number;
}

interface DealSplitLevel extends SplitLevel {
  state: SplitState;
  attempt: number;
  done: number;
  order?: SplitOrder;
  retryAt?: number;
}

/* ------------------------------------------------------------ the record */

export interface DealRecord {
  botId: string;
  /** Deal number for this bot; part of every order id. */
  seq: number;
  state: DealState;
  symbol: string;
  side: "long" | "short";
  account?: string;
  /** Balance when the deal opened; order sizes come from it. */
  cycleBalance: number;
  firstPrice: number;
  /** Orders filled in this deal, the first one included. */
  filled: number;
  /** Averaging orders sent and not yet settled, by order id. */
  pending: Record<string, { index: number; price: number | null; qty: number; at?: number }>;
  trailPeak: number | null;
  entryArmed: boolean;
  entryExtreme: number | null;
  protectFailures: number;
  lastTarget?: number | null;
  targetHedgeId?: string;
  externalTarget?: boolean;
  /** The exchange has shown this deal's position at least once. */
  positionSeen?: boolean;
  /** Exchange opening timestamp linked to this deal's own fill by sequence. */
  positionOpenedAt?: number;
  /** Close was asked for while the entry was still in flight. */
  closeWanted?: boolean;
  hedgeClosing?: boolean;
  /** The account's margin mode read when the deal last opened; the bot trades with it. */
  marginMode?: "isolated" | "cross";
  /** The last Cruiser setup this child actually sent, frozen in the local deal book. */
  cruiserEntry?: { at: number; stop: number };
  /** Leverage set on the exchange when the deal opened; its orders are sized with it. */
  leverage?: number;
  /** Averaging orders cancelled unfilled, per level: a retry gets a fresh id. */
  levelRetries?: Record<number, number>;
  /** Earlier exits chosen when the deal opened, including their exact order identities. */
  splitExits?: { finalPct: number; levels: DealSplitLevel[]; note?: string | null; evenOffsetPct?: number; evenStop?: number };
  /** Advanced averaging settings are kept for the life of the current trade. */
  averagingPlan?: { steps: number[]; shares: number[]; intervalMs: number | null; trailingEntryPct: number; activeOrders: number };
  atrTargetPct?: number;
  funding?: { checkedAt: number | null; received: number | null };
  lastAdditionAt?: number;
  /** Market close orders sent in this deal; each gets its own id. */
  closeAttempts?: number;
  nextAllowed: number;
  doneTrades: number;
  /** When this deal's entry was sent. */
  openedAt?: number;
  /** Finished trades, newest last; the last 200 are kept. */
  trades?: DealTrade[];
  startedAt: number;
  updatedAt: number;
  /** Last thing worth telling the person, in words. */
  note: string | null;
  history: { state: DealState; at: number }[];
}

export interface DealStore {
  get(botId: string): DealRecord | null;
  put(record: DealRecord): void;
  all(): DealRecord[];
}

/** Deals kept in `deals.json` beside the data file, written atomically. */
export function fileDealStore(dataFile: string): DealStore {
  const path = join(dirname(dataFile), "deals.json");
  // An unreadable deal book is kept aside: it names trades that may still be open.
  const deals = readRecordBook<DealRecord>(path);
  const save = () => writeFileAtomic(path, JSON.stringify(deals));
  return {
    get: (botId) => deals[botId] ?? null,
    put: (record) => { deals[record.botId] = record; save(); },
    all: () => Object.values(deals),
  };
}

const stores = new Map<string, DealStore>();
/** The one deal store for a data file in this process, shared by the runner and the routes. */
export function dealStoreFor(dataFile: string): DealStore {
  let store = stores.get(dataFile);
  if (!store) { store = fileDealStore(dataFile); stores.set(dataFile, store); }
  return store;
}

/** A deal the bot still has on the exchange. */
export function dealIsOpen(record: DealRecord | null): boolean {
  return !!record && !["flat", "cooldown", "closed"].includes(record.state);
}

export function memoryDealStore(): DealStore {
  const deals: Record<string, DealRecord> = {};
  return {
    get: (botId) => (deals[botId] ? structuredClone(deals[botId]) : null),
    put: (record) => { deals[record.botId] = structuredClone(record); },
    all: () => Object.values(deals).map((d) => structuredClone(d)),
  };
}

/* ------------------------------------------------------------- helpers */

/** Order ids: letters, digits and dashes, under Bybit's 36 characters. */
export function orderId(botId: string, seq: number, tag: string): string {
  const bot = createHash("sha256").update(botId).digest("hex").slice(0, 8);
  return `tr-${bot}-${seq}-${tag}`;
}

function onStep(value: number, stepSize: number, mode: "down" | "up" | "nearest" = "down"): number {
  if (!(stepSize > 0)) return value;
  const units = mode === "down" ? Math.floor(value / stepSize + 1e-9)
    : mode === "up" ? Math.ceil(value / stepSize - 1e-9)
    : Math.round(value / stepSize);
  const decimals = stepDecimals(stepSize);
  return Number((units * stepSize).toFixed(Math.min(12, decimals)));
}

function near(a: number | null, b: number | null, stepSize: number): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= stepSize * 0.5 + 1e-12;
}

export const splitTakeProfitUnavailable = "Split take profit is available on Bybit USDT perpetuals. Choose one take profit level for this account or market.";
export const averagingAtrUnavailable = "ATR averaging and take profit need completed hourly candles from Bybit USDT perpetuals.";
export const fundingOffsetUnavailable = "Funding-adjusted targets need the Bybit USDT perpetual transaction log. Choose Off on this account or market.";
const liveSplits = (rec: DealRecord) => rec.splitExits?.levels.filter((level) => level.state === "sending" || level.state === "resting") ?? [];
const splitCloseSide = (rec: DealRecord) => rec.side === "long" ? "sell" : "buy";
const splitMove = (level: DealSplitLevel, event: SplitEvent) => { level.state = step(SPLIT, level.state, event); };
const splitRetryMs = 30_000;
const splitResizeMs = 6_000;

function finishSplit(level: DealSplitLevel, filled: number, spent: boolean): void {
  level.done += filled;
  delete level.order;
  level.attempt += 1;
  splitMove(level, spent ? "fill" : "gone");
}

/** Look up the known IDs even if a stale order list did not include them. */
async function readSplitOrders(rec: DealRecord, venue: DealVenue, open: readonly DealOrder[], rules: DealRules, now: number) {
  const missing = new Set<string>();
  const cancellable: SplitOrder[] = [];
  let changedFill = false;
  let note: string | null = null;
  for (const level of liveSplits(rec)) {
    const order = level.order;
    if (!order) { note = "An earlier take profit has an unreadable saved order."; continue; }
    const row = open.find((candidate) => candidate.clientId === order.id);
    if (row && (!row.reduceOnly || row.side !== splitCloseSide(rec) || row.qty !== order.qty || row.price !== order.price ||
        (order.orderId && row.orderId !== order.orderId))) {
      note = "An earlier take profit's exchange order did not match the saved reduce-only order.";
      continue;
    }
    if (row) order.orderId = row.orderId;
    const found = await venue.lookupSplit?.(rec.symbol, rec.side, order.id).catch(() => undefined);
    if (found === null && !row && !order.orderId) {
      missing.add(order.id);
      order.unseenSince ??= now;
      continue;
    }
    delete order.unseenSince;
    if (!found || !found.orderId || (order.orderId && order.orderId !== found.orderId) ||
        (found.orderQty !== undefined && found.orderQty !== order.qty) ||
        (found.orderPrice !== undefined && found.orderPrice !== order.price) ||
        !Number.isFinite(found.filledQty) || found.filledQty < order.filled || found.filledQty > order.qty + rules.qtyStep / 2 ||
        (found.status === "filled" && !(found.filledQty > 0))) {
      note = "An earlier take profit could not be reconciled with the exchange yet.";
      continue;
    }
    if (found.filledQty !== order.filled) changedFill = true;
    order.orderId = found.orderId;
    order.filled = found.filledQty;
    if (found.status === "filled" || found.status === "gone") {
      // Some exchanges pull the unfilled part. Keep the executed amount and
      // retire only this ID before the remainder can be reconsidered.
      finishSplit(level, found.filledQty, found.status === "filled");
    } else {
      if (level.state === "sending") splitMove(level, "seen");
      cancellable.push(order);
    }
  }
  return { missing, cancellable, changedFill, note };
}

/** The final/market exit must not leave an earlier limit ready for a later deal. */
async function clearSplitOrders(
  rec: DealRecord, venue: DealVenue, open: readonly DealOrder[], rules: DealRules, actions: string[], now: number, flat = false,
): Promise<string | null> {
  const read = await readSplitOrders(rec, venue, open, rules, now);
  for (const order of read.cancellable) {
    if (!order.orderId) continue;
    try {
      await venue.cancel(rec.symbol, order.orderId);
      actions.push(`cancel take profit ${order.id}`);
    } catch { /* A fill or a cancellation must be confirmed on the next read. */ }
  }
  // A crash can leave a reservation written before the request was sent. With
  // the leg flat, retire never-acknowledged IDs after repeated empty reads of
  // Bybit's current and historical orders. A known ID still needs an outcome.
  if (flat) for (const level of liveSplits(rec)) {
    const order = level.order;
    if (order && read.missing.has(order.id) && order.unseenSince !== undefined &&
        now - order.sentAt >= splitRetryMs && now - order.unseenSince >= splitResizeMs) finishSplit(level, 0, false);
  }
  return read.note ?? (liveSplits(rec).length ? "Waiting for earlier take profit orders to settle before finishing the trade." : null);
}

export interface TickReport {
  readonly state: DealState;
  readonly actions: string[];
  readonly note: string | null;
}

export interface AveragingBotRun {
  readonly id: string;
  readonly settings: AveragingSettings;
  /** The bot may open new deals (running). When false, an open deal is still looked after. */
  readonly opensTrades: boolean;
  /** The account it trades on; two bots never hold a deal on one pair of one account. */
  readonly account?: string;
  /**
   * Asked again just before an entry is sent: the bot may have been paused or
   * deleted while this round was waiting on the exchange.
   */
  readonly stillOpens?: () => boolean;
  readonly cruiser?: CruiserSignal;
  readonly cruiserParent?: string;
  /** True when another kind of bot (a grid, a hedge bot) owns this pair on this account. */
  readonly pairTaken?: (symbol: string) => boolean;
  readonly hedgeOwnsTarget?: (record: DealRecord, position: DealPosition) => string | null;
  readonly hedgeRequestsClose?: (record: DealRecord, position: DealPosition) => boolean;
}

/**
 * Fill in what the exchange booked for trades that closed without a result
 * yet. The exchange can take a moment to book a close, so a trade is asked
 * about again on later rounds, for up to an hour.
 */
async function settleResults(rec: DealRecord, venue: DealVenue, now: number): Promise<void> {
  if (!venue.closedResult || !rec.trades?.length) return;
  for (const trade of rec.trades) {
    if (trade.pnl !== null || now - trade.closedAt > 60 * 60_000) continue;
    try {
      // Only the newest unsettled trade can be read cleanly: the read is "since it opened".
      const later = rec.trades.some((other) => other.seq > trade.seq);
      if (later) continue;
      trade.pnl = await venue.closedResult(trade.symbol, trade.side, trade.openedAt);
    } catch {
      // Asked again next round.
    }
  }
}

/* ------------------------------------------------------------- the tick */

export async function tickAveraging(bot: AveragingBotRun, venue: DealVenue, store: DealStore, now: number): Promise<TickReport> {
  const s = bot.settings;
  const symbol = s.symbol;
  const actions: string[] = [];
  const rec: DealRecord = store.get(bot.id) ?? {
    botId: bot.id, seq: 0, state: DEAL.initial, symbol, side: s.side === "short" ? "short" : "long", cycleBalance: 0, firstPrice: 0, filled: 0,
    pending: {}, trailPeak: null, entryArmed: false, entryExtreme: null, protectFailures: 0, nextAllowed: 0,
    doneTrades: 0, startedAt: now, updatedAt: now, note: null, history: [{ state: DEAL.initial, at: now }],
  };
  const move = (event: DealEvent) => {
    rec.state = step(DEAL, rec.state, event);
    rec.history = [...rec.history.slice(-40), { state: rec.state, at: now }];
    rec.updatedAt = now;
  };
  const save = () => { rec.updatedAt = now; store.put(rec); };
  const done = (note: string | null = rec.note): TickReport => { rec.note = note; save(); return { state: rec.state, actions, note }; };
  // A deal keeps the pair and direction it opened with; changed settings take
  // effect from the next deal.
  if (rec.state === "flat" || rec.state === "cooldown") { rec.symbol = symbol; if (s.side !== "both") rec.side = s.side; rec.account = bot.account; }
  const sym = rec.symbol;
  const levelId = (i: number) => {
    const retry = rec.levelRetries?.[i] ?? 0;
    return orderId(bot.id, rec.seq, retry ? `a${i}r${retry}` : `a${i}`);
  };
  const retired = (index: number) => { rec.levelRetries = { ...rec.levelRetries, [index]: (rec.levelRetries?.[index] ?? 0) + 1 }; };
  const long = rec.side === "long";
  const buy = long ? "buy" : "sell";
  const sell = long ? "sell" : "buy";

  const rules = await venue.rules(sym);
  if (!rules) return done(`${sym} is not a pair this exchange trades.`);
  const splitRules = { ...rules, minNotional: rules.minNotional ?? null };
  const toward = (price: number, pct: number) => price * (long ? 1 - pct / 100 : 1 + pct / 100);
  const away = (price: number, pct: number) => price * (long ? 1 + pct / 100 : 1 - pct / 100);
  const shares = marginShares(s);
  // An open deal keeps the leverage it started with; a new one uses the bot's current setting.
  const qtyFor = (share: number, price: number, leverage = rec.leverage ?? s.leverage) => onStep((rec.cycleBalance * share / 100) * leverage / price, rules.qtyStep);
  const bigEnough = (qty: number, price: number) => qty >= rules.minQty && (!rules.minNotional || qty * price >= rules.minNotional);

  async function maintainSplits(pos: DealPosition, mine: readonly DealOrder[], finalPct: number): Promise<string | null> {
    const levels = rec.splitExits?.levels;
    if (!levels?.length) return null;
    const read = await readSplitOrders(rec, venue, mine, splitRules, now);
    // A fill's order and the new position size may arrive on different reads.
    save();
    if (read.note || read.changedFill) return read.note;
    const taken = levels.reduce((sum, level) => sum + level.done + (level.order?.filled ?? 0), 0);
    const round = (price: number) => onStep(price, splitRules.priceStep, "nearest");
    const final = round(away(pos.avgPrice, finalPct));
    let room = pos.size - liveSplits(rec).reduce((sum, level) => sum + Math.max(0, (level.order?.qty ?? 0) - (level.order?.filled ?? 0)), 0);
    let waiting = false;
    // Stop a new dispatch if the deal closed or the position changed during a read.
    const current = async () => {
      const latest = await venue.position(sym, rec.side);
      const tracked = store.get(bot.id);
      return latest?.side === rec.side && latest.size === pos.size && latest.avgPrice === pos.avgPrice && latest.openedAt === pos.openedAt && tracked?.seq === rec.seq &&
        (tracked.state === "open" || tracked.state === "trailing");
    };
    for (const [index, level] of levels.entries()) {
      if (level.state === "filled") continue;
      const order = level.order;
      const want = planSplit({ ...level, done: level.done }, rec.side, pos.avgPrice, pos.size, taken, splitRules, round);
      // If two configured levels round to the same tick, use the earlier one.
      const previous = levels[index - 1];
      const price = want?.price;
      const fits = want && price !== undefined && (long ? price < final : price > final) &&
        (!previous || price !== round(away(pos.avgPrice, previous.pct)));
      if (level.state === "resting" && order && !order.filled) {
        if (fits && want.price === order.price && near(want.qty, order.qty, splitRules.qtyStep)) { delete order.resizeSince; continue; }
        order.resizeSince ??= now;
        if (now - order.resizeSince >= splitResizeMs && order.orderId && await current()) {
          try { await venue.cancel(sym, order.orderId); actions.push(`resize take profit ${index + 1}`); } catch { /* Reconciled by ID next round. */ }
        }
        continue;
      }
      // A lost answer can be retried with exactly the same ID and payload, but
      // only while the current leg would still accept that same order.
      const retry = level.state === "sending" && order && read.missing.has(order.id) && now - order.sentAt >= splitRetryMs;
      if (!retry && level.state !== "waiting") continue;
      if (!fits || want.qty > room + (retry ? order.qty : 0) + 1e-10 ||
          (retry && (want.qty !== order.qty || want.price !== order.price))) { waiting = true; continue; }
      if (now < (level.retryAt ?? 0) || !(await current())) continue;
      const sent: SplitOrder = order ?? { id: orderId(bot.id, rec.seq, `p${index + 1}r${level.attempt}`), price: want.price, qty: want.qty, filled: 0, sentAt: now };
      sent.sentAt = now;
      delete sent.unseenSince;
      if (!retry) { level.order = sent; splitMove(level, "send"); room -= sent.qty; }
      save();
      try {
        const result = await venue.place({ symbol: sym, leg: rec.side, side: sell, type: "limit", qty: sent.qty, price: sent.price, clientId: sent.id, reduceOnly: true });
        sent.orderId = result.orderId;
        actions.push(`take profit ${index + 1} for ${sent.qty} at ${sent.price}`);
      } catch (error) {
        const refused = error as { outcome?: string; retCode?: number; message?: string };
        if (!retry && !/110072|duplicate/i.test(String(refused.message)) && (refused.outcome === "rejected" || typeof refused.retCode === "number")) {
          finishSplit(level, 0, false);
          level.retryAt = now + splitRetryMs;
          return `An earlier take profit was refused. ${refused.message ?? "The exchange supplied no reason."} Trellis will retry.`;
        }
        return "Waiting to confirm an earlier take profit with the exchange.";
      } finally { save(); }
    }
    return waiting ? "An earlier take profit does not fit this position or price step. The final take profit still applies to what is left." : null;
  }

  await settleResults(rec, venue, now);

  if (rec.state === "cooldown") {
    if (now < rec.nextAllowed) return done();
    move("rest");
  }

  if (rec.state === "flat") {
    if (!bot.opensTrades || (bot.cruiserParent && (!bot.cruiser || !bot.stillOpens?.()))) return done(null);
    if (s.side === "both") return done("This bot trades both ways and waits for its strategy or alert to give a direction.");
    const splitIssue = averagingSplitProblems(s)[0];
    if (splitIssue) return done(splitIssue.message);
    const stepIssue = averagingStepProblem(s);
    if (stepIssue) return done(stepIssue.message);
    const atrIssue = averagingAtrProblem(s);
    if (atrIssue) return done(atrIssue.message);
    const needsAtr = averagingNeedsAtr(s);
    if (needsAtr && (!venue.atrPct || s.category !== "linear")) return done(averagingAtrUnavailable);
    if (s.fundingOffset === "actual" && (!venue.settledFunding || s.category !== "linear")) return done(fundingOffsetUnavailable);
    const splits = averagingSplits(s);
    if (splits.length && (venue.splitTakeProfit !== true || !venue.lookupSplit || s.category !== "linear")) return done(splitTakeProfitUnavailable);
    if (s.stopPct > 0 && s.stopType === "limit") return done("This bot was saved with a stop-limit stop, which Trellis no longer offers. Open the bot and save it to use a market stop.");
    if (s.maxTrades > 0 && rec.doneTrades >= s.maxTrades) return done(`Finished its ${s.maxTrades} trades.`);
    const holder = store.all().find((other) => other.botId !== bot.id && dealIsOpen(other)
      && other.symbol === sym && (other.account ?? "") === (bot.account ?? ""));
    if (holder || bot.pairTaken?.(sym)) return done(`Another bot is trading ${sym} on this account, so this one waits for it to finish.`);
    const pos = await venue.position(sym, rec.side);
    if (pos && pos.size > 0) return done(`A ${pos.side} position on ${sym} is already open and was not opened by this bot, so it waits.`);
    const atr = needsAtr ? await venue.atrPct!(sym, s.atrLength ?? 14, now).catch(() => null) : null;
    if (needsAtr && !(atr !== null && atr > 0 && Number.isFinite(atr))) return done("Waiting for a complete set of closed hourly candles to measure ATR.");
    const targetAtEntry = averagingTargetPct(s, atr);
    if (targetAtEntry === null) return done("The ATR take profit must land above the earlier take profit levels and below a 100% move.");
    const signal = bot.cruiser;
    const price = await venue.price(sym);
    const limit = signal ? onStep(signal.limit, rules.priceStep, "up") : null;
    const cruiserStop = signal ? onStep(signal.stop, rules.priceStep, "nearest") : null;
    if (signal) {
      if (!Number.isFinite(price) || price <= 0 || (rec.cruiserEntry && rec.cruiserEntry.at >= signal.at)) {
        return done("Cruiser is waiting for a fresh setup and price.");
      }
      if (limit === null || cruiserStop === null || limit <= 0 || cruiserStop <= Math.max(price, limit)) return done("Price has already reached the Cruiser stop.");
      if (price < limit) return done("Waiting for price to reach the Cruiser entry.");
      if (!venue.cruiserCross || !venue.cruiserBalance || !await venue.cruiserCross()) {
        return done("Cruiser requires regular cross margin on your Bybit account.");
      }
      // Bybit sets both leverages on a symbol. Leave a trader's existing
      // long leg and unrelated orders alone, even on a hedge-mode account.
      if ((await venue.position(sym, "long"))?.size || (await venue.openOrders(sym)).length) {
        return done(`A position or order already uses ${sym}, so Cruiser waits.`);
      }
    }
    const balance = signal ? await venue.cruiserBalance!() : await venue.balance();
    if (signal && (!(Number.isFinite(balance.equity) && balance.equity > 0) || !Number.isFinite(balance.available))) {
      return done("Waiting for Bybit to report account equity and available margin.");
    }
    rec.cycleBalance = balance.equity;
    const qty = qtyFor(shares[0], price, s.leverage);
    if (!bigEnough(qty, price)) return done(`The first order would be ${qty} ${sym}, below what the exchange accepts. Raise the first order or the balance.`);
    if (signal && !bigEnough(onStep(qty / 4, rules.qtyStep), price * (1 - targetAtEntry / 100))) {
      return done("The order would be too small for Cruiser's four take-profit targets.");
    }
    if ((rec.cycleBalance * shares[0]) / 100 > balance.available) return done("Not enough free balance for the first order.");
    if (signal) rec.marginMode = "cross";
    else if (venue.marginMode) {
      const mode = await venue.marginMode();
      if (mode === null) return done("The account's margin mode could not be read, so the bot waits.");
      // Bybit sets margin for the whole account, not per bot, so the bot trades
      // with the account's mode and says so rather than waiting forever.
      rec.marginMode = mode;
    }
    try {
      await venue.setLeverage(sym, s.leverage);
    } catch (error) {
      // Bybit answers "not modified" when the leverage is already set.
      if (!/not modified|110043/i.test(String((error as Error).message))) return done(`Leverage could not be set: ${(error as Error).message}`);
    }
    if (bot.stillOpens && !bot.stillOpens()) return done(null);
    rec.seq += 1;
    rec.openedAt = now;
    rec.filled = 0;
    rec.pending = {};
    rec.trailPeak = null;
    rec.entryArmed = false;
    rec.entryExtreme = null;
    rec.protectFailures = 0;
    rec.lastTarget = null;
    delete rec.targetHedgeId;
    delete rec.externalTarget;
    rec.closeAttempts = 0;
    rec.levelRetries = {};
    rec.splitExits = splits.length ? {
      finalPct: targetAtEntry, levels: splits.map((level) => ({ ...level, attempt: 0, done: 0, state: SPLIT.initial })),
      ...(s.splitBreakEven === "first" ? { evenOffsetPct: s.splitBreakEvenOffsetPct ?? .12 } : {}),
    } : undefined;
    rec.averagingPlan = s.averagingMode === "custom" || s.averagingMode === "timed" || s.averagingMode === "atr"
      ? { steps: ladder(s, atr), shares, intervalMs: s.averagingMode === "timed" ? s.stepEverySec! * 1000 : null,
          trailingEntryPct: s.trailingEntryPct, activeOrders: s.activeOrders }
      : undefined;
    rec.atrTargetPct = s.targetMode === "atr" ? targetAtEntry : undefined;
    rec.funding = s.fundingOffset === "actual" ? { checkedAt: null, received: null } : undefined;
    rec.lastAdditionAt = now;
    rec.leverage = s.leverage;
    rec.closeWanted = false;
    delete rec.hedgeClosing;
    rec.positionSeen = false;
    delete rec.positionOpenedAt;
    rec.firstPrice = 0;
    rec.startedAt = now;
    if (signal && cruiserStop !== null) rec.cruiserEntry = { at: signal.at, stop: cruiserStop };
    move("enter");
    save(); // written before sending: a crash leaves "entering", never a lost order
    // The first order carries the stop, measured from the price read just now,
    // so the trade is never on the exchange without one, even if Trellis stops
    // between the fill and the next round. Once the fill is known the stop is
    // moved to the exact distance from the real entry price.
    const firstStop = cruiserStop ?? (s.stopPct > 0 && s.stopPct < 100 ? onStep(toward(price, s.stopPct), rules.priceStep, "nearest") : 0);
    const firstId = orderId(bot.id, rec.seq, "e");
    try {
      if (signal && limit !== null) {
        await venue.place({ symbol: sym, leg: rec.side, side: buy, type: "limit", price: limit, immediateOrCancel: true,
          qty, clientId: firstId, stopLoss: firstStop }, () => {
          if (!bot.stillOpens?.()) throw new Error("The Cruiser bot was paused or the setup expired.");
        });
      } else {
        await venue.place({ symbol: sym, leg: rec.side, side: buy, type: "market", qty, clientId: firstId, ...(firstStop > 0 ? { stopLoss: firstStop } : {}) });
      }
      actions.push(`entry ${buy} ${qty}`);
    } catch (error) {
      if (!isAmbiguous(error)) {
        move("rejected");
        return done(`The first order was refused: ${(error as Error).message}`);
      }
      // The answer was lost: the next tick looks it up by its id.
    }
  }

  if (rec.state === "entering") {
    const pos = await venue.position(sym, rec.side);
    // The pair was empty before the entry was sent, so a position is the
    // entry's: a failed order lookup never keeps it waiting for its stop.
    const entry = await venue.lookup(sym, orderId(bot.id, rec.seq, "e"), rec.openedAt || undefined)
      .catch((error) => { if (pos && pos.size > 0) return null; throw error; });
    // Any fill counts, even when the rest of the order was then cancelled.
    if (entry && entry.filledQty > 0) {
      rec.firstPrice = entry.avgPrice || pos?.avgPrice || 0;
      if (pos?.openedAt && await venue.confirmsPositionEntry?.(sym, rec.side, orderId(bot.id, rec.seq, "e"), entry.orderId, pos).catch(() => false)) {
        rec.positionOpenedAt = pos.openedAt;
      }
    } else if (pos && pos.size > 0) {
      if (rec.cruiserEntry) {
        if (now - rec.startedAt < 30_000) return done("Waiting for Bybit to confirm the Cruiser fill.");
        move("rejected");
        return done("Bybit did not identify this position as Cruiser's. Review it on the exchange.");
      }
      rec.firstPrice = pos.avgPrice;
    } else if (!entry || entry.status === "gone") {
      if (now - rec.startedAt < 30_000) return done(); // give a lost answer time to show up
      move("rejected");
      return done("The first order did not fill.");
    } else {
      return done();
    }
    if (pos && pos.size > 0) rec.positionSeen = true;
    rec.filled = 1;
    rec.lastAdditionAt = now;
    move("filled");
    actions.push(`entry filled at ${rec.firstPrice}`);
    if (rec.closeWanted || (rec.cruiserEntry && store.get(bot.id)?.closeWanted)) {
      rec.closeWanted = false;
      move("close");
      actions.push("closing, as asked while the entry was in flight");
    }
    save();
  }

  if (rec.state === "unprotected" || rec.state === "open" || rec.state === "trailing" || rec.state === "closing") {
    const observed = await venue.position(sym, rec.side);
    const matchesDeal = (position: DealPosition | null): position is DealPosition => position?.side === rec.side
      && (!rec.hedgeClosing || (rec.positionOpenedAt !== undefined && position.openedAt === rec.positionOpenedAt));
    const pos = matchesDeal(observed) ? observed : null;
    const mine = (await venue.openOrders(sym)).filter((o) => o.clientId.startsWith(orderId(bot.id, rec.seq, "")));
    if (pos && pos.size > 0) rec.positionSeen = true;
    if (!pos || pos.size <= 0) {
      // An exchange can report the fill a moment before the position. Until
      // the position has been seen once, an empty answer is not a close.
      if (rec.positionSeen === false && now - rec.startedAt < 15_000) return done("The first order filled; waiting for the exchange to show the position.");
      // The exchange closed it: stop, target, forced close, or by hand. The
      // deal ends only once none of its orders is left to reopen it.
      const splitIds = new Set(liveSplits(rec).map((level) => level.order?.id));
      for (const order of mine) {
        if (splitIds.has(order.clientId)) continue;
        try { await venue.cancel(sym, order.orderId); actions.push(`cancel ${order.clientId}`); } catch { /* checked below */ }
      }
      if (splitIds.size) {
        const unsettled = await clearSplitOrders(rec, venue, mine, rules, actions, now, true);
        if (unsettled) return done(unsettled);
      }
      if (mine.length) {
        const left = (await venue.openOrders(sym)).filter((o) => o.clientId.startsWith(orderId(bot.id, rec.seq, "")));
        if (left.length) return done(`The trade closed; ${left.length} of its orders could not be cancelled yet, trying again.`);
        // One of them may have filled just before it was cancelled: then the trade goes on.
        const again = await venue.position(sym, rec.side);
        if (matchesDeal(again) && again.size > 0) return done("An averaging order filled as the trade closed, so the bot keeps looking after it.");
      }
      move(rec.state === "closing" ? "done" : "closedOnExchange");
      rec.doneTrades += 1;
      const trade: DealTrade = { seq: rec.seq, symbol: sym, side: rec.side, openedAt: rec.openedAt ?? rec.startedAt, closedAt: now, orders: rec.filled, entry: rec.firstPrice, pnl: null };
      rec.trades = [...(rec.trades ?? []).slice(-199), trade];
      await settleResults(rec, venue, now);
      rec.nextAllowed = now + s.cooldownSec * 1000;
      move("rest");
      return done("The trade closed.");
    }

    if (rec.state !== "closing" && rec.positionOpenedAt && bot.hedgeRequestsClose?.(rec, pos)) {
      rec.hedgeClosing = true;
      move("close");
      save();
      actions.push("closing at the hedge's shared target");
    }
    if (rec.state === "closing") {
      if (liveSplits(rec).length) {
        for (const order of mine) {
          if (!order.reduceOnly) await venue.cancel(sym, order.orderId).catch(() => {});
        }
        const unsettled = await clearSplitOrders(rec, venue, mine, rules, actions, now);
        if (!unsettled) {
          // An earlier exit can fill before its cancellation. Read the
          // remaining size before sending a full close for this leg.
          return tickAveraging(bot, venue, (save(), store), now).then((r) => ({ ...r, actions: [...actions, ...r.actions] }));
        }
        if (mine.some((order) => liveSplits(rec).some((level) => level.order?.id === order.clientId))) return done(unsettled);
        // A reply may be lost with no split visible. The reduce-only market
        // close can still take the position off. The deal stays booked until
        // the split is settled and no next position can open meanwhile.
        if (rec.splitExits) rec.splitExits.note = unsettled;
      }
      if (mine.some((o) => o.reduceOnly)) return done();
      // Settle the last close order before sending another, each with a new id.
      const attempts = rec.closeAttempts ?? 0;
      if (attempts > 0) {
        const last = await venue.lookup(sym, orderId(bot.id, rec.seq, `x${attempts}`), rec.openedAt || undefined);
        if (last && (last.status === "resting" || last.status === "partial")) return done();
      }
      for (const order of mine) await venue.cancel(sym, order.orderId).catch(() => {});
      if (rec.hedgeClosing && (await venue.openOrders(sym)).some((order) => order.clientId.startsWith(orderId(bot.id, rec.seq, "")))) {
        return done("Waiting for this deal's outstanding orders to clear before closing.");
      }
      const closingPosition = rec.hedgeClosing ? await venue.position(sym, rec.side) : pos;
      if (!matchesDeal(closingPosition) || closingPosition.size <= 0) return done("The position changed before the close. Trellis left it alone.");
      rec.closeAttempts = attempts + 1;
      save();
      try {
        await venue.place({ symbol: sym, leg: rec.side, side: sell, type: "market", qty: closingPosition.size, clientId: orderId(bot.id, rec.seq, `x${rec.closeAttempts}`), reduceOnly: true });
        actions.push(`close ${closingPosition.size}`);
      } catch (error) {
        if (!isAmbiguous(error)) return done(`The close was refused: ${(error as Error).message}. Trying again.`);
      }
      return done();
    }

    // Settle averaging orders that left the book.
    const open = new Set(mine.map((o) => o.clientId));
    let averaged = false;
    for (const [id, info] of Object.entries(rec.pending)) {
      if (open.has(id)) continue;
      const found = await venue.lookup(sym, id, rec.openedAt || undefined);
      // A level counts as taken once anything of it filled, even if the rest was
      // cancelled (a market order's unfilled part, or a resting order we pulled).
      if (found && (found.status === "filled" || (found.status === "gone" && found.filledQty > 0))) {
        rec.filled = Math.max(rec.filled, info.index + 1); rec.lastAdditionAt = now; averaged = true; delete rec.pending[id];
      }
      // An order whose answer was lost gets time to show up before it may be sent again.
      else if (!found && info.at !== undefined && now - info.at < 30_000) continue;
      else if (!found || found.status === "gone") { delete rec.pending[id]; if (found) retired(info.index); }
    }
    if (averaged) {
      actions.push(`averaged, ${rec.filled} orders filled`);
      if (rec.state === "open") move("averaged");
    }

    // Stop and target on the position, from the exchange's own average.
    const normalStop = rec.cruiserEntry?.stop ?? (s.stopPct > 0 ? onStep(toward(pos.avgPrice, s.stopPct), rules.priceStep, "nearest") : null);
    const splitExit = rec.splitExits;
    const breakEven = splitExit?.evenOffsetPct !== undefined && splitExit.levels.some((level) => level.state === "filled");
    const evenStop = breakEven ? onStep(away(pos.avgPrice, splitExit.evenOffsetPct!), rules.priceStep, "nearest") : null;
    const wantStop = evenStop !== null
      ? [splitExit?.evenStop, pos.stopLoss, normalStop].reduce<number>((tight, stop) => stop == null ? tight : long ? Math.max(tight, stop) : Math.min(tight, stop), evenStop)
      : normalStop;
    const earlierPct = rec.splitExits?.levels.at(-1)?.pct;
    const funding = rec.funding;
    const proof = rec.positionOpenedAt;
    if (funding) {
      if (!proof || proof !== pos.openedAt) funding.received = null;
      else if (rec.state !== "unprotected" && (wantStop === null || pos.stopLoss !== null) && venue.settledFunding
          && (funding.checkedAt === null || now - funding.checkedAt >= 60_000)) {
        funding.checkedAt = now;
        funding.received = await venue.settledFunding(sym, rec.side, proof, now).catch(() => null);
        const latest = await venue.position(sym, rec.side);
        if (latest?.openedAt !== proof || latest.side !== rec.side || latest.avgPrice !== pos.avgPrice || latest.size !== pos.size) {
          funding.received = null;
          return done("The position changed while reading its funding. Checking the exits again next round.");
        }
      }
    }
    const requestedTarget = fundingAdjustedTarget(rec.atrTargetPct ?? s.tpPct, funding?.received ?? null, pos.size * pos.avgPrice, earlierPct);
    const finalPct = earlierPct !== undefined && !(requestedTarget > earlierPct) ? rec.splitExits!.finalPct : requestedTarget;
    const hedgeId = venue.hedgeExitHandoff && !rec.splitExits && !(s.trailingTpPct > 0) && wantStop !== null && pos.stopLoss !== null
      ? bot.hedgeOwnsTarget?.(rec, pos) ?? null : null;
    const lastTargetIsOurs = rec.lastTarget != null && pos.takeProfit !== null && near(pos.takeProfit, rec.lastTarget, rules.priceStep);
    if (hedgeId !== null && pos.takeProfit !== null && !lastTargetIsOurs && !rec.externalTarget) {
      rec.externalTarget = true;
      save();
    }
    const keepExternalTarget = rec.externalTarget === true;
    const handoff = !keepExternalTarget && hedgeId !== null && (lastTargetIsOurs || (rec.targetHedgeId === hedgeId && pos.takeProfit === null));
    if (!handoff && rec.targetHedgeId) { delete rec.targetHedgeId; save(); }
    const wantTarget = handoff || keepExternalTarget || s.trailingTpPct > 0 ? null : onStep(away(pos.avgPrice, finalPct), rules.priceStep, "nearest");
    // The price may already be past where the stop or target belongs (an
    // averaging fill moved the average, then the price ran). The exchange
    // refuses a trigger on the wrong side, so close at the market instead.
    const markNow = await venue.price(sym);
    const pastTarget = wantTarget !== null && (long ? markNow >= wantTarget : markNow <= wantTarget);
    const pastStop = wantStop !== null && (long ? markNow <= wantStop : markNow >= wantStop);
    if (pastTarget || pastStop) {
      move("close");
      actions.push(`${pastTarget ? "target" : "stop"} already reached at ${markNow}, closing`);
      return tickAveraging(bot, venue, (save(), store), now).then((r) => ({ ...r, actions: [...actions, ...r.actions] }));
    }
    if (!near(pos.stopLoss, wantStop, rules.priceStep) || (!keepExternalTarget && !near(pos.takeProfit, wantTarget, rules.priceStep))) {
      try {
        if (handoff && pos.takeProfit !== null) {
          const fresh = await venue.position(sym, rec.side);
          if (!fresh || fresh.side !== rec.side || fresh.openedAt !== pos.openedAt || bot.hedgeOwnsTarget?.(rec, fresh) !== hedgeId
            || !near(fresh.takeProfit, pos.takeProfit, rules.priceStep)) {
            if (fresh?.openedAt === pos.openedAt && fresh?.takeProfit != null && !near(fresh.takeProfit, pos.takeProfit, rules.priceStep)) rec.externalTarget = true;
            return done("The position or its target changed. Trellis left the target in place.");
          }
          rec.targetHedgeId = hedgeId;
          save();
          await venue.protect({ symbol: sym, leg: rec.side, takeProfit: null });
          rec.lastTarget = null;
          actions.push("handed the target to the hedge");
          return done();
        }
        await venue.protect({ symbol: sym, leg: rec.side, stopLoss: wantStop, ...(keepExternalTarget ? {} : { takeProfit: wantTarget }) });
        if (!keepExternalTarget) rec.lastTarget = wantTarget;
        actions.push(`protect stop ${wantStop ?? "none"}${keepExternalTarget ? "" : ` target ${wantTarget ?? "none"}`}`);
        rec.protectFailures = 0;
      } catch (error) {
        rec.protectFailures += 1;
        // In "unprotected" the stop must be the wanted one; later, any stop still on the position holds.
        const stopMissing = wantStop !== null && (rec.state === "unprotected" ? !near(pos.stopLoss, wantStop, rules.priceStep) : pos.stopLoss === null);
        if (stopMissing && rec.protectFailures >= 3 && rec.state !== "closing") {
          // A trade that should have a stop and cannot get one is closed.
          move(rec.state === "unprotected" ? "protectFailed" : "close");
          return done(`The stop could not be placed (${(error as Error).message}), so the trade is being closed.`);
        }
        return done(`The stop and target could not be placed yet: ${(error as Error).message}`);
      }
    }
    if (splitExit && evenStop !== null && wantStop !== null) splitExit.evenStop = wantStop;
    if (rec.state === "unprotected") move("protected");

    if (rec.splitExits) {
      if (venue.splitTakeProfit !== true || !venue.lookupSplit) return done(splitTakeProfitUnavailable);
      rec.splitExits.note = await maintainSplits(pos, mine, finalPct);
    }

    const mark = await venue.price(sym);

    // Trailing target, followed by the desk.
    if (s.trailingTpPct > 0) {
      const target = away(pos.avgPrice, finalPct);
      if (rec.state === "open" && (long ? mark >= target : mark <= target)) {
        move("targetReached");
        rec.trailPeak = mark;
        actions.push(`target reached at ${mark}, trailing`);
      } else if (rec.state === "trailing") {
        rec.trailPeak = long ? Math.max(rec.trailPeak ?? mark, mark) : Math.min(rec.trailPeak ?? mark, mark);
        if (long ? mark <= toward(rec.trailPeak, s.trailingTpPct) : mark >= toward(rec.trailPeak, s.trailingTpPct)) {
          move("close");
          actions.push(`trailing exit at ${mark}`);
          return tickAveraging(bot, venue, (save(), store), now).then((r) => ({ ...r, actions: [...actions, ...r.actions] }));
        }
      }
    }

    // Averaging orders: the next ones rest on the book; with a trailing entry
    // the desk waits for the bounce and buys at the market.
    const steps = rec.averagingPlan?.steps ?? ladder({ ...s, averagingMode: "scaled" });
    const cycleShares = rec.averagingPlan?.shares ?? shares;
    const timed = rec.averagingPlan?.intervalMs ?? null;
    const trailingEntryPct = rec.averagingPlan?.trailingEntryPct ?? s.trailingEntryPct;
    const last = Math.min(cycleShares.length, steps.length);
    const wanted = new Map<string, { index: number; price: number; qty: number }>();
    const balance = await venue.balance();
    let free = balance.available;
    const addAtMarket = async (i: number, description: string, stopLoss?: number | null) => {
      const qty = qtyFor(cycleShares[i], mark);
      const margin = (rec.cycleBalance * cycleShares[i]) / 100;
      if (!bigEnough(qty, mark) || margin > free) return;
      const id = levelId(i);
      rec.pending[id] = { index: i, price: null, qty, at: now };
      save();
      try {
        await venue.place({ symbol: sym, leg: rec.side, side: buy, type: "market", qty, clientId: id, ...(stopLoss ? { stopLoss } : {}) });
      } catch (error) {
        if (!isAmbiguous(error)) { delete rec.pending[id]; retired(i); save(); }
        throw error;
      }
      actions.push(`averaging ${i + 1} ${description} at ${mark}`);
    };
    if (timed !== null || trailingEntryPct > 0) {
      // A trailing entry buys on the bounce, so no level rests on the book: any
      // left from before the setting changed is cancelled, and the entry waits
      // until they have left (they stay pending until then).
      for (const order of mine) {
        if (order.reduceOnly) continue;
        await venue.cancel(sym, order.orderId).catch(() => {});
        actions.push(`cancel ${order.clientId}`);
      }
      const i = rec.filled;
      if (i < last && (!long || steps[i] < 100) && Object.keys(rec.pending).length === 0) {
        if (timed !== null) {
          if (rec.state === "open" && now - (rec.lastAdditionAt ?? rec.startedAt) >= timed) {
            const latest = await venue.position(sym, rec.side);
            const current = store.get(bot.id);
            if (latest?.side === rec.side && latest.size === pos.size && latest.avgPrice === pos.avgPrice &&
                current?.seq === rec.seq && current.state === "open") await addAtMarket(i, "after its wait", latest.stopLoss);
          }
        } else {
          const level = toward(rec.firstPrice, steps[i]);
          if (!rec.entryArmed && (long ? mark <= level : mark >= level)) { rec.entryArmed = true; rec.entryExtreme = mark; actions.push(`entry ${i + 1} armed at ${mark}`); }
          else if (rec.entryArmed) {
            rec.entryExtreme = long ? Math.min(rec.entryExtreme ?? mark, mark) : Math.max(rec.entryExtreme ?? mark, mark);
            if (long ? mark >= away(rec.entryExtreme, trailingEntryPct) : mark <= away(rec.entryExtreme, trailingEntryPct)) {
              await addAtMarket(i, "on the bounce");
              rec.entryArmed = false;
              rec.entryExtreme = null;
            }
          }
        }
      }
    } else {
      for (let i = rec.filled; i < Math.min(last, rec.filled + Math.max(1, rec.averagingPlan?.activeOrders ?? s.activeOrders)); i++) {
        if (long && steps[i] >= 100) break;
        const price = onStep(toward(rec.firstPrice, steps[i]), rules.priceStep, "nearest");
        const qty = qtyFor(cycleShares[i], price);
        if (!bigEnough(qty, price)) continue;
        wanted.set(levelId(i), { index: i, price, qty });
      }
      // Cancel this deal's resting averaging orders that are no longer wanted.
      for (const order of mine) {
        if (order.reduceOnly || wanted.has(order.clientId)) continue;
        // Cancelling is only asked for here; the order stays pending until a
        // lookup shows it left the book (settled above on a later round).
        await venue.cancel(sym, order.orderId).catch(() => {});
        actions.push(`cancel ${order.clientId}`);
      }
      for (const [id, want] of wanted) {
        if (open.has(id) || rec.pending[id]) continue;
        const margin = (rec.cycleBalance * cycleShares[want.index]) / 100;
        if (margin > free) { rec.note = "Not enough free balance for the next averaging order; it waits."; break; }
        rec.pending[id] = { ...want, at: now };
        save();
        try {
          await venue.place({ symbol: sym, leg: rec.side, side: buy, type: "limit", qty: want.qty, price: want.price, clientId: id });
          free -= margin;
          actions.push(`averaging ${want.index + 1} at ${want.price}`);
        } catch (error) {
          if (!isAmbiguous(error)) delete rec.pending[id];
        }
      }
    }
  }

  return done(actions.length ? null : rec.note);
}

/** A deal that can be told to close now (an entry still in flight closes once it fills). */
export function dealCanClose(record: DealRecord | null): boolean {
  return !!record && ["entering", "unprotected", "open", "trailing"].includes(record.state);
}

/** Close the bot's open deal at the market: used by Stop and by a failed stop. */
export async function closeDeal(botId: string, store: DealStore, now: number): Promise<boolean> {
  const rec = store.get(botId);
  if (!rec) return false;
  if (rec.state === "entering") {
    // The entry's outcome is not known yet: remember the ask, and close the
    // trade the moment the entry is seen to have filled.
    rec.closeWanted = true;
    rec.updatedAt = now;
    store.put(rec);
    return true;
  }
  if (!["unprotected", "open", "trailing"].includes(rec.state)) return false;
  rec.state = step(DEAL, rec.state, "close");
  rec.history = [...rec.history, { state: rec.state, at: now }];
  rec.updatedAt = now;
  store.put(rec);
  return true;
}

function isAmbiguous(error: unknown): boolean {
  const e = error as { kind?: string; ambiguous?: boolean; message?: string };
  return e?.kind === "ambiguous" || (e as { outcome?: string })?.outcome === "ambiguous" || e?.ambiguous === true || /timed out|timeout|ECONNRESET|socket hang up/i.test(String(e?.message ?? ""));
}
