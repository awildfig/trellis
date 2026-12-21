/**
 * One of the other six exchanges as a `LegVenue`, for Grids and the Hedge bot.
 *
 * A grid needs resting limit orders on both sides of a pair. The Hedge bot
 * also needs a stop for one hedge step (part of a leg), which goes through the
 * adapter's `stepStops`; an adapter without them refuses such an order in
 * words rather than placing something different. A step stop's id travels as
 * `stop:<id>`, so cancelling it reaches the right list on the exchange.
 *
 * Nothing here is offered in the app until an exchange has passed a check
 * against the real exchange; see `domain/readiness.ts`.
 */

import type { KnownStepStop, VenueAdapter } from "../execution/types.ts";
import { memoryProtectionBook, twoSidedOnce, type ProtectionBook } from "./adapter-deal-venue.ts";
import type { Leg, LegLookup, LegOrder, LegRules, LegVenue } from "./leg-venue.ts";

const STOP = "stop:";

/** Whether this exchange can run the Hedge bot: it needs stops for part of a leg. */
export function hedgesOn(adapter: VenueAdapter): boolean {
  return Boolean(adapter.stepStops && adapter.setup && adapter.getOrderByClientId);
}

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

/**
 * `book` remembers the step stops sent to an exchange whose stops carry no
 * client id, so a restart can still tell which waiting stop is which step's.
 */
export function adapterLegVenue(
  adapter: VenueAdapter, markPrice: (symbol: string) => Promise<number | null>, book: ProtectionBook = memoryProtectionBook(),
): LegVenue {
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
  const remembers = adapter.stepStops?.noClientIds === true;
  const stepKey = (clientId: string) => `step|${clientId}`;
  const known = (clientId: string): KnownStepStop | undefined => {
    const row = book.get(stepKey(clientId)) as (KnownStepStop & { algoId: string }) | null;
    return row ? { positionSide: row.positionSide, qty: row.qty, triggerPrice: row.triggerPrice, orderId: row.algoId } : undefined;
  };
  const remember = (clientId: string, stop: KnownStepStop | null) =>
    book.put(stepKey(clientId), stop ? ({ clientId, algoId: stop.orderId, triggerPrice: stop.triggerPrice, qty: stop.qty, positionSide: stop.positionSide } as never) : null);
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
          orderId: o.conditional && adapter.stepStops ? STOP + o.orderId : o.orderId, clientId: ids.back(o.clientId), side: o.side, leg: o.positionSide,
          price: o.price, triggerPrice: o.triggerPrice, qty: o.qty, filled: 0, reduceOnly: o.reduceOnly,
        }));
    },
    async place(order) {
      if (order.trigger) {
        if (!adapter.stepStops) throw refused(`${adapter.label} cannot hold a stop for one step of a hedge yet, so this order was not sent.`);
        // A long step's stop sells on a fall, a short step's buys on a rise; anything else is not a stop.
        const fits = order.reduceOnly && order.type === "market" &&
          (order.leg === "long" ? order.side === "sell" && order.trigger.direction === "fall" : order.side === "buy" && order.trigger.direction === "rise");
        if (!fits) throw refused(`${adapter.label} only takes a stop that closes part of a step, so this order was not sent.`);
        const stop = { positionSide: order.leg, qty: order.qty, triggerPrice: order.trigger.price };
        if (remembers) remember(order.clientId, { ...stop, orderId: "" });
        const id = await adapter.stepStops.place({ symbol: order.symbol, ...stop, clientId: ids.out(order.clientId) });
        if (!remembers) return { orderId: STOP + id };
        remember(order.clientId, { ...stop, orderId: id });
        // The client id rides along, so cancelling the stop also forgets it.
        return { orderId: `${STOP}${id}|${order.clientId}` };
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
      // A remembered step stop is read from the stop list straight away; anything
      // else is an ordinary order first, then (if not found) a step stop.
      const memo = remembers ? known(clientId) : undefined;
      const plain = memo ? null : await adapter.getOrderByClientId!(symbol, ids.out(clientId), undefined, sentAt);
      const stop = !plain && adapter.stepStops && (memo || !remembers)
        ? await adapter.stepStops.read(symbol, ids.out(clientId), sentAt, memo) : null;
      const found = plain ?? stop;
      if (!found) return null;
      if (stop && remembers && stop.state.status !== "resting") remember(clientId, null); // settled: nothing left to tell apart
      const s = found.state.status;
      const status: LegLookup["status"] = s === "filled" ? "filled" : s === "partial" ? "partial"
        : s === "resting" ? (stop ? "waiting" : "resting") : "gone";
      const stopId = remembers ? `${STOP}${found.orderId}|${clientId}` : STOP + found.orderId;
      return { orderId: stop ? stopId : found.orderId, status, filledQty: found.state.filledBase, avgPrice: found.state.avgPrice };
    },
    async cancel(symbol, orderId) {
      if (!orderId.startsWith(STOP)) return adapter.cancelOrder(symbol, orderId);
      const [id, clientId] = orderId.slice(STOP.length).split("|");
      await adapter.stepStops!.cancel(symbol, id!);
      if (!clientId) return;
      // The exchange answers the same whether the stop was taken down or had
      // just fired. Only a stop it lists as cancelled is forgotten; one that
      // fired is still found by the next look-up, so its fill is counted.
      const after = await adapter.stepStops!.read(symbol, clientId, undefined, known(clientId)).catch(() => null);
      if (after?.state.status === "gone") remember(clientId, null);
    },
  };
}
