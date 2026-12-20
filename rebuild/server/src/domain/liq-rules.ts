/**
 * Liquidation readings for strategy rules (`liq_*` indicators).
 *
 * These are not read from candles. Each one is measured on the forced closes
 * the liquidation feed has heard for the pair, over the last N minutes before
 * the moment asked about. With no feed there is no reading, and a rule on it
 * is not met.
 */

/** One forced close. `side` is the side that was closed. */
export interface LiqPrint {
  readonly symbol: string;
  readonly side: "long" | "short";
  readonly sizeUsd: number;
  readonly ts: number;
}

export const LIQ_IDS = ["liq_volume", "liq_count", "liq_imbalance", "liq_max", "liq_pace"] as const;

export function isLiqIndicator(id: string): boolean {
  return (LIQ_IDS as readonly string[]).includes(id);
}

const PACE_CAP = 99;

function windowOf(prints: readonly LiqPrint[], symbol: string, from: number, to: number): LiqPrint[] {
  return prints.filter((p) => p.symbol === symbol && p.ts > from && p.ts <= to && p.sizeUsd > 0);
}

const usd = (list: readonly LiqPrint[]) => list.reduce((sum, p) => sum + p.sizeUsd, 0);

/**
 * The reading of a `liq_*` indicator at `now`, or NaN when there is nothing to
 * read (imbalance with no prints).
 */
export function liqReading(id: string, prints: readonly LiqPrint[], symbol: string, now: number, windowMin: number): number {
  const span = Math.max(1, windowMin) * 60_000;
  const inWindow = windowOf(prints, symbol, now - span, now);
  switch (id) {
    case "liq_volume": return usd(inWindow);
    case "liq_count": return inWindow.length;
    case "liq_max": return inWindow.reduce((max, p) => Math.max(max, p.sizeUsd), 0);
    case "liq_imbalance": {
      const total = usd(inWindow);
      if (!(total > 0)) return Number.NaN;
      const longs = usd(inWindow.filter((p) => p.side === "long"));
      // 100 when only longs were closed, -100 when only shorts were.
      return ((2 * longs - total) / total) * 100;
    }
    case "liq_pace": {
      const current = usd(inWindow);
      const before = usd(windowOf(prints, symbol, now - 2 * span, now - span));
      if (!(before > 0)) return current > 0 ? PACE_CAP : 0;
      return Math.min(PACE_CAP, current / before);
    }
    default: return Number.NaN;
  }
}
