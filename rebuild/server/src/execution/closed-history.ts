/**
 * Closed-trade history from an exchange's trade list (Binance, Aster, WEEX).
 *
 * Those exchanges have no "closed position" page, only fills with the realised
 * result on each closing fill. A close is every closing fill of one order,
 * added up: its size, its average exit, and its result. The entry is worked
 * back from the result (exit minus result per coin on a long), so it is the
 * average entry the exchange booked the close against.
 */

import type { ClosedTrade, PositionSide } from "./types.ts";

export interface TradeFill {
  readonly symbol: string;
  readonly orderId: string;
  /** "BUY" or "SELL". */
  readonly side: string;
  /** "LONG", "SHORT", or "BOTH" on a one-way account. */
  readonly positionSide: string;
  readonly price: number;
  readonly qty: number;
  readonly realizedPnl: number;
  readonly time: number;
}

/** The leg a fill closes, or null when it opened (or added to) a leg. */
function closedLeg(fill: TradeFill): PositionSide | null {
  const side = fill.side.toUpperCase();
  const leg = fill.positionSide.toUpperCase();
  if (leg === "LONG") return side === "SELL" ? "long" : null;
  if (leg === "SHORT") return side === "BUY" ? "short" : null;
  // One-way: only a fill with a realised result closed something.
  if (fill.realizedPnl === 0) return null;
  return side === "SELL" ? "long" : "short";
}

export function closesFromFills(fills: readonly TradeFill[], leverage: (symbol: string) => number | null = () => null): ClosedTrade[] {
  const byOrder = new Map<string, { symbol: string; side: PositionSide; qty: number; value: number; pnl: number; at: number }>();
  for (const fill of fills) {
    const side = closedLeg(fill);
    if (!side || !(fill.qty > 0) || !(fill.price > 0)) continue;
    const key = `${fill.symbol}|${fill.orderId}|${side}`;
    const row = byOrder.get(key) ?? { symbol: fill.symbol, side, qty: 0, value: 0, pnl: 0, at: 0 };
    row.qty += fill.qty;
    row.value += fill.qty * fill.price;
    row.pnl += fill.realizedPnl;
    row.at = Math.max(row.at, fill.time);
    byOrder.set(key, row);
  }
  const closes: ClosedTrade[] = [];
  for (const [key, row] of byOrder) {
    const exit = row.value / row.qty;
    const perCoin = row.pnl / row.qty;
    const entry = row.side === "long" ? exit - perCoin : exit + perCoin;
    closes.push({
      symbol: row.symbol,
      side: row.side,
      qty: row.qty,
      entry: entry > 0 ? entry : null,
      exit,
      pnl: row.pnl,
      leverage: leverage(row.symbol),
      orderId: key.split("|")[1] ?? "",
      closedAt: row.at || null,
    });
  }
  return closes.sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
}

/** Reads a number the way exchanges send them (string or number). */
export function num(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(String(value ?? "").trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Newest first, and only closes at or after `since`. */
export function newestSince(rows: ClosedTrade[], since: number): ClosedTrade[] {
  return rows.filter((row) => (row.closedAt ?? 0) >= since).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
}
