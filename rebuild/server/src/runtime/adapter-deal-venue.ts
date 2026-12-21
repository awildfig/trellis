/**
 * The deal manager's view of any exchange that has a `VenueAdapter`
 * (Binance, Bitget, Bitunix, BloFin, Aster, WEEX): the same `DealVenue` the
 * Bybit view provides, built from the shared adapter calls, so every bot that
 * runs on the deal engine can run there.
 *
 * Two things differ from Bybit. A stop and a target are separate orders on
 * these exchanges, sized to the position, so this view remembers the ones it
 * placed (`ProtectionBook`) and replaces them when the position grows. And the
 * adapters have no price read, so the caller hands one in.
 *
 * The adapters cannot attach a stop to the entry itself, so `stopLoss` on an
 * order is not used here: the stop is placed as soon as the fill is seen.
 *
 * Each stop is written down before it is sent (`algoId` empty until the
 * exchange answers), so a lost answer or a restart finds it again by its own
 * id instead of leaving it behind. An exchange may hold only one whole-side
 * stop, so the old one comes off first; if the new one is then refused, the
 * old one is put back.
 *
 * Nothing here is offered in the app until an exchange has passed a check
 * against the real exchange; see `domain/readiness.ts`.
 */

import { createHash } from "node:crypto";
import type { ProtectionIntent, ProtectionKind, ProtectionSlot, VenueAdapter } from "../execution/types.ts";
import { isRefusal } from "./leg-venue.ts";
import type { DealLookup, DealOrder, DealPosition, DealRules, DealVenue } from "./deal-manager.ts";

/** One stop or target this view placed and has not yet removed. */
export interface PlacedProtection {
  readonly clientId: string;
  /** The exchange's id; empty while its answer to the placement is unknown. */
  readonly algoId: string;
  readonly triggerPrice: number;
  readonly qty: number;
}

/** Where placed stops and targets are remembered, keyed by pair, side and kind. */
export interface ProtectionBook {
  get(key: string): PlacedProtection | null;
  put(key: string, value: PlacedProtection | null): void;
  /** Every key remembered, so stops left by a finished trade can be found. */
  keys?(): string[];
}

export function memoryProtectionBook(): ProtectionBook {
  const rows = new Map<string, PlacedProtection>();
  return { get: (key) => rows.get(key) ?? null, put: (key, value) => { if (value) rows.set(key, value); else rows.delete(key); }, keys: () => [...rows.keys()] };
}

/** Which stop or target a key names; null for keys other parts of Trellis keep in the same book. */
export function protectionSlot(key: string): ProtectionSlot | null {
  const m = /^([^|]+)\|(long|short)\|(stop-loss|take-profit)$/.exec(key);
  return m ? { symbol: m[1], positionSide: m[2] as "long" | "short", kind: m[3] as ProtectionKind } : null;
}

const intentOf = (slot: ProtectionSlot, row: PlacedProtection): ProtectionIntent =>
  ({ symbol: slot.symbol, positionSide: slot.positionSide, kind: slot.kind, clientId: row.clientId, triggerPrice: row.triggerPrice, qty: row.qty });

/**
 * Take a remembered stop or target off the exchange and forget it. Resolves
 * only when the exchange no longer holds it; otherwise it throws and the stop
 * stays remembered.
 */
export async function takeOffProtection(adapter: VenueAdapter, book: ProtectionBook, key: string, row: PlacedProtection): Promise<void> {
  const slot = protectionSlot(key);
  const stops = adapter.conditionals;
  if (!slot || !stops?.cancel) return;
  const intent = intentOf(slot, row);
  let algoId = row.algoId;
  if (!algoId) {
    // Its answer was lost: ask by our own id whether it is there at all.
    const found = await stops.read(intent);
    algoId = found && found.state.status === "resting" ? found.algoId : "";
  }
  if (algoId) {
    try {
      await stops.cancel(intent, { algoId });
    } catch (error) {
      // Already gone (it fired, or was removed by hand) is fine; anything else is a real failure.
      const read = await stops.read(intent, { algoId });
      if (read && read.state.status === "resting") throw error;
    }
  }
  if (book.get(key)?.clientId === row.clientId) book.put(key, null);
}

/** The ids `protectionId` makes, as an exchange gives them back (BloFin drops the hyphen and the end). */
const OWN_ID = /^trp-?[0-9A-F]{29,32}$/;

/** A stop id the adapters accept: `trp-` and 32 letters and digits, new for every placement. */
function protectionId(key: string, triggerPrice: number, qty: number, attempt: number): string {
  const digest = createHash("sha256").update(`${key}|${triggerPrice}|${qty}|${attempt}`).digest("hex").toUpperCase();
  return `trp-${digest.slice(0, 32)}`;
}


/**
 * How a deal's order id (`tr-<8 hex>-<deal number>-<tag>`) travels to an
 * exchange and back. Most take it as it is. BloFin takes letters and digits
 * only, so the hyphens are dropped and put back on the way in; the deal
 * number is digits and a tag starts with a letter, so nothing is lost.
 */
interface IdCodec { out(id: string): string; back(id: string): string }
const AS_IS: IdCodec = { out: (id) => id, back: (id) => id };
const NO_HYPHENS: IdCodec = {
  out: (id) => (/^tr-[0-9a-f]{8}-\d+-[a-z][a-z0-9]*$/.test(id) ? `b${id.replace(/-/g, "")}` : id),
  back: (id) => {
    const m = /^btr([0-9a-f]{8})(\d+)([a-z][a-z0-9]*)$/.exec(id);
    return m ? `tr-${m[1]}-${m[2]}-${m[3]}` : id;
  },
};
const same = (a: number, b: number, step: number) => Math.abs(a - b) < Math.max(step, 1e-12) / 2;

/**
 * These adapters trade in two-sided (hedge) mode only, so the account is put
 * in it before leverage is set or a trade's first order is sent. The mode is
 * read first and changed only when it is not two-sided already, because an
 * exchange refuses the change while anything is open. Once known, it is not
 * asked again; an exchange that will not switch says so in its own words and
 * nothing is sent.
 */
export function twoSidedOnce(adapter: VenueAdapter): () => Promise<void> {
  let done: Promise<void> | null = null;
  const ensure = async (): Promise<void> => {
    const mode = adapter.accountPositionMode ? await adapter.accountPositionMode().catch(() => "unknown" as const) : "unknown";
    if (mode === "hedge") return;
    await adapter.setup!.setPositionMode("hedge");
  };
  return () => {
    done ??= ensure().catch((error) => { done = null; throw error; });
    return done;
  };
}

export function adapterDealVenue(
  adapter: VenueAdapter,
  markPrice: (symbol: string) => Promise<number | null>,
  book: ProtectionBook = memoryProtectionBook(),
): DealVenue {
  const setup = adapter.setup;
  const stops = adapter.conditionals;
  if (!setup || !stops?.cancel || !adapter.getOrderByClientId) throw new Error(`${adapter.label} cannot run bots yet: its adapter lacks account setup, stops or order lookup.`);
  const ids = adapter.venue === "blofin" ? NO_HYPHENS : AS_IS;
  const rulesOf = new Map<string, DealRules>();
  const rules = async (symbol: string): Promise<DealRules | null> => {
    const cached = rulesOf.get(symbol);
    if (cached) return cached;
    const r = await adapter.marketRules(symbol);
    if (!r) return null;
    const out = { qtyStep: r.qtyStep, priceStep: r.priceStep, minQty: r.minQty, minNotional: r.minNotional };
    rulesOf.set(symbol, out);
    return out;
  };
  const held = async (symbol: string, leg: "long" | "short") =>
    (await adapter.positions()).find((p) => p.symbol === symbol && p.side === leg && p.size > 0) ?? null;
  const keyOf = (symbol: string, leg: string, kind: ProtectionKind) => `${symbol}|${leg}|${kind}`;
  let attempts = 0;

  /** The remembered stop or target, if the exchange still holds it for this size. */
  const live = async (symbol: string, leg: "long" | "short", kind: ProtectionKind, size: number, qtyStep: number): Promise<PlacedProtection | null> => {
    const key = keyOf(symbol, leg, kind);
    const row = book.get(key);
    if (!row) return null;
    const intent = intentOf({ symbol, positionSide: leg, kind }, row);
    let read;
    try {
      read = await stops.read(intent, row.algoId ? { algoId: row.algoId } : undefined);
    } catch {
      // One stop that cannot be read right now must not hide the position (and
      // so block closing it). A stop the exchange confirmed counts as there
      // until a read says otherwise; an unconfirmed one does not.
      return row.algoId && same(row.qty, size, qtyStep) ? row : null;
    }
    if (!read && !row.algoId) return null; // still unconfirmed: `protect` sends it again under the same id
    if (!read || read.state.status !== "resting") { forget(key, row); return null; }
    if (!row.algoId) book.put(key, { ...row, algoId: read.algoId });
    // A stop sized for a smaller position no longer covers the trade: report none, so it is replaced.
    return same(row.qty, size, qtyStep) ? row : null;
  };
  const forget = (key: string, row: PlacedProtection) => { if (book.get(key)?.clientId === row.clientId) book.put(key, null); };

  /** Take off stops on this side that carry this view's own ids and are not in the book. True when one was removed. */
  const removeForgotten = async (slot: ProtectionSlot): Promise<boolean> => {
    const rows = (["stop-loss", "take-profit"] as const).map((kind) => book.get(keyOf(slot.symbol, slot.positionSide, kind)));
    const bare = (id: string) => id.replace("-", "").slice(0, 32); // as BloFin gives it back
    const known = (order: { orderId: string; clientId: string }) => rows.some((row) => row && (row.algoId === order.orderId || bare(row.clientId) === bare(order.clientId)));
    const listed = await setup.openOrders(slot.symbol).catch(() => []);
    let removed = false;
    for (const order of listed) {
      if (!order.conditional || order.positionSide !== slot.positionSide || !OWN_ID.test(order.clientId) || known(order)) continue;
      try {
        await stops.cancel!({ ...slot, clientId: order.clientId, triggerPrice: order.triggerPrice ?? 0, qty: order.qty }, { algoId: order.orderId });
        removed = true;
      } catch { /* the refusal is reported instead */ }
    }
    return removed;
  };

  /** Send one stop or target, written down first, and settle a lost answer by its id. */
  const send = async (slot: ProtectionSlot, key: string, price: number, size: number, clientId: string, last = false): Promise<void> => {
    const row: PlacedProtection = { clientId, algoId: "", triggerPrice: price, qty: size };
    book.put(key, row);
    try {
      book.put(key, { ...row, algoId: await stops.place(intentOf(slot, row)) });
    } catch (error) {
      const found = await stops.read(intentOf(slot, row)).catch(() => null);
      if (found?.state.status === "resting") { book.put(key, { ...row, algoId: found.algoId }); return; }
      // Refused: there is nothing to remember. Unknown: it stays written down and is asked about again.
      if (isRefusal(error)) {
        forget(key, row);
        // A stop of ours that the book no longer knows (its file was lost) may be in the way.
        if (!last && (await removeForgotten(slot))) return send(slot, key, price, size, clientId, true);
      }
      throw error;
    }
  };

  const replace = async (symbol: string, leg: "long" | "short", kind: ProtectionKind, price: number | null, size: number): Promise<void> => {
    const slot = { symbol, positionSide: leg, kind };
    const key = keyOf(symbol, leg, kind);
    const old = book.get(key);
    if (price !== null && old && old.triggerPrice === price && old.qty === size) {
      // Already asked for exactly this: leave it alone if it is there, never take it off to put it back.
      const read = await stops.read(intentOf(slot, old), old.algoId ? { algoId: old.algoId } : undefined);
      if (read?.state.status === "resting") { if (!old.algoId) book.put(key, { ...old, algoId: read.algoId }); return; }
      if (!read && !old.algoId) return send(slot, key, price, size, old.clientId); // same id: it can never be there twice
    }
    if (old) await takeOffProtection(adapter, book, key, old);
    if (price === null) return;
    const newId = (at: number, qty: number) => protectionId(key, at, qty, ++attempts + Date.now());
    try {
      await send(slot, key, price, size, newId(price, size));
    } catch (error) {
      if (!old || !isRefusal(error)) throw error;
      // The new one was refused and the old one is off: put a stop back before saying so.
      const now = (await held(symbol, leg).catch(() => null))?.size ?? 0;
      if (now > 0) {
        // The position changed size in between (an averaging fill): the new one fits now.
        if (now !== size) {
          try { await send(slot, key, price, now, newId(price, now)); return; } catch (again) { if (!isRefusal(again)) throw again; }
        }
        await send(slot, key, old.triggerPrice, now, newId(old.triggerPrice, now)).catch(() => {});
      }
      throw error;
    }
  };

  const twoSided = twoSidedOnce(adapter);

  return {
    rules,
    async price(symbol) {
      const mark = await markPrice(symbol);
      if (mark && mark > 0) return mark;
      throw new Error(`No price for ${symbol}`);
    },
    async balance() {
      const usage = await adapter.balances();
      const equity = usage.equityUsd ?? usage.walletBalanceUsd ?? 0;
      return { equity, available: Math.max(0, equity - (usage.marginUsedUsd ?? 0)) };
    },
    // Two-sided mode first: some exchanges keep a leverage per side, and set the wrong one otherwise.
    async setLeverage(symbol, leverage) {
      await twoSided();
      await setup.setLeverage(symbol, leverage);
    },
    async position(symbol, leg): Promise<DealPosition | null> {
      const kinds = ["stop-loss", "take-profit"] as const;
      // Only what was remembered before the read can belong to a trade the read says is over.
      const before = kinds.map((kind) => ({ key: keyOf(symbol, leg, kind), row: book.get(keyOf(symbol, leg, kind)) }));
      let pos = await held(symbol, leg);
      // Never take a stop off on one empty answer: an exchange can answer from a copy that is a moment behind.
      if (!pos && before.some(({ row }) => row)) pos = await held(symbol, leg);
      if (!pos) {
        // The trade is over (closed here, or its stop or target fired). Its
        // other stop or target is a separate order that the exchange keeps,
        // and it would act on the next trade: take it off. One that will not
        // come off stays remembered, so the next read tries again.
        for (const { key, row } of before) {
          if (!row) continue;
          try { await takeOffProtection(adapter, book, key, row); } catch { /* tried again on the next read */ }
        }
        return null;
      }
      const r = await rules(symbol);
      const step = r?.qtyStep ?? 0;
      const [stop, target] = await Promise.all([live(symbol, leg, "stop-loss", pos.size, step), live(symbol, leg, "take-profit", pos.size, step)]);
      return { side: pos.side, size: pos.size, avgPrice: pos.avgEntry, stopLoss: stop?.triggerPrice ?? null, takeProfit: target?.triggerPrice ?? null };
    },
    async openOrders(symbol): Promise<DealOrder[]> {
      return (await setup.openOrders(symbol))
        .filter((o) => !o.conditional) // stops and targets are looked after by `protect`
        .map((o) => ({ orderId: o.orderId, clientId: ids.back(o.clientId), side: o.side, price: o.price, qty: o.qty, reduceOnly: o.reduceOnly }));
    },
    async place(order) {
      if (!order.reduceOnly) await twoSided();
      const placed = await adapter.placeOrder({
        symbol: order.symbol, side: order.side, positionSide: order.leg, type: order.type, qty: order.qty,
        ...(order.type === "limit" && order.price !== undefined ? { price: order.price } : {}),
        ...(order.reduceOnly ? { reduceOnly: true, closing: true } : {}),
        clientId: ids.out(order.clientId),
      });
      return { orderId: placed.orderId };
    },
    async lookup(symbol, clientId, sentAfter): Promise<DealLookup | null> {
      const found = await adapter.getOrderByClientId!(symbol, ids.out(clientId), undefined, sentAfter);
      if (!found) return null;
      return { orderId: found.orderId, status: found.state.status, filledQty: found.state.filledBase, avgPrice: found.state.avgPrice };
    },
    cancel: (symbol, orderId) => adapter.cancelOrder(symbol, orderId),
    async protect({ symbol, leg, stopLoss, takeProfit }) {
      const pos = await held(symbol, leg);
      const size = pos?.size ?? 0;
      // Without a position there is nothing to protect: say so, never report a stop that was not sent.
      if (!(size > 0) && (typeof stopLoss === "number" || typeof takeProfit === "number")) {
        throw new Error(`${adapter.label} shows no open ${leg} on ${symbol}, so no stop or target was sent.`);
      }
      if (stopLoss !== undefined) await replace(symbol, leg, "stop-loss", stopLoss, size);
      if (takeProfit !== undefined) await replace(symbol, leg, "take-profit", takeProfit, size);
    },
    async positions() {
      return (await adapter.positions()).filter((p) => p.size > 0).map((p) => ({ symbol: p.symbol, side: p.side, size: p.size }));
    },
    // The trade's result as the exchange booked it, where its history is read.
    ...(adapter.closedTrades ? {
      async closedResult(symbol: string, side: "long" | "short", since: number) {
        const rows = (await adapter.closedTrades!(Math.max(0, Math.floor(since) - 1000)))
          .filter((row) => row.symbol === symbol && row.side === side && row.pnl !== null);
        return rows.length ? rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0) : null;
      },
    } : {}),
  };
}
