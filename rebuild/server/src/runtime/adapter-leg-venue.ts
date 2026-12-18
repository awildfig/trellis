/**
 * One of the other six exchanges as a `LegVenue`, for Grids.
 *
 * A grid needs resting limit orders on both sides of a pair and nothing more,
 * and every adapter can do that. The Hedge bot is NOT served from here: its
 * stop closes one hedge step, while these adapters' stops close a whole side
 * of the pair. So an order with a trigger is refused in words rather than
 * placed as something different.
 *
 * Nothing here is offered in the app until an exchange has passed a check
 * against the real exchange; see `comingLater` in `domain/venues.ts`.
 */

import type { VenueAdapter } from "../execution/types.ts";
import { twoSidedOnce } from "./adapter-deal-venue.ts";
import type { Leg, LegLookup, LegOrder, LegRules, LegVenue } from "./leg-venue.ts";

function refused(message: string): Error {
  return Object.assign(new Error(message), { outcome: "rejected" });
}

/**
 * How a grid's order id (`tg-<grid>-<count>`) travels. Most exchanges take it
 * as it is. BloFin takes letters and digits only, so each hyphen becomes `Z`
 * (the ids are lower-case, so no `Z` is ever part of one) behind a `b`.
 */
interface IdCodec { out(id: string): string; back(id: string): string }
const AS_IS: IdCodec = { out: (id) => id, back: (id) => id };
const NO_HYPHENS: IdCodec = {
  out: (id) => (/^t[a-z]-[a-z0-9-]+$/.test(id) ? `b${id.replace(/-/g, "Z")}` : id),
  back: (id) => (/^bt[a-z]Z[a-z0-9Z]+$/.test(id) ? id.slice(1).replace(/Z/g, "-") : id),
};

export function adapterLegVenue(adapter: VenueAdapter, markPrice: (symbol: string) => Promise<number | null>): LegVenue {
  const setup = adapter.setup;
  if (!setup || !adapter.getOrderByClientId) throw new Error(`${adapter.label} cannot run grids yet: its adapter lacks account setup or order lookup.`);
  const ids = adapter.venue === "blofin" ? NO_HYPHENS : AS_IS;
  const cache = new Map<string, LegRules>();
  const rules = async (symbol: string): Promise<LegRules | null> => {
    const hit = cache.get(symbol);
    if (hit) return hit;
    const r = await adapter.marketRules(symbol);
    if (!r) return null;
    const out: LegRules = { qtyStep: r.qtyStep, priceStep: r.priceStep, minQty: r.minQty, minNotional: r.minNotional, maxLeverage: null };
    cache.set(symbol, out);
    return out;
  };
  // These exchanges set two-sided mode for the whole account, not per pair.
  const useHedgeMode = twoSidedOnce(adapter);
  return {
    rules,
    async price(symbol) {
      const mark = await markPrice(symbol);
      if (mark && mark > 0) return mark;
      throw new Error(`No price for ${symbol} right now.`);
    },
    // Asking sets it: the exchange answers "already so" when nothing changes,
    // and refuses in its own words when something open is in the way.
    async mode() {
      try { await useHedgeMode(); return "hedge"; } catch { return "one-way"; }
    },
    useHedgeMode,
    async setLeverage(symbol, leverage) {
      await useHedgeMode();
      await setup.setLeverage(symbol, leverage);
    },
    async legs(symbol): Promise<Leg[]> {
      return (await adapter.positions())
        .filter((p) => p.symbol === symbol && p.size > 0)
        .map((p) => ({ side: p.side, size: p.size, avgPrice: p.avgEntry, liqPrice: null }));
    },
    async openOrders(symbol): Promise<LegOrder[]> {
      // Stops and targets are listed too. A grid picks out its own orders by
      // their id, and "is this pair free?" has to see every order resting on it.
      return (await setup.openOrders(symbol))
        .map((o) => ({
          orderId: o.orderId, clientId: ids.back(o.clientId), side: o.side, leg: o.positionSide,
          price: o.price, triggerPrice: o.triggerPrice, qty: o.qty, filled: 0, reduceOnly: o.reduceOnly,
        }));
    },
    async place(order) {
      if (order.trigger) {
        throw refused(`${adapter.label} cannot hold a stop for one step of a hedge yet, so this order was not sent.`);
      }
      if (!order.reduceOnly) await useHedgeMode();
      const placed = await adapter.placeOrder({
        symbol: order.symbol, side: order.side, positionSide: order.leg, type: order.type, qty: order.qty,
        ...(order.type === "limit" && order.price !== undefined ? { price: order.price } : {}),
        ...(order.reduceOnly ? { reduceOnly: true, closing: true } : {}),
        clientId: ids.out(order.clientId),
      });
      return { orderId: placed.orderId };
    },
    async lookup(symbol, clientId, sentAt): Promise<LegLookup | null> {
      const found = await adapter.getOrderByClientId!(symbol, ids.out(clientId), undefined, sentAt);
      if (!found) return null;
      const s = found.state.status;
      const status: LegLookup["status"] = s === "filled" ? "filled" : s === "partial" ? "partial" : s === "resting" ? "resting" : "gone";
      return { orderId: found.orderId, status, filledQty: found.state.filledBase, avgPrice: found.state.avgPrice };
    },
    cancel: (symbol, orderId) => adapter.cancelOrder(symbol, orderId),
  };
}
