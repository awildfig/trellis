import type { RingPrint } from "./ring.ts";

export const SIZE_WINDOW_DAYS = 30;
export const SIZE_SAMPLES_PER_GROUP = 1_000;
export const SIZE_MIN_SAMPLES = 30;
export const SIZE_PERCENTILES = [20, 40, 50, 60, 75, 80, 90, 95, 99] as const;
const WINDOW_MS = SIZE_WINDOW_DAYS * 86_400_000;
const MAX_GROUPS = 256;

interface SizeSample {
  readonly at: number;
  readonly usd: number;
}

interface SizeGroup {
  readonly source: string;
  readonly symbol: string;
  readonly side: RingPrint["side"];
  readonly samples: SizeSample[];
}

const key = (source: string, symbol: string, side: RingPrint["side"]) => `${source}:${symbol}:${side}`;

function percentileOf(sorted: readonly number[], percentile: number): number {
  const index = (sorted.length - 1) * percentile / 100;
  const lower = Math.floor(index);
  return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
}

/** In-process history of measured, entry-eligible prints, grouped by feed, pair and side. */
export class LiquidationSizes {
  private readonly groups = new Map<string, SizeGroup>();

  record(print: RingPrint, at: number): void {
    if (print.sizeEstimated || !print.symbol || !(print.sizeUsd > 0)) return;
    const id = key(print.src, print.symbol, print.side);
    const group = this.groups.get(id) ?? { source: print.src, symbol: print.symbol, side: print.side, samples: [] };
    group.samples.push({ at, usd: print.sizeUsd });
    if (group.samples.length > SIZE_SAMPLES_PER_GROUP) group.samples.shift();
    this.groups.delete(id);
    this.groups.set(id, group);
    if (this.groups.size > MAX_GROUPS) this.groups.delete(this.groups.keys().next().value!);
  }

  private sorted(group: SizeGroup, before: number, includeCurrent = false): number[] {
    return group.samples.filter(({ at }) => at > before - WINDOW_MS && (at < before || (includeCurrent && at === before))).map(({ usd }) => usd).sort((a, b) => a - b);
  }

  threshold(source: string, symbol: string, side: RingPrint["side"], percentile: number, before: number): number | null {
    if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) return null;
    const group = this.groups.get(key(source, symbol, side));
    if (!group) return null;
    const sorted = this.sorted(group, before);
    return sorted.length >= SIZE_MIN_SAMPLES ? percentileOf(sorted, percentile) : null;
  }

  rows(sources: readonly string[], now: number) {
    const wanted = new Set(sources);
    return [...this.groups.values()].filter(({ source }) => wanted.has(source)).flatMap((group) => {
      const sorted = this.sorted(group, now, true);
      return sorted.length ? [{ source: group.source, symbol: group.symbol, side: group.side, count: sorted.length,
        usd: SIZE_PERCENTILES.map((pct) => sorted.length >= SIZE_MIN_SAMPLES ? percentileOf(sorted, pct) : null) }] : [];
    });
  }
}
