/**
 * Strategies: indicator rules a bot waits for before it opens a trade.
 *
 * A strategy is `{ long: Group[], short: Group[] }`. A group is a list of
 * conditions, and it is met when every one of its conditions is true. A side
 * is met when any of its groups is. A condition reads one indicator on one
 * timeframe and compares it with a number: below, above, crosses above or
 * crosses below.
 *
 * Only finished candles count, so a rule never fires on a candle that could
 * still change its mind. The live check and the test on past prices both go
 * through `sideMet`, so they agree.
 */

import { indicators, timeframes } from "./indicators.ts";
import { computable, paramsFor, series, warmup, type Bar } from "./indicator-math.ts";
import { isLiqIndicator, liqReading, type LiqPrint } from "./liq-rules.ts";
import { isTaIndicator, taLookback } from "./ta-lib.ts";

export type Timeframe = (typeof timeframes)[number];
export type Operator = "lt" | "gt" | "cross_up" | "cross_down";
export const OPERATORS: readonly Operator[] = ["lt", "gt", "cross_up", "cross_down"];

export interface Condition {
  readonly ind: string;
  readonly tf: Timeframe;
  readonly op: Operator;
  readonly value: number;
  readonly params: Readonly<Record<string, number>>;
}

export interface Group {
  readonly conditions: readonly Condition[];
}

export interface StrategyDef {
  readonly long: readonly Group[];
  readonly short: readonly Group[];
}

export interface SavedStrategy {
  readonly id: string;
  readonly name: string;
  readonly def: StrategyDef;
  readonly updatedAt: number;
}

/**
 * Strategies that come with Trellis, used by the ready-made bots. They are
 * always here, are not in the settings file, and cannot be changed or deleted.
 *
 * `ready-trend`: daily prices say which way the market is going (above or below
 * the 50-day average), and the 4-hour price must be near the edge of its last 50
 * candles in that direction. Chosen on 2023 to 2025 prices and then checked on
 * 2026 prices it had not seen: docs/verification/READY-MADE-BOTS.md.
 */
export const READY_STRATEGIES: readonly SavedStrategy[] = [
  { id: "ready-trend", name: "Trend, both ways (ready-made)", updatedAt: 0, def: {
    long: [{ conditions: [
      { ind: "ema_dist", tf: "1d", op: "gt", value: 0, params: { len: 50 } },
      { ind: "donchian_pos", tf: "4h", op: "gt", value: 80, params: { len: 50 } },
    ] }],
    short: [{ conditions: [
      { ind: "ema_dist", tf: "1d", op: "lt", value: 0, params: { len: 50 } },
      { ind: "donchian_pos", tf: "4h", op: "lt", value: 20, params: { len: 50 } },
    ] }],
  } },
];

export const readyStrategy = (id: string | null | undefined): SavedStrategy | null => READY_STRATEGIES.find((s) => s.id === id) ?? null;

export const MAX_GROUPS = 4;
export const MAX_CONDITIONS = 8;
export const MAX_STRATEGIES = 50;

const byId = new Map(indicators.map((item) => [item.id as string, item as any]));

export const TF_MINUTES: Record<Timeframe, number> = { "1m": 1, "3m": 3, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "1d": 1440 };

const OP_WORDS: Record<Operator, string> = { lt: "is below", gt: "is above", cross_up: "crosses above", cross_down: "crosses below" };

/** A condition in words, as the screens show it. */
export function describeCondition(condition: Condition): string {
  const name = byId.get(condition.ind)?.name ?? condition.ind;
  if (isLiqIndicator(condition.ind)) return `${name} over ${paramsFor(condition.ind, condition.params).windowMin} min ${OP_WORDS[condition.op]} ${condition.value}`;
  return `${name} on ${condition.tf} ${OP_WORDS[condition.op]} ${condition.value}`;
}

export type Validated = { ok: true; def: StrategyDef } | { ok: false; errors: string[] };

/**
 * Checks a strategy from the page. Every refusal is a sentence the page can
 * show next to the rule that caused it.
 */
export function validateStrategy(raw: unknown): Validated {
  const errors: string[] = [];
  const doc = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  for (const key of Object.keys(doc)) if (key !== "long" && key !== "short") errors.push(`Unknown part "${key}". A strategy has long and short rules only.`);

  const side = (name: "long" | "short"): Group[] => {
    const list = doc[name];
    if (list === undefined) return [];
    if (!Array.isArray(list)) { errors.push(`The ${name} rules must be a list.`); return []; }
    if (list.length > MAX_GROUPS) { errors.push(`At most ${MAX_GROUPS} ${name} rules.`); return []; }
    return list.map((rawGroup, index) => {
      const where = `${name === "long" ? "Long" : "Short"} rule ${index + 1}`;
      const conditions = (rawGroup as Record<string, unknown> | null)?.conditions;
      if (!Array.isArray(conditions) || !conditions.length) { errors.push(`${where} needs at least one condition.`); return { conditions: [] }; }
      if (conditions.length > MAX_CONDITIONS) { errors.push(`${where} can have at most ${MAX_CONDITIONS} conditions.`); return { conditions: [] }; }
      const out: Condition[] = [];
      conditions.forEach((c, k) => {
        const parsed = validateCondition(c, `${where}, condition ${k + 1}`, errors);
        if (parsed) out.push(parsed);
      });
      return { conditions: out };
    });
  };

  const def: StrategyDef = { long: side("long"), short: side("short") };
  if (!errors.length && !def.long.length && !def.short.length) errors.push("Add at least one rule.");
  return errors.length ? { ok: false, errors } : { ok: true, def };
}

function validateCondition(raw: unknown, where: string, errors: string[]): Condition | null {
  const c = (raw ?? {}) as Record<string, any>;
  const ind = String(c.ind ?? "");
  const meta = byId.get(ind);
  if (!meta) { errors.push(`${where}: choose an indicator.`); return null; }
  if (!computable(ind) && !isLiqIndicator(ind)) { errors.push(`${where}: ${meta.name} can't be used in a rule yet.`); return null; }
  const tf = String(c.tf ?? "15m") as Timeframe;
  if (!(timeframes as readonly string[]).includes(tf)) { errors.push(`${where}: ${tf} is not a timeframe the desk reads.`); return null; }
  const op = String(c.op ?? "") as Operator;
  if (!OPERATORS.includes(op)) { errors.push(`${where}: choose below, above, crosses above or crosses below.`); return null; }
  const value = typeof c.value === "string" && c.value.trim() !== "" ? Number(c.value) : c.value;
  if (typeof value !== "number" || !Number.isFinite(value)) { errors.push(`${where}: the value must be a number.`); return null; }
  const params: Record<string, number> = {};
  const given = c.params && typeof c.params === "object" ? (c.params as Record<string, unknown>) : {};
  for (const [key, v] of Object.entries(given)) {
    const spec = (meta.params as any[]).find((p) => p.key === key);
    if (!spec) { errors.push(`${where}: ${meta.name} has no setting "${key}".`); continue; }
    const n = Number(v);
    if (!Number.isFinite(n)) { errors.push(`${where}: ${spec.label} must be a number.`); continue; }
    if (spec.choices && !spec.choices.some(([choice]: [number, string]) => choice === n)) {
      errors.push(`${where}: choose a supported ${spec.label.toLowerCase()}.`);
      continue;
    }
    if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) {
      errors.push(`${where}: ${spec.label} must be between ${spec.min} and ${spec.max}.`);
      continue;
    }
    params[key] = spec.int ? Math.round(n) : n;
  }
  if (isTaIndicator(ind) && taLookback(ind, paramsFor(ind, params)) < 0) {
    errors.push(`${where}: ${meta.name} does not support that combination of settings.`);
  }
  return { ind, tf, op, value: Math.min(1e9, Math.max(-1e9, value)), params };
}

/** True when any condition of the side reads the liquidation feed. */
export function usesLiquidations(groups: readonly Group[]): boolean {
  return groups.some((g) => g.conditions.some((c) => isLiqIndicator(c.ind)));
}

/** Every candle timeframe a strategy's side reads (liquidation rules read none). */
export function timeframesOf(groups: readonly Group[]): Timeframe[] {
  return [...new Set(groups.flatMap((g) => g.conditions.filter((c) => !isLiqIndicator(c.ind)).map((c) => c.tf)))].sort((a, b) => TF_MINUTES[a] - TF_MINUTES[b]);
}

/** Candles of each timeframe needed for every indicator to settle. */
export function barsNeeded(groups: readonly Group[], tf: Timeframe): number {
  const list = groups.flatMap((g) => g.conditions.filter((c) => c.tf === tf && !isLiqIndicator(c.ind)));
  // No cap: parameters are already range-checked, and a window must fill to read at all.
  return Math.max(60, ...list.map((c) => warmup(c.ind, c.params) + 2));
}

/** Join finer candles into a coarser timeframe. Only whole candles are kept. */
export function aggregate(bars: readonly Bar[], fromMinutes: number, toMinutes: number): Bar[] {
  if (toMinutes === fromMinutes) return [...bars];
  const span = toMinutes * 60_000, step = fromMinutes * 60_000;
  const out: Bar[] = [];
  let bucket: Bar[] = [];
  let key = -1;
  const flush = () => {
    // Whole only when the finer candles tile the coarser one exactly (3m can't make 5m).
    const whole = bucket.length > 0 && bucket[0].t === key && bucket.every((b, i) => b.t === key + i * step) && bucket.length * step === span;
    if (whole) {
      out.push({ t: key, o: bucket[0].o, h: Math.max(...bucket.map((b) => b.h)), l: Math.min(...bucket.map((b) => b.l)), c: bucket[bucket.length - 1].c, v: bucket.reduce((a, b) => a + (b.v ?? 0), 0) });
    }
    bucket = [];
  };
  for (const bar of bars) {
    const k = Math.floor(bar.t / span) * span;
    if (k !== key) { flush(); key = k; }
    bucket.push(bar);
  }
  flush();
  return out;
}

/** Each condition's series on its own timeframe's candles. */
export interface Prepared {
  readonly frames: Partial<Record<Timeframe, Bar[]>>;
  readonly values: Map<Condition, number[]>;
  /** The forced closes liquidation rules read, or null when the feed is off. */
  readonly liq: { readonly prints: readonly LiqPrint[]; readonly symbol: string } | null;
}

export function prepare(
  groups: readonly Group[],
  frames: Partial<Record<Timeframe, Bar[]>>,
  liq: { readonly prints: readonly LiqPrint[]; readonly symbol: string } | null = null,
): Prepared {
  const values = new Map<Condition, number[]>();
  for (const group of groups) for (const c of group.conditions) {
    if (!isLiqIndicator(c.ind)) values.set(c, series(c.ind, frames[c.tf] ?? [], c.params, TF_MINUTES[c.tf] * 60_000));
  }
  return { frames, values, liq };
}

/** Index of the last candle of `bars` that had closed by `time`, or -1. */
function closedBy(bars: readonly Bar[], minutes: number, time: number): number {
  let lo = 0, hi = bars.length - 1, found = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t + minutes * 60_000 <= time) { found = m; lo = m + 1; } else hi = m - 1;
  }
  return found;
}

export interface ConditionReading {
  readonly text: string;
  readonly value: number | null;
  readonly met: boolean;
}

function conditionState(c: Condition, prepared: Prepared, time: number): { value: number; match: boolean | null } {
  let now = NaN, before = NaN;
  if (isLiqIndicator(c.ind)) {
    // Read on the forced closes heard up to `time`; "before" is one minute earlier, for crossings.
    if (prepared.liq) {
      const { windowMin } = paramsFor(c.ind, c.params);
      now = liqReading(c.ind, prepared.liq.prints, prepared.liq.symbol, time, windowMin);
      before = liqReading(c.ind, prepared.liq.prints, prepared.liq.symbol, time - 60_000, windowMin);
    }
  } else {
    const bars = prepared.frames[c.tf] ?? [];
    const values = prepared.values.get(c) ?? [];
    const minutes = TF_MINUTES[c.tf];
    const i = closedBy(bars, minutes, time);
    now = i >= 0 ? values[i] : NaN;
    before = i >= 1 && bars[i].t - bars[i - 1].t === minutes * 60_000 ? values[i - 1] : NaN;
  }
  let match: boolean | null = null;
  if (Number.isFinite(now)) {
    if (c.op === "lt") match = now < c.value;
    else if (c.op === "gt") match = now > c.value;
    else if (Number.isFinite(before)) match = c.op === "cross_up" ? before <= c.value && now > c.value : before >= c.value && now < c.value;
  }
  return { value: now, match };
}

/** One condition at a moment: its value on the last finished candle, and whether it holds. */
export function readCondition(c: Condition, prepared: Prepared, time: number): ConditionReading {
  const { value, match } = conditionState(c, prepared, time);
  return { text: describeCondition(c), value: Number.isFinite(value) ? Number(value.toPrecision(6)) : null, met: match === true };
}

/** A side is undecided if a rule still could match once its readings arrive. */
export function sideMatch(groups: readonly Group[], prepared: Prepared, time: number): boolean | null {
  let waiting = false;
  for (const group of groups) {
    if (!group.conditions.length) continue;
    let undecided = false;
    let rejected = false;
    for (const condition of group.conditions) {
      const { match } = conditionState(condition, prepared, time);
      if (match === false) { rejected = true; break; }
      undecided ||= match === null;
    }
    if (rejected) continue;
    if (!undecided) return true;
    waiting = true;
  }
  return waiting ? null : false;
}

/** True when any group of the side has every condition met at `time`. */
export function sideMet(groups: readonly Group[], prepared: Prepared, time: number): boolean {
  return sideMatch(groups, prepared, time) === true;
}

/**
 * For each base candle, whether the side's rules were met when it closed.
 * The finest timeframe the rules use is the base; the others are built from it.
 */
export function firesOn(groups: readonly Group[], base: readonly Bar[], baseMinutes: number): boolean[] {
  const frames: Partial<Record<Timeframe, Bar[]>> = {};
  for (const tf of timeframesOf(groups)) frames[tf] = aggregate(base, baseMinutes, TF_MINUTES[tf]);
  const prepared = prepare(groups, frames);
  return base.map((bar) => sideMet(groups, prepared, bar.t + baseMinutes * 60_000));
}

/** The id a new strategy gets: short, readable, unique in `taken`. */
export function strategyId(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken, ...READY_STRATEGIES.map((s) => s.id)]);
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "strategy";
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** The person's saved strategies in a settings document (the ready-made ones are in `READY_STRATEGIES`). */
export function strategiesOf(settings: Record<string, any>): SavedStrategy[] {
  const all = settings?.strategies;
  if (!all || typeof all !== "object" || Array.isArray(all)) return [];
  return Object.entries(all as Record<string, any>)
    .filter(([, s]) => s && typeof s === "object")
    .map(([id, s]) => ({ id, name: String(s.name ?? id), def: s.def ?? { long: [], short: [] }, updatedAt: Number(s.updatedAt) || 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function strategyById(settings: Record<string, any>, id: string | null | undefined): SavedStrategy | null {
  if (!id) return null;
  return readyStrategy(id) ?? strategiesOf(settings).find((s) => s.id === id) ?? null;
}
