/**
 * Grids, as two state machines, a plan and a replay.
 *
 * A grid splits a price range into steps ("cells"). Each cell trades the
 * same small round trip again and again: buy at its lower line and sell at
 * its upper line (a long cell), or sell at the upper line and buy back at the
 * lower one (a short cell). Every finished round trip keeps the gap between
 * the two lines.
 *
 * A cell:
 *
 *   ready ──entryPlaced──▶ entering ──entryFilled──▶ holding ──exitPlaced──▶ exiting
 *     ▲                       │ entryGone                                     │
 *     └───────────────────────┘◀──────────────────exitFilled──────────────────┘
 *                                                  (round trip done)
 *   any ──stop──▶ stopped
 *
 * The grid:
 *
 *   starting ─placed─▶ running ─stop / stopLine─▶ stopping ─flat─▶ stopped
 *      │                 │  ▲                                        │   │
 *      └──problem──▶ attention ─resolved─┘                 restart ─┘   └─ delete ─▶ deleted
 *
 * A grid waiting for you (attention) still closes at its stop line, and goes
 * back to starting (retry) when it never got as far as planning its steps.
 *
 * Which cells are long and which short depends on the direction and where
 * price stood when the grid started:
 *   - neutral: cells below price are long, cells above are short, so the grid
 *     starts with no position and sells into rises, buys into falls.
 *   - long: every cell is long; cells at or above price are bought at the
 *     start, so the grid holds a long from the first minute.
 *   - short: the mirror.
 */

import type { Machine } from "./lifecycle.ts";

/* ------------------------------------------------------------- machines */

export type GridState = "starting" | "running" | "attention" | "stopping" | "stopped" | "deleted";
export type GridEvent = "placed" | "problem" | "resolved" | "retry" | "stop" | "stopLine" | "flat" | "restart" | "delete";

export const GRID: Machine<GridState, GridEvent> = {
  name: "Grid",
  initial: "starting",
  moves: {
    starting: { placed: "running", problem: "attention", stop: "stopping" },
    running: { stop: "stopping", stopLine: "stopping", problem: "attention" },
    attention: { resolved: "running", retry: "starting", stop: "stopping", stopLine: "stopping" },
    stopping: { flat: "stopped" },
    stopped: { restart: "starting", delete: "deleted" },
    deleted: {},
  },
  words: {
    starting: "placing its orders",
    running: "running",
    attention: "waiting for you",
    stopping: "stopping and closing",
    stopped: "stopped",
    deleted: "deleted",
  },
};

export type CellState = "ready" | "entering" | "holding" | "exiting" | "stopped";
export type CellEvent = "entryPlaced" | "entryFilled" | "entryGone" | "exitPlaced" | "exitFilled" | "exitGone" | "stop";

export const GRID_CELL: Machine<CellState, CellEvent> = {
  name: "Grid step",
  initial: "ready",
  moves: {
    ready: { entryPlaced: "entering", entryFilled: "holding", stop: "stopped" },
    entering: { entryFilled: "holding", entryGone: "ready", stop: "stopped" },
    holding: { exitPlaced: "exiting", stop: "stopped" },
    exiting: { exitFilled: "ready", exitGone: "holding", stop: "stopped" },
    stopped: {},
  },
  words: {
    ready: "about to place its order",
    entering: "waiting to fill",
    holding: "filled, placing its exit",
    exiting: "waiting to take profit",
    stopped: "stopped",
  },
};

/* ------------------------------------------------------------------ plan */

export type GridDirection = "neutral" | "long" | "short";
export type GridSpacing = "arithmetic" | "geometric";

export interface GridSpec {
  readonly symbol: string;
  readonly lower: number;
  readonly upper: number;
  /** Number of price lines, the two ends included. Cells are one fewer. */
  readonly levels: number;
  readonly spacing: GridSpacing;
  readonly direction: GridDirection;
  /** Margin per step, in USDT. */
  readonly orderQuote: number;
  readonly leverage: number;
  /** Close the grid when price goes this % beyond either end. 0 never. */
  readonly stopPct: number;
  readonly trailMode?: "off" | "grow" | "shift";
  readonly trailMaxSteps?: number;
  readonly trailMaxPct?: number;
  /** Whole-grid profit and loss thresholds in USDT before fees. Zero is off. */
  readonly profitTargetUsd?: number;
  readonly lossLimitUsd?: number;
}

export const GRID_DEFAULT = { levels: 12, leverage: 3, orderQuote: 20, spacing: "geometric", direction: "neutral", stopPct: 5 } as const;

/** Maker and taker fees used by the replay, as fractions (Bybit's standard rates). */
export const MAKER_FEE = 0.0002;
export const TAKER_FEE = 0.00055;

export function gridLines(spec: Pick<GridSpec, "lower" | "upper" | "levels" | "spacing">): number[] {
  const n = Math.max(2, Math.floor(spec.levels));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);
    out.push(spec.spacing === "geometric" ? spec.lower * (spec.upper / spec.lower) ** f : spec.lower + (spec.upper - spec.lower) * f);
  }
  return out;
}

export function gridProblems(spec: GridSpec): string[] {
  const out: string[] = [];
  if (!/^[A-Z0-9]{2,30}$/.test(spec.symbol)) out.push("Pick a pair, for example BTCUSDT.");
  if (!(spec.lower > 0) || !(spec.upper > spec.lower)) out.push("The top of the range must be above the bottom, and both above 0.");
  if (!(spec.levels >= 3 && spec.levels <= 101)) out.push("Use between 3 and 101 price lines.");
  if (!(spec.orderQuote >= 1)) out.push("Each step needs at least 1 USDT.");
  if (!(spec.leverage >= 1 && spec.leverage <= 20)) out.push("Leverage must be between 1x and 20x.");
  if (!(spec.stopPct >= 0 && spec.stopPct <= 50)) out.push("The stop beyond the range must be between 0% and 50%.");
  if (spec.trailMode && spec.trailMode !== "off") {
    if (!["grow", "shift"].includes(spec.trailMode)) out.push("Choose how the grid follows price.");
    if (!Number.isInteger(spec.trailMaxSteps) || !(spec.trailMaxSteps! >= 1 && spec.trailMaxSteps! <= 20)) out.push("Allow 1 to 20 trailing steps.");
    if (!(spec.trailMaxPct! >= 0.1 && spec.trailMaxPct! <= 50)) out.push("Limit the trailing range to 0.1–50% past its original edges.");
  }
  for (const [value, label] of [[spec.profitTargetUsd ?? 0, "profit target"], [spec.lossLimitUsd ?? 0, "loss limit"]] as const) {
    if (!(value >= 0 && value <= 1_000_000)) out.push(`Set a ${label} between 0 and 1,000,000 USDT.`);
  }
  if (spec.lower > 0 && spec.upper > spec.lower && spec.levels >= 3) {
    const lines = gridLines(spec);
    const gap = Math.min(...lines.slice(1).map((p, i) => (p - lines[i]!) / lines[i]!)) * 100;
    // A round trip pays two fees; the gap must beat them comfortably.
    if (gap < 0.15) out.push(`Steps are only ${gap.toFixed(3)}% apart, less than the exchange's fees on a round trip. Use fewer lines or a wider range.`);
  }
  return out;
}

export interface CellPlan {
  readonly index: number;
  readonly kind: "long" | "short";
  /** Where the cell opens: the lower line for a long cell, the upper for a short. */
  readonly entry: number;
  readonly exit: number;
  /** True when the cell is filled at the market when the grid starts. */
  readonly seed: boolean;
}

/** The cells a grid trades, given where price is when it starts. */
export function planCells(spec: GridSpec, price: number): CellPlan[] {
  const lines = gridLines(spec);
  const out: CellPlan[] = [];
  for (let i = 0; i < lines.length - 1; i++) {
    const lo = lines[i]!;
    const hi = lines[i + 1]!;
    if (spec.direction === "neutral") {
      if (hi <= price) out.push({ index: i, kind: "long", entry: lo, exit: hi, seed: false });
      else if (lo >= price) out.push({ index: i, kind: "short", entry: hi, exit: lo, seed: false });
      // The cell price is inside trades nothing until price leaves it.
    } else if (spec.direction === "long") {
      out.push({ index: i, kind: "long", entry: lo, exit: hi, seed: hi > price });
    } else {
      out.push({ index: i, kind: "short", entry: hi, exit: lo, seed: lo < price });
    }
  }
  return out;
}

/** Coins per step: the step's margin times leverage, at the step's entry price. */
export function cellQty(spec: Pick<GridSpec, "orderQuote" | "leverage">, entry: number): number {
  return entry > 0 ? (spec.orderQuote * spec.leverage) / entry : 0;
}

export function readGridSpec(body: Record<string, any>, defaults: Record<string, any> = {}): GridSpec {
  const n = (v: unknown, d: number) => (v === undefined || v === null || v === "" ? d : Number(v));
  return {
    symbol: String(body.symbol ?? "").trim().toUpperCase(),
    lower: n(body.lower, NaN),
    upper: n(body.upper, NaN),
    levels: Math.round(n(body.levels, n(defaults.levels, GRID_DEFAULT.levels))),
    spacing: (body.spacing ?? defaults.spacing) === "arithmetic" ? "arithmetic" : "geometric",
    direction: ["long", "short"].includes(body.direction) ? body.direction : "neutral",
    orderQuote: n(body.orderQuote, n(defaults.orderQuote, GRID_DEFAULT.orderQuote)),
    leverage: n(body.leverage, n(defaults.leverage, GRID_DEFAULT.leverage)),
    stopPct: n(body.stopPct, GRID_DEFAULT.stopPct),
    ...(body.trailMode !== undefined ? {
      trailMode: body.trailMode,
      trailMaxSteps: n(body.trailMaxSteps, 4),
      trailMaxPct: n(body.trailMaxPct, 10),
    } : {}),
    ...(body.profitTargetUsd !== undefined ? { profitTargetUsd: n(body.profitTargetUsd, 0) } : {}),
    ...(body.lossLimitUsd !== undefined ? { lossLimitUsd: n(body.lossLimitUsd, 0) } : {}),
  };
}

export interface GridTrail { low: number; high: number; moves: number }

function gridLine(spec: GridSpec, index: number): number {
  const fraction = index / (spec.levels - 1);
  return spec.spacing === "geometric" ? spec.lower * (spec.upper / spec.lower) ** fraction : spec.lower + (spec.upper - spec.lower) * fraction;
}

export function gridTrailLines(spec: GridSpec, trail?: GridTrail): number[] {
  if (!trail) return gridLines(spec);
  return Array.from({ length: trail.high - trail.low + 1 }, (_, i) => gridLine(spec, trail.low + i));
}

export function gridTrailPlan(spec: GridSpec, price: number, previous?: GridTrail): { next: GridTrail; cell: CellPlan; drop: number | null } | null {
  if (spec.trailMode !== "grow" && spec.trailMode !== "shift") return null;
  const state = previous ?? { low: 0, high: spec.levels - 1, moves: 0 };
  if (state.moves >= (spec.trailMaxSteps ?? 0)) return null;
  const up = price > gridLine(spec, state.high) && spec.direction !== "long";
  const down = price < gridLine(spec, state.low) && spec.direction !== "short";
  if (!up && !down) return null;
  const edge = gridLine(spec, up ? state.high + 1 : state.low - 1);
  const max = (spec.trailMaxPct ?? 0) / 100;
  // Only place a resting order. A jump past the new line must not chase price.
  if (up ? edge <= price || edge > spec.upper * (1 + max) : edge >= price || edge < spec.lower * (1 - max)) return null;
  const shift = spec.trailMode === "shift";
  return {
    next: { low: state.low + (up ? Number(shift) : -1), high: state.high + (up ? 1 : -Number(shift)), moves: state.moves + 1 },
    cell: { index: up ? state.high : state.low - 1, kind: up ? "short" : "long", entry: edge, exit: gridLine(spec, up ? state.high : state.low), seed: false },
    drop: shift ? (up ? state.low : state.high - 1) : null,
  };
}

export function gridPnlStop(spec: GridSpec, pnl: number): string | null {
  if ((spec.profitTargetUsd ?? 0) > 0 && pnl >= spec.profitTargetUsd!) return "The grid reached its profit target.";
  if ((spec.lossLimitUsd ?? 0) > 0 && pnl <= -spec.lossLimitUsd!) return "The grid reached its loss limit.";
  return null;
}

/** The stop lines beyond the range, or null when there are none. */
export function stopLines(spec: GridSpec, trail?: GridTrail): { low: number; high: number } | null {
  if (!(spec.stopPct > 0)) return null;
  const lower = trail ? gridLine(spec, trail.low) : spec.lower;
  const upper = trail ? gridLine(spec, trail.high) : spec.upper;
  return { low: lower * (1 - spec.stopPct / 100), high: upper * (1 + spec.stopPct / 100) };
}

/* ---------------------------------------------------------------- replay */

export interface Candle {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
}

export interface GridReplay {
  readonly from: number;
  readonly to: number;
  readonly days: number;
  readonly startPrice: number;
  readonly endPrice: number;
  /** Finished round trips. */
  readonly roundTrips: number;
  /** Profit from finished round trips, after fees. */
  readonly gridProfit: number;
  readonly fees: number;
  /** What the steps still held would make or lose if closed at the end. */
  readonly openResult: number;
  readonly total: number;
  /** Margin the grid uses at most: every step's margin. */
  readonly margin: number;
  readonly totalPct: number;
  readonly worstDrop: number;
  readonly stoppedAt: number | null;
  readonly stoppedWhy: string | null;
  readonly timeInRangePct: number;
}

/**
 * Replay a grid over candles. Inside each candle price is taken to go
 * open → low → high → close when it closed up, and open → high → low → close
 * when it closed down. Fills happen at the order's own line, at maker fee;
 * the start and a stop pay taker fee. Errs against the grid: at most one fill
 * per order per leg of that path.
 */
export function replayGrid(spec: GridSpec, candles: readonly Candle[]): GridReplay {
  const first = candles[0];
  const last = candles[candles.length - 1];
  const startPrice = first?.o ?? 0;
  const plan = planCells(spec, startPrice);
  type Sim = { plan: CellPlan; qty: number; holding: boolean; held: number };
  const cells: Sim[] = plan.map((p) => ({ plan: p, qty: cellQty(spec, p.entry), holding: false, held: 0 }));
  let fees = 0;
  let profit = 0;
  let tripGain = 0;
  let trips = 0;
  for (const cell of cells) {
    if (cell.plan.seed) {
      cell.holding = true;
      cell.held = startPrice;
      fees += cell.qty * startPrice * TAKER_FEE;
    }
  }
  const openPnl = (price: number) => cells.reduce((sum, c) => sum + (c.holding ? (c.plan.kind === "long" ? price - c.held : c.held - price) * c.qty : 0), 0);
  let trail: GridTrail | undefined;
  let peakCells = cells.length;
  let peak = 0;
  let worst = 0;
  let stoppedAt: number | null = null;
  let stoppedWhy: string | null = null;
  let inRange = 0;
  const walk = (from: number, to: number) => {
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    // Rising: sells fill (long exits, short entries). Falling: buys fill.
    const order = to >= from ? [...cells].sort((a, b) => a.plan.entry - b.plan.entry) : [...cells].sort((a, b) => b.plan.entry - a.plan.entry);
    for (const cell of order) {
      const { kind, entry, exit } = cell.plan;
      if (!cell.holding) {
        const fills = kind === "long" ? to < from && entry >= lo && entry <= hi : to > from && entry >= lo && entry <= hi;
        if (fills) {
          cell.holding = true;
          cell.held = entry;
          fees += cell.qty * entry * MAKER_FEE;
        }
      } else {
        const fills = kind === "long" ? to > from && exit >= lo && exit <= hi : to < from && exit >= lo && exit <= hi;
        if (fills) {
          cell.holding = false;
          const gain = (kind === "long" ? exit - cell.held : cell.held - exit) * cell.qty;
          fees += cell.qty * exit * MAKER_FEE;
          profit += gain;
          tripGain += gain;
          trips += 1;
        }
      }
    }
  };
  for (const candle of candles) {
    const path = candle.c >= candle.o ? [candle.o, candle.l, candle.h, candle.c] : [candle.o, candle.h, candle.l, candle.c];
    for (let i = 1; i < path.length; i++) walk(path[i - 1]!, path[i]!);
    if (candle.c >= gridLine(spec, trail?.low ?? 0) && candle.c <= gridLine(spec, trail?.high ?? spec.levels - 1)) inRange += 1;
    const equity = profit - fees + openPnl(candle.c);
    peak = Math.max(peak, equity);
    worst = Math.min(worst, equity - peak);
    const lines = stopLines(spec, trail);
    const rangeStop = lines && (candle.l <= lines.low || candle.h >= lines.high) ? (candle.l <= lines.low ? lines.low : lines.high) : null;
    const pnlStop = gridPnlStop(spec, profit + openPnl(candle.c));
    if (rangeStop !== null || pnlStop) {
      const at = rangeStop ?? candle.c;
      const closing = openPnl(at);
      fees += cells.reduce((sum, c) => sum + (c.holding ? c.qty * at * TAKER_FEE : 0), 0);
      profit += closing;
      for (const c of cells) c.holding = false;
      stoppedAt = candle.t;
      stoppedWhy = rangeStop === null ? pnlStop : rangeStop === lines?.low ? "Price fell through the stop below the range." : "Price rose through the stop above the range.";
      break;
    }
    const move = gridTrailPlan(spec, candle.c, trail);
    if (move) {
      const drop = cells.findIndex((cell) => cell.plan.index === move.drop);
      if (drop < 0 || !cells[drop]!.holding) {
        if (drop >= 0) cells.splice(drop, 1);
        cells.push({ plan: move.cell, qty: cellQty(spec, move.cell.entry), holding: false, held: 0 });
        trail = move.next;
        peakCells = Math.max(peakCells, cells.length);
      }
    }
  }
  const endPrice = stoppedAt !== null ? (candles.find((c) => c.t === stoppedAt)?.c ?? last?.c ?? 0) : last?.c ?? 0;
  const openResult = stoppedAt !== null ? 0 : openPnl(endPrice);
  const margin = peakCells * spec.orderQuote;
  const total = profit - fees + openResult;
  const from = first?.t ?? 0;
  const to = stoppedAt ?? last?.t ?? 0;
  return {
    from, to, days: Math.max(0, (to - from) / 86_400_000), startPrice, endPrice,
    roundTrips: trips, gridProfit: tripGain - fees, fees, openResult, total, margin,
    totalPct: margin > 0 ? (total / margin) * 100 : 0, worstDrop: worst, stoppedAt, stoppedWhy,
    timeInRangePct: candles.length ? (inRange / candles.length) * 100 : 0,
  };
}

/**
 * A grid for recent prices: the range most of the last week traded in, with
 * steps about 0.6% apart (comfortably more than a round trip's fees).
 */
export function suggestGrid(symbol: string, candles: readonly Candle[], defaults: Record<string, any> = {}): GridSpec | null {
  const week = candles.slice(-7 * 96);
  if (week.length < 24) return null;
  const lows = week.map((c) => c.l).sort((a, b) => a - b);
  const highs = week.map((c) => c.h).sort((a, b) => a - b);
  const lower = lows[Math.floor(lows.length * 0.05)]!;
  const upper = highs[Math.ceil(highs.length * 0.95) - 1]!;
  if (!(upper > lower)) return null;
  const levels = Math.max(5, Math.min(41, Math.round(Math.log(upper / lower) / Math.log(1.006)) + 1));
  return {
    symbol, lower, upper, levels, spacing: "geometric", direction: "neutral",
    orderQuote: Number(defaults.orderQuote ?? GRID_DEFAULT.orderQuote),
    leverage: Number(defaults.leverage ?? GRID_DEFAULT.leverage),
    stopPct: GRID_DEFAULT.stopPct,
  };
}
