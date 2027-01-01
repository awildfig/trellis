import type { Bar } from "./indicator-math.ts";

export const CRUISER = Object.freeze({
  id: "cruiser",
  name: "Cruiser",
  leverage: 10,
  marginPct: 2,
  minuteMs: 60_000,
  targets: [0.5, 1, 2, 5] as const,
  shadowTrades: 10,
  shadowSuccess: 0.5,
});

export interface CruiserSignal {
  /** Time the one-minute signal candle closed. */
  readonly at: number;
  readonly limit: number;
  readonly stop: number;
  /** A new qualifying setup supersedes the previous model trade. */
  readonly replaces: boolean;
}

export function validCruiserBar(bar: Bar): boolean {
  return Number.isSafeInteger(bar.t) && bar.t > 0 && bar.t % CRUISER.minuteMs === 0
    && [bar.o, bar.h, bar.l, bar.c].every((n) => Number.isFinite(n) && n > 0)
    && bar.h >= Math.max(bar.o, bar.c) && bar.l <= Math.min(bar.o, bar.c)
    && Number.isFinite(bar.v) && bar.v! >= 0;
}

/** Wilder smoothing, seeded with a mean of the first 14 readings. */
class Wilder {
  value: number | null = null;
  private size = 0;
  private sum = 0;
  observe(n: number): number | null {
    if (this.value !== null) this.value = (this.value * 13 + n) / 14;
    else {
      this.size += 1;
      this.sum += n;
      if (this.size === 14) this.value = this.sum / 14;
    }
    return this.value;
  }
}

function fisher(value: number, previous: number): number {
  const bounded = Math.min(.999, Math.max(-.999, value));
  return .5 * Math.log((1 + bounded) / (1 - bounded)) + .5 * previous;
}

function keep<T>(items: T[], value: T, length: number): void {
  if (items.length === length) items.shift();
  items.push(value);
}

function bearish(bars: readonly Bar[], previousAtr: number): boolean {
  const b = bars.at(-1)!;
  if (b.c >= b.o) return false;
  const p = bars.at(-2)!, q = bars.at(-3)!;
  const size = b.o - b.c;
  return (p.c > p.o && b.o >= p.c && b.c <= p.o)
    || (b.h - b.o > 2 * size && b.c - b.l < size)
    || (Math.abs(p.c - p.o) < previousAtr * .3 && q.c > q.o && b.c < q.c)
    || (b.h >= Math.max(...bars.slice(-11, -1).map((c) => c.h)) * .998 && b.c < (b.h + b.l) / 2)
    || b.c < b.l + (b.h - b.l) * .33;
}

/** The archived short reversal, on contiguous finished one-minute candles. */
export class CruiserSignalBook {
  private readonly bars: Bar[] = [];
  private readonly midpoints: number[] = [];
  private readonly extremes: number[] = [];
  private readonly rsiHistory: number[] = [];
  private readonly volumes: number[] = [];
  private readonly atr = new Wilder();
  private readonly gains = new Wilder();
  private readonly losses = new Wilder();
  private readonly plus = new Wilder();
  private readonly minus = new Wilder();
  private readonly dmiAtr = new Wilder();
  private smoothPrice = 0;
  private smoothRsi = 0;
  private priceFisher = 0;
  private rsiFisher = 0;
  private pivot: number | null = null;
  private dmiBearish: boolean | null = null;
  private lastCross = -Infinity;
  private lastSignal = -Infinity;
  private shadow: { limit: number; stop: number; hitFirst: boolean } | null = null;
  private completed = 0;
  private hits = 0;

  get lastBar(): number | null { return this.bars.at(-1)?.t ?? null; }
  get completedShadowTrades(): number { return this.completed; }

  observe(bar: Bar): CruiserSignal | null {
    const p = this.bars.at(-1);
    const step = CRUISER.minuteMs;
    if (!validCruiserBar(bar) || (p && bar.t !== p.t + step)) throw new Error("Cruiser needs consecutive closed candles.");
    const previousAtr = this.atr.value ?? 0;
    const range = p ? Math.max(bar.h - bar.l, Math.abs(bar.h - p.c), Math.abs(bar.l - p.c)) : bar.h - bar.l;
    const atr = this.atr.observe(range);
    let rsi: number | null = null;
    if (p) {
      const gain = this.gains.observe(Math.max(bar.c - p.c, 0));
      const loss = this.losses.observe(Math.max(p.c - bar.c, 0));
      if (gain !== null && loss !== null) rsi = loss === 0 ? (gain > 0 ? 100 : 50) : 100 - 100 / (1 + gain / loss);
      const up = bar.h - p.h, down = p.l - bar.l;
      const plus = this.plus.observe(up > down && up > 0 ? up : 0);
      const minus = this.minus.observe(down > up && down > 0 ? down : 0);
      const dmiRange = this.dmiAtr.observe(range);
      if (plus !== null && minus !== null && dmiRange) {
        const isBearish = minus > plus;
        if (isBearish && this.dmiBearish === false) this.lastCross = bar.t;
        this.dmiBearish = isBearish;
      }
    }
    keep(this.bars, bar, 60);
    keep(this.volumes, bar.v!, 20);
    keep(this.rsiHistory, rsi ?? 0, 5);
    const midpoint = (bar.h + bar.l) / 2;
    keep(this.midpoints, midpoint, 9);
    const low = Math.min(...this.midpoints), high = Math.max(...this.midpoints);
    const normalized = high > low ? 2 * (midpoint - low) / (high - low) - 1 : 0;
    this.smoothPrice = .33 * normalized + .67 * this.smoothPrice;
    const pastPrice = this.priceFisher, pastRsi = this.rsiFisher;
    this.priceFisher = fisher(this.smoothPrice, pastPrice);
    if (rsi !== null) {
      this.smoothRsi = .33 * ((rsi - 50) / 50) + .67 * this.smoothRsi;
      this.rsiFisher = fisher(this.smoothRsi, pastRsi);
    }
    keep(this.extremes, Math.max(this.priceFisher, this.rsiFisher), 5);
    if (this.bars.length >= 11) {
      const swing = this.bars.at(-6)!.h;
      if (this.bars.slice(-11, -6).every((b) => swing >= b.h) && this.bars.slice(-5).every((b) => swing > b.h)) this.pivot = swing;
    }
    const overbought = Math.max(...this.extremes) > 1.5 && (this.priceFisher < pastPrice || this.rsiFisher < pastRsi);
    if (this.bars.length === 60 && atr !== null && bar.t - this.lastSignal >= 8 * step && overbought && bearish(this.bars, previousAtr)) {
      const pumpHigh = Math.max(...this.bars.map((b) => b.h)), pumpLow = Math.min(...this.bars.map((b) => b.l));
      const confirmed = (rsi ?? 0) > 70 || Math.max(...this.rsiHistory) > 75
        || bar.v! > 1.2 * this.volumes.reduce((sum, n) => sum + n, 0) / 20
        || this.dmiBearish || bar.t - this.lastCross <= 3 * step;
      if ((pumpHigh - pumpLow) / pumpLow >= .05 && (pumpHigh - bar.c) / pumpHigh <= .02 && confirmed) {
        this.lastSignal = bar.t;
        const stop = Math.min(Math.max(this.pivot ?? pumpHigh, pumpHigh) + .5 * atr, bar.c + 2 * atr);
        const replaces = this.shadow !== null;
        if (replaces) this.completed++;
        this.shadow = { limit: bar.c, stop, hitFirst: false };
        return this.completed >= CRUISER.shadowTrades && this.hits / this.completed >= CRUISER.shadowSuccess && stop > bar.c
          ? { at: bar.t + step, limit: bar.c, stop, replaces }
          : null;
      }
    }
    const open = this.shadow;
    if (open) {
      if (!open.hitFirst && bar.l <= open.limit * (1 - CRUISER.targets[0] / 100)) {
        open.hitFirst = true;
        this.hits++;
      }
      if (bar.l <= open.limit * (1 - CRUISER.targets[3] / 100) || bar.h >= (open.hitFirst ? open.limit : open.stop)) {
        this.completed++;
        this.shadow = null;
      }
    }
    return null;
  }
}
