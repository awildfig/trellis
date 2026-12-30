/**
 * Bybit as a `LegVenue`: USDT perpetuals in hedge mode, a long on
 * `positionIdx` 1 and a short on 2.
 *
 * Written against the shape of `BybitVenue` rather than importing it, so the
 * runners stay independent of the adapter's other parts. Every order goes
 * through `BybitVenue.createOrder`, which carries the broker id on every call.
 */

import { stepDecimals, type Leg, type LegLookup, type LegOrder, type LegRules, type LegSide, type LegVenue } from "./leg-venue.ts";

/** The parts of `BybitVenue` the runners use. */
export interface BybitLegLike {
  marketRules(symbol: string): Promise<{
    qtyStep: number; priceStep: number; minQty: number; minNotional: number | null; maxLeverage?: number;
  } | null>;
  setLeverage(symbol: string, leverage: number): Promise<void>;
  setSymbolPositionMode(symbol: string, mode: "hedge" | "one-way"): Promise<void>;
  symbolPositionMode(symbol: string): Promise<"one-way" | "hedge">;
  openPositions(symbol?: string): Promise<{
    symbol: string; side: LegSide; positionIdx: 0 | 1 | 2; size: number; avgPrice: number;
    markPrice: number | null; liqPrice: number | null;
  }[]>;
  openOrders(symbol?: string): Promise<{
    orderId: string; orderLinkId: string; side: "buy" | "sell"; price: number | null; qty: number; filled: number;
    reduceOnly: boolean; triggerPrice: number | null; stopOrderType: string; positionIdx: number;
  }[]>;
  createOrder(request: {
    symbol: string; side: "buy" | "sell"; type: "market" | "limit"; qty: string; price?: string;
    positionIdx: 0 | 1 | 2; orderLinkId: string; reduceOnly?: boolean;
    trigger?: { price: string; direction: "rise" | "fall" };
  }): Promise<{ orderId: string }>;
  getOrderByClientId(symbol: string, clientId: string): Promise<{
    orderId: string; state: { status: string; filledBase: number; avgPrice: number; orderQty?: number };
  } | null>;
  cancelOrder(symbol: string, orderId: string): Promise<void>;
}

/** Plain decimal text on a step, as Bybit wants it. */
function text(value: number, step: number): string {
  const decimals = stepDecimals(step);
  return value.toFixed(Math.min(12, decimals));
}

function refused(message: string): Error {
  return Object.assign(new Error(message), { outcome: "rejected" });
}

const legOfIdx = (idx: number): LegSide | null => (idx === 1 ? "long" : idx === 2 ? "short" : null);

export function bybitLegVenue(venue: BybitLegLike, markPrice: (symbol: string) => Promise<number | null>): LegVenue {
  const cache = new Map<string, LegRules>();
  const rules = async (symbol: string): Promise<LegRules | null> => {
    const hit = cache.get(symbol);
    if (hit) return hit;
    const r = await venue.marketRules(symbol);
    if (!r) return null;
    const out: LegRules = {
      qtyStep: r.qtyStep, priceStep: r.priceStep, minQty: r.minQty, minNotional: r.minNotional,
      maxLeverage: r.maxLeverage ?? null,
    };
    cache.set(symbol, out);
    return out;
  };
  const hedgeOnly = async (symbol: string) => {
    if ((await venue.symbolPositionMode(symbol)) !== "hedge") {
      throw refused(`${symbol} is in one-way mode on Bybit. The Hedge bot and Grids need it in hedge mode (both sides).`);
    }
  };
  return {
    rules,
    async price(symbol) {
      const mark = await markPrice(symbol);
      if (mark && mark > 0) return mark;
      const row = (await venue.openPositions(symbol)).find((p) => p.symbol === symbol && p.markPrice);
      if (row?.markPrice) return row.markPrice;
      throw new Error(`No price for ${symbol} right now.`);
    },
    mode: (symbol) => venue.symbolPositionMode(symbol),
    async useHedgeMode(symbol) {
      if ((await venue.symbolPositionMode(symbol)) === "hedge") return;
      await venue.setSymbolPositionMode(symbol, "hedge");
      if ((await venue.symbolPositionMode(symbol)) !== "hedge") {
        throw refused(`Bybit did not switch ${symbol} to hedge mode. Close anything open on it and try again.`);
      }
    },
    setLeverage: (symbol, leverage) => venue.setLeverage(symbol, leverage),
    async legs(symbol): Promise<Leg[]> {
      return (await venue.openPositions(symbol))
        .filter((p) => p.symbol === symbol && p.size > 0)
        .map((p) => ({
          // In one-way mode Bybit reports the side on idx 0; the runners refuse
          // to act there, but they still need to see that something is open.
          side: legOfIdx(p.positionIdx) ?? p.side,
          size: p.size, avgPrice: p.avgPrice, liqPrice: p.liqPrice, openedAt: p.openTime,
        }));
    },
    async openOrders(symbol): Promise<LegOrder[]> {
      return (await venue.openOrders(symbol))
        // A position's own stop and target are settings, not orders the runners own.
        .filter((o) => !["StopLoss", "TakeProfit", "TrailingStop", "PartialStopLoss", "PartialTakeProfit"].includes(o.stopOrderType))
        .map((o) => ({
          orderId: o.orderId, clientId: o.orderLinkId, side: o.side, leg: legOfIdx(o.positionIdx),
          price: o.price, triggerPrice: o.triggerPrice, qty: o.qty, filled: o.filled, reduceOnly: o.reduceOnly,
        }));
    },
    async place(order) {
      await hedgeOnly(order.symbol);
      const r = await rules(order.symbol);
      if (!r) throw refused(`${order.symbol} is not a Bybit USDT perpetual.`);
      return venue.createOrder({
        symbol: order.symbol,
        side: order.side,
        type: order.type,
        qty: text(order.qty, r.qtyStep),
        ...(order.type === "limit" && order.price !== undefined ? { price: text(order.price, r.priceStep) } : {}),
        positionIdx: order.leg === "long" ? 1 : 2,
        orderLinkId: order.clientId,
        ...(order.reduceOnly ? { reduceOnly: true } : {}),
        ...(order.trigger ? { trigger: { price: text(order.trigger.price, r.priceStep), direction: order.trigger.direction } } : {}),
      });
    },
    async lookup(symbol, clientId): Promise<LegLookup | null> {
      const found = await venue.getOrderByClientId(symbol, clientId);
      if (!found) return null;
      const s = found.state.status;
      const status: LegLookup["status"] = s === "filled" ? "filled" : s === "partial" ? "partial" : s === "resting" ? "resting" : "gone";
      return { orderId: found.orderId, status, filledQty: found.state.filledBase, avgPrice: found.state.avgPrice };
    },
    cancel: (symbol, orderId) => venue.cancelOrder(symbol, orderId),
  };
}
