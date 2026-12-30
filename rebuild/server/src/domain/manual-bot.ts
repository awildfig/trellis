/**
 * The Manual bot: you open the trade yourself, on the exchange's own app or
 * website or in the Terminal, and the bot puts your take profit and stop loss
 * on it. It never opens a trade.
 *
 * Meanings this module fixes, because the form and the runtime must agree:
 *
 *   - `tpPct` and `slPct` are moves of the price from the trade's average
 *     entry, not a percent of the margin. 0 turns one off; both off is refused.
 *   - A trade keeps the percentages it was picked up with. Changed settings
 *     apply to the next trade.
 *   - A stop or target you set yourself is yours: the bot never moves or
 *     removes it. The bot moves only the ones it placed.
 *   - With two to four take profit levels, the earlier ones each close a part
 *     of the trade and `tpPct` closes what is left. Shares are of the whole
 *     trade, parts already closed included.
 *   - The stop loss can follow: to just past the average entry once a chosen
 *     level has filled or the price has moved far enough, or up one level each
 *     time a level fills. It only ever tightens, and it is the one case where a
 *     stop of yours is moved.
 *   - One bot per account. It looks after every pair that no other bot is
 *     trading, or only the pairs in the list.
 */

import type { BuilderField, Problem } from "./bot-builder.ts";
import type { Machine } from "./lifecycle.ts";

export interface ManualSettings {
  tpPct: number;
  slPct: number;
  /** How many take profit levels: the last one is `tpPct`. */
  targets: "1" | "2" | "3" | "4";
  tp1Pct: number;
  tp1Share: number;
  tp2Pct: number;
  tp2Share: number;
  tp3Pct: number;
  tp3Share: number;
  /** How the stop moves after the trade goes your way. */
  breakEven: "off" | "level" | "ladder" | "move" | "trail";
  beLevel: "1" | "2" | "3";
  bePct: number;
  beOffsetPct: number;
  trailGapPct: number;
  side: "both" | "long" | "short";
  pairMode: "all" | "only" | "except";
  pairs: string[];
}

export const MANUAL_DEFAULT: ManualSettings = {
  tpPct: 2, slPct: 5, targets: "1", tp1Pct: 1, tp1Share: 50, tp2Pct: 1.5, tp2Share: 25, tp3Pct: 1.75, tp3Share: 15,
  breakEven: "level", beLevel: "1", bePct: 1, beOffsetPct: 0.12, trailGapPct: 0.5, side: "both", pairMode: "all", pairs: [],
};

export const MANUAL_GROUPS = [
  { id: "exit", title: "Take profit and stop loss", intro: "Placed on every trade you open, measured from its average entry." },
  { id: "split", title: "Split take profit", intro: "Close part of the trade early and let the rest run to the take profit above." },
  { id: "even", title: "Moving stop loss", intro: "Choose how the stop moves as the trade goes your way." },
  { id: "where", title: "Which trades", intro: "The trades you open yourself that this bot looks after." },
] as const;

const PAIR = /^[A-Z0-9]{2,20}USDT$/;

export const MANUAL_FIELDS: readonly (Omit<BuilderField, "group"> & { group: string })[] = [
  { path: "tpPct", group: "exit", kind: "number", label: "Take profit at", help: "How far the price moves your way before the trade, or what is left of it, closes. At 10x, a 2% move is about 20% on your margin. 0 turns it off.", unit: "%", min: 0, max: 90, step: 0.05 },
  { path: "slPct", group: "exit", kind: "number", label: "Stop loss at", help: "How far the price moves against you before the trade closes. At 10x, a 5% move is about half your margin. 0 turns it off.", unit: "%", min: 0, max: 90, step: 0.05 },
  { path: "targets", group: "split", kind: "select", label: "Take profit levels", help: "The last level is the take profit above.",
    options: [{ value: "1", label: "One" }, { value: "2", label: "Two" }, { value: "3", label: "Three" }, { value: "4", label: "Four" }] },
  { path: "tp1Pct", group: "split", kind: "number", label: "First level at", help: "How far the price moves your way.", unit: "%", min: 0.05, max: 90, step: 0.05, when: { path: "targets", is: ["2", "3", "4"] } },
  { path: "tp1Share", group: "split", kind: "number", label: "First level closes", help: "How much of the whole trade.", unit: "%", min: 1, max: 99, step: 1, when: { path: "targets", is: ["2", "3", "4"] } },
  { path: "tp2Pct", group: "split", kind: "number", label: "Second level at", help: "How far the price moves your way.", unit: "%", min: 0.05, max: 90, step: 0.05, when: { path: "targets", is: ["3", "4"] } },
  { path: "tp2Share", group: "split", kind: "number", label: "Second level closes", help: "How much of the whole trade.", unit: "%", min: 1, max: 99, step: 1, when: { path: "targets", is: ["3", "4"] } },
  { path: "tp3Pct", group: "split", kind: "number", label: "Third level at", help: "How far the price moves your way.", unit: "%", min: 0.05, max: 90, step: 0.05, when: { path: "targets", is: ["4"] } },
  { path: "tp3Share", group: "split", kind: "number", label: "Third level closes", help: "How much of the whole trade.", unit: "%", min: 1, max: 99, step: 1, when: { path: "targets", is: ["4"] } },
  { path: "breakEven", group: "even", kind: "select", label: "Move the stop loss", help: "The first two choices need at least two take profit levels.",
    options: [{ value: "level", label: "To your entry, when a level fills" }, { value: "ladder", label: "Up one level, each time a level fills" }, { value: "move", label: "To your entry, after a price move" }, { value: "trail", label: "Trail the mark price" }, { value: "off", label: "Never" }] },
  { path: "beLevel", group: "even", kind: "select", label: "Which level", help: "The level that has to fill first.",
    options: [{ value: "1", label: "First" }, { value: "2", label: "Second" }, { value: "3", label: "Third" }], when: { path: "breakEven", is: ["level"] } },
  { path: "bePct", group: "even", kind: "number", label: "After a move of", help: "How far the mark price moves your way first. Checked every few seconds.", unit: "%", min: 0.05, max: 90, step: 0.05, when: { path: "breakEven", is: ["move", "trail"] } },
  { path: "beOffsetPct", group: "even", kind: "number", label: "Past your entry by", help: "0.12% covers Bybit's standard fees. 0 is your exact entry.", unit: "%", min: 0, max: 10, step: 0.01, when: { path: "breakEven", is: ["level", "ladder", "move"] } },
  { path: "trailGapPct", group: "even", kind: "number", label: "Trail by", help: "How far the bot's stop sits behind the best mark seen since trailing started.", unit: "%", min: 0.05, max: 25, step: 0.05, when: { path: "breakEven", is: ["trail"] } },
  { path: "side", group: "where", kind: "select", label: "Direction", help: "Trades in the other direction are left alone.",
    options: [{ value: "both", label: "Both" }, { value: "long", label: "Long" }, { value: "short", label: "Short" }] },
  { path: "pairMode", group: "where", kind: "select", label: "Pairs", help: "Pairs another bot is trading are always left to that bot.",
    options: [{ value: "all", label: "Every pair" }, { value: "only", label: "Only these" }, { value: "except", label: "All but these" }] },
  { path: "pairs", group: "where", kind: "pairs", label: "Pair list", help: "Type pair codes such as BTCUSDT, separated by commas.", when: { path: "pairMode", is: ["only", "except"] } },
];

/** Fill a draft from the page onto a base, keeping only known fields. */
export function applyManualDraft(base: ManualSettings, draft: unknown): ManualSettings {
  const next = structuredClone(base) as Record<string, any>;
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return next as ManualSettings;
  for (const field of MANUAL_FIELDS) {
    const value = (draft as Record<string, unknown>)[field.path];
    if (value === undefined) continue;
    if (field.kind === "number") next[field.path] = value === "" || value === null ? null : Number(value);
    else if (field.kind === "pairs") {
      const list = Array.isArray(value) ? value : String(value ?? "").split(/[\s,;]+/);
      next[field.path] = [...new Set(list.map((item) => String(item).toUpperCase().replace(/[^A-Z0-9]/g, "")).filter(Boolean))];
    } else next[field.path] = String(value).trim();
  }
  return next as ManualSettings;
}

export function validateManual(settings: ManualSettings): Problem[] {
  const problems: Problem[] = [];
  for (const field of MANUAL_FIELDS) {
    // A field the form hides is not in use, so it cannot be wrong.
    if (field.when && !(field.when.is as readonly unknown[]).map(String).includes(String((settings as any)[field.when.path]))) continue;
    const value = (settings as any)[field.path];
    if (field.kind === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) problems.push({ path: field.path, message: `${field.label} needs a number.` });
      else if (value < field.min!) problems.push({ path: field.path, message: `${field.label} must be at least ${field.min}.` });
      else if (value > field.max!) problems.push({ path: field.path, message: `${field.label} can be at most ${field.max}.` });
    } else if (field.kind === "select" && !field.options!.some((option) => option.value === value)) {
      problems.push({ path: field.path, message: `Choose one of the options for ${field.label.toLowerCase()}.` });
    }
  }
  const levels = splitsOf(settings);
  const nth = ["first", "second", "third"];
  levels.forEach((level, i) => {
    if (i > 0 && !(level.pct > levels[i - 1].pct)) problems.push({ path: `tp${i + 1}Pct`, message: `The ${nth[i]} level must be further away than the ${nth[i - 1]}.` });
  });
  if (levels.length && settings.tpPct > 0 && !(settings.tpPct > levels[levels.length - 1].pct)) problems.push({ path: "tpPct", message: "The take profit that closes the rest must be further away than the levels before it." });
  if (levels.reduce((sum, level) => sum + level.share, 0) >= 100) problems.push({ path: `tp${levels.length}Share`, message: "The earlier levels must leave some of the trade for the last one. Keep them under 100% together." });
  if (levels.length && settings.breakEven === "level" && Number(settings.beLevel) > levels.length) problems.push({ path: "beLevel", message: `There ${levels.length === 1 ? "is one level" : `are ${levels.length} levels`} before the last one. Choose one of those.` });
  const even = breakEvenOf(settings);
  const trigger = !even ? null : even.after === "move" ? even.pct : levels[(even.after === "level" ? even.level : 1) - 1]?.pct;
  if (even && trigger != null && !(trigger > even.offset)) problems.push({ path: "beOffsetPct", message: "The stop loss must move to a price closer to your entry than the one that triggers it." });
  if (settings.breakEven === "trail") {
    if (!(settings.slPct > 0)) problems.push({ path: "slPct", message: "Set an initial stop loss before using a trailing stop." });
    if (settings.tpPct > 0 && settings.bePct >= settings.tpPct) problems.push({ path: "bePct", message: "Start trailing before the final take profit, or turn that take profit off." });
  }
  if (settings.tpPct === 0 && settings.slPct === 0 && !levels.length) problems.push({ path: "slPct", message: "Set a take profit, a stop loss or both. With both off the bot has nothing to do." });
  if (settings.pairMode !== "all") {
    const bad = settings.pairs.filter((pair) => !PAIR.test(pair));
    if (!settings.pairs.length) problems.push({ path: "pairs", message: "Add at least one pair, or choose every pair." });
    else if (bad.length) problems.push({ path: "pairs", message: `${bad.join(", ")} ${bad.length === 1 ? "is" : "are"} not a USDT pair code, such as BTCUSDT.` });
  }
  return problems;
}

export interface SplitLevel { readonly pct: number; readonly share: number }

/** The levels before the last one: each closes a share of the trade. */
export function splitsOf(settings: ManualSettings): SplitLevel[] {
  return [
    { pct: settings.tp1Pct, share: settings.tp1Share },
    { pct: settings.tp2Pct, share: settings.tp2Share },
    { pct: settings.tp3Pct, share: settings.tp3Share },
  ].slice(0, Number(settings.targets) - 1);
}

/** How the stop loss follows a trade that goes your way. */
export type BreakEven =
  | { readonly after: "level"; readonly level: number; readonly offset: number }
  | { readonly after: "ladder"; readonly offset: number }
  | { readonly after: "move"; readonly pct: number; readonly offset: number };

/** Null when the stop never moves by itself. */
export function breakEvenOf(settings: ManualSettings): BreakEven | null {
  const offset = settings.beOffsetPct;
  if (settings.breakEven === "move") return { after: "move", pct: settings.bePct, offset };
  if (settings.breakEven === "off" || settings.breakEven === "trail" || !splitsOf(settings).length) return null;
  return settings.breakEven === "ladder" ? { after: "ladder", offset } : { after: "level", level: Number(settings.beLevel), offset };
}

export interface TrailingStop {
  readonly activationPct: number;
  readonly gapPct: number;
}

export function trailingStopOf(settings: ManualSettings): TrailingStop | null {
  return settings.breakEven === "trail" ? { activationPct: settings.bePct, gapPct: settings.trailGapPct } : null;
}

/** How far past the average entry the stop belongs now, in percent; null while it has not moved. */
export function stopGoal(even: BreakEven | null | undefined, splits: readonly SplitLevel[], passed: number, movedPct: number): number | null {
  if (!even) return null;
  if (even.after === "move") return movedPct >= even.pct ? even.offset : null;
  if (even.after === "level") return passed >= even.level ? even.offset : null;
  return passed < 1 ? null : passed === 1 ? even.offset : splits[passed - 2].pct;
}

/** Whether the settings cover a trade on this pair and side. */
export function covers(settings: ManualSettings, symbol: string, side: "long" | "short"): boolean {
  if (settings.side !== "both" && settings.side !== side) return false;
  if (settings.pairMode === "only") return settings.pairs.includes(symbol);
  if (settings.pairMode === "except") return !settings.pairs.includes(symbol);
  return true;
}

const pct = (value: number) => `${Number(value.toFixed(2))}%`;

export function summariseManual(settings: ManualSettings) {
  const which = settings.pairMode === "only" ? `on ${settings.pairs.join(", ") || "the pairs you list"}`
    : settings.pairMode === "except" ? `on any pair but ${settings.pairs.join(", ") || "the ones you list"}` : "on any pair";
  const both = settings.tpPct > 0 && settings.slPct > 0;
  const levels = [settings.tpPct > 0 ? `a take profit ${pct(settings.tpPct)}` : null, settings.slPct > 0 ? `a stop loss ${pct(settings.slPct)}` : null].filter(Boolean).join(" and ");
  const splits = splitsOf(settings);
  const even = breakEvenOf(settings);
  const trail = trailingStopOf(settings);
  const left = 100 - splits.reduce((sum, level) => sum + level.share, 0);
  // Below this leverage the exchange's forced close is further away than the stop, roughly.
  const maxLeverage = settings.slPct > 0 ? Math.max(1, Math.floor(100 / (settings.slPct + 0.5))) : null;
  return {
    tpPct: settings.tpPct,
    slPct: settings.slPct,
    splits,
    breakEven: even,
    maxLeverage,
    sentences: [
      `Open a ${settings.side === "both" ? "trade" : settings.side} ${which} yourself. The moment it opens, the bot puts ${levels || "nothing"} from your average entry on it.`,
      both || settings.slPct > 0 ? "They sit on the exchange, so they work even while Trellis is off." : "It sits on the exchange, so it works even while Trellis is off. There is no stop loss.",
      splits.length ? `${splits.map((level) => `At ${pct(level.pct)} it closes ${pct(level.share)} of the trade`).join(". ")}. ${settings.tpPct > 0 ? `The last ${pct(left)} closes at ${pct(settings.tpPct)}` : `The last ${pct(left)} runs until its stop loss`}.` : null,
      even ? `${even.after === "move" ? `When the price has moved ${pct(even.pct)} your way` : `When the ${["first", "second", "third"][even.after === "level" ? even.level - 1 : 0]} level fills`}, the stop loss moves to ${even.offset > 0 ? `${pct(even.offset)} past ` : ""}your entry${even.after === "ladder" && splits.length > 1 ? ", then up one level each time another fills" : ""}, even if you set the stop yourself.` : null,
      even ? "Moving the stop loss needs Trellis to be running." : null,
      trail ? `After the mark moves ${pct(trail.activationPct)} your way, Trellis tightens its stop to within ${pct(trail.gapPct)} of the best mark it sees. Your own stops stay where you put them. Trailing needs Trellis to keep running.` : null,
      trail ? "Add to the trade and the take profit follows your new average. The trailing stop can only tighten." : "Add to the trade and the bot moves every level to match your new average.",
      even ? "Set your own on the exchange and the bot keeps yours until the stop loss moves." : "Set your own on the exchange and the bot keeps yours.",
      maxLeverage !== null ? `Above about ${maxLeverage}x on isolated margin, the exchange can force-close the trade before a ${pct(settings.slPct)} stop is reached.` : null,
    ].filter(Boolean) as string[],
  };
}

/* -------------------------------------------------------------------------- */
/* One trade                                                                   */
/* -------------------------------------------------------------------------- */

export type ManualTradeState =
  | "found"       // seen on the exchange, not decided yet
  | "protecting"  // its take profit and stop loss are being placed
  | "protected"   // the exchange shows them on the position
  | "attention"   // one could not be placed; still trying
  | "left"        // not this bot's to touch
  | "closing"     // the price ran past a level before it was placed
  | "closed";

export type ManualTradeEvent = "take" | "leave" | "placed" | "moved" | "failed" | "retry" | "close" | "gone";

export const MANUAL_TRADE: Machine<ManualTradeState, ManualTradeEvent> = {
  name: "Trade you opened",
  initial: "found",
  moves: {
    found: { take: "protecting", leave: "left" },
    protecting: { placed: "protected", failed: "attention", close: "closing", gone: "closed", leave: "left" },
    protected: { moved: "protecting", close: "closing", gone: "closed", leave: "left" },
    attention: { retry: "protecting", placed: "protected", close: "closing", gone: "closed", leave: "left" },
    left: { take: "protecting", gone: "closed" },
    closing: { gone: "closed" },
    closed: {},
  },
  words: {
    found: "just found",
    protecting: "placing its take profit and stop loss",
    protected: "take profit and stop loss in place",
    attention: "needs a look",
    left: "left alone",
    closing: "closing",
    closed: "closed",
  },
};

export type LevelOwner = "bot" | "you" | "off";

export interface LevelInput {
  readonly side: "long" | "short";
  readonly avgPrice: number;
  readonly mark: number | null;
  readonly pct: number;
  readonly kind: "stop" | "target";
  /** What the exchange shows on the position now. */
  readonly current: number | null;
  /** What this bot last asked for, and what it had there before that. */
  readonly placed: number | null;
  readonly before: number | null;
  /** You have an order of your own that does this level's job. */
  readonly ownOrder: boolean;
  readonly priceStep: number;
  readonly round: (price: number) => number;
}

export interface LevelPlan {
  readonly owner: LevelOwner;
  /** Where the bot wants it; null when the level is not the bot's. */
  readonly want: number | null;
  /** It has to be sent: it is missing or in the wrong place. */
  readonly send: boolean;
  /** The price is already past it, so the exchange would refuse it. */
  readonly past: boolean;
}

/** Decide one level of one trade. Pure: the runtime only carries it out. */
export function planLevel(input: LevelInput): LevelPlan {
  const { current, priceStep } = input;
  const near = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(a - b) <= priceStep * 0.5 + 1e-12;
  const ours = near(current, input.placed) || near(current, input.before);
  if (current !== null && !ours) return { owner: "you", want: null, send: false, past: false };
  if (!(input.pct > 0)) return { owner: "off", want: null, send: false, past: false };
  if (current === null && input.ownOrder) return { owner: "you", want: null, send: false, past: false };
  const up = (input.side === "long") === (input.kind === "target");
  const want = input.round(input.avgPrice * (up ? 1 + input.pct / 100 : 1 - input.pct / 100));
  const send = !near(current, want);
  const past = send && input.mark !== null && (up ? input.mark >= want : input.mark <= want);
  return { owner: "bot", want, send, past };
}

/** The stop has a new place to be, `offset` percent past the average entry. */
export interface BreakEvenInput extends Omit<LevelInput, "pct" | "kind" | "ownOrder"> {
  readonly offset: number;
  /** It has been there once: from then on a stop you move is yours again. */
  readonly done: boolean;
}

/** Where the stop goes once break-even has been reached. It only ever tightens a stop that is not the bot's. */
export function planBreakEven(input: BreakEvenInput): LevelPlan & { readonly reached: boolean } {
  const { current, priceStep } = input;
  const long = input.side === "long";
  const near = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(a - b) <= priceStep * 0.5 + 1e-12;
  const want = input.round(input.avgPrice * (long ? 1 + input.offset / 100 : 1 - input.offset / 100));
  if (near(current, want)) return { owner: "bot", want, send: false, past: false, reached: true };
  const ours = near(current, input.placed) || near(current, input.before);
  const tighter = current !== null && (long ? current > want : current < want);
  if (current !== null && !ours && (input.done || tighter)) return { owner: "you", want: null, send: false, past: false, reached: true };
  const past = input.mark !== null && (long ? input.mark <= want : input.mark >= want);
  return { owner: "bot", want, send: true, past, reached: false };
}

export function planOwnedTrail(
  base: LevelPlan, side: "long" | "short", current: number | null, mark: number | null, peak: number | null, gapPct: number,
  floor: number | null, step: number, round: (price: number) => number,
): LevelPlan {
  if (base.owner !== "bot" || base.want === null) return base;
  const long = side === "long";
  const tighter = long ? Math.max : Math.min;
  let want = tighter(base.want, floor ?? base.want, current ?? base.want);
  if (peak !== null) want = tighter(want, round(peak * (long ? 1 - gapPct / 100 : 1 + gapPct / 100)));
  const send = current === null || Math.abs(current - want) > step / 2;
  const past = send && (mark === null || (long ? mark <= want : mark >= want));
  // A retreat before an amendment leaves the previous stop on the exchange.
  if (past && current !== null) return { owner: "bot", want: current, send: false, past: false };
  return { owner: "bot", want, send, past };
}

/* -------------------------------------------------------------------------- */
/* One earlier take profit level: a reduce-only limit order                     */
/* -------------------------------------------------------------------------- */

export type SplitState = "waiting" | "sending" | "resting" | "filled";
export type SplitEvent = "send" | "seen" | "gone" | "fill";

export const SPLIT: Machine<SplitState, SplitEvent> = {
  name: "Take profit level",
  initial: "waiting",
  moves: {
    waiting: { send: "sending" },
    sending: { seen: "resting", fill: "filled", gone: "waiting" },
    resting: { seen: "resting", fill: "filled", gone: "waiting" },
    filled: {},
  },
  words: { waiting: "not placed yet", sending: "being placed", resting: "in place", filled: "taken" },
};

export interface SplitRules { readonly priceStep: number; readonly qtyStep: number; readonly minQty: number; readonly minNotional: number | null }

/**
 * The order one level needs. `size` is what is open now, `taken` what the
 * levels have closed already, `done` what this level itself has closed.
 * Null when the exchange would refuse an order that small.
 */
export function planSplit(
  level: { pct: number; share: number; done: number }, side: "long" | "short", avgPrice: number, size: number, taken: number, rules: SplitRules, round: (price: number) => number,
): { price: number; qty: number } | null {
  const price = round(avgPrice * (side === "long" ? 1 + level.pct / 100 : 1 - level.pct / 100));
  const target = ((size + taken) * level.share) / 100 - level.done;
  const qty = Number((Math.floor(target / rules.qtyStep + 1e-9) * rules.qtyStep).toFixed(10));
  if (!(price > 0) || !(qty >= rules.minQty) || !(qty > 0) || qty > size + 1e-9 || (rules.minNotional !== null && qty * price < rules.minNotional)) return null;
  return { price, qty };
}
