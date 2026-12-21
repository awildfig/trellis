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
  GRID, GRID_CELL, cellQty, planCells, stopLines,
  type CellEvent, type CellState, type GridEvent, type GridSpec, type GridState,
} from "../domain/grid-engine.ts";
import {
  closeSide, floorTo, isRefusal, openSide, roundTo,
  type LegOrder, type LegRules, type LegSide, type LegVenue,
} from "./leg-venue.ts";
import { sharedFileStore, type KeyedStore } from "./json-store.ts";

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
  orders: number;
  startPrice: number | null;
  /** The market order that fills the cells a long or short grid holds from the start. */
  seed: { clientId: string; leg: LegSide; qty: number; cells: number[]; sentAt: number; done: boolean } | null;
  setupDone: boolean;
  /** Profit from finished round trips, before fees. */
  profit: number;
  trips: number;
  /** While stopping: the closing orders, by side. */
  closing: Partial<Record<LegSide, { clientId: string; qty: number; sentAt: number; done: boolean }>>;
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
  for (const cell of record.cells) if (cell.state === "holding" || cell.state === "exiting") out[cell.kind] += cell.qty;
  return out;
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
      index: p.index, kind: p.kind, entry, exit, qty, state: p.seed ? "ready" : "ready", clientId: null, orderId: null,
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
 * refusal is written on the record as a note.
 */
export async function tickGrid(record: GridRecord, venue: LegVenue, store: GridStore, now: number, halted: boolean | (() => boolean) = false): Promise<GridReport> {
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
      // Share the fill out over the seeded cells, at the price it filled.
      for (const cell of record.cells) {
        if (!seed.cells.includes(cell.index)) continue;
        cellMove(cell, "entryFilled");
        cell.held = r.price;
      }
    }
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
    if (record.state === "running") record.note = "All bots are stopped: the grid only closes what it holds until you resume bots.";
  }

  if (record.state !== "running") return { id: record.id, state: record.state, actions };

  // The stop beyond the range.
  const lines = stopLines(record.spec);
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

  // 1. Settle every order that is no longer resting: did it fill, or is it gone?
  for (const cell of record.cells) {
    if (cell.state !== "entering" && cell.state !== "exiting") continue;
    if (cell.clientId && open.has(cell.clientId)) continue;
    const r = cell.clientId ? await settle(venue, symbol, cell.clientId, cell.sentAt ?? now, now) : ({ kind: "gone" } as const);
    if (r.kind === "wait") continue;
    if (cell.state === "entering") {
      if (r.kind === "filled") {
        cellMove(cell, "entryFilled");
        cell.held = r.price;
        actions.push(`step ${cell.index} filled at ${r.price}`);
      } else {
        cellMove(cell, "entryGone");
      }
    } else if (r.kind === "filled") {
      cellMove(cell, "exitFilled");
      const gain = (cell.kind === "long" ? r.price - (cell.held ?? cell.entry) : (cell.held ?? cell.entry) - r.price) * cell.qty;
      cell.trips += 1;
      cell.profit += gain;
      cell.held = null;
      record.trips += 1;
      record.profit += gain;
      actions.push(`step ${cell.index} took ${gain.toFixed(4)} USDT`);
    } else {
      cellMove(cell, "exitGone");
    }
    cell.clientId = null;
    cell.orderId = null;
    save();
  }

  // 2. The exchange is the truth: if it holds less than the grid's filled steps, someone closed part of it.
  const held = heldBySide(record);
  const fresh = await venue.legs(symbol);
  for (const side of ["long", "short"] as const) {
    const onExchange = fresh.find((l) => l.side === side)?.size ?? 0;
    if (held[side] > onExchange + rules.qtyStep / 2) {
      gridMove(record, "problem", now);
      record.note = `The exchange holds ${onExchange} ${symbol} ${side}, less than the ${held[side]} the grid's filled steps hold. Part of it was closed outside the grid. Stop the grid, or carry on once you have checked.`;
      save();
      return { id: record.id, state: record.state, actions };
    }
  }

  // 3. Place what each step is missing: an entry when ready, an exit when holding.
  let sent = 0;
  for (const cell of record.cells) {
    if (sent >= ORDERS_PER_TICK) break;
    if (cell.state !== "ready" && cell.state !== "holding") continue;
    if (cell.state === "ready" && isHalted()) continue;
    const entering = cell.state === "ready";
    cell.clientId = nextClientId(record);
    cell.sentAt = now;
    save();
    sent += 1;
    try {
      const placed = await venue.place({
        symbol, leg: cell.kind, type: "limit", qty: cell.qty, clientId: cell.clientId,
        side: entering ? openSide(cell.kind) : closeSide(cell.kind),
        price: entering ? cell.entry : cell.exit,
        ...(entering ? {} : { reduceOnly: true }),
      });
      cell.orderId = placed.orderId;
      cell.failures = 0;
      cellMove(cell, entering ? "entryPlaced" : "exitPlaced");
    } catch (error) {
      if (isRefusal(error)) {
        cell.clientId = null;
        cell.failures += 1;
        record.note = `The exchange refused step ${cell.index}'s order: ${(error as Error).message}`;
        if (cell.failures >= 3) {
          gridMove(record, "problem", now);
          save();
          return { id: record.id, state: record.state, actions };
        }
      } else {
        // Lost answer: the order may exist. Look it up next round.
        cellMove(cell, entering ? "entryPlaced" : "exitPlaced");
      }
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
      for (const cell of record.cells) {
        if (!seed.cells.includes(cell.index) || cell.state !== "ready") continue;
        cellMove(cell, "entryFilled");
        cell.held = r.price;
      }
    }
  }
  // A cell's order may have filled before the cancel arrived: settle each one first.
  for (const cell of record.cells) {
    if ((cell.state === "entering" || cell.state === "exiting") && cell.clientId) {
      const r = await settle(venue, record.symbol, cell.clientId, cell.sentAt ?? now, now + LOST_AFTER_MS);
      if (cell.state === "entering" && r.kind === "filled") { cellMove(cell, "entryFilled"); cell.held = r.price; filledSince = true; }
      if (cell.state === "exiting" && r.kind === "filled") {
        cellMove(cell, "exitFilled");
        const gain = (cell.kind === "long" ? r.price - (cell.held ?? cell.entry) : (cell.held ?? cell.entry) - r.price) * cell.qty;
        cell.profit += gain; cell.trips += 1; record.profit += gain; record.trips += 1; cell.held = null;
      }
      cell.clientId = null;
    }
  }
  // Anything that filled since the first read is on the exchange now: size the close from a fresh read.
  const legs = filledSince ? await venue.legs(record.symbol) : seenLegs;
  const held = heldBySide(record);
  let pending = false;
  let refused: string | null = null;
  for (const side of ["long", "short"] as const) {
    const onExchange = legs.find((l) => l.side === side)?.size ?? 0;
    const qty = floorTo(Math.min(held[side], onExchange), rules.qtyStep);
    const close = record.closing[side];
    if (close && !close.done) {
      const r = await settle(venue, record.symbol, close.clientId, close.sentAt, now);
      if (r.kind === "wait") { pending = true; continue; }
      close.done = true;
      if (r.kind === "filled") actions.push(`closed the grid's ${side} of ${r.qty} at ${r.price}`);
      continue;
    }
    if (close?.done || qty <= 0) continue;
    const clientId = nextClientId(record);
    record.closing[side] = { clientId, qty, sentAt: now, done: false };
    save();
    try {
      await venue.place({ symbol: record.symbol, side: closeSide(side), leg: side, type: "market", qty, reduceOnly: true, clientId });
      pending = true;
    } catch (error) {
      if (isRefusal(error)) {
        record.closing[side] = { clientId, qty, sentAt: now, done: true };
        refused = `Closing the grid's ${side} was refused: ${(error as Error).message}. It is still open on the exchange: close it from Positions.`;
      } else pending = true;
    }
  }
  if (pending) { save(); return; }
  for (const cell of record.cells) if (cell.state !== "stopped") cellMove(cell, "stop");
  gridMove(record, "flat", now);
  // Never say "closed" about a side the exchange refused to close.
  record.note = refused ?? record.stopReason ?? "Stopped. Its orders are cancelled and what it held is closed.";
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
  if (record.state === "attention") {
    gridMove(record, "resolved", now);
    for (const cell of record.cells) cell.failures = 0;
    record.note = "Running again.";
  } else {
    gridMove(record, "restart", now);
    record.cells = [];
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
