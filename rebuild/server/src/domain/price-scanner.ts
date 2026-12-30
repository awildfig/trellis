import type { Bar } from "./indicator-math.ts";

export type PriceScanner = "qfl" | "resistance";
export const SCANNER_LOOKBACK = 48;
export const SCANNER_MINUTES = { "5m": 5, "15m": 15, "1h": 60 } as const;
export type ScannerTimeframe = keyof typeof SCANNER_MINUTES;

export function scannerTimeframe(value: unknown): ScannerTimeframe | null {
  return typeof value === "string" && Object.hasOwn(SCANNER_MINUTES, value) ? value as ScannerTimeframe : null;
}

/** Scan only complete, contiguous candles. A pivot needs two closed candles on each side. */
export function scanPrices(mode: PriceScanner, bars: readonly Bar[], minutes: number, now: number) {
  const span = minutes * 60_000;
  const closeAt = Math.floor(now / span) * span;
  const rows = bars.filter((bar) => Number.isFinite(bar.t) && bar.t + span <= closeAt)
    .slice(-SCANNER_LOOKBACK);
  const last = rows.at(-1);
  const stale = !last || last.t + span !== closeAt || rows.length < 7 || rows.some((bar, i) =>
    (i > 0 && bar.t - rows[i - 1]!.t !== span) || !(bar.l > 0 && Number.isFinite(bar.h) && bar.h >= bar.l && bar.c >= bar.l && bar.c <= bar.h));
  if (stale || !last) return { level: null, signal: false, lastClose: null, at: null, rows };

  const support = mode === "qfl";
  let level: number | null = null;
  for (let i = rows.length - 4; i >= 2; i--) {
    const candidate = rows[i]!;
    const neighbours = [rows[i - 2]!, rows[i - 1]!, rows[i + 1]!, rows[i + 2]!];
    if (support ? neighbours.every((bar) => bar.l > candidate.l) : neighbours.every((bar) => bar.h < candidate.h)) {
      level = support ? candidate.l : candidate.h;
      break;
    }
  }
  const prior = rows.at(-2)!;
  const signal = level !== null && (support
    ? prior.c >= level && last.l < level && last.c > level
    : prior.c <= level && last.h > level && last.c < level);
  return { level, signal, lastClose: last.c, at: last.t + span, rows };
}
