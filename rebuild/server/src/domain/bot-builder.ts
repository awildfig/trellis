/**
 * The bot builder: one description of a liquidation scalper's settings that the
 * server validates against and the page builds its form from.
 *
 * Everything a person can set is listed once in `FIELDS`, with its plain label,
 * its help line, its group, its limits and the unit it is shown in. The page
 * reads that list from `GET /api/bots/builder`, so a label or a limit changes in
 * one place and the form, the validation and the error sentences agree.
 *
 * Settings live where the bot loop already reads them: a context's `entry`,
 * `strategy` and `filters` blocks (`runtime/tick.ts` `readEntrySettings`), and
 * the bot's on/off state in `contexts[ctx].botSlots.bot1`.
 *
 * Meanings this module fixes, because the runtime and the page must agree:
 *
 *   - `entry.entrySizeUsd` is the position value of the first order, in USDT
 *     (not the margin). Margin used is that value divided by the leverage.
 *   - `strategy.levels` are the distances, in percent from the first entry
 *     price, at which each averaging order rests. Their count is
 *     `strategy.dcaNumOrders`.
 *   - Averaging order sizes: the first is `strategy.firstDcaUsd` percent of the
 *     entry, and each next one is the previous one times
 *     `strategy.dcaMultiplier`.
 *   - `strategy.slPct` is the stop distance from the average entry price, and it
 *     is required: a bot cannot be saved or switched on without one.
 */

export type BotSettings = {
  entry: Record<string, any>;
  strategy: Record<string, any>;
  filters: Record<string, any>;
};

export type FieldKind = "number" | "select" | "pairs" | "boolean" | "levels";

export interface BuilderField {
  readonly path: string;
  readonly group: GroupId;
  readonly kind: FieldKind;
  readonly label: string;
  readonly help: string;
  readonly unit?: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly integer?: boolean;
  readonly options?: readonly { value: string; label: string }[];
  /** Shown under "More settings" rather than in the main form. */
  readonly advanced?: boolean;
  /** Only shown when another field has this value. */
  readonly when?: { readonly path: string; readonly is: readonly unknown[] };
}

export type GroupId = "where" | "size" | "enter" | "average" | "exit";

export const GROUPS: readonly { id: GroupId; title: string; intro: string }[] = [
  { id: "where", title: "Where it trades", intro: "Which pairs the bot watches and which way it may trade." },
  { id: "size", title: "How much", intro: "The size of each trade and the leverage it uses." },
  { id: "enter", title: "When it enters", intro: "What has to happen before the bot opens a trade." },
  { id: "average", title: "Averaging down", intro: "Extra orders that add to a trade if the price moves against it, so it needs a smaller bounce to reach the target." },
  { id: "exit", title: "Profit and stop", intro: "Where each trade takes its profit, and the stop that closes it if the price keeps going the wrong way. Every trade has a stop." },
];

const SIDE_OPTIONS = [
  { value: "both", label: "Long and short" },
  { value: "long", label: "Long only" },
  { value: "short", label: "Short only" },
];

const TIMEFRAME_OPTIONS = [
  { value: "1m", label: "1 minute" },
  { value: "3m", label: "3 minutes" },
  { value: "5m", label: "5 minutes" },
  { value: "15m", label: "15 minutes" },
  { value: "1h", label: "1 hour" },
];

export const FIELDS: readonly BuilderField[] = [
  // Where it trades
  { path: "entry.pairMode", group: "where", kind: "select", label: "Pairs",
    help: "Pick the pairs yourself, or let the desk choose the busiest pairs that pass the filters.",
    options: [{ value: "manual", label: "Pairs I pick" }, { value: "auto", label: "Let the desk pick" }] },
  { path: "entry.manualPairs", group: "where", kind: "pairs", label: "My pairs",
    help: "Type pair codes such as BTCUSDT, separated by commas.", when: { path: "entry.pairMode", is: ["manual"] } },
  { path: "entry.side", group: "where", kind: "select", label: "Direction",
    help: "Which way the bot may trade.", options: SIDE_OPTIONS },
  { path: "entry.maxOpenPairs", group: "where", kind: "number", label: "Most trades open at once",
    help: "The bot will not open another trade while this many are open.", min: 1, max: 50, step: 1, integer: true },
  { path: "filters.blacklist", group: "where", kind: "pairs", label: "Never trade",
    help: "Pairs the bot always skips, separated by commas.", advanced: true },
  { path: "filters.minRolling24hVolumeUsdt", group: "where", kind: "number", label: "Smallest 24-hour volume",
    help: "Skip quiet pairs that traded less than this in the last day. 0 turns the filter off.",
    unit: "USDT", min: 0, max: 1e12, step: 1000000, advanced: true },
  { path: "entry.maxPerSide", group: "where", kind: "number", label: "Most trades open per direction",
    help: "The most longs, or the most shorts, open at the same time.", min: 1, max: 50, step: 1, integer: true, advanced: true },

  // How much
  { path: "entry.entrySizeUsd", group: "size", kind: "number", label: "Trade size",
    help: "The value of the first order of each trade. Averaging orders add to it.",
    unit: "USDT", min: 5, max: 1000000, step: 1 },
  { path: "entry.leverage", group: "size", kind: "number", label: "Leverage",
    help: "Higher leverage uses less of your balance per trade but moves the exchange's forced close nearer.",
    unit: "x", min: 1, max: 25, step: 1, integer: true },
  { path: "entry.marginMode", group: "size", kind: "select", label: "Margin",
    help: "Isolated keeps each trade's loss to the margin put into it. Cross shares your whole balance.",
    options: [{ value: "isolated", label: "Isolated" }, { value: "cross", label: "Cross" }], advanced: true },

  // When it enters
  { path: "entry.minLiqUsd", group: "enter", kind: "number", label: "Smallest liquidation to react to",
    help: "The bot only reacts when traders are forced out of at least this much in one go. Lower means more trades.",
    unit: "USDT", min: 0, max: 100000000, step: 100 },
  { path: "entry.longBandPct", group: "enter", kind: "number", label: "Stretch before buying",
    help: "How far below its recent average the price must be before the bot buys.",
    unit: "%", min: 0, max: 50, step: 0.1 },
  { path: "entry.shortBandPct", group: "enter", kind: "number", label: "Stretch before selling",
    help: "How far above its recent average the price must be before the bot sells short.",
    unit: "%", min: 0, max: 50, step: 0.1 },
  { path: "entry.vwmaTimeframe", group: "enter", kind: "select", label: "Average measured on",
    help: "The candle size the recent average is measured on.", options: TIMEFRAME_OPTIONS, advanced: true },
  { path: "entry.vwmaPeriod", group: "enter", kind: "number", label: "Candles in the average",
    help: "How many candles make up the recent average.", min: 1, max: 500, step: 1, integer: true, advanced: true },
  { path: "entry.minEntryIntervalSec", group: "enter", kind: "number", label: "Wait between new trades",
    help: "Seconds to wait after opening a trade before opening another. 0 means no wait.",
    unit: "s", min: 0, max: 604800, step: 1, integer: true, advanced: true },

  // Averaging down
  { path: "strategy.dcaNumOrders", group: "average", kind: "number", label: "Averaging orders",
    help: "How many extra orders a trade may add. 0 turns averaging off.", min: 0, max: 10, step: 1, integer: true },
  { path: "strategy.levels", group: "average", kind: "levels", label: "Placed at",
    help: "How far from the first entry each averaging order waits, in percent, separated by commas. Each must be nearer than the stop.",
    unit: "%", when: { path: "strategy.dcaNumOrders", is: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] } },
  { path: "strategy.firstDcaUsd", group: "average", kind: "number", label: "First averaging order",
    help: "Size of the first averaging order, as a percent of the trade size. 100 means the same size.",
    unit: "%", min: 1, max: 1000, step: 1, when: { path: "strategy.dcaNumOrders", is: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] } },
  { path: "strategy.dcaMultiplier", group: "average", kind: "number", label: "Each next order",
    help: "Each averaging order is this many times the one before it. 1 keeps them the same size.",
    unit: "x", min: 1, max: 5, step: 0.1, when: { path: "strategy.dcaNumOrders", is: [2, 3, 4, 5, 6, 7, 8, 9, 10] } },

  // Profit and stop
  { path: "strategy.tpPct", group: "exit", kind: "number", label: "Take profit at",
    help: "Profit target, measured from the average entry price.", unit: "%", min: 0.1, max: 100, step: 0.05 },

  { path: "strategy.slPct", group: "exit", kind: "number", label: "Stop at",
    help: "Loss at which the trade is closed, measured from the average entry price. Required.",
    unit: "%", min: 0.2, max: 50, step: 0.1 },
];

/** The fixed parts of every new bot that the form does not show. */
const FIXED = {
  entry: { sizeType: "dollar", tradeMode: "position", liqSizeMode: "usd", liqSources: ["bybit-usdt"], vwmaIncludeForming: false },
  strategy: { tpType: "fixed", dcaMode: "static", dcaSizeType: "pctEntry", takerFeePct: 0.055 },
  filters: {},
};

/**
 * Andre's agreed defaults (17 December 2026): a 5% stop, 3x leverage, 20 USDT
 * trades, created switched off. The rest is a careful starting point.
 */
export const DEFAULTS: BotSettings = {
  entry: {
    ...FIXED.entry,
    pairMode: "auto", manualPairs: [], side: "both", maxOpenPairs: 2, maxPerSide: 2,
    entrySizeUsd: 20, leverage: 3, marginMode: "isolated",
    minLiqUsd: 5000, longBandPct: 1.5, shortBandPct: 1.5, vwmaTimeframe: "1m", vwmaPeriod: 5, minEntryIntervalSec: 0,
  },
  strategy: {
    ...FIXED.strategy,
    dcaNumOrders: 2, levels: [1.5, 3], firstDcaUsd: 100, dcaMultiplier: 1, dcaMaxResting: 2,
    tpPct: 0.7, slPct: 5,
  },
  filters: { blacklist: [], minRolling24hVolumeUsdt: 20000000 },
};

/**
 * Starting points. All keep the agreed safety settings (stop, leverage, trade
 * size); they differ in how often the bot finds a trade.
 */
export const PRESETS: readonly { id: string; name: string; note: string; patch: Partial<Record<keyof BotSettings, Record<string, any>>> }[] = [
  { id: "careful", name: "Careful", note: "Two trades at a time, only after large liquidations. Few trades, small exposure.",
    patch: {} },
  { id: "steady", name: "Steady", note: "Four trades at a time and smaller triggers. A trade every so often on a normal day.",
    patch: { entry: { maxOpenPairs: 4, maxPerSide: 3, minLiqUsd: 2000, longBandPct: 1.2, shortBandPct: 1.2 } } },
  { id: "active", name: "Active", note: "Six trades at a time and the smallest triggers. Trades most often, with the same stop and size per trade.",
    patch: { entry: { maxOpenPairs: 6, maxPerSide: 4, minLiqUsd: 1000, longBandPct: 0.8, shortBandPct: 0.8 },
             filters: { minRolling24hVolumeUsdt: 10000000 } } },
];

/** Smallest order value most exchanges accept on a USDT perpetual. */
export const MIN_ORDER_USDT = 5;

/* -------------------------------------------------------------------------- */
/* Reading and writing paths                                                   */
/* -------------------------------------------------------------------------- */

export function getPath(source: Record<string, any>, path: string): unknown {
  let node: any = source;
  for (const key of path.split(".")) {
    if (!node || typeof node !== "object") return undefined;
    node = node[key];
  }
  return node;
}

function setPath(target: Record<string, any>, path: string, value: unknown): void {
  const keys = path.split(".");
  let node = target;
  for (const key of keys.slice(0, -1)) {
    if (!node[key] || typeof node[key] !== "object" || Array.isArray(node[key])) node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

/** A fresh copy of the defaults with a preset applied. */
export function template(presetId = "careful"): BotSettings {
  const settings = structuredClone(DEFAULTS);
  const preset = PRESETS.find((item) => item.id === presetId);
  if (preset) {
    for (const [section, values] of Object.entries(preset.patch)) {
      Object.assign(settings[section as keyof BotSettings], structuredClone(values));
    }
  }
  return settings;
}

/** The bot's saved settings for a context, filled from the defaults where absent. */
export function savedSettings(context: Record<string, any> | undefined): BotSettings {
  const base = structuredClone(DEFAULTS);
  for (const section of ["entry", "strategy", "filters"] as const) {
    Object.assign(base[section], structuredClone(context?.[section] ?? {}));
  }
  return base;
}

/**
 * Apply a draft from the page to a base. Only paths the builder knows are
 * taken; anything else in the draft is ignored rather than stored, so the form
 * cannot be used to write fields the runtime does not expect.
 */
export function applyDraft(base: BotSettings, draft: unknown): BotSettings {
  const next = structuredClone(base);
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return next;
  for (const field of FIELDS) {
    const value = getPath(draft as Record<string, any>, field.path);
    if (value === undefined) continue;
    setPath(next, field.path, coerce(field, value));
  }
  // The fixed parts always win: the form does not offer them, so they cannot drift.
  Object.assign(next.entry, FIXED.entry);
  Object.assign(next.strategy, FIXED.strategy);
  // The runtime keeps at most this many averaging orders resting.
  next.strategy.dcaMaxResting = Number(next.strategy.dcaNumOrders) || 0;
  return next;
}

function coerce(field: BuilderField, value: unknown): unknown {
  switch (field.kind) {
    case "number": {
      if (value === "" || value === null) return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : value;
    }
    case "pairs": {
      const list = Array.isArray(value) ? value : String(value ?? "").split(/[\s,;]+/);
      return [...new Set(list.map((item) => String(item).trim().toUpperCase().replace(/[^A-Z0-9]/g, "")).filter(Boolean))];
    }
    case "levels": {
      const list = Array.isArray(value) ? value : String(value ?? "").split(/[\s,;]+/).filter(Boolean);
      return list.map((item) => Number(item));
    }
    case "boolean":
      return value === true || value === "true";
    default:
      return String(value);
  }
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                  */
/* -------------------------------------------------------------------------- */

export interface Problem {
  readonly path: string;
  readonly message: string;
}

const PAIR = /^[A-Z0-9]{2,20}USDT$/;

function visible(field: BuilderField, settings: BotSettings): boolean {
  if (!field.when) return true;
  return field.when.is.includes(getPath(settings, field.when.path) as never);
}

/** Every problem with a set of settings, each with the field it belongs to. */
export function validate(settings: BotSettings): Problem[] {
  const problems: Problem[] = [];
  const add = (path: string, message: string) => problems.push({ path, message });

  for (const field of FIELDS) {
    if (!visible(field, settings)) continue;
    const value = getPath(settings, field.path);
    if (field.kind === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        add(field.path, `${field.label} needs a number.`);
        continue;
      }
      if (field.integer && !Number.isInteger(value)) add(field.path, `${field.label} must be a whole number.`);
      if (field.min !== undefined && value < field.min) add(field.path, `${field.label} must be at least ${field.min}${unitText(field)}.`);
      if (field.max !== undefined && value > field.max) add(field.path, `${field.label} can be at most ${field.max}${unitText(field)}.`);
    } else if (field.kind === "select") {
      if (!field.options?.some((option) => option.value === value)) {
        add(field.path, `Choose a value for ${field.label.toLowerCase()}.`);
      }
    } else if (field.kind === "pairs") {
      const list = Array.isArray(value) ? value : [];
      const bad = list.filter((pair) => !PAIR.test(String(pair)));
      if (bad.length) add(field.path, `${bad.slice(0, 3).join(", ")} ${bad.length === 1 ? "is not a pair code" : "are not pair codes"}. Use codes like BTCUSDT.`);
    }
  }

  const { entry, strategy } = settings;
  const stop = Number(strategy.slPct);
  const leverage = Number(entry.leverage);
  const dcaCount = Number(strategy.dcaNumOrders);

  if (entry.pairMode === "manual" && (!Array.isArray(entry.manualPairs) || entry.manualPairs.length === 0)) {
    add("entry.manualPairs", "Add at least one pair, or let the desk pick.");
  }
  if (Number(entry.maxPerSide) > Number(entry.maxOpenPairs)) {
    add("entry.maxPerSide", "Most trades per direction cannot be more than most trades open at once.");
  }

  // The stop must trigger before the exchange's own forced close. At isolated
  // leverage L the forced close sits a little under 100/L percent away.
  if (Number.isFinite(stop) && Number.isFinite(leverage) && leverage >= 1) {
    const forced = forcedCloseDistance(leverage);
    if (stop >= forced) {
      add("strategy.slPct", `At ${leverage}x the exchange closes the trade about ${round(forced, 1)}% from entry, so the stop must be nearer than that.`);
    }
  }

  if (Number.isFinite(dcaCount) && dcaCount > 0) {
    const levels: number[] = Array.isArray(strategy.levels) ? strategy.levels : [];
    if (levels.length !== dcaCount) {
      add("strategy.levels", `Give ${dcaCount} ${dcaCount === 1 ? "distance" : "distances"}, one for each averaging order.`);
    } else if (levels.some((level) => !Number.isFinite(level) || level <= 0)) {
      add("strategy.levels", "Each distance must be a number above 0.");
    } else {
      for (let i = 1; i < levels.length; i++) {
        if (levels[i] <= levels[i - 1]) {
          add("strategy.levels", "Each distance must be further than the one before it.");
          break;
        }
      }
      if (Number.isFinite(stop) && levels[levels.length - 1] >= stop) {
        add("strategy.levels", `The last averaging order (${levels[levels.length - 1]}%) must be nearer than the stop (${stop}%), or it could never fill.`);
      }
    }
  }

  const sizes = orderSizes(settings);
  if (sizes.some((size) => size < MIN_ORDER_USDT)) {
    add(sizes[0] < MIN_ORDER_USDT ? "entry.entrySizeUsd" : "strategy.firstDcaUsd",
      `Every order must be worth at least ${MIN_ORDER_USDT} USDT, the smallest most exchanges accept.`);
  }

  return dedupe(problems);
}

function dedupe(problems: Problem[]): Problem[] {
  const seen = new Set<string>();
  return problems.filter((problem) => {
    const key = `${problem.path}|${problem.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function unitText(field: BuilderField): string {
  if (!field.unit) return "";
  return field.unit === "%" || field.unit === "x" ? field.unit : ` ${field.unit}`;
}

function round(value: number, places = 2): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

/** Roughly where an isolated position is force-closed, in percent from entry. */
export function forcedCloseDistance(leverage: number): number {
  // 100/L less a typical maintenance margin of 0.5%.
  return Math.max(0, 100 / leverage - 0.5);
}

/* -------------------------------------------------------------------------- */
/* What the settings mean                                                      */
/* -------------------------------------------------------------------------- */

/** The value of the entry and each averaging order, in USDT. */
export function orderSizes(settings: BotSettings): number[] {
  const entry = Number(settings.entry.entrySizeUsd) || 0;
  const sizes = [entry];
  // Kept to the form's limit, so a rejected draft cannot run away.
  const count = Math.min(10, Math.max(0, Math.floor(Number(settings.strategy.dcaNumOrders) || 0)));
  let next = (entry * (Number(settings.strategy.firstDcaUsd) || 0)) / 100;
  const multiplier = Number(settings.strategy.dcaMultiplier) || 1;
  for (let i = 0; i < count; i++) {
    sizes.push(next);
    next *= multiplier;
  }
  return sizes;
}

export interface Summary {
  /** Position value when every averaging order has filled. */
  readonly fullTradeUsd: number;
  /** Margin held by one full trade. */
  readonly marginPerTradeUsd: number;
  /** Loss if a full trade hits its stop, fees included. */
  readonly worstLossPerTradeUsd: number;
  /** Loss if every allowed trade hits its stop at once. */
  readonly worstLossAllUsd: number;
  /** Margin held if every allowed trade is open and fully averaged. */
  readonly marginAllUsd: number;
  /** Profit if the first order alone reaches its target, fees taken off. */
  readonly firstTargetProfitUsd: number;
  readonly leverage: number;
  readonly maxTrades: number;
  readonly forcedCloseDistancePct: number;
  readonly stopPct: number;
  readonly sentences: readonly string[];
}

/**
 * The figures the "What this means" panel shows. The worst loss assumes every
 * averaging order filled and the stop is hit at its price; a fast market can
 * fill a stop worse than that, and the page says so.
 */
export function summarise(settings: BotSettings): Summary {
  const sizes = orderSizes(settings);
  const full = sizes.reduce((a, b) => a + b, 0);
  const leverage = Math.max(1, Number(settings.entry.leverage) || 1);
  const stop = Number(settings.strategy.slPct) || 0;
  const tp = Number(settings.strategy.tpPct) || 0;
  const fee = (Number(settings.strategy.takerFeePct) || 0.055) / 100;
  const maxTrades = Math.max(1, Math.floor(Number(settings.entry.maxOpenPairs) || 1));
  const worst = full * (stop / 100) + full * fee * 2;
  const first = sizes[0] * (tp / 100) - sizes[0] * fee * 2;
  const pairs = settings.entry.pairMode === "manual"
    ? `${(settings.entry.manualPairs ?? []).length} ${(settings.entry.manualPairs ?? []).length === 1 ? "pair" : "pairs"} you picked`
    : "the busiest pairs the desk picks";
  const side = settings.entry.side === "long" ? "buys only" : settings.entry.side === "short" ? "sells short only" : "buys or sells short";
  const sentences = [
    `Watches ${pairs} and ${side} after at least ${fmtUsd(Number(settings.entry.minLiqUsd) || 0)} of traders are forced out.`,
    `Opens ${fmtUsd(sizes[0])} at ${leverage}x${sizes.length > 1 ? ` and can add ${sizes.length - 1} more ${sizes.length - 1 === 1 ? "order" : "orders"}, up to ${fmtUsd(full)}` : ""}.`,
    `Takes profit at ${tp}% and stops out at ${stop}% from the average entry.`,
    `With ${maxTrades} ${maxTrades === 1 ? "trade" : "trades"} open and all stopped out, the most you would lose is about ${fmtUsd(worst * maxTrades)}.`,
  ];
  return {
    fullTradeUsd: round(full),
    marginPerTradeUsd: round(full / leverage),
    worstLossPerTradeUsd: round(worst),
    worstLossAllUsd: round(worst * maxTrades),
    marginAllUsd: round((full / leverage) * maxTrades),
    firstTargetProfitUsd: round(first),
    leverage,
    maxTrades,
    forcedCloseDistancePct: round(forcedCloseDistance(leverage), 1),
    stopPct: stop,
    sentences,
  };
}

function fmtUsd(value: number): string {
  const digits = value >= 100 ? 0 : 2;
  return `${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} USDT`;
}

/** What `GET /api/bots/builder` serves: everything the page needs to draw the form. */
export function builderDocument() {
  return {
    groups: GROUPS,
    fields: FIELDS,
    defaults: DEFAULTS,
    presets: PRESETS.map((preset) => ({ id: preset.id, name: preset.name, note: preset.note, settings: template(preset.id) })),
    minOrderUsdt: MIN_ORDER_USDT,
  };
}
