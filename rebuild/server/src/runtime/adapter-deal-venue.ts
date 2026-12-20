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
 * Nothing here is offered in the app until an exchange has passed a check
 * against the real exchange; see `comingLater` in `domain/venues.ts`.
 */

import { createHash } from "node:crypto";
import type { ProtectionKind, VenueAdapter } from "../execution/types.ts";
import type { DealLookup, DealOrder, DealPosition, DealRules, DealVenue } from "./deal-manager.ts";

/** One stop or target this view placed and has not yet removed. */
export interface PlacedProtection {
  readonly clientId: string;
  readonly algoId: string;
  readonly triggerPrice: number;
  readonly qty: number;
}

/** Where placed stops and targets are remembered, keyed by pair, side and kind. */
export interface ProtectionBook {
  get(key: string): PlacedProtection | null;
  put(key: string, value: PlacedProtection | null): void;
}

export function memoryProtectionBook(): ProtectionBook {
  const rows = new Map<string, PlacedProtection>();
  return { get: (key) => rows.get(key) ?? null, put: (key, value) => { if (value) rows.set(key, value); else rows.delete(key); } };
}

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
    const intent = { symbol, positionSide: leg, kind, clientId: row.clientId, triggerPrice: row.triggerPrice, qty: row.qty };
    const read = await stops.read(intent, { algoId: row.algoId });
    if (!read || read.state.status !== "resting") { book.put(key, null); return null; }
    // A stop sized for a smaller position no longer covers the trade: report none, so it is replaced.
    return same(row.qty, size, qtyStep) ? row : null;
  };

  const replace = async (symbol: string, leg: "long" | "short", kind: ProtectionKind, price: number | null, size: number): Promise<void> => {
    const key = keyOf(symbol, leg, kind);
    const old = book.get(key);
    if (old) {
      try {
        await stops.cancel!({ symbol, positionSide: leg, kind, clientId: old.clientId, triggerPrice: old.triggerPrice, qty: old.qty }, { algoId: old.algoId });
      } catch (error) {
        // Already gone (it fired, or was removed by hand) is fine; anything else is a real failure.
        const read = await stops.read({ symbol, positionSide: leg, kind, clientId: old.clientId, triggerPrice: old.triggerPrice, qty: old.qty }, { algoId: old.algoId });
        if (read && read.state.status === "resting") throw error;
      }
      book.put(key, null);
    }
    if (price === null || !(size > 0)) return;
    const clientId = protectionId(key, price, size, ++attempts + Date.now());
    const algoId = await stops.place({ symbol, positionSide: leg, kind, clientId, triggerPrice: price, qty: size });
    book.put(key, { clientId, algoId, triggerPrice: price, qty: size });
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
      const pos = await held(symbol, leg);
      if (!pos) {
        // The trade is over (closed here, or its stop or target fired). Its
        // other stop or target is a separate order that the exchange keeps,
        // and it would act on the next trade: take it off. One that will not
        // come off stays remembered, so the next read tries again.
        for (const kind of ["stop-loss", "take-profit"] as const) {
          try { await replace(symbol, leg, kind, null, 0); } catch { /* tried again on the next read */ }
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
