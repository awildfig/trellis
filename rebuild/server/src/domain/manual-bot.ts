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
 *   - One bot per account. It looks after every pair that no other bot is
 *     trading, or only the pairs in the list.
 */

import type { BuilderField, Problem } from "./bot-builder.ts";
import type { Machine } from "./lifecycle.ts";

export interface ManualSettings {
  tpPct: number;
  slPct: number;
  side: "both" | "long" | "short";
  pairMode: "all" | "only" | "except";
  pairs: string[];
}

export const MANUAL_DEFAULT: ManualSettings = { tpPct: 2, slPct: 5, side: "both", pairMode: "all", pairs: [] };

export const MANUAL_GROUPS = [
  { id: "exit", title: "Take profit and stop loss", intro: "Placed on every trade you open, measured from its average entry." },
  { id: "where", title: "Which trades", intro: "The trades you open yourself that this bot looks after." },
] as const;

const PAIR = /^[A-Z0-9]{2,20}USDT$/;

export const MANUAL_FIELDS: readonly (Omit<BuilderField, "group"> & { group: string })[] = [
  { path: "tpPct", group: "exit", kind: "number", label: "Take profit at", help: "How far the price moves your way before the trade closes. At 10x, a 2% move is about 20% on your margin. 0 turns it off.", unit: "%", min: 0, max: 90, step: 0.05 },
  { path: "slPct", group: "exit", kind: "number", label: "Stop loss at", help: "How far the price moves against you before the trade closes. At 10x, a 5% move is about half your margin. 0 turns it off.", unit: "%", min: 0, max: 90, step: 0.05 },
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
    const value = (settings as any)[field.path];
    if (field.kind === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) problems.push({ path: field.path, message: `${field.label} needs a number.` });
      else if (value < field.min!) problems.push({ path: field.path, message: `${field.label} must be at least ${field.min}.` });
      else if (value > field.max!) problems.push({ path: field.path, message: `${field.label} can be at most ${field.max}.` });
    } else if (field.kind === "select" && !field.options!.some((option) => option.value === value)) {
      problems.push({ path: field.path, message: `Choose one of the options for ${field.label.toLowerCase()}.` });
    }
  }
  if (settings.tpPct === 0 && settings.slPct === 0) problems.push({ path: "slPct", message: "Set a take profit, a stop loss or both. With both off the bot has nothing to do." });
  if (settings.pairMode !== "all") {
    const bad = settings.pairs.filter((pair) => !PAIR.test(pair));
    if (!settings.pairs.length) problems.push({ path: "pairs", message: "Add at least one pair, or choose every pair." });
    else if (bad.length) problems.push({ path: "pairs", message: `${bad.join(", ")} ${bad.length === 1 ? "is" : "are"} not a USDT pair code, such as BTCUSDT.` });
  }
  return problems;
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
  // Below this leverage the exchange's forced close is further away than the stop, roughly.
  const maxLeverage = settings.slPct > 0 ? Math.max(1, Math.floor(100 / (settings.slPct + 0.5))) : null;
  return {
    tpPct: settings.tpPct,
    slPct: settings.slPct,
    maxLeverage,
    sentences: [
      `Open a ${settings.side === "both" ? "trade" : settings.side} ${which} yourself. The moment it opens, the bot puts ${levels || "nothing"} from your average entry on it.`,
      both || settings.slPct > 0 ? "They sit on the exchange, so they work even while Trellis is off." : "It sits on the exchange, so it works even while Trellis is off. There is no stop loss.",
      "Add to the trade and the bot moves them to match your new average.",
      "Set your own on the exchange and the bot keeps yours.",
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
