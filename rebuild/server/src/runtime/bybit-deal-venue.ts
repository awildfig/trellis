/**
 * The deal manager's view of a Bybit account: USDT perpetuals in one-way or
 * two-sided (hedge) mode. In two-sided mode a long deal lives on the buy side
 * (positionIdx 1) and a short deal on the sell side (positionIdx 2).
 *
 * Written against the shape of `BybitVenue` and `BybitPublic` rather than
 * importing them, so the deal manager stays independent of the adapter's
 * other parts. Every order goes through `BybitVenue.createOrder`, which carries
 * the broker id on every call.
 */

import type { DealLookup, DealOrder, DealPosition, DealRules, DealVenue } from "./deal-manager.ts";
import { AVERAGING_ATR_MINUTES, averagingAtrPct } from "../domain/averaging-bot.ts";
import { bybitBars } from "./candles.ts";
import { stepDecimals } from "./leg-venue.ts";

/** The parts of `BybitVenue` the deal manager uses. */
export interface BybitLike {
  marketRules(symbol: string): Promise<{ qtyStep: number; priceStep: number; minQty: number; minNotional: number | null; qtyStepText?: string; priceStepText?: string } | null>;
  wallet(): Promise<{ equity: number | null; available: number | null; usdt: { equity: number | null; walletBalance: number | null; positionIM?: number | null; orderIM?: number | null; locked?: number | null } | null }>;
  setLeverage(symbol: string, leverage: number): Promise<void>;
  openPositions(symbol?: string): Promise<{ symbol: string; side: "long" | "short"; positionIdx: 0 | 1 | 2; size: number; avgPrice: number; markPrice: number | null; stopLoss: number | null; takeProfit: number | null; openTime?: number | null; sequence?: string }[]>;
  confirmsPositionEntry?(symbol: string, side: "long" | "short", clientId: string, orderId: string, sequence: string): Promise<boolean>;
  openOrders(symbol?: string): Promise<{ orderId: string; orderLinkId: string; side: "buy" | "sell"; price: number | null; qty: number; reduceOnly: boolean; stopOrderType: string }[]>;
  createOrder(request: { symbol: string; side: "buy" | "sell"; type: "market" | "limit"; qty: string; price?: string; positionIdx: 0 | 1 | 2; orderLinkId: string; reduceOnly?: boolean; stopLoss?: string; immediateOrCancel?: boolean }, beforeSend?: () => void): Promise<{ orderId: string }>;
  getOrderByClientId(symbol: string, clientId: string): Promise<{ orderId: string; state: { status: string; filledBase: number; avgPrice: number } } | null>;
  getSplitOrder(symbol: string, clientId: string, positionIdx: 0 | 1 | 2, side: "buy" | "sell"): Promise<{ orderId: string; state: { status: DealLookup["status"]; filledBase: number; avgPrice: number; orderQty?: number; orderPrice?: number } } | null>;
  settledFunding(symbol: string, side: "long" | "short", openedAt: number, now: number): Promise<number | null>;
  cancelOrder(symbol: string, orderId: string): Promise<void>;
  setTradingStop(input: { symbol: string; positionIdx: 0 | 1 | 2; stopLoss?: string; takeProfit?: string }): Promise<void>;
  symbolPositionMode(symbol: string): Promise<"one-way" | "hedge">;
  /** Bybit's account margin mode: ISOLATED_MARGIN, REGULAR_MARGIN (cross) or PORTFOLIO_MARGIN. */
  marginMode(): Promise<string | null>;
}

/** Plain decimal text on a step, as Bybit wants it. */
function text(value: number, stepSize: number): string {
  const decimals = stepDecimals(stepSize);
  return value.toFixed(Math.min(12, decimals));
}

export function bybitDealVenue(venue: BybitLike, markPrice: (symbol: string) => Promise<number | null>): DealVenue {
  const stepsOf = new Map<string, DealRules>();
  const rules = async (symbol: string): Promise<DealRules | null> => {
    const cached = stepsOf.get(symbol);
    if (cached) return cached;
    const r = await venue.marketRules(symbol);
    if (!r) return null;
    const out = { qtyStep: r.qtyStep, priceStep: r.priceStep, minQty: r.minQty, minNotional: r.minNotional };
    stepsOf.set(symbol, out);
    return out;
  };
  const indexFor = async (symbol: string, leg: "long" | "short"): Promise<0 | 1 | 2> =>
    (await venue.symbolPositionMode(symbol)) === "hedge" ? (leg === "long" ? 1 : 2) : 0;
  const bars = bybitBars();
  return {
    splitTakeProfit: true,
    async atrPct(symbol, length, now) {
      const hour = AVERAGING_ATR_MINUTES * 60_000;
      const from = (Math.floor(now / hour) - length - 1) * hour;
      return averagingAtrPct(await bars(symbol, "linear", AVERAGING_ATR_MINUTES, from, now), length, now);
    },
    settledFunding: (symbol, side, openedAt, now) => venue.settledFunding(symbol, side, openedAt, now),
    hedgeExitHandoff: true,
    rules,
    async price(symbol) {
      const mark = await markPrice(symbol);
      if (mark && mark > 0) return mark;
      const pos = (await venue.openPositions(symbol)).find((p) => p.symbol === symbol);
      if (pos?.markPrice) return pos.markPrice;
      throw new Error(`No price for ${symbol}`);
    },
    async balance() {
      const w = await venue.wallet();
      const equity = w.usdt?.equity ?? w.equity ?? 0;
      // In isolated margin Bybit leaves the account-wide available balance empty:
      // work it out from the USDT row instead.
      if (w.available === null && w.usdt?.walletBalance != null) {
        const held = (w.usdt.positionIM ?? 0) + (w.usdt.orderIM ?? 0) + (w.usdt.locked ?? 0);
        return { equity, available: Math.max(0, w.usdt.walletBalance - held) };
      }
      return { equity, available: w.available ?? 0 };
    },
    cruiserCross: async () => (await venue.marginMode()) === "REGULAR_MARGIN",
    async cruiserBalance() {
      const w = await venue.wallet();
      return { equity: w.equity ?? 0, available: w.available ?? 0 };
    },
    setLeverage: (symbol, leverage) => venue.setLeverage(symbol, leverage),
    async position(symbol, leg): Promise<DealPosition | null> {
      const idx = await indexFor(symbol, leg);
      const pos = (await venue.openPositions(symbol)).find((p) => p.symbol === symbol && p.size > 0 && (idx === 0 || p.positionIdx === idx));
      return pos ? { side: pos.side, size: pos.size, avgPrice: pos.avgPrice, stopLoss: pos.stopLoss, takeProfit: pos.takeProfit,
        openedAt: pos.openTime, sequence: pos.sequence } : null;
    },
    async confirmsPositionEntry(symbol, side, clientId, orderId, position) {
      return position.side === side && !!position.sequence && !!(await venue.confirmsPositionEntry?.(symbol, side, clientId, orderId, position.sequence));
    },
    async openOrders(symbol): Promise<DealOrder[]> {
      return (await venue.openOrders(symbol))
        .filter((o) => !o.stopOrderType) // the position's own stop and target are not orders the bot manages
        .map((o) => ({ orderId: o.orderId, clientId: o.orderLinkId, side: o.side, price: o.price, qty: o.qty, reduceOnly: o.reduceOnly }));
    },
    async place(order, beforeSend) {
      const positionIdx = await indexFor(order.symbol, order.leg);
      const r = await rules(order.symbol);
      if (!r) throw Object.assign(new Error(`${order.symbol} is not a Bybit USDT perpetual`), { outcome: "rejected" });
      return venue.createOrder({
        symbol: order.symbol,
        side: order.side,
        type: order.type,
        qty: text(order.qty, r.qtyStep),
        ...(order.type === "limit" && order.price !== undefined ? { price: text(order.price, r.priceStep) } : {}),
        positionIdx,
        orderLinkId: order.clientId,
        ...(order.reduceOnly ? { reduceOnly: true } : {}),
        ...(order.immediateOrCancel ? { immediateOrCancel: true } : {}),
        // Bybit sets the stop on the position as the order fills.
        ...(!order.reduceOnly && order.stopLoss && order.stopLoss > 0 ? { stopLoss: text(order.stopLoss, r.priceStep) } : {}),
      }, beforeSend);
    },
    async lookup(symbol, clientId): Promise<DealLookup | null> {
      const found = await venue.getOrderByClientId(symbol, clientId);
      if (!found) return null;
      const status = (["filled", "partial", "resting"].includes(found.state.status) ? found.state.status : "gone") as DealLookup["status"];
      return { orderId: found.orderId, status, filledQty: found.state.filledBase, avgPrice: found.state.avgPrice };
    },
    async lookupSplit(symbol, leg, clientId): Promise<DealLookup | null> {
      const found = await venue.getSplitOrder(symbol, clientId, await indexFor(symbol, leg), leg === "long" ? "sell" : "buy");
      return found ? { orderId: found.orderId, status: found.state.status, filledQty: found.state.filledBase,
        avgPrice: found.state.avgPrice, orderQty: found.state.orderQty, orderPrice: found.state.orderPrice } : null;
    },
    cancel: (symbol, orderId) => venue.cancelOrder(symbol, orderId),
    async positions() {
      return (await venue.openPositions())
        .filter((p) => p.size > 0)
        .map((p) => ({ symbol: p.symbol, side: p.side, size: p.size }));
    },
    async closedResult(symbol, side, since) {
      const rows = (await venue.closedPnl({ symbol, startTime: Math.max(0, Math.floor(since) - 1000) }))
        .filter((row) => row.side === side && row.pnl !== null);
      return rows.length ? rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0) : null;
    },
    async marginMode() {
      const mode = await venue.marginMode();
      if (!mode) return null;
      return mode === "ISOLATED_MARGIN" ? "isolated" : "cross";
    },
    async protect({ symbol, leg, stopLoss, takeProfit }) {
      const r = await rules(symbol);
      const step = r?.priceStep ?? 0.0001;
      await venue.setTradingStop({
        symbol,
        positionIdx: await indexFor(symbol, leg),
        // "0" removes a stop or target on Bybit.
        ...(stopLoss !== undefined ? { stopLoss: stopLoss === null ? "0" : text(stopLoss, step) } : {}),
        ...(takeProfit !== undefined ? { takeProfit: takeProfit === null ? "0" : text(takeProfit, step) } : {}),
      });
    },
  };
}
