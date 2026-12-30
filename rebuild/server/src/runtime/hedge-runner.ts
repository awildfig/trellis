/**
 * Runs the Hedge bot on the exchange.
 *
 * Each `tickHedge` call reads the pair from the exchange (both sides and the
 * open orders), settles anything still in flight, then does what
 * `decideHedge` asks, one step at a time.
 *
 * Restart-safe by design, like the averaging deal manager:
 *   - Every order carries an id made from the hedge's id and a counter, so a
 *     lost answer is looked up by that id and never sent twice.
 *   - The record is written before an order is sent.
 *   - The exchange is the truth: if the hedge side holds less than the steps
 *     the record lists, the missing steps were closed outside the desk.
 *
 * The pair and each step move only along `HEDGE` and `HEDGE_LEG`.
 */

import { createHash, randomBytes } from "node:crypto";
import { step } from "../domain/lifecycle.ts";
import {
  HEDGE, HEDGE_LEG, decideHedge, hedgeConfigProblems, hedgeQty, liveLegs, newHedgeRecord,
  type HedgeConfig, type HedgeEvent, type HedgeIntent, type HedgeLeg, type HedgeRecord, type HedgeRetry, type LegEvent, type MainTrade, type OldStop,
} from "../domain/hedge-engine.ts";
import {
  closeSide, floorTo, isRefusal, openSide, roundTo,
  type Leg, type LegOrder, type LegRules, type LegSide, type LegVenue,
} from "./leg-venue.ts";
import { sharedFileStore, type KeyedStore } from "./json-store.ts";
import { oneAtATime } from "./one-at-a-time.ts";

export type HedgeStore = KeyedStore<HedgeRecord>;

export function hedgeStoreFor(dataFile: string): HedgeStore {
  return sharedFileStore<HedgeRecord>(dataFile, "hedges.json");
}

export function hedgeKey(ctx: string, symbol: string): string {
  return `${ctx}|${symbol}`;
}

/**
 * Six characters that name this hedge in every order id. They change each time
 * hedging starts, so a fresh install or a restored backup never reuses an id
 * the exchange already knows, which would read an old order as a new step.
 */
export function hedgeId(ctx: string, symbol: string, startedAt: number): string {
  return createHash("sha256").update(`${ctx}|${symbol}|${startedAt}|${randomBytes(4).toString("hex")}`).digest("hex").slice(0, 6);
}

const KEEP_CLOSED = 30;
/** A sent order the exchange has never heard of after this long was lost before it arrived. */
const LOST_AFTER_MS = 20_000;
/** How the note about a failed read begins; the next good read clears it. */
const UNREAD = "Could not read";
const HALTED = "All bots are stopped, so no new hedge step opens until you resume bots.";
const BY_STOP = "Its stop closed it, keeping the profit.";
const BY_RESIZE = "The trade being hedged got smaller.";

function retryLater(previous: HedgeRetry | null | undefined, now: number): HedgeRetry {
  const failures = Math.min((previous?.failures ?? 0) + 1, 5);
  return { failures, at: now + Math.min(60_000, 5_000 * 2 ** (failures - 1)) };
}

export interface HedgeReport {
  readonly key: string;
  readonly state: HedgeRecord["state"];
  readonly actions: string[];
}

/* --------------------------------------------------------------- moves */

function move(record: HedgeRecord, event: HedgeEvent, now: number): void {
  const next = step(HEDGE, record.state, event);
  if (next === record.state) return;
  record.state = next;
  record.history = [...record.history.slice(-40), { state: next, at: now }];
}

function moveLeg(leg: HedgeLeg, event: LegEvent, now: number): void {
  const next = step(HEDGE_LEG, leg.state, event);
  if (next !== leg.state) leg.history = [...leg.history, { state: next, at: now }];
  leg.state = next;
}

function nextClientId(record: HedgeRecord): string {
  record.orders += 1;
  return `th-${record.hid}-${record.orders.toString(36)}`;
}

/** Move finished legs to `closed`, keeping the last few. */
function archive(record: HedgeRecord): void {
  const done = record.legs.filter((l) => l.state === "closed" || l.state === "failed");
  if (!done.length) return;
  record.legs = record.legs.filter((l) => !done.includes(l));
  record.closed = [...record.closed, ...done.filter((l) => l.state === "closed")].slice(-KEEP_CLOSED);
}

function legPnl(mainSide: LegSide, leg: HedgeLeg, exit: number): number {
  // The hedge sits on the other side of the main trade.
  return (mainSide === "long" ? leg.entry - exit : exit - leg.entry) * leg.qty;
}

function finishLeg(record: HedgeRecord, leg: HedgeLeg, exit: number, by: string, byStop: boolean, now: number, safeZone: number): void {
  if (leg.state === "protected" && byStop) moveLeg(leg, "stopFilled", now);
  else {
    if (leg.state !== "closing") moveLeg(leg, "close", now);
    moveLeg(leg, "done", now);
  }
  const pnl = legPnl(record.mainSide ?? "long", leg, exit);
  leg.exit = exit;
  leg.closedAt = now;
  leg.closedBy = by;
  leg.pnl = (leg.takenPnl ?? 0) + pnl;
  leg.qty += leg.takenQty ?? 0;
  record.cycleRealized += pnl;
  record.realized += pnl;
  // After a step closes on its stop, wait for price to move further against
  // the trade before opening another, so the hedge does not chop in and out.
  if (byStop && safeZone > 0 && record.mainSide) {
    record.safeZone = record.mainSide === "long" ? exit * (1 - safeZone / 100) : exit * (1 + safeZone / 100);
  }
}

/**
 * Book the coins an order closed. True when that was the whole step; when it
 * was only part, the step carries on with what is left.
 */
function bookClose(record: HedgeRecord, leg: HedgeLeg, qty: number, exit: number, by: string, byStop: boolean, rules: LegRules, now: number, safeZone: number): boolean {
  if (qty >= leg.qty - rules.qtyStep / 2) {
    finishLeg(record, leg, exit, by, byStop, now, safeZone);
    return true;
  }
  const pnl = (legPnl(record.mainSide ?? "long", leg, exit) / leg.qty) * qty;
  leg.takenQty = (leg.takenQty ?? 0) + qty;
  leg.takenPnl = (leg.takenPnl ?? 0) + pnl;
  if (leg.stopClientId) leg.stopQty ??= leg.qty;
  leg.qty = roundTo(leg.qty - qty, rules.qtyStep);
  record.cycleRealized += pnl;
  record.realized += pnl;
  return false;
}

/* ---------------------------------------------------------------- tick */

interface Seen {
  rules: LegRules;
  price: number;
  legs: Leg[];
  orders: LegOrder[];
}

async function read(venue: LegVenue, symbol: string): Promise<Seen> {
  const rules = await venue.rules(symbol);
  if (!rules) throw new Error(`${symbol} is not a pair this exchange trades.`);
  const [price, legs, orders] = await Promise.all([venue.price(symbol), venue.legs(symbol), venue.openOrders(symbol)]);
  return { rules, price, legs, orders };
}

type Settled =
  | { kind: "filled"; qty: number; price: number; orderId: string }
  /** `gone` closed with nothing filled; `lost` never reached the exchange. */
  | { kind: "gone" | "lost" }
  /** Still open (`orderId` names it), or not known to the exchange yet (`null`). */
  | { kind: "wait"; orderId: string | null };

/** Settle one in-flight order by its id. */
async function settle(venue: LegVenue, symbol: string, clientId: string, sentAt: number, now: number): Promise<Settled> {
  const found = await venue.lookup(symbol, clientId, sentAt > 0 ? sentAt : undefined);
  if (!found) return now - sentAt > LOST_AFTER_MS ? { kind: "lost" } : { kind: "wait", orderId: null };
  if (found.status === "filled" || (found.status === "gone" && found.filledQty > 0)) {
    return { kind: "filled", qty: found.filledQty, price: found.avgPrice, orderId: found.orderId };
  }
  if (found.status === "gone") return { kind: "gone" };
  return { kind: "wait", orderId: found.orderId };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Take one stop off the exchange and learn how it ended. It may have fired
 * just before the cancel arrived, and then what it closed must not be closed
 * a second time.
 */
async function takeDown(venue: LegVenue, symbol: string, stop: OldStop, now: number): Promise<Settled> {
  if (!stop.orderId) {
    const seen = await settle(venue, symbol, stop.clientId, stop.sentAt, now);
    if (seen.kind !== "wait" || !seen.orderId) return seen;
    stop.orderId = seen.orderId;
  }
  const cancelled = await venue.cancel(symbol, stop.orderId).then(() => true, () => false);
  for (let tries = 1; ; tries++) {
    const r = await settle(venue, symbol, stop.clientId, stop.sentAt, now);
    // Some exchanges stop listing a cancelled stop altogether.
    if (r.kind === "wait" && r.orderId === null && cancelled) return { kind: "gone" };
    if (r.kind !== "wait" || tries >= 3) return r;
    await pause(200); // a cancel is answered a moment before it takes effect
  }
}

/** What every part of one round shares. */
interface Round {
  readonly record: HedgeRecord;
  readonly venue: LegVenue;
  readonly rules: LegRules;
  readonly hedgeSide: LegSide;
  readonly price: number;
  readonly safeZone: number;
  readonly now: number;
  readonly actions: string[];
  readonly save: () => void;
}

/** Take down every stop that is no longer wanted. One that will not go stays on the list for the next round. */
async function clearOldStops(round: Omit<Round, "hedgeSide" | "price">): Promise<void> {
  const { record, venue, rules, now, actions, save, safeZone } = round;
  const queue = record.oldStops ?? [];
  if (!queue.length) return;
  const keep: OldStop[] = [];
  while (queue.length) {
    const stop = queue[0]!;
    const r = await takeDown(venue, record.symbol, stop, now).catch((): Settled => ({ kind: "wait", orderId: stop.orderId }));
    queue.shift();
    if (r.kind === "wait") keep.push(stop);
    if (r.kind === "filled") {
      // It fired before it could be taken down, so its step closed on it.
      const leg = record.legs.find((l) => l.id === stop.legId);
      if (leg && (leg.state === "open" || leg.state === "protected") && bookClose(record, leg, r.qty, r.price, BY_STOP, true, rules, now, safeZone)) {
        actions.push(`step ${leg.id} closed on its stop at ${r.price}`);
        if (leg.stopClientId) queue.push({ clientId: leg.stopClientId, orderId: leg.stopOrderId, sentAt: leg.stopSentAt ?? leg.openedAt, legId: leg.id });
      }
    }
    record.oldStops = [...queue, ...keep];
    save();
  }
  record.oldStops = keep;
  save();
}

/** Put a step's stops on the list to be taken down. */
function retireStops(record: HedgeRecord, leg: HedgeLeg): void {
  const old: OldStop[] = [];
  if (leg.stopClientId) old.push({ clientId: leg.stopClientId, orderId: leg.stopOrderId, sentAt: leg.stopSentAt ?? leg.openedAt, legId: leg.id });
  if (leg.newStop) old.push({ clientId: leg.newStop.clientId, orderId: null, sentAt: leg.newStop.sentAt, legId: leg.id });
  leg.stopClientId = null;
  leg.stopOrderId = null;
  leg.newStop = null;
  if (old.length) record.oldStops = [...(record.oldStops ?? []), ...old];
}

/** Book the resize before settling any other close against the same hedge position. */
async function settleResize(round: Round): Promise<boolean> {
  const { record, venue, rules, now, actions, save } = round;
  const plan = record.shrink;
  const order = plan?.order;
  if (!plan || !order) return true;
  const r = await settle(venue, record.symbol, order.clientId, order.sentAt, now);
  if (r.kind === "wait") return false;
  delete plan.order;
  if (r.kind === "filled") {
    delete plan.retry;
    const leg = liveLegs(record).find((item) => item.id === order.legId);
    if (leg && r.qty > 0) {
      if (bookClose(record, leg, r.qty, r.price, BY_RESIZE, false, rules, now, 0)) retireStops(record, leg);
      actions.push(`reduced hedge step ${leg.id} by ${r.qty} at ${r.price}`);
    }
  } else if (r.kind === "gone") {
    plan.retry = retryLater(plan.retry, now);
    record.note = "The hedge reduction did not fill. Its stops stay on while Trellis waits to try again.";
  }
  // A lost request had no exchange order. The next round checks the pair before sending again.
  save();
  return true;
}

async function resizeHedge(round: Round, mainSide: LegSide, mainSize: number, leg: HedgeLeg, qty: number): Promise<void> {
  const { record, venue, hedgeSide, rules, now, save } = round;
  const plan = record.shrink!;
  const legs = await venue.legs(record.symbol);
  const stillMain = legs.find((p) => p.side === mainSide)?.size;
  const stillHedge = legs.find((p) => p.side === hedgeSide)?.size ?? 0;
  if (record.state !== "hedging" || stillMain !== mainSize || stillHedge + rules.qtyStep / 2 < hedgeQty(record)) return;
  plan.order = { legId: leg.id, clientId: nextClientId(record), sentAt: now };
  save();
  try {
    // Keep its old stop until the fill is booked and its smaller replacement is in place.
    await venue.place({ symbol: record.symbol, side: closeSide(hedgeSide), leg: hedgeSide, type: "market", qty, reduceOnly: true, clientId: plan.order.clientId });
  } catch (error) {
    if (isRefusal(error)) {
      delete plan.order;
      plan.retry = retryLater(plan.retry, now);
      record.note = `The exchange refused the hedge reduction (${(error as Error).message}). Its stops stay on while Trellis waits to try again.`;
      save();
    }
    return;
  }
  await settleResize(round);
}

/**
 * One safe step for one hedged pair. Throws only for a read failure (the
 * runner logs it and tries again next round); an exchange refusal is written
 * on the record as a note. Rounds on the same record never overlap.
 */
export function tickHedge(record: HedgeRecord, cfg: HedgeConfig, venue: LegVenue, store: HedgeStore, now: number, halted: boolean | (() => boolean) = false): Promise<HedgeReport> {
  return oneAtATime(record, () => hedgeRound(record, cfg, venue, store, now, halted));
}

async function hedgeRound(record: HedgeRecord, cfg: HedgeConfig, venue: LegVenue, store: HedgeStore, now: number, halted: boolean | (() => boolean)): Promise<HedgeReport> {
  // Read live: Stop all bots can be pressed while this tick waits on the exchange.
  const isHalted = typeof halted === "function" ? halted : () => halted;
  const actions: string[] = [];
  const save = () => { record.updatedAt = now; store.put(record.key, record); };
  const report = (): HedgeReport => ({ key: record.key, state: record.state, actions });
  if (record.state === "off" && !record.oldStops?.length) return report();
  const symbol = record.symbol;
  const seen = await read(venue, symbol);
  const { rules, price } = seen;
  if (record.note?.startsWith(UNREAD) || (record.note === HALTED && !isHalted())) record.note = null;
  if (record.state === "off") {
    await clearOldStops({ record, venue, rules, safeZone: cfg.safeZone, now, actions, save });
    return report();
  }

  // Which side is the trade being hedged. Learnt once there is exactly one side open.
  if (!record.mainSide && !liveLegs(record).length) {
    if (seen.legs.length === 1) record.mainSide = seen.legs[0]!.side;
    else if (seen.legs.length > 1) record.note = `Both sides of ${symbol} already hold a trade, so the hedge cannot tell which one to protect.`;
  }
  const mainSide = record.mainSide;
  const hedgeSide: LegSide | null = mainSide ? (mainSide === "long" ? "short" : "long") : null;
  const mainLeg = mainSide ? seen.legs.find((l) => l.side === mainSide && (!record.autoFor || l.openedAt === record.autoFor.openedAt)) ?? null : null;
  if (record.autoFor && !mainLeg && !liveLegs(record).length && (record.state === "waiting" || record.state === "watching")) {
    detachHedge(record, store, now);
    return report();
  }
  if (record.mainExitRequested && !liveLegs(record).length && !record.oldStops?.length) return report();
  const main: MainTrade | null = mainLeg ? { size: mainLeg.size, entry: mainLeg.avgPrice } : null;
  const openIds = new Set(seen.orders.map((o) => o.clientId));
  const round: Round | null = hedgeSide ? { record, venue, rules, hedgeSide, price, safeZone: cfg.safeZone, now, actions, save } : null;

  // 1. Settle orders still in flight.
  const resized = !!record.shrink?.order;
  // An unresolved market reduction and any other close would compete for the
  // same hedge position. Leave the exchange stops on while its id is reconciled.
  if (resized && round && !(await settleResize(round))) return report();
  await clearOldStops({ record, venue, rules, safeZone: cfg.safeZone, now, actions, save });
  const settleOpen = async (leg: HedgeLeg) => {
    const r = await settle(venue, symbol, leg.openClientId, leg.openedAt, now);
    if (r.kind === "filled") {
      leg.qty = r.qty;
      leg.entry = r.price;
      moveLeg(leg, "filled", now);
      record.stepRetry = null;
      record.note = `Step ${leg.level} reached: hedged ${leg.qty} ${symbol}.`;
      actions.push(`step ${leg.id} opened: ${r.qty} at ${r.price}`);
    } else if (r.kind === "gone" || r.kind === "lost") {
      moveLeg(leg, "refused", now);
      if (r.kind === "gone") record.stepRetry = retryLater(record.stepRetry, now);
      record.note = `Step ${leg.id} did not open on the exchange.`;
    }
  };
  const settleStop = async (leg: HedgeLeg) => {
    const r = await settle(venue, symbol, leg.stopClientId!, leg.stopSentAt ?? leg.openedAt, now);
    if (r.kind === "wait") return;
    leg.stopClientId = null; // gone without closing anything: placed again below
    leg.stopOrderId = null;
    if (r.kind !== "filled") return;
    if (bookClose(record, leg, r.qty, r.price, BY_STOP, true, rules, now, cfg.safeZone)) {
      actions.push(`step ${leg.id} closed on its stop at ${r.price}`);
    } else {
      // It closed only part: close the rest too, as the stop was meant to.
      moveLeg(leg, "close", now);
      leg.closedBy = BY_STOP;
      leg.stopOut = true;
    }
  };
  for (const leg of record.legs) {
    if (leg.newStop && round && (leg.state === "open" || leg.state === "protected")) {
      const r = await settle(venue, symbol, leg.newStop.clientId, leg.newStop.sentAt, now);
      if (r.kind === "filled" || (r.kind === "wait" && r.orderId)) await adoptStop(round, leg, r.orderId!);
      else if (r.kind !== "wait") leg.newStop = null;
      save();
    }
    if (leg.state === "opening") {
      await settleOpen(leg);
    } else if (leg.state === "closing" && leg.closeClientId) {
      const r = await settle(venue, symbol, leg.closeClientId, leg.closedAt ?? now, now);
      if (r.kind === "wait") continue;
      leg.closeClientId = null; // whatever is left is sent again below
      if (r.kind === "filled" && bookClose(record, leg, r.qty, r.price, leg.closedBy ?? "Closed", leg.stopOut === true, rules, now, cfg.safeZone)) {
        actions.push(`step ${leg.id} closed at ${r.price}`);
      }
    } else if (leg.state === "protected" && leg.stopClientId && !openIds.has(leg.stopClientId)) {
      await settleStop(leg);
    }
    save();
  }

  // 2. The exchange is the truth: steps the hedge side no longer holds were closed outside the desk.
  // An order still in flight explains a difference, so nothing is concluded until it settles.
  const inFlight = record.legs.some((l) => l.state === "opening" || (l.state === "closing" && l.closeClientId));
  const holding = () => record.legs.filter((l) => l.state === "open" || l.state === "protected" || l.state === "closing");
  const missing = (legs: Leg[]) => {
    const onExchange = legs.find((l) => l.side === hedgeSide)?.size ?? 0;
    const gap = holding().reduce((sum, l) => sum + l.qty, 0) - onExchange;
    return gap > rules.qtyStep / 2 ? gap : 0;
  };
  if (!inFlight && missing(seen.legs)) {
    // The first read may be older than a fill: ask every stop directly, then read the pair again.
    for (const leg of record.legs) if (leg.state === "protected" && leg.stopClientId) await settleStop(leg);
    let gap = missing(await venue.legs(symbol));
    if (gap && !record.shortSince) {
      // One read can lag behind a fill. Believe it when the next round says the same.
      record.shortSince = now;
      archive(record);
      save();
      return report();
    }
    if (gap) {
      const newest = holding().reverse();
      for (const leg of [...newest.filter((l) => l.state === "closing"), ...newest.filter((l) => l.state !== "closing")]) {
        if (gap <= rules.qtyStep / 2) break;
        const taken = Math.min(gap, leg.qty);
        gap -= taken;
        if (bookClose(record, leg, taken, price, "Closed outside the desk.", false, rules, now, 0)) {
          retireStops(record, leg);
          actions.push(`step ${leg.id} was closed outside the desk`);
        } else {
          actions.push(`part of step ${leg.id} (${taken}) was closed outside the desk`);
        }
      }
      await clearOldStops({ record, venue, rules, safeZone: cfg.safeZone, now, actions, save });
    }
  }
  record.shortSince = null;
  archive(record);

  // 3. Follow the trade being hedged.
  const live = liveLegs(record).length;
  if (record.state === "waiting" && main) {
    move(record, "mainOpened", now);
    record.note = null;
  }
  if (record.state === "watching" && !main) {
    move(record, "mainClosed", now);
    record.mainSide = null;
    record.cycleRealized = 0;
    record.safeZone = null;
    record.mainSize = null;
    record.shrink = null;
    record.stepRetry = null;
  }
  if (record.state === "hedging" && !live) move(record, "legsClosed", now);
  if (record.state === "hedging" && !main) {
    move(record, "mainClosed", now);
    record.unwind = { reason: "The trade being hedged closed.", closeMain: false, detach: false, mainClientId: null };
  }
  save();

  // 4. Unwinding: close every step (and the main trade for the shared target), then settle.
  if (record.state === "unwinding") {
    await unwind(record, round, rules, main, mainSide, now, save);
    return report();
  }
  if (!main || !mainSide || !round) return report();

  const toldToStop = () => (record.state as string) === "unwinding" || (record.state as string) === "off";
  const closeAgain = record.legs.filter((l) => l.state === "closing" && !l.closeClientId);
  const facts = { price, main, now, minQty: rules.minQty, minNotional: rules.minNotional, qtyStep: rules.qtyStep };
  const busy = record.legs.some((leg) => leg.state === "opening" || leg.state === "closing");
  const previousSize = record.mainSize;
  const mainSmaller = previousSize != null && main.size < previousSize - rules.qtyStep / 2;
  if (!busy && main.size !== previousSize) {
    if (previousSize && record.shrink) {
      record.shrink.target *= main.size / previousSize;
    } else if (previousSize && mainSmaller && hedgeQty(record) > 0) {
      record.shrink = { target: hedgeQty(record) * main.size / previousSize };
    }
    record.mainSize = main.size;
    save();
  }
  if (record.shrink || resized || mainSmaller) {
    // Finish adjusting the hedge before looking for a new entry or a shared exit.
    const plan = record.shrink;
    const excess = () => plan ? floorTo(hedgeQty(record) - plan.target, rules.qtyStep) : 0;
    const minimum = Math.max(rules.minQty, rules.qtyStep);
    const canReduce = (leg: HedgeLeg) => floorTo(Math.min(leg.qty, excess()), rules.qtyStep) >= minimum;
    const stopsFit = () => !record.oldStops?.length && !record.legs.some((leg) => protectionNeedsRepair(leg, rules.qtyStep));
    const before = hedgeQty(record);
    if (plan && !busy && !resized && stopsFit() && now >= (plan.retry?.at ?? 0)) {
      const candidates = holding().reverse().filter((leg) => !leg.newStop && canReduce(leg));
      const leg = candidates.find((item) => item.state === "open") ?? candidates[0];
      if (leg) await resizeHedge(round, mainSide, main.size, leg, floorTo(Math.min(leg.qty, excess()), rules.qtyStep));
    }
    if (!plan?.order) {
      await clearOldStops(round);
      // A reduction held back or refused must not delay the hedge's ordinary stops.
      if (!resized && hedgeQty(record) === before) {
        for (const intent of decideHedge(record, { ...cfg, sharedTarget: 0 }, facts)) {
          if (toldToStop()) break;
          await protectStep(round, intent);
        }
      }
      for (const leg of record.legs) {
        if (toldToStop()) break;
        if (closeAgain.includes(leg)) await closeLeg(round, leg, leg.closedBy ?? "Closing the step.");
        else await repairProtection(round, leg);
      }
      if (!busy && stopsFit() && !holding().some(canReduce)) record.shrink = null;
    }
    archive(record);
    save();
    return report();
  }

  // 5. Do what the rules ask.
  const intents = decideHedge(record, cfg, facts);
  // The person can stop hedging or close the steps while this round waits on the exchange.
  for (const intent of intents) {
    if (toldToStop()) break;
    if (intent.do === "clearSafeZone") {
      record.safeZone = null;
      save();
    } else if (intent.do === "unwind") {
      record.unwind = { reason: intent.reason, closeMain: intent.closeMain, detach: false, mainClientId: null };
      move(record, "unwind", now);
      save();
      actions.push(intent.reason);
      await unwind(record, round, rules, main, mainSide, now, save);
      return report();
    } else if (intent.do === "open") {
      // Stop all bots: no new hedge step. Steps already open keep their stops.
      if (isHalted()) {
        record.note = HALTED;
        save();
        continue;
      }
      const leg: HedgeLeg = {
        id: record.nextLegId++, state: "opening", qty: floorTo(intent.qty, rules.qtyStep), entry: price, level: intent.level,
        stop: null, openClientId: nextClientId(record), stopClientId: null, stopOrderId: null, closeClientId: null,
        exit: null, pnl: null, openedAt: now, closedAt: null, lastTrailAt: null, closedBy: null,
        history: [{ state: "opening", at: now }],
      };
      record.legs.push(leg);
      if (record.state === "watching") move(record, "legOpened", now);
      save();
      try {
        await venue.place({ symbol, side: openSide(round.hedgeSide), leg: round.hedgeSide, type: "market", qty: leg.qty, clientId: leg.openClientId });
      } catch (error) {
        if (isRefusal(error)) {
          moveLeg(leg, "refused", now);
          record.stepRetry = retryLater(record.stepRetry, now);
          record.note = `The exchange refused a hedge step: ${(error as Error).message}`;
        }
        // Otherwise the answer was lost: the next tick looks the order up.
        save();
        continue;
      }
      record.note = `Step ${intent.level} reached: its order is with the exchange.`;
      await settleOpen(leg);
      save();
    } else await protectStep(round, intent);
  }

  // 6. A protected step whose stop went missing, or no longer fits its size, gets a new one.
  for (const leg of record.legs) {
    if (toldToStop()) break;
    if (closeAgain.includes(leg)) {
      await closeLeg(round, leg, leg.closedBy ?? "Closing the step.");
    } else await repairProtection(round, leg);
  }
  archive(record);
  save();
  return report();
}

async function protectStep(round: Round, intent: HedgeIntent): Promise<void> {
  if (intent.do !== "protect" && intent.do !== "trail" && intent.do !== "closeLeg") return;
  const leg = round.record.legs.find((item) => item.id === intent.legId);
  if (!leg) return;
  if (intent.do === "closeLeg") {
    leg.stopOut = true;
    await closeLeg(round, leg, intent.reason);
  } else await placeStop(round, leg, roundTo(intent.stop, round.rules.priceStep), intent.do === "trail");
}

function protectionNeedsRepair(leg: HedgeLeg, qtyStep: number): boolean {
  return leg.state === "protected" && leg.stop !== null &&
    (!leg.stopClientId || (leg.stopQty != null && Math.abs(leg.stopQty - leg.qty) > qtyStep / 2));
}

async function repairProtection(round: Round, leg: HedgeLeg): Promise<void> {
  if (leg.stop !== null && protectionNeedsRepair(leg, round.rules.qtyStep)) {
    await placeStop(round, leg, leg.stop, false);
  }
}

/** The exchange holds the new stop: it becomes the step's stop, and the one before it comes off. */
async function adoptStop(round: Round, leg: HedgeLeg, orderId: string): Promise<void> {
  const { record, now, actions, save } = round;
  const next = leg.newStop!;
  const old: OldStop | null = leg.stopClientId
    ? { clientId: leg.stopClientId, orderId: leg.stopOrderId, sentAt: leg.stopSentAt ?? leg.openedAt, legId: leg.id } : null;
  leg.newStop = null;
  leg.stop = next.price;
  leg.stopClientId = next.clientId;
  leg.stopOrderId = orderId;
  leg.stopSentAt = next.sentAt;
  leg.stopQty = next.qty;
  if (leg.state === "open") moveLeg(leg, "inProfit", now);
  else {
    moveLeg(leg, "trail", now);
    if (next.trail) leg.lastTrailAt = now;
  }
  actions.push(`${next.trail ? "moved" : "placed"} the stop on step ${leg.id} at ${next.price}`);
  // The new stop is in place before the old one goes, so the step is never bare.
  if (old) record.oldStops = [...(record.oldStops ?? []), old];
  save();
  if (old) await clearOldStops(round);
}

async function placeStop(round: Round, leg: HedgeLeg, stop: number, trail: boolean): Promise<void> {
  const { record, venue, hedgeSide, now, save } = round;
  if (leg.newStop || (leg.state !== "open" && leg.state !== "protected")) return;
  const next = { clientId: nextClientId(record), price: stop, qty: leg.qty, sentAt: now, trail };
  leg.newStop = next;
  save();
  let placed: { orderId: string };
  try {
    // A short hedge is closed by buying when price rises back to the stop; a long one by selling on a fall.
    placed = await venue.place({
      symbol: record.symbol, side: closeSide(hedgeSide), leg: hedgeSide, type: "market", qty: leg.qty, reduceOnly: true,
      trigger: { price: stop, direction: hedgeSide === "short" ? "rise" : "fall" }, clientId: next.clientId,
    });
  } catch (error) {
    // A lost answer stays written down: the next round looks it up before anything else is sent.
    if (!isRefusal(error)) return save();
    leg.newStop = null;
    if (leg.stopClientId) {
      // The stop it already has still stands, so the step stays protected.
      if (trail) leg.lastTrailAt = now;
      record.note = `The stop on step ${leg.id} could not be changed (${(error as Error).message}). The one at ${leg.stop} stays.`;
      return save();
    }
    // Price may already be through the stop: take the profit at the market instead.
    record.note = `The stop for step ${leg.id} was refused (${(error as Error).message}); closing the step instead.`;
    leg.stopOut = true;
    return closeLeg(round, leg, "Its stop could not be placed, so it was closed to keep the profit.");
  }
  await adoptStop(round, leg, placed.orderId);
  save();
}

/**
 * Close one step at the market. Its stop comes off first, and if that stop
 * fired in the meantime, nothing more is sent: a second close would take coins
 * that belong to another step or to the person.
 */
async function closeLeg(round: Round, leg: HedgeLeg, reason: string): Promise<void> {
  const { record, venue, rules, hedgeSide, safeZone, now, actions, save } = round;
  if (leg.state === "open" || leg.state === "protected") {
    moveLeg(leg, "close", now);
    leg.closedBy = reason;
  }
  if (leg.state !== "closing" || leg.closeClientId) return;
  save();
  if (leg.stopClientId) {
    const stop: OldStop = { clientId: leg.stopClientId, orderId: leg.stopOrderId, sentAt: leg.stopSentAt ?? leg.openedAt, legId: leg.id };
    leg.stopDownSince ??= now;
    const r = await takeDown(venue, record.symbol, stop, now).catch((): Settled => ({ kind: "wait", orderId: stop.orderId }));
    // Not known to be off yet: ask again next round, but do not hold the close back for long.
    if (r.kind === "wait" && now - leg.stopDownSince <= LOST_AFTER_MS) return save();
    if (r.kind !== "wait") {
      leg.stopClientId = null;
      leg.stopOrderId = null;
    }
    if (r.kind === "filled" && bookClose(record, leg, r.qty, r.price, BY_STOP, true, rules, now, safeZone)) {
      actions.push(`step ${leg.id} closed on its stop at ${r.price}`);
      retireStops(record, leg);
      return save();
    }
  }
  retireStops(record, leg);
  leg.closeClientId = nextClientId(record);
  leg.closedAt = now;
  save();
  try {
    await venue.place({ symbol: record.symbol, side: closeSide(hedgeSide), leg: hedgeSide, type: "market", qty: leg.qty, reduceOnly: true, clientId: leg.closeClientId });
  } catch (error) {
    if (isRefusal(error)) {
      leg.closeClientId = null; // try again next round
      record.note = `Closing step ${leg.id} was refused (${(error as Error).message}). It is tried again every round.`;
    }
  }
  save();
}

async function unwind(
  record: HedgeRecord, round: Round | null, rules: LegRules, main: MainTrade | null, mainSide: LegSide | null, now: number, save: () => void,
): Promise<void> {
  const plan = record.unwind ?? { reason: "Closing the hedge.", closeMain: false, detach: false, mainClientId: null };
  record.unwind = plan;
  if (round) {
    for (const leg of liveLegs(record)) {
      if (leg.state === "opening") continue; // settled next round
      await closeLeg(round, leg, plan.reason);
    }
  }
  let mainRefused: string | null = null;
  let mainClosed = !main;
  if (plan.closeMain && record.autoFor) {
    if (liveLegs(record).length || record.oldStops?.length) { save(); return; }
    if (main) {
      record.mainExitRequested = true;
      round?.actions.push("asked the main trade's bot to close its position");
    }
    plan.closeMain = false;
    save();
  }
  if (plan.closeMain && main && mainSide && round) {
    const { venue, actions } = round;
    if (plan.mainClientId) {
      const r = await settle(venue, record.symbol, plan.mainClientId, plan.mainSentAt ?? now, now);
      if (r.kind !== "wait") {
        if (r.kind === "filled") plan.mainQty = Math.max(0, roundTo((plan.mainQty ?? r.qty) - r.qty, rules.qtyStep));
        plan.mainClientId = null; // whatever is left is sent again
        save();
      }
    }
    const qty = floorTo(Math.min(plan.mainQty ?? main.size, main.size), rules.qtyStep);
    if (!plan.mainClientId && qty > 0) {
      plan.mainQty = qty;
      plan.mainSentAt = now;
      plan.mainClientId = nextClientId(record);
      save();
      try {
        await venue.place({ symbol: record.symbol, side: closeSide(mainSide), leg: mainSide, type: "market", qty, reduceOnly: true, clientId: plan.mainClientId });
        actions.push("sent the main trade's close with the hedge");
      } catch (error) {
        if (isRefusal(error)) {
          plan.mainClientId = null;
          mainRefused = (error as Error).message;
        }
      }
    }
    mainClosed = qty <= 0;
  }
  // Settle: every step closed and, when asked, the main trade gone.
  archive(record);
  if (liveLegs(record).length || record.oldStops?.length) { save(); return; }
  if (plan.closeMain && !mainClosed && mainRefused === null) { save(); return; }
  record.note = mainRefused === null ? plan.reason
    : `${plan.reason} The hedge steps are closed, but closing the main trade was refused (${mainRefused}), so it is still open.`;
  record.unwind = null;
  if (plan.detach) {
    move(record, "unwoundDetach", now);
    record.mainSide = null;
  } else if (mainClosed) {
    move(record, "unwoundNoMain", now);
    record.mainSide = null;
  } else {
    move(record, "unwoundKeepMain", now);
    // Price is still past the steps: without a wait the next round would open them all again.
    if (round && round.safeZone > 0) {
      record.safeZone ??= mainSide === "long" ? round.price * (1 - round.safeZone / 100) : round.price * (1 + round.safeZone / 100);
    }
  }
  if (record.state !== "watching") {
    record.cycleRealized = 0;
    record.safeZone = null;
    record.mainSize = null;
    record.stepRetry = null;
  }
  record.shrink = null;
  save();
}

/* ------------------------------------------------------------ commands */

export class HedgeCommandRefused extends Error {}

/** Start hedging a pair. The pair is switched to hedge mode when it can be. */
export async function attachHedge(ctx: string, symbol: string, venue: LegVenue, store: HedgeStore, now: number,
  automatic?: { trade: NonNullable<HedgeRecord["autoFor"]>; side: LegSide; stillEligible: () => boolean },
): Promise<HedgeRecord> {
  const key = hedgeKey(ctx, symbol);
  const record = store.get(key) ?? newHedgeRecord(ctx, symbol, hedgeId(ctx, symbol, now), now);
  if (record.state !== "off") return record;
  if (!(await venue.rules(symbol))) throw new HedgeCommandRefused(`${symbol} is not a pair this exchange trades.`);
  if ((await venue.mode(symbol).catch(() => automatic ? null : "hedge")) !== "hedge") {
    if (automatic) throw new HedgeCommandRefused("Automatic attachment needs an existing hedge-mode position.");
    try {
      await venue.useHedgeMode(symbol);
    } catch (error) {
      throw new HedgeCommandRefused(
        `${symbol} is in one-way mode, and the exchange only switches a pair to hedge mode (both sides) when nothing is open on it. ` +
        `Close the trade, start hedging, then open the trade again. (${(error as Error).message})`,
      );
    }
  }
  // A second press while the exchange was answering: the first one already started it.
  const started = store.get(key);
  if (started && started.state !== "off") return started;
  if (automatic && !automatic.stillEligible()) throw new HedgeCommandRefused("This trade is no longer eligible for automatic attachment.");
  record.hid = hedgeId(ctx, symbol, now);
  move(record, "attach", now);
  record.attachedAt = now;
  record.mainSide = automatic?.side ?? null;
  if (automatic) record.autoFor = automatic.trade;
  else delete record.autoFor;
  delete record.mainExitRequested;
  record.mainSize = null;
  record.shrink = null;
  record.stepRetry = null;
  record.note = "Waiting for a trade on this pair.";
  record.updatedAt = now;
  store.put(key, record);
  return record;
}

/** Stop hedging: closes any open steps first, never the main trade. */
export function detachHedge(record: HedgeRecord, store: HedgeStore, now: number): HedgeRecord {
  if (record.state === "off") return record;
  delete record.mainExitRequested;
  if (record.state === "unwinding") {
    if (record.unwind) record.unwind.detach = true;
  } else if (liveLegs(record).length) {
    record.unwind = { reason: "You stopped hedging this pair.", closeMain: false, detach: true, mainClientId: null };
    move(record, "detach", now);
  } else {
    move(record, "detach", now);
    record.mainSide = null;
  }
  record.note = "You stopped hedging this pair.";
  record.updatedAt = now;
  store.put(record.key, record);
  return record;
}

/** Close the hedge steps now and keep hedging the trade. */
export function closeHedgeSteps(record: HedgeRecord, store: HedgeStore, now: number): HedgeRecord {
  if (record.state !== "hedging") throw new HedgeCommandRefused("There are no hedge steps open on this pair.");
  record.unwind = { reason: "You closed the hedge steps.", closeMain: false, detach: false, mainClientId: null };
  move(record, "unwind", now);
  record.updatedAt = now;
  store.put(record.key, record);
  return record;
}

/* -------------------------------------------------------------- runner */

/** True while a hedge runner is going in this process. */
export let hedgeRunnerActive = false;

export interface HedgeRunnerOptions {
  readonly settings: () => Record<string, any>;
  readonly configFor: (ctx: string) => HedgeConfig;
  readonly venueFor: (ctx: string) => LegVenue | null;
  readonly store: HedgeStore;
  /** Stop all bots: no new hedge steps while true. */
  readonly halted?: () => boolean;
  readonly autoDeals?: () => readonly AutoHedgeDeal[];
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface AutoHedgeDeal {
  readonly ctx: string;
  readonly symbol: string;
  readonly side: LegSide;
  readonly botId: string;
  readonly seq: number;
  readonly openedAt: number;
}

async function attachConfiguredHedges(options: HedgeRunnerOptions, now: number): Promise<void> {
  if (!options.autoDeals || options.halted?.()) return;
  for (const deal of options.autoDeals()) {
    const { ctx, symbol, side, botId, seq, openedAt } = deal;
    const eligible = () => {
      const config = options.configFor(ctx);
      const record = options.store.get(hedgeKey(ctx, symbol));
      return !options.halted?.() && config.autoAttach === true && config.autoAttachPairs?.includes(symbol) && !hedgeConfigProblems(config).length
        && (!record || (record.state === "off" && !record.oldStops?.length && !(record.autoFor?.botId === botId && record.autoFor.seq === seq)));
    };
    if (!eligible()) continue;
    try {
      const venue = options.venueFor(ctx);
      if (!venue) continue;
      const legs = await venue.legs(symbol);
      const leg = legs[0];
      if (legs.length !== 1 || leg?.side !== side || leg.openedAt !== openedAt) continue;
      await attachHedge(ctx, symbol, venue, options.store, now, { trade: { botId, seq, openedAt }, side,
        stillEligible: () => Boolean(eligible() && options.autoDeals?.().some((current) => current.ctx === ctx && current.botId === botId && current.seq === seq && current.side === side && current.openedAt === openedAt)) });
      options.log?.(`${ctx}|${symbol}: attached to its managed trade automatically`);
    } catch (error) {
      options.log?.(`${ctx}|${symbol}: automatic attachment waits: ${(error as Error).message}`);
    }
  }
}

export async function runHedgesOnce(options: HedgeRunnerOptions): Promise<Map<string, HedgeReport | { error: string }>> {
  const now = options.now ?? Date.now;
  await attachConfiguredHedges(options, now());
  const results = new Map<string, HedgeReport | { error: string }>();
  const byCtx = new Map<string, HedgeRecord[]>();
  for (const record of options.store.all()) {
    if (record.state === "off" && !record.oldStops?.length) continue;
    byCtx.set(record.ctx, [...(byCtx.get(record.ctx) ?? []), record]);
  }
  await Promise.all([...byCtx].map(async ([ctx, records]) => {
    const venue = options.venueFor(ctx);
    for (const record of records) {
      if (!venue) {
        results.set(record.key, { error: "This market has no exchange key the desk can use." });
        continue;
      }
      try {
        const report = await tickHedge(record, options.configFor(ctx), venue, options.store, now(), options.halted ?? false);
        results.set(record.key, report);
        if (report.actions.length) options.log?.(`${record.key}: ${report.actions.join("; ")}`);
      } catch (error) {
        record.note = `${UNREAD} ${record.symbol} from the exchange: ${(error as Error).message}`;
        options.store.put(record.key, record);
        results.set(record.key, { error: (error as Error).message });
      }
    }
  }));
  return results;
}

export function startHedgeRunner(options: HedgeRunnerOptions & { intervalMs?: number }): () => void {
  let stopped = false;
  hedgeRunnerActive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const round = async () => {
    if (stopped) return;
    try {
      await runHedgesOnce(options);
    } catch (error) {
      options.log?.(`hedge round failed: ${(error as Error).message}`);
    } finally {
      if (!stopped) { timer = setTimeout(round, options.intervalMs ?? 4000); timer.unref?.(); }
    }
  };
  timer = setTimeout(round, 0);
  timer.unref?.();
  return () => { stopped = true; hedgeRunnerActive = false; if (timer) clearTimeout(timer); };
}
