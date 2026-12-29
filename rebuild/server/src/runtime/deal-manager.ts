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

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readRecordBook, writeFileAtomic } from "../state/files.ts";
import { ladder, marginShares, type AveragingSettings } from "../domain/averaging-bot.ts";
import { DEAL, step, type DealEvent, type DealState } from "../domain/lifecycle.ts";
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
}

/**
 * What the deal manager needs from an exchange. One-way positions on USDT
 * perpetuals; the Bybit adapter fits it through `bybitDealVenue`.
 */
export interface DealVenue {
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
  place(order: { symbol: string; leg: "long" | "short"; side: "buy" | "sell"; type: "market" | "limit"; qty: number; price?: number; clientId: string; reduceOnly?: boolean; stopLoss?: number }): Promise<{ orderId: string }>;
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
  /** The exchange has shown this deal's position at least once. */
  positionSeen?: boolean;
  /** Close was asked for while the entry was still in flight. */
  closeWanted?: boolean;
  /** The account's margin mode read when the deal last opened; the bot trades with it. */
  marginMode?: "isolated" | "cross";
  /** Leverage set on the exchange when the deal opened; its orders are sized with it. */
  leverage?: number;
  /** Averaging orders cancelled unfilled, per level: a retry gets a fresh id. */
  levelRetries?: Record<number, number>;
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

function onStep(value: number, stepSize: number, mode: "down" | "nearest" = "down"): number {
  if (!(stepSize > 0)) return value;
  const units = mode === "down" ? Math.floor(value / stepSize + 1e-9) : Math.round(value / stepSize);
  const decimals = stepDecimals(stepSize);
  return Number((units * stepSize).toFixed(Math.min(12, decimals)));
}

function near(a: number | null, b: number | null, stepSize: number): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= stepSize * 0.5 + 1e-12;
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
  /** True when another kind of bot (a grid, a hedge bot) owns this pair on this account. */
  readonly pairTaken?: (symbol: string) => boolean;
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
  const toward = (price: number, pct: number) => price * (long ? 1 - pct / 100 : 1 + pct / 100);
  const away = (price: number, pct: number) => price * (long ? 1 + pct / 100 : 1 - pct / 100);
  const steps = ladder(s);
  const shares = marginShares(s);
  // An open deal keeps the leverage it started with; a new one uses the bot's current setting.
  const qtyFor = (share: number, price: number, leverage = rec.leverage ?? s.leverage) => onStep((rec.cycleBalance * share / 100) * leverage / price, rules.qtyStep);
  const bigEnough = (qty: number, price: number) => qty >= rules.minQty && (!rules.minNotional || qty * price >= rules.minNotional);

  await settleResults(rec, venue, now);

  if (rec.state === "cooldown") {
    if (now < rec.nextAllowed) return done();
    move("rest");
  }

  if (rec.state === "flat") {
    if (!bot.opensTrades) return done(null);
    if (s.side === "both") return done("This bot trades both ways and waits for its strategy to give a direction.");
    if (s.stopPct > 0 && s.stopType === "limit") return done("This bot was saved with a stop-limit stop, which Trellis no longer offers. Open the bot and save it to use a market stop.");
    if (s.maxTrades > 0 && rec.doneTrades >= s.maxTrades) return done(`Finished its ${s.maxTrades} trades.`);
    const holder = store.all().find((other) => other.botId !== bot.id && dealIsOpen(other)
      && other.symbol === sym && (other.account ?? "") === (bot.account ?? ""));
    if (holder || bot.pairTaken?.(sym)) return done(`Another bot is trading ${sym} on this account, so this one waits for it to finish.`);
    const pos = await venue.position(sym, rec.side);
    if (pos && pos.size > 0) return done(`A ${pos.side} position on ${sym} is already open and was not opened by this bot, so it waits.`);
    const balance = await venue.balance();
    const price = await venue.price(sym);
    rec.cycleBalance = balance.equity;
    const qty = qtyFor(shares[0], price, s.leverage);
    if (!bigEnough(qty, price)) return done(`The first order would be ${qty} ${sym}, below what the exchange accepts. Raise the first order or the balance.`);
    if ((rec.cycleBalance * shares[0]) / 100 > balance.available) return done("Not enough free balance for the first order.");
    if (venue.marginMode) {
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
    rec.closeAttempts = 0;
    rec.levelRetries = {};
    rec.leverage = s.leverage;
    rec.closeWanted = false;
    rec.positionSeen = false;
    rec.firstPrice = 0;
    rec.startedAt = now;
    move("enter");
    save(); // written before sending: a crash leaves "entering", never a lost order
    // The first order carries the stop, measured from the price read just now,
    // so the trade is never on the exchange without one, even if Trellis stops
    // between the fill and the next round. Once the fill is known the stop is
    // moved to the exact distance from the real entry price.
    const firstStop = s.stopPct > 0 && s.stopPct < 100 ? onStep(toward(price, s.stopPct), rules.priceStep, "nearest") : 0;
    try {
      await venue.place({ symbol: sym, leg: rec.side, side: buy, type: "market", qty, clientId: orderId(bot.id, rec.seq, "e"), ...(firstStop > 0 ? { stopLoss: firstStop } : {}) });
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
    } else if (pos && pos.size > 0) {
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
    move("filled");
    actions.push(`entry filled at ${rec.firstPrice}`);
    if (rec.closeWanted) {
      rec.closeWanted = false;
      move("close");
      actions.push("closing, as asked while the entry was in flight");
    }
    save();
  }

  if (rec.state === "unprotected" || rec.state === "open" || rec.state === "trailing" || rec.state === "closing") {
    const pos = await venue.position(sym, rec.side);
    const mine = (await venue.openOrders(sym)).filter((o) => o.clientId.startsWith(orderId(bot.id, rec.seq, "")));
    if (pos && pos.size > 0) rec.positionSeen = true;
    if (!pos || pos.size <= 0) {
      // An exchange can report the fill a moment before the position. Until
      // the position has been seen once, an empty answer is not a close.
      if (rec.positionSeen === false && now - rec.startedAt < 15_000) return done("The first order filled; waiting for the exchange to show the position.");
      // The exchange closed it: stop, target, forced close, or by hand. The
      // deal ends only once none of its orders is left to reopen it.
      for (const order of mine) {
        try { await venue.cancel(sym, order.orderId); actions.push(`cancel ${order.clientId}`); } catch { /* checked below */ }
      }
      if (mine.length) {
        const left = (await venue.openOrders(sym)).filter((o) => o.clientId.startsWith(orderId(bot.id, rec.seq, "")));
        if (left.length) return done(`The trade closed; ${left.length} of its orders could not be cancelled yet, trying again.`);
        // One of them may have filled just before it was cancelled: then the trade goes on.
        const again = await venue.position(sym, rec.side);
        if (again && again.size > 0) return done("An averaging order filled as the trade closed, so the bot keeps looking after it.");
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

    if (rec.state === "closing") {
      if (mine.some((o) => o.reduceOnly)) return done();
      // Settle the last close order before sending another, each with a new id.
      const attempts = rec.closeAttempts ?? 0;
      if (attempts > 0) {
        const last = await venue.lookup(sym, orderId(bot.id, rec.seq, `x${attempts}`), rec.openedAt || undefined);
        if (last && last.status === "resting") return done();
      }
      for (const order of mine) await venue.cancel(sym, order.orderId).catch(() => {});
      rec.closeAttempts = attempts + 1;
      save();
      try {
        await venue.place({ symbol: sym, leg: rec.side, side: sell, type: "market", qty: pos.size, clientId: orderId(bot.id, rec.seq, `x${rec.closeAttempts}`), reduceOnly: true });
        actions.push(`close ${pos.size}`);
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
        rec.filled = Math.max(rec.filled, info.index + 1); averaged = true; delete rec.pending[id];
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
    const wantStop = s.stopPct > 0 ? onStep(toward(pos.avgPrice, s.stopPct), rules.priceStep, "nearest") : null;
    const wantTarget = s.trailingTpPct > 0 ? null : onStep(away(pos.avgPrice, s.tpPct), rules.priceStep, "nearest");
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
    if (!near(pos.stopLoss, wantStop, rules.priceStep) || !near(pos.takeProfit, wantTarget, rules.priceStep)) {
      try {
        await venue.protect({ symbol: sym, leg: rec.side, stopLoss: wantStop, takeProfit: wantTarget });
        actions.push(`protect stop ${wantStop ?? "none"} target ${wantTarget ?? "none"}`);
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
    if (rec.state === "unprotected") move("protected");

    const mark = await venue.price(sym);

    // Trailing target, followed by the desk.
    if (s.trailingTpPct > 0) {
      const target = away(pos.avgPrice, s.tpPct);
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
    const last = Math.min(s.orders, steps.length);
    const wanted = new Map<string, { index: number; price: number; qty: number }>();
    const balance = await venue.balance();
    let free = balance.available;
    if (s.trailingEntryPct > 0) {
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
        const level = toward(rec.firstPrice, steps[i]);
        if (!rec.entryArmed && (long ? mark <= level : mark >= level)) { rec.entryArmed = true; rec.entryExtreme = mark; actions.push(`entry ${i + 1} armed at ${mark}`); }
        else if (rec.entryArmed) {
          rec.entryExtreme = long ? Math.min(rec.entryExtreme ?? mark, mark) : Math.max(rec.entryExtreme ?? mark, mark);
          if (long ? mark >= away(rec.entryExtreme, s.trailingEntryPct) : mark <= away(rec.entryExtreme, s.trailingEntryPct)) {
            const qty = qtyFor(shares[i], mark);
            const margin = (rec.cycleBalance * shares[i]) / 100;
            if (bigEnough(qty, mark) && margin <= free) {
              const id = levelId(i);
              rec.pending[id] = { index: i, price: null, qty, at: now };
              save();
              try {
                await venue.place({ symbol: sym, leg: rec.side, side: buy, type: "market", qty, clientId: id });
              } catch (error) {
                if (!isAmbiguous(error)) delete rec.pending[id];
                throw error;
              }
              actions.push(`averaging ${i + 1} on the bounce at ${mark}`);
            }
            rec.entryArmed = false;
            rec.entryExtreme = null;
          }
        }
      }
    } else {
      for (let i = rec.filled; i < Math.min(last, rec.filled + Math.max(1, s.activeOrders)); i++) {
        if (long && steps[i] >= 100) break;
        const price = onStep(toward(rec.firstPrice, steps[i]), rules.priceStep, "nearest");
        const qty = qtyFor(shares[i], price);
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
        const margin = (rec.cycleBalance * shares[want.index]) / 100;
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
