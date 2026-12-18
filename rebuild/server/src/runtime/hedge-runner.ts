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

import { createHash } from "node:crypto";
import { step } from "../domain/lifecycle.ts";
import {
  HEDGE, HEDGE_LEG, decideHedge, liveLegs, newHedgeRecord,
  type HedgeConfig, type HedgeEvent, type HedgeLeg, type HedgeRecord, type LegEvent, type MainTrade,
} from "../domain/hedge-engine.ts";
import {
  closeSide, floorTo, isRefusal, openSide, roundTo,
  type Leg, type LegOrder, type LegRules, type LegSide, type LegVenue,
} from "./leg-venue.ts";
import { sharedFileStore, type KeyedStore } from "./json-store.ts";

export type HedgeStore = KeyedStore<HedgeRecord>;

export function hedgeStoreFor(dataFile: string): HedgeStore {
  return sharedFileStore<HedgeRecord>(dataFile, "hedges.json");
}

export function hedgeKey(ctx: string, symbol: string): string {
  return `${ctx}|${symbol}`;
}

/** Six characters that name this pair on this market in every order id. */
export function hedgeId(ctx: string, symbol: string): string {
  return createHash("sha256").update(`${ctx}|${symbol}`).digest("hex").slice(0, 6);
}

const KEEP_CLOSED = 30;
/** A sent order the exchange has never heard of after this long was lost before it arrived. */
const LOST_AFTER_MS = 20_000;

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

function finishLeg(record: HedgeRecord, leg: HedgeLeg, exit: number, by: string, event: LegEvent, now: number, safeZone: number): void {
  moveLeg(leg, event, now);
  leg.exit = exit;
  leg.closedAt = now;
  leg.closedBy = by;
  leg.pnl = legPnl(record.mainSide ?? "long", leg, exit);
  record.cycleRealized += leg.pnl;
  record.realized += leg.pnl;
  // After a step closes on its stop, wait for price to move further against
  // the trade before opening another, so the hedge does not chop in and out.
  if (event === "stopFilled" && safeZone > 0 && record.mainSide) {
    record.safeZone = record.mainSide === "long" ? exit * (1 - safeZone / 100) : exit * (1 + safeZone / 100);
  }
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

/** Settle one in-flight order by its id. */
async function settle(venue: LegVenue, symbol: string, clientId: string, sentAt: number, now: number) {
  const found = await venue.lookup(symbol, clientId, sentAt > 0 ? sentAt : undefined);
  if (!found) return now - sentAt > LOST_AFTER_MS ? ({ kind: "lost" } as const) : ({ kind: "wait" } as const);
  if (found.status === "filled" || (found.status === "gone" && found.filledQty > 0)) {
    return { kind: "filled", qty: found.filledQty, price: found.avgPrice, orderId: found.orderId } as const;
  }
  if (found.status === "gone") return { kind: "gone" } as const;
  return { kind: "wait" } as const;
}

/**
 * One safe step for one hedged pair. Throws only for a read failure (the
 * runner logs it and tries again next round); an exchange refusal is written
 * on the record as a note.
 */
export async function tickHedge(record: HedgeRecord, cfg: HedgeConfig, venue: LegVenue, store: HedgeStore, now: number, halted: boolean | (() => boolean) = false): Promise<HedgeReport> {
  // Read live: Stop all bots can be pressed while this tick waits on the exchange.
  const isHalted = typeof halted === "function" ? halted : () => halted;
  const actions: string[] = [];
  const save = () => { record.updatedAt = now; store.put(record.key, record); };
  if (record.state === "off") return { key: record.key, state: record.state, actions };
  const symbol = record.symbol;
  const seen = await read(venue, symbol);
  const { rules, price } = seen;

  // Which side is the trade being hedged. Learnt once there is exactly one side open.
  if (!record.mainSide && !liveLegs(record).length) {
    if (seen.legs.length === 1) record.mainSide = seen.legs[0]!.side;
    else if (seen.legs.length > 1) record.note = `Both sides of ${symbol} already hold a trade, so the hedge cannot tell which one to protect.`;
  }
  const mainSide = record.mainSide;
  const hedgeSide: LegSide | null = mainSide ? (mainSide === "long" ? "short" : "long") : null;
  const mainLeg = mainSide ? seen.legs.find((l) => l.side === mainSide) ?? null : null;
  const hedgeLeg = hedgeSide ? seen.legs.find((l) => l.side === hedgeSide) ?? null : null;
  const main: MainTrade | null = mainLeg ? { size: mainLeg.size, entry: mainLeg.avgPrice } : null;
  const openIds = new Set(seen.orders.map((o) => o.clientId));

  // 1. Settle orders still in flight.
  for (const leg of record.legs) {
    if (leg.state === "opening") {
      const r = await settle(venue, symbol, leg.openClientId, leg.openedAt, now);
      if (r.kind === "filled") {
        leg.qty = r.qty;
        leg.entry = r.price;
        moveLeg(leg, "filled", now);
        actions.push(`step ${leg.id} opened: ${r.qty} at ${r.price}`);
      } else if (r.kind === "gone" || r.kind === "lost") {
        moveLeg(leg, "refused", now);
        record.note = `Step ${leg.id} did not open on the exchange.`;
      }
    } else if (leg.state === "closing" && leg.closeClientId) {
      const r = await settle(venue, symbol, leg.closeClientId, leg.closedAt ?? now, now);
      if (r.kind === "filled") {
        finishLeg(record, leg, r.price, leg.closedBy ?? "Closed", "done", now, cfg.safeZone);
        actions.push(`step ${leg.id} closed at ${r.price}`);
      } else if (r.kind === "gone" || r.kind === "lost") {
        leg.closeClientId = null; // send the close again below
      }
    } else if (leg.state === "protected" && leg.stopClientId && !openIds.has(leg.stopClientId)) {
      const r = await settle(venue, symbol, leg.stopClientId, leg.lastTrailAt ?? leg.openedAt, now);
      if (r.kind === "filled") {
        finishLeg(record, leg, r.price, "Its stop closed it, keeping the profit.", "stopFilled", now, cfg.safeZone);
        actions.push(`step ${leg.id} closed on its stop at ${r.price}`);
      } else if (r.kind === "gone" || r.kind === "lost") {
        leg.stopClientId = null; // the stop went missing: place it again below
        leg.stopOrderId = null;
      }
    }
  }

  // 2. The exchange is the truth: steps the hedge side no longer holds were closed outside the desk.
  const holding = record.legs.filter((l) => l.state === "open" || l.state === "protected");
  let tracked = holding.reduce((sum, l) => sum + l.qty, 0);
  const onExchange = hedgeLeg?.size ?? 0;
  for (const leg of [...holding].reverse()) {
    if (tracked <= onExchange + rules.qtyStep / 2) break;
    if (leg.stopOrderId) await venue.cancel(symbol, leg.stopOrderId).catch(() => undefined);
    moveLeg(leg, "close", now);
    finishLeg(record, leg, price, "Closed outside the desk.", "done", now, 0);
    tracked -= leg.qty;
    actions.push(`step ${leg.id} was closed outside the desk`);
  }
  archive(record);

  // 3. Follow the trade being hedged.
  const live = liveLegs(record).length;
  if (record.state === "waiting" && main) move(record, "mainOpened", now);
  if (record.state === "watching" && !main) {
    move(record, "mainClosed", now);
    record.mainSide = null;
    record.cycleRealized = 0;
    record.safeZone = null;
  }
  if (record.state === "hedging" && !live) move(record, "legsClosed", now);
  if (record.state === "hedging" && !main) {
    move(record, "mainClosed", now);
    record.unwind = { reason: "The trade being hedged closed.", closeMain: false, detach: false, mainClientId: null };
  }
  save();

  // 4. Unwinding: close every step (and the main trade for the shared target), then settle.
  if (record.state === "unwinding") {
    await unwind(record, venue, rules, price, main, mainSide, hedgeSide, actions, now, save);
    return { key: record.key, state: record.state, actions };
  }
  if (!main || !mainSide || !hedgeSide) return { key: record.key, state: record.state, actions };

  // 5. Do what the rules ask.
  const intents = decideHedge(record, cfg, {
    price, main, now, minQty: rules.minQty, minNotional: rules.minNotional, qtyStep: rules.qtyStep,
  });
  for (const intent of intents) {
    if (intent.do === "clearSafeZone") {
      record.safeZone = null;
      save();
    } else if (intent.do === "unwind") {
      record.unwind = { reason: intent.reason, closeMain: intent.closeMain, detach: false, mainClientId: null };
      move(record, "unwind", now);
      save();
      actions.push(intent.reason);
      await unwind(record, venue, rules, price, main, mainSide, hedgeSide, actions, now, save);
      break;
    } else if (intent.do === "open") {
      // Stop all bots: no new hedge step. Steps already open keep their stops.
      if (isHalted()) {
        record.note = "All bots are stopped, so no new hedge step opens until you resume bots.";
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
        await venue.place({ symbol, side: openSide(hedgeSide), leg: hedgeSide, type: "market", qty: leg.qty, clientId: leg.openClientId });
        const r = await settle(venue, symbol, leg.openClientId, now, now);
        if (r.kind === "filled") {
          leg.qty = r.qty;
          leg.entry = r.price;
          moveLeg(leg, "filled", now);
        }
        record.note = `Step ${intent.level} reached: hedged ${leg.qty} ${symbol}.`;
        actions.push(`opened step ${leg.id} (${leg.qty})`);
      } catch (error) {
        if (isRefusal(error)) {
          moveLeg(leg, "refused", now);
          record.note = `The exchange refused a hedge step: ${(error as Error).message}`;
        }
        // Otherwise the answer was lost: the next tick looks the order up.
      }
      save();
    } else if (intent.do === "protect" || intent.do === "trail") {
      await placeStop(record, intent.legId, roundTo(intent.stop, rules.priceStep), intent.do, venue, hedgeSide, actions, now, save);
    } else if (intent.do === "closeLeg") {
      const leg = record.legs.find((l) => l.id === intent.legId);
      if (leg) await closeLeg(record, leg, intent.reason, venue, hedgeSide, now, save);
    }
  }

  // 6. A protected step whose stop went missing gets it back.
  for (const leg of record.legs) {
    if (leg.state === "protected" && leg.stop && !leg.stopClientId) {
      await placeStop(record, leg.id, leg.stop, "protect", venue, hedgeSide, actions, now, save);
    } else if (leg.state === "closing" && !leg.closeClientId) {
      await closeLeg(record, leg, leg.closedBy ?? "Closing the step.", venue, hedgeSide, now, save);
    }
  }
  archive(record);
  save();
  return { key: record.key, state: record.state, actions };
}

async function placeStop(
  record: HedgeRecord, legId: number, stop: number, kind: "protect" | "trail", venue: LegVenue,
  hedgeSide: LegSide, actions: string[], now: number, save: () => void,
): Promise<void> {
  const leg = record.legs.find((l) => l.id === legId);
  if (!leg || (leg.state !== "open" && leg.state !== "protected")) return;
  const old = leg.stopOrderId;
  const clientId = nextClientId(record);
  save();
  try {
    // A short hedge is closed by buying when price rises back to the stop; a long one by selling on a fall.
    const placed = await venue.place({
      symbol: record.symbol, side: closeSide(hedgeSide), leg: hedgeSide, type: "market", qty: leg.qty, reduceOnly: true,
      trigger: { price: stop, direction: hedgeSide === "short" ? "rise" : "fall" }, clientId,
    });
    leg.stop = stop;
    leg.stopClientId = clientId;
    leg.stopOrderId = placed.orderId;
    if (leg.state === "open") moveLeg(leg, "inProfit", now);
    else {
      moveLeg(leg, "trail", now);
      leg.lastTrailAt = now;
    }
    // The new stop is in place before the old one goes, so the step is never bare.
    if (old) await venue.cancel(record.symbol, old).catch(() => undefined);
    actions.push(`${kind === "trail" ? "moved" : "placed"} the stop on step ${leg.id} at ${stop}`);
  } catch (error) {
    if (isRefusal(error)) {
      // Price may already be through the stop: take the profit at the market instead.
      record.note = `The stop for step ${leg.id} was refused (${(error as Error).message}); closing the step instead.`;
      await closeLeg(record, leg, "Its stop could not be placed, so it was closed to keep the profit.", venue, hedgeSide, now, save);
    }
  }
  save();
}

async function closeLeg(record: HedgeRecord, leg: HedgeLeg, reason: string, venue: LegVenue, hedgeSide: LegSide, now: number, save: () => void): Promise<void> {
  if (leg.state === "open" || leg.state === "protected") moveLeg(leg, "close", now);
  if (leg.state !== "closing" || leg.closeClientId) return;
  leg.closeClientId = nextClientId(record);
  leg.closedBy = reason;
  leg.closedAt = now;
  save();
  if (leg.stopOrderId) {
    await venue.cancel(record.symbol, leg.stopOrderId).catch(() => undefined);
    leg.stopOrderId = null;
  }
  try {
    await venue.place({ symbol: record.symbol, side: closeSide(hedgeSide), leg: hedgeSide, type: "market", qty: leg.qty, reduceOnly: true, clientId: leg.closeClientId });
  } catch (error) {
    if (isRefusal(error)) leg.closeClientId = null; // try again next round
  }
  save();
}

async function unwind(
  record: HedgeRecord, venue: LegVenue, rules: LegRules, price: number, main: MainTrade | null,
  mainSide: LegSide | null, hedgeSide: LegSide | null, actions: string[], now: number, save: () => void,
): Promise<void> {
  const plan = record.unwind ?? { reason: "Closing the hedge.", closeMain: false, detach: false, mainClientId: null };
  record.unwind = plan;
  if (hedgeSide) {
    for (const leg of liveLegs(record)) {
      if (leg.state === "opening") continue; // settled next round
      await closeLeg(record, leg, plan.reason, venue, hedgeSide, now, save);
    }
  }
  if (plan.closeMain && main && mainSide && !plan.mainClientId) {
    plan.mainClientId = nextClientId(record);
    save();
    try {
      await venue.place({ symbol: record.symbol, side: closeSide(mainSide), leg: mainSide, type: "market", qty: floorTo(main.size, rules.qtyStep), reduceOnly: true, clientId: plan.mainClientId });
      actions.push("closed the main trade with the hedge");
    } catch (error) {
      if (isRefusal(error)) plan.mainClientId = null;
    }
  }
  // Settle: every step closed and, when asked, the main trade gone.
  archive(record);
  if (liveLegs(record).length) { save(); return; }
  const mainGone = !main || (plan.closeMain && plan.mainClientId !== null);
  record.note = plan.reason;
  record.unwind = null;
  if (plan.detach) {
    move(record, "unwoundDetach", now);
    record.mainSide = null;
  } else if (mainGone) {
    move(record, "unwoundNoMain", now);
    record.mainSide = null;
  } else {
    move(record, "unwoundKeepMain", now);
  }
  if (record.state !== "watching") {
    record.cycleRealized = 0;
    record.safeZone = null;
  }
  void price;
  save();
}

/* ------------------------------------------------------------ commands */

export class HedgeCommandRefused extends Error {}

/** Start hedging a pair. The pair is switched to hedge mode when it can be. */
export async function attachHedge(ctx: string, symbol: string, venue: LegVenue, store: HedgeStore, now: number): Promise<HedgeRecord> {
  const key = hedgeKey(ctx, symbol);
  const record = store.get(key) ?? newHedgeRecord(ctx, symbol, hedgeId(ctx, symbol), now);
  if (record.state !== "off") return record;
  if (!(await venue.rules(symbol))) throw new HedgeCommandRefused(`${symbol} is not a pair this exchange trades.`);
  if ((await venue.mode(symbol).catch(() => "hedge")) !== "hedge") {
    try {
      await venue.useHedgeMode(symbol);
    } catch (error) {
      throw new HedgeCommandRefused(
        `${symbol} is in one-way mode, and the exchange only switches a pair to hedge mode (both sides) when nothing is open on it. ` +
        `Close the trade, start hedging, then open the trade again. (${(error as Error).message})`,
      );
    }
  }
  move(record, "attach", now);
  record.attachedAt = now;
  record.mainSide = null;
  record.note = "Waiting for a trade on this pair.";
  record.updatedAt = now;
  store.put(key, record);
  return record;
}

/** Stop hedging: closes any open steps first, never the main trade. */
export function detachHedge(record: HedgeRecord, store: HedgeStore, now: number): HedgeRecord {
  if (record.state === "off") return record;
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
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export async function runHedgesOnce(options: HedgeRunnerOptions): Promise<Map<string, HedgeReport | { error: string }>> {
  const now = options.now ?? Date.now;
  const results = new Map<string, HedgeReport | { error: string }>();
  const byCtx = new Map<string, HedgeRecord[]>();
  for (const record of options.store.all()) {
    if (record.state === "off") continue;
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
        record.note = `Could not read ${record.symbol} from the exchange: ${(error as Error).message}`;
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
