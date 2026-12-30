/**
 * What the Manual bot needs from a Bybit account: the open positions, which of
 * them already have an exit order of your own, setting the take profit and
 * stop loss on a position, and closing one. Every order goes through
 * `BybitVenue`, which carries the broker id on every call.
 */

import { readPosition, type BybitPosition, type BybitRules, type BybitVenue } from "../execution/bybit.ts";
import { BybitPrivateFeed, type FeedState } from "../execution/bybit-private-stream.ts";
import type { SplitRules } from "../domain/manual-bot.ts";
import { stepDecimals } from "./leg-venue.ts";

export interface ManualSupport {
  readonly venue: "bybit" | "blofin";
  readonly feed: "live" | "polling";
  readonly split: boolean;
  readonly followStop: boolean;
}

export interface ManualPositionIdentity {
  readonly symbol: string;
  readonly side: "long" | "short";
  readonly positionId: string;
  readonly openedAt: number;
}

export interface ManualPosition {
  readonly symbol: string;
  readonly side: "long" | "short";
  readonly positionIdx: 0 | 1 | 2;
  /** An exchange-issued position identity, where the venue provides one. */
  readonly positionId?: string;
  readonly overlappingProtection?: boolean;
  readonly staleProtection?: boolean;
  readonly size: number;
  readonly sizeText: string;
  readonly avgPrice: number;
  readonly markPrice: number | null;
  readonly liqPrice: number | null;
  readonly pnl: number | null;
  readonly stopLoss: number | null;
  readonly takeProfit: number | null;
  /** When this trade was opened, by the exchange's clock; null when it does not say. */
  readonly openedAt: number | null;
}

/** A position the exchange just told us about; `size` 0 means it is gone. */
export type PushedPosition = ManualPosition;

export interface ManualFeed {
  readonly state: FeedState;
  stop(): void;
}

export interface ManualOwnExits {
  stop: boolean;
  target: boolean;
  /** Any separately held stop, even one that only protects part of the position. */
  separateStop?: boolean;
}

export interface ManualVenue {
  /** The account's connection: another one means another key, and a new feed. */
  readonly source?: object;
  readonly support?: ManualSupport;
  readonly pollEveryMs?: number;
  readonly marketExitOnPassed?: boolean;
  requireReady?(): Promise<void>;
  /** Have every pair's price step ready, so a new trade waits for nothing. */
  warm?(): Promise<void>;
  /** Hear about position changes the moment they happen. */
  listen?(on: { positions: (rows: PushedPosition[]) => void; listening: () => void; log: (line: string) => void }): ManualFeed;
  positions(symbol?: string): Promise<ManualPosition[]>;
  priceStep(symbol: string): Promise<number | null>;
  /** What a pair's orders must look like. */
  rules(symbol: string): Promise<SplitRules | null>;
  /** Exit orders you placed yourself, apart from the stop and target on the position. `ours` tells this bot's own orders. */
  ownExits(position: ManualPosition, ours: (clientId: string) => boolean): Promise<ManualOwnExits>;
  /** This bot's take profit orders on a pair that are still open. */
  openLevels(symbol: string, ours: (clientId: string) => boolean): Promise<{ orderId: string; clientId: string; price: number | null; filled: number }[]>;
  /** A reduce-only limit order for part of the position. */
  placeLevel(position: ManualPosition, order: { price: number; qty: number; clientId: string }): Promise<void>;
  /** One of this bot's orders by its own id; null when the exchange does not know it. */
  findLevel(symbol: string, clientId: string): Promise<{ orderId: string; status: "resting" | "partial" | "filled" | "gone"; filled: number } | null>;
  cancelLevel(symbol: string, orderId: string): Promise<void>;
  /** Only the levels given are changed. */
  setLevels(position: ManualPosition, levels: { stop?: number; target?: number }, beforeSend?: () => void): Promise<void>;
  reconcileLevels?(position: ManualPosition, levels: { stop?: number; target?: number }): Promise<void>;
  retireLevels?(position: ManualPositionIdentity): Promise<boolean>;
  /** Close the whole position at the market; it can only ever reduce it. */
  close(position: ManualPosition, clientId: string): Promise<void>;
  /** What the exchange booked for closes on this pair and side since a time. */
  closes(symbol: string, side: "long" | "short", since: number, positionId?: string): Promise<{ pnl: number; closedAt: number }[]>;
}

type Bybit = Pick<BybitVenue, "instruments" | "privateFeed" | "openPositions" | "openOrders" | "cancelOrder" | "getOrderByClientId" | "marketRules" | "setTradingStop" | "createOrder" | "closedPnl">;

/** Price steps by account connection. They hardly ever change, and a trade must not wait for them. */
const stepsOf = new WeakMap<object, { at: number; steps: Map<string, SplitRules> }>();
const STEPS_FOR_MS = 30 * 60_000;

const asManual = (p: BybitPosition): ManualPosition => ({
  symbol: p.symbol, side: p.side, positionIdx: p.positionIdx, size: p.size, sizeText: p.sizeText, avgPrice: p.avgPrice,
  markPrice: p.markPrice, liqPrice: p.liqPrice, pnl: p.unrealisedPnl, stopLoss: p.stopLoss, takeProfit: p.takeProfit,
  openedAt: p.openTime && p.openTime > 0 ? p.openTime : null,
});

export function bybitManualVenue(venue: Bybit): ManualVenue {
  let known = stepsOf.get(venue);
  if (!known) stepsOf.set(venue, known = { at: 0, steps: new Map() });
  const book = known;
  const steps = book.steps;
  const rulesOf = (rules: BybitRules): SplitRules => ({ priceStep: rules.priceStep, qtyStep: rules.qtyStep, minQty: rules.minQty, minNotional: rules.minNotionalValue ?? rules.minNotional });
  const rules = async (symbol: string): Promise<SplitRules | null> => {
    const ready = steps.get(symbol);
    if (ready) return ready;
    const read = await venue.marketRules(symbol);
    if (!read) return null;
    steps.set(symbol, rulesOf(read));
    return steps.get(symbol)!;
  };
  const priceStep = async (symbol: string): Promise<number | null> => (await rules(symbol))?.priceStep ?? null;
  return {
    source: venue,
    support: { venue: "bybit", feed: "live", split: true, followStop: true },
    priceStep,
    rules,
    async warm() {
      if (Date.now() - book.at < STEPS_FOR_MS) return;
      for (const pair of await venue.instruments()) steps.set(pair.symbol, rulesOf(pair as unknown as BybitRules));
      book.at = Date.now();
    },
    listen(on) {
      const feed = new BybitPrivateFeed({
        url: venue.privateFeed.url,
        signIn: venue.privateFeed.signIn,
        onListening: on.listening,
        log: on.log,
        onPositions: (rows) => {
          // The same trades the regular read covers: USDT perpetuals and futures.
          const mine = rows.filter((row: any) => row?.category === "linear" && /USDT(-|$)/.test(String(row.symbol)))
            .map(readPosition).filter((p): p is BybitPosition => p !== null && (p.size === 0 || p.avgPrice > 0)).map(asManual);
          if (mine.length) on.positions(mine);
        },
      });
      feed.start();
      return feed;
    },
    async positions(symbol) {
      return (await venue.openPositions(symbol)).filter((p) => p.size > 0 && p.avgPrice > 0).map(asManual);
    },
    async ownExits(position, ours) {
      const long = position.side === "long";
      let stopQty = 0;
      let target = false;
      let separateStop = false;
      for (const order of await venue.openOrders(position.symbol)) {
        // Only orders that close this position count.
        if (order.side !== (long ? "sell" : "buy") || order.positionIdx !== position.positionIdx || ours(order.orderLinkId)) continue;
        const kind = order.stopOrderType;
        if (kind === "PartialTakeProfit") target = true;
        else if (kind === "PartialStopLoss") { stopQty += order.qty - order.filled; separateStop = true; }
        // On the position itself. When the position does not show it yet, it was set a moment ago: it is yours.
        else if (kind === "StopLoss") stopQty += position.stopLoss === null ? position.size : 0;
        else if (kind === "TakeProfit") target = target || position.takeProfit === null;
        else if (kind === "TrailingStop") separateStop = true;
        else if (!order.reduceOnly) continue;
        else if (order.triggerPrice !== null) {
          // A generic conditional does not establish whether this is a
          // profit exit or a user stop that has already moved past entry.
          separateStop = true;
          const against = long ? order.triggerPrice < position.avgPrice : order.triggerPrice > position.avgPrice;
          if (against) stopQty += order.qty - order.filled;
          else target = true;
        } else target = true;
      }
      // A stop of your own counts only when it covers the whole trade.
      return { stop: stopQty >= position.size * (1 - 1e-9), target, ...(separateStop ? { separateStop } : {}) };
    },
    async openLevels(symbol, ours) {
      return (await venue.openOrders(symbol)).filter((order) => ours(order.orderLinkId))
        .map((order) => ({ orderId: order.orderId, clientId: order.orderLinkId, price: order.price, filled: order.filled }));
    },
    async placeLevel(position, order) {
      const pair = await rules(position.symbol);
      await venue.createOrder({
        symbol: position.symbol, side: position.side === "long" ? "sell" : "buy", type: "limit",
        price: order.price.toFixed(stepDecimals(pair?.priceStep ?? 0.0001)), qty: order.qty.toFixed(stepDecimals(pair?.qtyStep ?? 0.001)),
        positionIdx: position.positionIdx, orderLinkId: order.clientId, reduceOnly: true,
      });
    },
    async findLevel(symbol, clientId) {
      const found = await venue.getOrderByClientId(symbol, clientId);
      return found ? { orderId: found.orderId, status: found.state.status, filled: found.state.filledBase } : null;
    },
    cancelLevel: (symbol, orderId) => venue.cancelOrder(symbol, orderId),
    async setLevels(position, levels, beforeSend) {
      const step = (await priceStep(position.symbol)) ?? 0.0001;
      const text = (value: number) => value.toFixed(stepDecimals(step));
      await venue.setTradingStop({
        symbol: position.symbol,
        positionIdx: position.positionIdx,
        ...(levels.stop !== undefined ? { stopLoss: text(levels.stop) } : {}),
        ...(levels.target !== undefined ? { takeProfit: text(levels.target) } : {}),
      }, beforeSend);
    },
    async close(position, clientId) {
      await venue.createOrder({
        symbol: position.symbol, side: position.side === "long" ? "sell" : "buy", type: "market", qty: position.sizeText,
        positionIdx: position.positionIdx, orderLinkId: clientId, reduceOnly: true,
      });
    },
    async closes(symbol, side, since) {
      return (await venue.closedPnl({ symbol, startTime: Math.max(1, Math.floor(since)) }))
        .filter((row) => row.side === side && row.pnl !== null && row.closedAt !== null)
        .map((row) => ({ pnl: row.pnl!, closedAt: row.closedAt! }));
    },
  };
}
