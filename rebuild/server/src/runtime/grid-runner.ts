/**
 * Runs grids on the exchange.
 *
 * Each `tickGrid` call reads the pair (both sides and the open orders) and
 * moves every cell one safe step along `GRID_CELL`, and the grid along `GRID`.
 *
 * Restart-safe like the other runners: every order carries an id made from
 * the grid's id and a counter, the record is written before an order is sent,
 * and an order that is no longer open is looked up by that id to learn whether
 * it filled, rather than guessed at.
 */

import { createHash, randomBytes } from "node:crypto";
import { step } from "../domain/lifecycle.ts";
import {
  GRID, GRID_CELL, cellQty, gridPnlStop, gridTrailPlan, planCells, stopLines,
  type CellEvent, type CellState, type GridEvent, type GridSpec, type GridState, type GridTrail,
} from "../domain/grid-engine.ts";
import {
  closeSide, floorTo, isRefusal, openSide, roundTo,
  type LegOrder, type LegRules, type LegSide, type LegVenue,
} from "./leg-venue.ts";
import { sharedFileStore, type KeyedStore } from "./json-store.ts";
import { oneAtATime } from "./one-at-a-time.ts";

export interface GridCell {
  index: number;
  kind: LegSide;
  entry: number;
  exit: number;
  qty: number;
  state: CellState;
  /** The order the cell is waiting on now. */
  clientId: string | null;
  orderId: string | null;
  sentAt: number | null;
  /** Fill price while holding. */
  held: number | null;
  /** Coins held when its order filled only in part; the step's full size otherwise. */
  heldQty?: number | null;
  trips: number;
  profit: number;
  failures: number;
}

export interface GridRecord {
  id: string;
  ctx: string;
  symbol: string;
  name: string;
  spec: GridSpec;
  state: GridState;
  cells: GridCell[];
  trail?: GridTrail;
  /** A resting entry being cancelled before shifting the range. */
  trailDrop?: { index: number; clientId: string };
  orders: number;
  startPrice: number | null;
  /** The market order that fills the cells a long or short grid holds from the start. */
  seed: { clientId: string; leg: LegSide; qty: number; cells: number[]; sentAt: number; done: boolean } | null;
  setupDone: boolean;
  /** Profit from finished round trips, before fees. */
  profit: number;
  /** Keep lifetime results visible, but apply limits to the current run. */
  cycleBaseProfit?: number;
  trips: number;
  /** While stopping: the closing orders, by side. */
  closing: Partial<Record<LegSide, {
    clientId: string; qty: number; sentAt: number; done: boolean;
    /** Coins closed so far on this side. */
    closed?: number;
    /** Why the exchange refused to close it. */
    refused?: string;
  }>>;
  /** Since when the exchange has held less than the filled steps. Believed only when a second round sees it too. */
  shortSince?: number | null;
  stopReason: string | null;
  note: string | null;
  createdAt: number;
  updatedAt: number;
  history: { state: GridState; at: number }[];
}

export type GridStore = KeyedStore<GridRecord>;

export function gridStoreFor(dataFile: string): GridStore {
  return sharedFileStore<GridRecord>(dataFile, "grids.json");
}

const LOST_AFTER_MS = 20_000;
const HALTED = "All bots are stopped: the grid only closes what it holds until you resume bots.";
const REFUSED = "The exchange refused step";
/** Orders a grid may send in one round, so a big grid never floods the exchange. */
const ORDERS_PER_TICK = 20;

export interface GridReport {
  readonly id: string;
  readonly state: GridState;
  readonly actions: string[];
}

export function newGridRecord(ctx: string, spec: GridSpec, name: string, now: number): GridRecord {
  const id = createHash("sha256").update(`${ctx}|${spec.symbol}|${now}|${randomBytes(4).toString("hex")}`).digest("hex").slice(0, 6);
  return {
    id, ctx, symbol: spec.symbol, name: name || `${spec.symbol} grid`, spec, state: "starting", cells: [], orders: 0,
    startPrice: null, seed: null, setupDone: false, profit: 0, trips: 0, closing: {}, stopReason: null,
    note: "Placing its orders.", createdAt: now, updatedAt: now, history: [{ state: "starting", at: now }],
  };
}

export function gridMove(record: GridRecord, event: GridEvent, now: number): void {
  const next = step(GRID, record.state, event);
  if (next === record.state) return;
  record.state = next;
  record.history = [...record.history.slice(-40), { state: next, at: now }];
}

function cellMove(cell: GridCell, event: CellEvent): void {
  cell.state = step(GRID_CELL, cell.state, event);
}

function nextClientId(record: GridRecord): string {
  record.orders += 1;
  return `tg-${record.id}-${record.orders.toString(36)}`;
}

/** Whether an order id belongs to this grid. */
export function ownsOrder(record: GridRecord, clientId: string): boolean {
  return clientId.startsWith(`tg-${record.id}-`);
}

async function settle(venue: LegVenue, symbol: string, clientId: string, sentAt: number, now: number) {
  const found = await venue.lookup(symbol, clientId, sentAt > 0 ? sentAt : undefined);
  if (!found) return now - sentAt > LOST_AFTER_MS ? ({ kind: "lost" } as const) : ({ kind: "wait" } as const);
  if (found.status === "filled" || (found.status === "gone" && found.filledQty > 0)) {
    return { kind: "filled", qty: found.filledQty, price: found.avgPrice } as const;
  }
  if (found.status === "gone") return { kind: "gone" } as const;
  return { kind: "wait" } as const;
}

/** Coins the grid holds on each side, from its own cells. */
export function heldBySide(record: GridRecord): Record<LegSide, number> {
  const out: Record<LegSide, number> = { long: 0, short: 0 };
  for (const cell of record.cells) if (cell.state === "holding" || cell.state === "exiting") out[cell.kind] += holds(cell);
  return out;
}

function holds(cell: GridCell): number {
  return cell.heldQty ?? cell.qty;
}

/** A step's entry filled, perhaps only in part. */
function bookEntry(cell: GridCell, qty: number, price: number, rules: LegRules): void {
  cellMove(cell, "entryFilled");
  cell.held = price;
  cell.heldQty = qty < cell.qty - rules.qtyStep / 2 ? floorTo(qty, rules.qtyStep) : null;
}

/** A step's exit filled. A part leaves the step holding the rest. Answers what it made. */
function bookExit(record: GridRecord, cell: GridCell, qty: number, price: number, rules: LegRules): number {
  const had = holds(cell);
  const part = qty < had - rules.qtyStep / 2;
  const gain = (cell.kind === "long" ? price - (cell.held ?? cell.entry) : (cell.held ?? cell.entry) - price) * (part ? qty : had);
  cell.profit += gain;
  record.profit += gain;
  if (part) {
    cellMove(cell, "exitGone");
    cell.heldQty = roundTo(had - qty, rules.qtyStep);
    return gain;
  }
  cellMove(cell, "exitFilled");
  cell.trips += 1;
  record.trips += 1;
  cell.held = null;
  cell.heldQty = null;
  return gain;
}

/** The starting order filled: share it out over its steps. Any it did not reach stay ready and place their own entry. */
function bookSeed(record: GridRecord, seed: NonNullable<GridRecord["seed"]>, qty: number, price: number, rules: LegRules): void {
  let left = qty;
  for (const cell of record.cells) {
    if (!seed.cells.includes(cell.index) || cell.state !== "ready") continue;
    if (left < rules.qtyStep / 2) break;
    bookEntry(cell, Math.min(left, cell.qty), price, rules);
    left -= holds(cell);
  }
}

/** Plan the cells at today's price, on the exchange's steps. */
export function planGrid(record: GridRecord, rules: LegRules, price: number): string | null {
  const plan = planCells(record.spec, price);
  if (!plan.length) return "The range does not leave any step to trade at today's price.";
  const cells: GridCell[] = [];
  for (const p of plan) {
    const entry = roundTo(p.entry, rules.priceStep);
    const exit = roundTo(p.exit, rules.priceStep);
    const qty = floorTo(cellQty(record.spec, p.entry), rules.qtyStep);
    if (qty < rules.minQty || (rules.minNotional && qty * entry < rules.minNotional)) {
      return `Each step's order (${qty} ${record.symbol} at ${entry}) is under the exchange's smallest order. Raise the USDT per step or use fewer lines.`;
    }
    if (entry === exit) return "Two lines land on the same price on this pair. Use fewer lines or a wider range.";
    cells.push({
      index: p.index, kind: p.kind, entry, exit, qty, state: "ready", clientId: null, orderId: null,
      sentAt: null, held: null, trips: 0, profit: 0, failures: 0,
    });
  }
  record.cells = cells;
  record.startPrice = price;
  const seeded = plan.filter((p) => p.seed).map((p) => p.index);
  if (seeded.length) {
    const leg = plan.find((p) => p.seed)!.kind;
    const qty = floorTo(cells.filter((c) => seeded.includes(c.index)).reduce((s, c) => s + c.qty, 0), rules.qtyStep);
    record.seed = { clientId: "", leg, qty, cells: seeded, sentAt: 0, done: false };
  } else {
    record.seed = null;
  }
  return null;
}

/**
 * One safe step for one grid. Throws only for a read failure; an exchange
 * refusal is written on the record as a note. Rounds on the same record never
 * overlap.
 */
export function tickGrid(record: GridRecord, venue: LegVenue, store: GridStore, now: number, halted: boolean | (() => boolean) = false): Promise<GridReport> {
  return oneAtATime(record, () => gridRound(record, venue, store, now, halted));
}

async function gridRound(record: GridRecord, venue: LegVenue, store: GridStore, now: number, halted: boolean | (() => boolean)): Promise<GridReport> {
  // Read live: Stop all bots can be pressed while this tick waits on the exchange.
  const isHalted = typeof halted === "function" ? halted : () => halted;
  const actions: string[] = [];
  const save = () => { record.updatedAt = now; store.put(record.id, record); };
  const symbol = record.symbol;
  if (record.state === "stopped" || record.state === "deleted") return { id: record.id, state: record.state, actions };
  const rules = await venue.rules(symbol);
  if (!rules) throw new Error(`${symbol} is not a pair this exchange trades.`);
  const [price, legs, orders] = await Promise.all([venue.price(symbol), venue.legs(symbol), venue.openOrders(symbol)]);
  const open = new Map<string, LegOrder>(orders.filter((o) => ownsOrder(record, o.clientId)).map((o) => [o.clientId, o]));

  if (record.state === "stopping") {
    await stopNow(record, venue, rules, legs, open, actions, now, save);
    return { id: record.id, state: record.state, actions };
  }

  // Stop all bots: a grid that has not placed anything yet waits; nothing new is bought or sold.
  if (record.state === "starting" && isHalted() && !record.seed?.clientId) {
    record.note = "All bots are stopped. The grid starts when you resume bots.";
    save();
    return { id: record.id, state: record.state, actions };
  }

  if (record.state === "starting") {
    try {
      if (!record.setupDone) {
        await venue.useHedgeMode(symbol);
        await venue.setLeverage(symbol, record.spec.leverage);
        record.setupDone = true;
        save();
      }
    } catch (error) {
      gridMove(record, "problem", now);
      record.note = `The exchange refused the grid's setup: ${(error as Error).message}`;
      save();
      return { id: record.id, state: record.state, actions };
    }
    // Stopped by the person while the exchange was answering: buy nothing.
    if ((record.state as GridState) !== "starting") return { id: record.id, state: record.state, actions };
    if (!record.cells.length) {
      const problem = planGrid(record, rules, price);
      if (problem) {
        gridMove(record, "problem", now);
        record.note = problem;
        save();
        return { id: record.id, state: record.state, actions };
      }
      save();
    }
    const seed = record.seed;
    if (seed && !seed.done) {
      if (!seed.clientId) {
        if (isHalted()) {
          record.note = "All bots are stopped. The grid starts when you resume bots.";
          save();
          return { id: record.id, state: record.state, actions };
        }
        seed.clientId = nextClientId(record);
        seed.sentAt = now;
        save();
        try {
          await venue.place({ symbol, side: openSide(seed.leg), leg: seed.leg, type: "market", qty: seed.qty, clientId: seed.clientId });
          actions.push(`bought the grid's starting ${seed.leg} of ${seed.qty}`);
        } catch (error) {
          if (isRefusal(error)) {
            gridMove(record, "problem", now);
            record.note = `The exchange refused the grid's starting order: ${(error as Error).message}`;
            save();
            return { id: record.id, state: record.state, actions };
          }
        }
      }
      const r = await settle(venue, symbol, seed.clientId, seed.sentAt, now);
      if (r.kind === "wait") { save(); return { id: record.id, state: record.state, actions }; }
      if (r.kind !== "filled") {
        gridMove(record, "problem", now);
        record.note = "The grid's starting order did not fill.";
        save();
        return { id: record.id, state: record.state, actions };
      }
      seed.done = true;
      bookSeed(record, seed, r.qty, r.price, rules);
      save();
    }
    if ((record.state as GridState) !== "starting") return { id: record.id, state: record.state, actions };
    gridMove(record, "placed", now);
    record.note = "Running.";
    save();
  }

  // Stop all bots: before anything else (a grid waiting for you too), take down resting entry orders so nothing new fills; exits stay.
  if (isHalted() && (record.state === "running" || record.state === "attention")) {
    for (const cell of record.cells) {
      if (cell.state !== "entering" || !cell.clientId) continue;
      const order = open.get(cell.clientId);
      if (order) {
        await venue.cancel(symbol, order.orderId).catch(() => undefined);
        actions.push(`took down step ${cell.index}'s entry while bots are stopped`);
      }
    }
    if (record.state === "running") record.note = HALTED;
  } else if (record.state === "running" && (record.note === HALTED || (record.note?.startsWith(REFUSED) && !record.cells.some((c) => c.failures)))) {
    record.note = "Running.";
  }

  if (record.state !== "running" && record.state !== "attention") return { id: record.id, state: record.state, actions };

  // The stop beyond the range. A grid waiting for you keeps it: what it holds has no other stop.
  const lines = stopLines(record.spec, record.trail);
  if (lines && (price <= lines.low || price >= lines.high)) {
    record.stopReason = price <= lines.low
      ? `Price fell ${record.spec.stopPct}% below the range, so the grid stopped and closed.`
      : `Price rose ${record.spec.stopPct}% above the range, so the grid stopped and closed.`;
    gridMove(record, "stopLine", now);
    record.note = record.stopReason;
    save();
    await stopNow(record, venue, rules, legs, open, actions, now, save);
    return { id: record.id, state: record.state, actions };
  }

  if (record.state !== "running") return { id: record.id, state: record.state, actions };

  // 1. Settle every order that is no longer resting: did it fill, or is it gone?
  const settleCell = async (cell: GridCell) => {
    const r = cell.clientId ? await settle(venue, symbol, cell.clientId, cell.sentAt ?? now, now) : ({ kind: "gone" } as const);
    const dropping = record.trailDrop?.clientId === cell.clientId;
    if (r.kind === "wait" || (dropping && r.kind === "lost")) return;
    if (cell.state === "entering") {
      if (r.kind === "filled") {
        bookEntry(cell, r.qty, r.price, rules);
        actions.push(`step ${cell.index} filled at ${r.price}`);
      } else {
        cellMove(cell, "entryGone");
      }
    } else if (r.kind === "filled") {
      const gain = bookExit(record, cell, r.qty, r.price, rules);
      actions.push(`step ${cell.index} took ${gain.toFixed(4)} USDT`);
    } else {
      cellMove(cell, "exitGone");
    }
    cell.clientId = null;
    cell.orderId = null;
    if (dropping) delete record.trailDrop;
    save();
  };
  for (const cell of record.cells) {
    if (cell.state !== "entering" && cell.state !== "exiting") continue;
    if (cell.clientId && open.has(cell.clientId)) continue;
    await settleCell(cell);
  }

  const liveFills: Record<LegSide, number> = { long: 0, short: 0 };
  let partialPnl = 0;
  let completePnl = true;
  for (const cell of record.cells) {
    const resting = cell.clientId ? open.get(cell.clientId) : undefined;
    if (!resting || !(resting.filled > 0)) continue;
    const entering = cell.state === "entering";
    if (!entering && cell.state !== "exiting") continue;
    if (resting.leg !== cell.kind || resting.side !== (entering ? openSide(cell.kind) : closeSide(cell.kind)) || resting.reduceOnly === entering) {
      completePnl = false;
      continue;
    }
    const fill = await venue.lookup(symbol, resting.clientId, cell.sentAt ?? undefined).catch(() => null);
    if (!fill || fill.orderId !== resting.orderId || !(fill.filledQty >= resting.filled && fill.filledQty <= resting.qty) || !(fill.avgPrice > 0)) {
      completePnl = false;
      continue;
    }
    const sign = cell.kind === "long" ? 1 : -1;
    liveFills[cell.kind] += entering ? fill.filledQty : -fill.filledQty;
    partialPnl += sign * (entering ? price - fill.avgPrice : fill.avgPrice - price) * fill.filledQty;
  }

  // 2. The exchange is the truth: if it holds less than the grid's filled steps, someone closed part of it.
  const shortSide = async () => {
    const fresh = await venue.legs(symbol);
    const held = heldBySide(record);
    for (const side of ["long", "short"] as const) {
      const onExchange = fresh.find((l) => l.side === side)?.size ?? 0;
      const expected = held[side] + liveFills[side];
      if (expected > onExchange + rules.qtyStep / 2) return { side, onExchange, held: expected };
    }
    return null;
  };
  let short = await shortSide();
  if (short) {
    // An exit that was resting when this round began may have filled since: ask before concluding anything.
    for (const cell of record.cells) if (cell.state === "exiting") await settleCell(cell);
    short = await shortSide();
  }
  if (short && !record.shortSince) {
    // One read can lag behind a fill. Believe it when the next round says the same.
    record.shortSince = now;
    save();
    return { id: record.id, state: record.state, actions };
  }
  record.shortSince = null;
  if (short && (record.state as GridState) === "running") {
    gridMove(record, "problem", now);
    record.note = `The exchange holds ${short.onExchange} ${symbol} ${short.side}, less than the ${short.held} the grid's filled steps hold. Part of it was closed outside the grid. Stop the grid and start it again, or open the missing part again and carry on.`;
    save();
    return { id: record.id, state: record.state, actions };
  }

  const pnl = record.cells.reduce((sum, cell) => sum + (cell.held === null ? 0
    : (cell.kind === "long" ? price - cell.held : cell.held - price) * holds(cell)), record.profit - (record.cycleBaseProfit ?? 0) + partialPnl);
  const pnlStop = completePnl ? gridPnlStop(record.spec, pnl) : null;
  if (pnlStop) {
    record.stopReason = pnlStop;
    gridMove(record, "stopLine", now);
    record.note = pnlStop;
    save();
    await stopNow(record, venue, rules, legs, open, actions, now, save);
    return { id: record.id, state: record.state, actions };
  }

  const move = isHalted() ? null : gridTrailPlan(record.spec, price, record.trail);
  if (move) {
    const entry = roundTo(move.cell.entry, rules.priceStep);
    const exit = roundTo(move.cell.exit, rules.priceStep);
    const qty = floorTo(cellQty(record.spec, entry), rules.qtyStep);
    const resting = move.cell.kind === "long" ? entry < price : entry > price;
    const drop = record.cells.find((cell) => cell.index === move.drop);
    if (resting && entry !== exit && qty > 0 && qty >= rules.minQty && (!rules.minNotional || qty * entry >= rules.minNotional)) {
      if (drop?.state === "entering" && drop.clientId) {
        const order = open.get(drop.clientId);
        if (order && !order.reduceOnly && order.leg === drop.kind && order.side === openSide(drop.kind)) {
          record.trailDrop = { index: drop.index, clientId: drop.clientId };
          save();
          await venue.cancel(symbol, order.orderId).catch(() => undefined);
        }
      } else if ((!drop || drop.state === "ready") && !record.trailDrop) {
        if (drop) record.cells = record.cells.filter((cell) => cell !== drop);
        record.cells.push({ index: move.cell.index, kind: move.cell.kind, entry, exit, qty, state: "ready",
          clientId: null, orderId: null, sentAt: null, held: null, trips: 0, profit: 0, failures: 0 });
        record.trail = move.next;
        actions.push(`moved the grid range one step ${move.cell.kind === "short" ? "up" : "down"}`);
        save();
      }
    }
  }

  // 3. Place what each step is missing: an entry when ready, an exit when holding.
  let sent = 0;
  for (const cell of record.cells) {
    // The person can stop the grid while its orders are going in.
    if (sent >= ORDERS_PER_TICK || (record.state as GridState) !== "running") break;
    if (cell.state !== "ready" && cell.state !== "holding") continue;
    if (cell.state === "ready" && isHalted()) continue;
    const entering = cell.state === "ready";
    cell.clientId = nextClientId(record);
    cell.sentAt = now;
    // Written down as sent before it is, so a crash here looks the order up instead of sending another.
    cellMove(cell, entering ? "entryPlaced" : "exitPlaced");
    save();
    sent += 1;
    try {
      const placed = await venue.place({
        symbol, leg: cell.kind, type: "limit", qty: entering ? cell.qty : holds(cell), clientId: cell.clientId,
        side: entering ? openSide(cell.kind) : closeSide(cell.kind),
        price: entering ? cell.entry : cell.exit,
        ...(entering ? {} : { reduceOnly: true }),
      });
      cell.orderId = placed.orderId;
      cell.failures = 0;
    } catch (error) {
      if (isRefusal(error)) {
        cellMove(cell, entering ? "entryGone" : "exitGone");
        cell.clientId = null;
        cell.failures += 1;
        record.note = `${REFUSED} ${cell.index}'s order: ${(error as Error).message}`;
        if (cell.failures >= 3 && (record.state as GridState) === "running") {
          gridMove(record, "problem", now);
          save();
          return { id: record.id, state: record.state, actions };
        }
      }
      // Otherwise the answer was lost and the order may exist: it is looked up next round.
    }
    save();
  }
  return { id: record.id, state: record.state, actions };
}

/** Cancel the grid's orders, then close what its steps hold, then rest. */
async function stopNow(
  record: GridRecord, venue: LegVenue, rules: LegRules, seenLegs: { side: LegSide; size: number }[],
  open: Map<string, LegOrder>, actions: string[], now: number, save: () => void,
): Promise<void> {
  for (const order of open.values()) {
    await venue.cancel(record.symbol, order.orderId).catch(() => undefined);
  }
  // A starting market order may still be in flight: what it bought is the grid's to close.
  let filledSince = false;
  const seed = record.seed;
  if (seed && !seed.done && seed.clientId) {
    const r = await settle(venue, record.symbol, seed.clientId, seed.sentAt, now);
    if (r.kind === "wait") { save(); return; }
    seed.done = true;
    if (r.kind === "filled") {
      filledSince = true;
      bookSeed(record, seed, r.qty, r.price, rules);
    }
  }
  // A cell's order may have filled before the cancel arrived: settle each one first.
  let unsettled = false;
  for (const cell of record.cells) {
    if ((cell.state !== "entering" && cell.state !== "exiting") || !cell.clientId) continue;
    const r = await settle(venue, record.symbol, cell.clientId, cell.sentAt ?? now, now);
    // Still resting, or not known yet: it could fill after the close, so it is asked again next round.
    if (r.kind === "wait") { unsettled = true; continue; }
    if (r.kind === "filled") {
      if (cell.state === "entering") bookEntry(cell, r.qty, r.price, rules);
      else bookExit(record, cell, r.qty, r.price, rules);
      filledSince = true;
    } else {
      cellMove(cell, cell.state === "entering" ? "entryGone" : "exitGone");
    }
    cell.clientId = null;
    save();
  }
  if (unsettled) { save(); return; }
  // Anything that filled since the first read is on the exchange now: size the close from a fresh read.
  let legs = filledSince ? await venue.legs(record.symbol) : seenLegs;
  const held = heldBySide(record);
  let pending = false;
  for (const side of ["long", "short"] as const) {
    const close = record.closing[side];
    if (close?.refused) continue;
    if (close && !close.done) {
      const r = await settle(venue, record.symbol, close.clientId, close.sentAt, now);
      if (r.kind === "wait") { pending = true; continue; }
      close.done = true;
      if (r.kind === "filled") {
        close.closed = (close.closed ?? 0) + r.qty;
        actions.push(`closed the grid's ${side} of ${r.qty} at ${r.price}`);
      }
      save();
      legs = await venue.legs(record.symbol);
    }
    // Lost, cancelled or filled in part: whatever is left is closed with another order.
    const closed = close?.closed ?? 0;
    const onExchange = legs.find((l) => l.side === side)?.size ?? 0;
    const qty = floorTo(Math.min(held[side] - closed, onExchange), rules.qtyStep);
    if (qty <= 0) continue;
    const clientId = nextClientId(record);
    record.closing[side] = { clientId, qty, sentAt: now, done: false, closed };
    save();
    try {
      await venue.place({ symbol: record.symbol, side: closeSide(side), leg: side, type: "market", qty, reduceOnly: true, clientId });
      pending = true;
    } catch (error) {
      if (!isRefusal(error)) { pending = true; continue; } // the answer was lost: looked up next round
      // Refused because nothing is left there is not "still open": read the pair again before saying so.
      const left = (await venue.legs(record.symbol)).find((l) => l.side === side)?.size ?? 0;
      record.closing[side] = { clientId, qty, sentAt: now, done: true, closed, ...(left > 0 ? { refused: (error as Error).message } : {}) };
    }
  }
  if (pending) { save(); return; }
  for (const cell of record.cells) if (cell.state !== "stopped") cellMove(cell, "stop");
  gridMove(record, "flat", now);
  // Never say "closed" about a side the exchange refused to close.
  const refused = (["long", "short"] as const).filter((side) => record.closing[side]?.refused)
    .map((side) => `Closing the grid's ${side} was refused: ${record.closing[side]!.refused}. It is still open on the exchange: close it from Positions.`).join(" ");
  record.note = refused || record.stopReason || "Stopped. Its orders are cancelled and what it held is closed.";
  save();
}

/* ------------------------------------------------------------ commands */

export function stopGrid(record: GridRecord, store: GridStore, now: number, reason: string): void {
  gridMove(record, "stop", now);
  record.stopReason = reason;
  record.note = "Stopping: cancelling its orders and closing what it holds.";
  record.updatedAt = now;
  store.put(record.id, record);
}

/** Start a stopped grid again from today's price, or carry on after a problem. */
export function restartGrid(record: GridRecord, store: GridStore, now: number): void {
  if (record.state === "attention" && !record.cells.length) {
    // It stopped at its setup, before any step was planned: begin again, or it would run with nothing to trade.
    gridMove(record, "retry", now);
    record.note = "Placing its orders.";
  } else if (record.state === "attention") {
    gridMove(record, "resolved", now);
    record.shortSince = null;
    for (const cell of record.cells) cell.failures = 0;
    record.note = "Running again.";
  } else {
    gridMove(record, "restart", now);
    record.cells = [];
    record.cycleBaseProfit = record.profit;
    delete record.trail;
    delete record.trailDrop;
    record.seed = null;
    record.setupDone = false;
    record.closing = {};
    record.stopReason = null;
    record.note = "Placing its orders.";
  }
  record.updatedAt = now;
  store.put(record.id, record);
}

/* -------------------------------------------------------------- runner */

export let gridRunnerActive = false;

export interface GridRunnerOptions {
  readonly venueFor: (ctx: string) => LegVenue | null;
  readonly store: GridStore;
  /** Stop all bots: no new entries while true. */
  readonly halted?: () => boolean;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export async function runGridsOnce(options: GridRunnerOptions): Promise<Map<string, GridReport | { error: string }>> {
  const now = options.now ?? Date.now;
  const results = new Map<string, GridReport | { error: string }>();
  const byCtx = new Map<string, GridRecord[]>();
  for (const record of options.store.all()) {
    if (record.state === "stopped" || record.state === "deleted") continue;
    byCtx.set(record.ctx, [...(byCtx.get(record.ctx) ?? []), record]);
  }
  await Promise.all([...byCtx].map(async ([ctx, records]) => {
    const venue = options.venueFor(ctx);
    for (const record of records) {
      if (!venue) {
        results.set(record.id, { error: "This market has no exchange key the desk can use." });
        continue;
      }
      try {
        const report = await tickGrid(record, venue, options.store, now(), options.halted ?? false);
        results.set(record.id, report);
        if (report.actions.length) options.log?.(`${record.id}: ${report.actions.join("; ")}`);
      } catch (error) {
        results.set(record.id, { error: (error as Error).message });
      }
    }
  }));
  return results;
}

export function startGridRunner(options: GridRunnerOptions & { intervalMs?: number }): () => void {
  let stopped = false;
  gridRunnerActive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const round = async () => {
    if (stopped) return;
    try {
      await runGridsOnce(options);
    } catch (error) {
      options.log?.(`grid round failed: ${(error as Error).message}`);
    } finally {
      if (!stopped) { timer = setTimeout(round, options.intervalMs ?? 4000); timer.unref?.(); }
    }
  };
  timer = setTimeout(round, 0);
  timer.unref?.();
  return () => { stopped = true; gridRunnerActive = false; if (timer) clearTimeout(timer); };
}
