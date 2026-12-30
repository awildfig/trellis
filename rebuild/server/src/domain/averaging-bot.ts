/**
 * The averaging bot: it opens a trade straight away, adds to it at set steps
 * as the price moves against it, takes profit from the average entry, and
 * starts again. No signal is needed, so it is always working.
 *
 * Meanings this module fixes, because the form, the backtest and the runtime
 * must agree:
 *
 *   - `firstOrderPct` is the margin of the first order as a percent of the
 *     balance. The position value is that margin times the leverage.
 *   - `orders` counts every order in a trade, the first one included.
 *   - The gap to the 2nd order is `priceStepPct` from the first entry; each next
 *     gap is the one before times `priceStepScale`. Order sizes grow by
 *     `amountScale` each step.
 *   - Only `activeOrders` averaging orders rest on the exchange at a time.
 *   - Take profit and the stop are measured from the average entry. A stop of 0
 *     is off; the form says plainly what that means.
 *   - A trailing entry waits for the price to bounce this far from its low
 *     before an averaging order buys; a trailing take-profit waits for the price
 *     to fall back this far from its high after the target is reached.
 */

import type { BuilderField, Problem } from "./bot-builder.ts";
import { DEAL, step, type DealState } from "./lifecycle.ts";
import { scannerTimeframe } from "./price-scanner.ts";
import { MANUAL_FIELDS, type SplitLevel } from "./manual-bot.ts";

export type TradeSide = "long" | "short";

export interface AveragingSettings {
  symbol: string;
  /** `linear` is USDT-margined, `inverse` is coin-margined (BTCUSD). */
  category: "linear" | "inverse";
  /** `both` takes the direction from a rule or signal, one trade at a time. */
  side: "long" | "short" | "both";
  marginMode: "isolated" | "cross";
  leverage: number;
  firstOrderPct: number;
  amountScale: number;
  orders: number;
  activeOrders: number;
  priceStepPct: number;
  priceStepScale: number;
  /** Existing bots have a scaled price ladder. */
  averagingMode?: "scaled" | "custom" | "timed" | "atr";
  customStepPcts?: string;
  stepEverySec?: number;
  atrLength?: number;
  atrStepMult?: number;
  trailingEntryPct: number;
  tpPct: number;
  targetMode?: "percent" | "atr";
  atrTargetMult?: number;
  fundingOffset?: "off" | "actual";
  trailingTpPct: number;
  /** Missing on old settings. The last take profit always closes the rest. */
  targets?: "1" | "2" | "3" | "4";
  tp1Pct?: number;
  tp1Share?: number;
  tp2Pct?: number;
  tp2Share?: number;
  tp3Pct?: number;
  tp3Share?: number;
  splitBreakEven?: "off" | "first";
  splitBreakEvenOffsetPct?: number;
  stopPct: number;
  stopType: "market" | "limit";
  stopLimitPct: number;
  cooldownSec: number;
  maxTrades: number;
  /**
   * When a new trade may open: straight away, when a saved strategy's rules
   * for this direction are met (`strategyId`), or when a TradingView alert
   * arrives, or when a burst of forced closes (liquidations) hits its pair. The
   * start gate (`runtime/start-gate.ts`) decides; everything after the first
   * order is the same.
   */
  startWhen: "now" | "rules" | "alert" | "liquidation" | "bands" | "qfl" | "resistance";
  scannerTimeframe?: string;
  strategyId: string;
  /** Liquidation start: forced closes on the pair, in USD, within `liqWindowSec`. */
  liqMinUsd: number;
  liqWindowSec: number;
  liqSizeMode?: "usd" | "percentile" | "both";
  liqPercentile?: number;
  /**
   * Band start (`bands`): the same burst, past a band around the rolling VWAP.
   * The band is worked out from `bandLookbackDays` of `bandTimeframe` candles;
   * `bandRisk` is how rare a stretch the band waits for (higher is wider).
   */
  bandTimeframe: string;
  bandLookbackDays: number;
  bandRisk: number;
}

export type AveragingGroup = "where" | "start" | "size" | "average" | "exit" | "split";

export const AVERAGING_GROUPS: readonly { id: AveragingGroup; title: string; intro: string }[] = [
  { id: "where", title: "What it trades", intro: "One pair, one direction." },
  { id: "start", title: "When it opens a trade", intro: "Straight away, when your strategy's rules are met, when a TradingView alert arrives, or after a burst of forced closes on the pair, optionally only past its liquidation band." },
  { id: "size", title: "How much", intro: "The first order and the leverage. Later orders grow from the first." },
  { id: "average", title: "Averaging", intro: "Orders that add to the trade as the price moves against it, so a smaller bounce reaches the target." },
  { id: "exit", title: "Profit and stop", intro: "Where each trade takes profit. A stop of 0 means no stop: the trade waits for the price to come back." },
  { id: "split", title: "Split take profit", intro: "Close parts of the trade before the final take profit. New levels apply to the next trade." },
];

const off = "0 turns it off.";

/** The most orders a trade can use. */
const MAX_ORDERS = 100;

export const AVERAGING_FIELDS: readonly (BuilderField & { group: any })[] = [
  { path: "symbol", group: "where", kind: "pair" as any, label: "Pair", help: "The pair this bot trades, such as SOLUSDT. Trellis trades USDT perpetual contracts." },
  { path: "side", group: "where", kind: "select", label: "Direction", help: "Long buys and short sells. Choose both ways when a strategy or TradingView alert gives the direction.",
    options: [{ value: "long", label: "Long" }, { value: "short", label: "Short" }, { value: "both", label: "Both ways" }] },
  { path: "marginMode", group: "where", kind: "select", label: "Margin", help: "Isolated keeps a trade's loss to the margin put into it.",
    options: [{ value: "isolated", label: "Isolated" }, { value: "cross", label: "Cross" }] },
  { path: "startWhen", group: "start", kind: "select", label: "Opens a trade", help: "What has to happen before each new trade. Averaging, profit and stop work the same way after that.",
    options: [{ value: "now", label: "Straight away" }, { value: "rules", label: "When my strategy's rules are met" }, { value: "alert", label: "When a TradingView alert arrives" }, { value: "liquidation", label: "After a burst of forced closes (liquidations)" }, { value: "bands", label: "After a burst of forced closes past the liquidation band" }, { value: "qfl", label: "After a break and reclaim of support (QFL)" }, { value: "resistance", label: "After a rejected break above resistance" }] },
  { path: "scannerTimeframe", group: "start", kind: "select", label: "Scanner candles", help: "The scanner waits for the candle to close.",
    options: [{ value: "5m", label: "5 minutes" }, { value: "15m", label: "15 minutes" }, { value: "1h", label: "1 hour" }], when: { path: "startWhen", is: ["qfl", "resistance"] } },
  { path: "liqMinUsd", group: "start", kind: "number", label: "Forced closes of at least", help: "How much must be forcibly closed on this pair before the bot trades the bounce. A long bot counts longs being closed; a short bot counts shorts.", unit: "USD", min: 1000, max: 100000000, step: 1000,
    when: { path: "startWhen", is: ["liquidation", "bands"] } },
  { path: "liqWindowSec", group: "start", kind: "number", label: "Within", help: "The forced closes are added up over this many seconds.", unit: "s", min: 5, max: 600, step: 1, integer: true,
    when: { path: "startWhen", is: ["liquidation", "bands"] } },
  { path: "liqSizeMode", group: "start", kind: "select", label: "Liquidation threshold", help: "Use a dollar total, an unusually large liquidation, or require both.",
    options: [{ value: "usd", label: "Dollar total" }, { value: "percentile", label: "Percentile" }, { value: "both", label: "Both" }],
    when: { path: "startWhen", is: ["liquidation", "bands"] } },
  { path: "liqPercentile", group: "start", kind: "number", label: "Liquidation percentile", help: "90 means as large as or larger than 90% of recent measured liquidations on this feed, pair and side.",
    min: 50, max: 100, step: 1, integer: true, when: { path: "liqSizeMode", is: ["percentile", "both"] } },
  { path: "bandTimeframe", group: "start", kind: "select", label: "Band candles", help: "The candles the band and its VWAP are worked out from. Shorter candles react faster.",
    options: [{ value: "1m", label: "1 minute" }, { value: "5m", label: "5 minutes" }, { value: "15m", label: "15 minutes" }, { value: "1h", label: "1 hour" }],
    when: { path: "startWhen", is: ["bands"] } },
  { path: "bandLookbackDays", group: "start", kind: "number", label: "Band history", help: "How many days of prices the band learns from.", unit: "days", min: 1, max: 30, step: 1, integer: true,
    when: { path: "startWhen", is: ["bands"] } },
  { path: "bandRisk", group: "start", kind: "number", label: "Band width", help: "How rare a stretch away from the VWAP the bot waits for. Higher waits for bigger flushes and trades less often.", min: 1, max: 100, step: 1, integer: true,
    when: { path: "startWhen", is: ["bands"] } },
  { path: "strategyId", group: "start", kind: "select", label: "Strategy", help: "A strategy saved in the Strategy builder. The bot uses its rules for this direction.",
    options: [], when: { path: "startWhen", is: ["rules"] } },
  { path: "leverage", group: "size", kind: "number", label: "Leverage", help: "Low leverage keeps the exchange's forced close far away.", unit: "x", min: 1, max: 10, step: 0.1 },
  { path: "firstOrderPct", group: "size", kind: "number", label: "First order", help: "The first order's margin, as a percent of your balance.", unit: "%", min: 0.1, max: 100, step: 0.1 },
  { path: "amountScale", group: "size", kind: "number", label: "Each next order", help: "Each order is this many times the one before. 1 keeps them the same.", unit: "x", min: 1, max: 3, step: 0.005 },
  { path: "orders", group: "average", kind: "number", label: "Orders per trade", help: "Every order a trade can use, the first one included.", min: 1, max: MAX_ORDERS, step: 1, integer: true },
  { path: "averagingMode", group: "average", kind: "select", label: "When to add", help: "Time steps use market orders. Price steps wait for a move against the trade.",
    options: [{ value: "scaled", label: "Scaled price steps" }, { value: "custom", label: "Custom price steps" }, { value: "timed", label: "Time steps" }, { value: "atr", label: "ATR price steps" }] },
  { path: "activeOrders", group: "average", kind: "number", label: "Orders waiting at once", help: "How many averaging orders rest on the exchange at a time.", min: 1, max: 20, step: 1, integer: true,
    when: { path: "averagingMode", is: ["scaled", "custom", "atr"] } },
  { path: "priceStepPct", group: "average", kind: "number", label: "First gap", help: "Distance from the first entry to the second order.", unit: "%", min: 0.1, max: 50, step: 0.01,
    when: { path: "averagingMode", is: ["scaled"] } },
  { path: "priceStepScale", group: "average", kind: "number", label: "Each next gap", help: "Each gap is this many times the one before. 1 keeps them even.", unit: "x", min: 1, max: 3, step: 0.01,
    when: { path: "averagingMode", is: ["scaled"] } },
  { path: "customStepPcts", group: "average", kind: "levels", label: "Price steps from first entry", help: "Enter one increasing percentage for each additional order, separated by commas. For example, 2, 5, 9.",
    when: { path: "averagingMode", is: ["custom"] } },
  { path: "stepEverySec", group: "average", kind: "number", label: "Wait after each fill", help: "Add again after this wait while the trade is still open. A replay uses the next available candle open.",
    unit: "s", min: 60, max: 604800, step: 1, integer: true, when: { path: "averagingMode", is: ["timed"] } },
  { path: "atrStepMult", group: "average", kind: "number", label: "Price gap in ATR", help: "Each averaging gap is this multiple of the hourly average true range measured when the trade opens.",
    unit: "x", min: 0.1, max: 10, step: 0.1, when: { path: "averagingMode", is: ["atr"] } },
  { path: "trailingEntryPct", group: "average", kind: "number", label: "Trailing entry", help: `Wait for the price to bounce this far from its low before averaging. ${off}`, unit: "%", min: 0, max: 10, step: 0.05, advanced: true,
    when: { path: "averagingMode", is: ["scaled", "custom", "atr"] } },
  { path: "targetMode", group: "exit", kind: "select", label: "Final take profit", help: "The final level closes the remaining position. ATR uses the hourly range measured when the trade opens.",
    options: [{ value: "percent", label: "Percentage" }, { value: "atr", label: "ATR" }] },
  { path: "tpPct", group: "exit", kind: "number", label: "Take profit at", help: "Profit target from the average entry.", unit: "%", min: 0.1, max: 50, step: 0.05,
    when: { path: "targetMode", is: ["percent"] } },
  { path: "atrTargetMult", group: "exit", kind: "number", label: "Final target in ATR", help: "Distance from the average entry as a multiple of the hourly average true range.",
    unit: "x", min: 0.1, max: 10, step: 0.1, when: { path: "targetMode", is: ["atr"] } },
  { path: "atrLength", group: "exit", kind: "number", label: "ATR history", help: "Completed hourly candles used for ATR price steps and the ATR take profit.",
    unit: "h", min: 3, max: 100, step: 1, integer: true, advanced: true },
  { path: "fundingOffset", group: "exit", kind: "select", label: "Account for settled funding", help: "Adjust the final take profit using funding paid or received on the confirmed Bybit position. The target uses its configured distance when that evidence is missing.",
    options: [{ value: "off", label: "Off" }, { value: "actual", label: "Use confirmed funding" }], advanced: true },
  { path: "trailingTpPct", group: "exit", kind: "number", label: "Trailing take profit", help: `After the target, follow the price and close when it falls back this far. ${off}`, unit: "%", min: 0, max: 10, step: 0.05 },
  { path: "stopPct", group: "exit", kind: "number", label: "Stop at", help: `Loss from the average entry that closes the trade. ${off}`, unit: "%", min: 0, max: 90, step: 0.1 },
  { path: "cooldownSec", group: "exit", kind: "number", label: "Pause after a trade", help: `Seconds to wait before the next trade. ${off}`, unit: "s", min: 0, max: 604800, step: 1, integer: true, advanced: true },
  { path: "maxTrades", group: "exit", kind: "number", label: "Stop after this many trades", help: `The bot switches itself off after this many trades. ${off}`, min: 0, max: 100000, step: 1, integer: true, advanced: true },
  ...MANUAL_FIELDS.filter((field) => field.group === "split"),
  { path: "splitBreakEven", group: "split", kind: "select", label: "Move the stop after a split", help: "Move the stop once an earlier take profit fully fills on the exchange.",
    options: [{ value: "off", label: "Off" }, { value: "first", label: "Move to break-even" }], when: { path: "targets", is: ["2", "3", "4"] } },
  { path: "splitBreakEvenOffsetPct", group: "split", kind: "number", label: "Past the average entry by", help: "Use zero for the average entry. The stop only tightens.",
    unit: "%", min: 0, max: 10, step: 0.01, when: { path: "splitBreakEven", is: ["first"] } },
];

const BASE: Omit<AveragingSettings, "symbol" | "category" | "leverage" | "firstOrderPct" | "amountScale" | "orders" | "activeOrders" | "priceStepPct" | "priceStepScale" | "trailingEntryPct" | "tpPct" | "trailingTpPct" | "stopType" | "stopLimitPct"> = {
  averagingMode: "scaled", customStepPcts: "", stepEverySec: 3600, atrLength: 14, atrStepMult: 1, targetMode: "percent", atrTargetMult: 2, fundingOffset: "off",
  targets: "1", tp1Pct: 0.5, tp1Share: 50, tp2Pct: 0.75, tp2Share: 25, tp3Pct: 0.9, tp3Share: 15, splitBreakEven: "off", splitBreakEvenOffsetPct: 0.12,
  side: "long", marginMode: "isolated", stopPct: 0, cooldownSec: 0, maxTrades: 0, startWhen: "now", strategyId: "", liqMinUsd: 25000, liqWindowSec: 30, liqSizeMode: "usd", liqPercentile: 90,
  bandTimeframe: "5m", bandLookbackDays: 7, bandRisk: 2,
  scannerTimeframe: "15m",
};

/**
 * The ready-made bots: one set of settings on four of the most traded
 * coins. Each follows the trend in both directions with one order
 * at 1x and a stop. The settings were chosen on 2023 to 2025 prices and then
 * judged on 2026 prices they had not seen (docs/verification/READY-MADE-BOTS.md).
 * They are the same for every coin on purpose: settings tuned per coin look
 * better in a test and do worse afterwards.
 *
 * They replaced the owner's four averaging bots of 17 December 2026, which only
 * bought, had no stop, and lost 17% to 96% when prices fell that autumn.
 */
const TREND: Omit<AveragingSettings, "symbol"> = {
  ...BASE, category: "linear", side: "both", startWhen: "rules", strategyId: "ready-trend",
  leverage: 1, firstOrderPct: 50, amountScale: 1, orders: 1, activeOrders: 1, priceStepPct: 2, priceStepScale: 1, trailingEntryPct: 0,
  tpPct: 6, trailingTpPct: 4, stopPct: 4, stopType: "market", stopLimitPct: 0, cooldownSec: 14_400,
};
const trend = (id: string, coin: string) => ({
  id, name: `${coin} trend follower`,
  note: "Follows the trend. Uses half the balance at 1x, with a 4% stop. Trails from 6% profit.",
  settings: { ...TREND, symbol: `${coin}USDT` } as AveragingSettings,
});
export const STARTERS: readonly { id: string; name: string; note: string; settings: AveragingSettings }[] = [
  trend("btc-trend", "BTC"), trend("eth-trend", "ETH"), trend("sol-trend", "SOL"), trend("xrp-trend", "XRP"),
];

export function starterSettings(id: string): AveragingSettings | null {
  const starter = STARTERS.find((item) => item.id === id);
  return starter ? structuredClone(starter.settings) : null;
}

/* -------------------------------------------------------------------------- */
/* Ladder                                                                      */
/* -------------------------------------------------------------------------- */

/** Distance of every order from the first entry, in percent. The first is 0. */
/** Orders per trade, kept to the form's limit so a bad draft cannot run away. */
const orderCount = (settings: AveragingSettings) => Math.min(MAX_ORDERS, Math.max(0, Math.floor(Number(settings.orders) || 0)));

function customSteps(settings: AveragingSettings): number[] | null {
  const text = String(settings.customStepPcts ?? "").trim();
  if (!text) return [];
  if (text.length > 4096) return null;
  const parts = text.split(/[\s,]+/);
  if (parts.some((part) => !/^\d+(?:\.\d+)?$/.test(part))) return null;
  const values = parts.map(Number);
  return values.every((value, i) => value > (values[i - 1] ?? 0) && value <= 10_000) ? values : null;
}

export function averagingStepProblem(settings: AveragingSettings): Problem | null {
  const mode = settings.averagingMode ?? "scaled";
  if (mode === "scaled") return null;
  if (mode === "atr") return validAtrMultiplier(settings.atrStepMult) ? null
    : { path: "atrStepMult", message: "Choose an ATR step multiplier from 0.1 to 10." };
  if (mode === "timed") {
    const seconds = settings.stepEverySec;
    return seconds !== undefined && Number.isInteger(seconds) && seconds >= 60 && seconds <= 604800 ? null
      : { path: "stepEverySec", message: "Choose a whole number of seconds from 60 to 604800 between averaging orders." };
  }
  if (mode !== "custom") return { path: "averagingMode", message: "Choose price steps or time steps for averaging." };
  const steps = customSteps(settings);
  if (!steps || steps.length !== orderCount(settings) - 1) {
    return { path: "customStepPcts", message: "Enter one increasing price percentage above zero for each additional order." };
  }
  return null;
}

export function ladder(settings: AveragingSettings, atrPct?: number | null): number[] {
  if (settings.averagingMode === "custom") return [0, ...(customSteps(settings) ?? []).slice(0, Math.max(0, orderCount(settings) - 1))];
  if (settings.averagingMode === "timed") return Array.from({ length: Math.max(1, orderCount(settings)) }, () => 0);
  if (settings.averagingMode === "atr") {
    const gap = (atrPct ?? 0) * (settings.atrStepMult ?? 0);
    return gap > 0 ? Array.from({ length: Math.max(1, orderCount(settings)) }, (_, index) => gap * index) : [0];
  }
  const out = [0];
  let gap = settings.priceStepPct;
  let distance = 0;
  for (let i = 1; i < orderCount(settings); i++) {
    distance += gap;
    out.push(distance);
    gap *= settings.priceStepScale;
  }
  return out;
}

/** Margin of every order, as a percent of the balance. */
export function marginShares(settings: AveragingSettings): number[] {
  const out: number[] = [];
  let share = settings.firstOrderPct;
  for (let i = 0; i < orderCount(settings); i++) {
    out.push(share);
    share *= settings.amountScale;
  }
  return out;
}

/**
 * How far from the average entry an isolated position is force-closed, in
 * percent, the same way the replay works it out. Coin-margined losses grow
 * faster as the price falls, so a long is closed nearer; a 1x coin-margined
 * short is never closed out (null).
 */
export function forcedCloseDistancePct(settings: Pick<AveragingSettings, "leverage" | "side" | "category">): number | null {
  const L = settings.leverage;
  const m = MAINTENANCE * 100;
  if (settings.category === "inverse") {
    if (settings.side !== "short") return 100 / (L + 1) - m;
    return L > 1 ? 100 / (L - 1) - m : null;
  }
  return 100 / L - m;
}

export function averagingSplits(settings: AveragingSettings): SplitLevel[] {
  return [
    { pct: Number(settings.tp1Pct), share: Number(settings.tp1Share) },
    { pct: Number(settings.tp2Pct), share: Number(settings.tp2Share) },
    { pct: Number(settings.tp3Pct), share: Number(settings.tp3Share) },
  ].slice(0, Math.max(0, Number(settings.targets ?? "1") - 1));
}

export function averagingSplitProblems(settings: AveragingSettings): Problem[] {
  if (!["1", "2", "3", "4"].includes(settings.targets ?? "1")) return [{ path: "targets", message: "Choose one to four take profit levels." }];
  const levels = averagingSplits(settings);
  if (!levels.length) return [];
  const problems: Problem[] = [];
  levels.forEach(({ pct, share }, i) => {
    if (!(pct > (levels[i - 1]?.pct ?? 0)) || (settings.targetMode !== "atr" && !(pct < settings.tpPct))) {
      problems.push({ path: `tp${i + 1}Pct`, message: "Earlier take profit levels must increase and stay below the final take profit." });
    }
    if (!(share > 0 && share < 100)) problems.push({ path: `tp${i + 1}Share`, message: "An earlier level must close a positive share below 100%." });
  });
  if (levels.reduce((sum, { share }) => sum + share, 0) >= 100) problems.push({ path: "targets", message: "Leave some of the trade for the final take profit." });
  if (settings.splitBreakEven === "first") {
    const offset = settings.splitBreakEvenOffsetPct ?? 0.12;
    if (!(offset >= 0 && offset <= 10 && offset < levels[0].pct)) problems.push({ path: "splitBreakEvenOffsetPct", message: "Use a stop offset below the first take profit distance." });
  }
  return problems;
}

const validAtrMultiplier = (value?: number) => value !== undefined && value >= 0.1 && value <= 10;
export const averagingNeedsAtr = (settings: AveragingSettings) => settings.targetMode === "atr" || (settings.averagingMode === "atr" && settings.orders > 1);

export function averagingAtrProblem(settings: AveragingSettings): Problem | null {
  if (!["percent", "atr"].includes(settings.targetMode ?? "percent")) return { path: "targetMode", message: "Choose a percentage or an ATR target." };
  if (!averagingNeedsAtr(settings)) return null;
  const length = settings.atrLength ?? 14;
  if (!Number.isInteger(length) || length < 3 || length > 100) return { path: "atrLength", message: "Choose 3 to 100 completed hourly candles for ATR." };
  if (settings.targetMode === "atr" && !validAtrMultiplier(settings.atrTargetMult)) return { path: "atrTargetMult", message: "Choose an ATR target multiplier from 0.1 to 10." };
  return null;
}

export function averagingTargetPct(settings: AveragingSettings, atrPct: number | null): number | null {
  if (settings.targetMode !== "atr") return settings.tpPct;
  const target = (settings.atrTargetMult ?? 0) * (atrPct ?? 0);
  return target > (averagingSplits(settings).at(-1)?.pct ?? 0) && target < 100 ? target : null;
}

/** Positive funding is received. Use only a positive target beyond all earlier levels. */
export function fundingAdjustedTarget(target: number, received: number | null, quoteValue: number, earlierPct = 0): number {
  if (received === null || !Number.isFinite(received) || !(quoteValue > 0 && Number.isFinite(quoteValue))) return target;
  const adjusted = target - 100 * received / quoteValue;
  return adjusted > earlierPct && adjusted < 100 ? adjusted : target;
}

export function validateAveraging(settings: AveragingSettings): Problem[] {
  const problems: Problem[] = [];
  for (const field of AVERAGING_FIELDS) {
    if (field.kind !== "number") continue;
    if (field.path === "liqMinUsd" && settings.liqSizeMode === "percentile") continue;
    if (field.path === "liqPercentile" && settings.startWhen !== "liquidation" && settings.startWhen !== "bands") continue;
    if (field.path === "splitBreakEvenOffsetPct" && !averagingSplits(settings).length) continue;
    if (field.path === "atrLength" && !averagingNeedsAtr(settings)) continue;
    const condition = field.when?.path;
    if (field.when && !field.when.is.includes(condition === "averagingMode" ? settings.averagingMode ?? "scaled"
      : condition === "targetMode" ? settings.targetMode ?? "percent" : (settings as any)[field.when.path])) continue;
    const value = field.path === "atrLength" ? settings.atrLength ?? 14 : (settings as any)[field.path];
    if (typeof value !== "number" || !Number.isFinite(value)) { problems.push({ path: field.path, message: `${field.label} needs a number.` }); continue; }
    if (field.integer && !Number.isInteger(value)) problems.push({ path: field.path, message: `${field.label} must be a whole number.` });
    if (field.min !== undefined && value < field.min) problems.push({ path: field.path, message: `${field.label} must be at least ${field.min}.` });
    if (field.max !== undefined && value > field.max) problems.push({ path: field.path, message: `${field.label} can be at most ${field.max}.` });
  }
  if (!/^[A-Z0-9]{2,20}(USDT|USD)$/.test(settings.symbol)) problems.push({ path: "symbol", message: "Choose a pair." });
  if (!["off", "actual"].includes(settings.fundingOffset ?? "off")) problems.push({ path: "fundingOffset", message: "Choose whether to account for settled funding." });
  if (settings.startWhen === "bands" && !["1m", "5m", "15m", "1h"].includes(settings.bandTimeframe)) problems.push({ path: "bandTimeframe", message: "Choose the band candles." });
  if (settings.liqSizeMode !== undefined && !["usd", "percentile", "both"].includes(settings.liqSizeMode)) problems.push({ path: "liqSizeMode", message: "Choose how to measure liquidations." });
  if (!["now", "rules", "alert", "liquidation", "bands", "qfl", "resistance"].includes(settings.startWhen)) problems.push({ path: "startWhen", message: "Choose when the bot opens a trade." });
  if (settings.startWhen === "qfl" || settings.startWhen === "resistance") {
    const direction = settings.startWhen === "qfl" ? "long" : "short";
    if (settings.side !== direction) problems.push({ path: "side", message: `Choose ${direction} for this scanner.` });
    if (!scannerTimeframe(settings.scannerTimeframe ?? "15m")) problems.push({ path: "scannerTimeframe", message: "Choose the scanner candles." });
    if (settings.category !== "linear") problems.push({ path: "symbol", message: "Scanners read USDT perpetuals." });
  }
  if (!["long", "short", "both"].includes(settings.side)) problems.push({ path: "side", message: "Choose a direction." });
  if (settings.side === "both" && settings.startWhen !== "rules" && settings.startWhen !== "alert") problems.push({ path: "side", message: "Both ways needs a strategy or a TradingView alert to choose the direction." });
  if (settings.startWhen === "rules" && !settings.strategyId) problems.push({ path: "strategyId", message: "Choose a strategy, or save one in the Strategy builder first." });
  if (settings.averagingMode !== "timed" && settings.activeOrders > Math.max(1, settings.orders - 1) && settings.orders > 1) {
    problems.push({ path: "activeOrders", message: "Orders waiting at once cannot be more than the averaging orders in a trade." });
  }
  if (settings.stopPct > 0 && Number.isFinite(settings.leverage) && settings.leverage >= 1) {
    const forced = forcedCloseDistancePct(settings);
    if (forced !== null && settings.stopPct >= forced) {
      problems.push({ path: "stopPct", message: `At ${settings.leverage}x the exchange closes the trade about ${forced.toFixed(1)}% from the average entry, so the stop must be nearer.` });
    }
  }
  const stepProblem = averagingStepProblem(settings);
  const atrProblem = averagingAtrProblem(settings);
  return [...problems, ...averagingSplitProblems(settings), ...(stepProblem ? [stepProblem] : []), ...(atrProblem ? [atrProblem] : [])];
}

/** Plain facts about a set of averaging settings, for the side panel. */
export function summariseAveraging(settings: AveragingSettings) {
  const long = settings.side !== "short";
  const both = settings.side === "both";
  const steps = ladder(settings);
  const shares = marginShares(settings);
  // A long cannot buy below a price of zero; a short can sell at any height.
  const placeable = (distance: number) => !long || distance < 100;
  const reachable = steps.filter(placeable).length;
  let total = 0;
  let affordable = 0;
  for (let i = 0; i < shares.length; i++) {
    total += shares[i];
    if (total <= 100 && placeable(steps[i])) affordable = i + 1;
  }
  const deepest = steps[Math.max(0, affordable - 1)];
  const marginAll = shares.slice(0, affordable).reduce((a, b) => a + b, 0);
  const verb = both ? "Buys or sells short" : long ? "Buys" : "Sells";
  const way = both ? "further against the trade" : long ? "lower" : "higher";
  const past = both ? "against" : long ? "below" : "above";
  const dollars = `at least ${Math.round(settings.liqMinUsd).toLocaleString("en-US")} USD of ${settings.side} positions are forcibly closed within ${settings.liqWindowSec} seconds`;
  const rank = `a ${settings.side} liquidation reaches percentile ${settings.liqPercentile ?? 90} within ${settings.liqWindowSec} seconds`;
  const liquidationEntry = settings.liqSizeMode === "percentile" ? rank : settings.liqSizeMode === "both" ? `${dollars} and ${rank}` : dollars;
  const timed = settings.averagingMode === "timed";
  const atrSteps = settings.averagingMode === "atr";
  const additions = settings.orders <= 1 ? "" : timed ? `, then adds up to ${settings.orders - 1} more market orders with at least ${settings.stepEverySec} seconds after each fill`
    : atrSteps ? `, then adds up to ${settings.orders - 1} more orders spaced ${settings.atrStepMult} times the opening hourly ATR apart`
    : `, then adds up to ${settings.orders - 1} more orders, the first ${steps[1] ?? 0}% ${way}`;
  const final = settings.targetMode === "atr" ? `${settings.atrTargetMult} times the opening hourly ATR` : `${settings.tpPct}%`;
  const sentences = [
    `${verb} ${settings.symbol} ${settings.startWhen === "rules" ? "when the strategy's rules are met" : settings.startWhen === "alert" ? "when a TradingView alert arrives" : settings.startWhen === "liquidation" ? `after ${liquidationEntry}` : settings.startWhen === "bands" ? `after ${liquidationEntry} ${settings.side === "short" ? "above" : "below"} its liquidation band` : "straight away"}${additions}.`,
    settings.orders === 1 ? `One order per trade, using ${marginAll.toFixed(0)}% of your balance.` : atrSteps ? "The exact ATR distances are set from the completed hourly candles when the trade opens."
      : `Your balance pays for the first ${affordable} of ${settings.orders} orders, ${timed ? "" : `reaching ${deepest.toFixed(1)}% ${past} the first entry and `}using ${marginAll.toFixed(0)}% of it.`,
    !atrSteps && reachable < settings.orders ? `Orders beyond ${reachable} would sit below a price of zero and are never placed.` : null,
    ...averagingSplits(settings).map(({ pct, share }) => `At ${pct}% from the average, takes profit on ${share}% of the trade.`),
    `Takes profit at ${final} from the average${settings.trailingTpPct ? `, then trails by ${settings.trailingTpPct}%` : ""}, and starts again.`,
    settings.fundingOffset === "actual" ? "The final take profit accounts for funding when the exchange confirms payments for this position." : null,
    settings.stopPct > 0
      ? `Stops out at ${settings.stopPct}% from the average.`
      : "No stop loss set. Losses can grow until you close the trade or the exchange liquidates it.",
  ].filter(Boolean) as string[];
  return {
    ordersAffordable: affordable,
    deepestPct: Number(deepest.toFixed(2)),
    marginAllPct: Number(marginAll.toFixed(1)),
    hasStop: settings.stopPct > 0,
    sentences,
  };
}

/* -------------------------------------------------------------------------- */
/* Backtest                                                                    */
/* -------------------------------------------------------------------------- */

export interface Candle {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
}

export const AVERAGING_ATR_MINUTES = 60;
const atrHourMs = AVERAGING_ATR_MINUTES * 60_000;

/** Simple average true range as a percentage of the latest completed hourly close. */
export function averagingAtrPct(candles: readonly Candle[], length: number, now: number): number | null {
  const end = Math.floor(now / atrHourMs) * atrHourMs;
  const recent = candles.slice(-(length + 1));
  if (!Number.isInteger(length) || length < 3 || length > 100 || recent.length !== length + 1) return null;
  let sum = 0;
  for (const [i, bar] of recent.entries()) {
    if (bar.t !== end - (length + 1 - i) * atrHourMs || ![bar.o, bar.h, bar.l, bar.c].every((price) => Number.isFinite(price) && price > 0) ||
        bar.h < Math.max(bar.o, bar.c) || bar.l > Math.min(bar.o, bar.c)) return null;
    if (i > 0) {
      const oldClose = recent[i - 1].c;
      sum += Math.max(bar.h - bar.l, Math.abs(bar.h - oldClose), Math.abs(bar.l - oldClose));
    }
  }
  const pct = sum / length / recent[recent.length - 1].c * 100;
  return pct > 0 && Number.isFinite(pct) ? pct : null;
}

/** A replay may use finer candles, so build only complete UTC hours from them. */
function replayAtrSource(candles: readonly Candle[], minutes: number, length: number): (now: number) => number | null {
  if (!(minutes > 0 && AVERAGING_ATR_MINUTES % minutes === 0)) return () => null;
  const slot = minutes * 60_000;
  const hours = new Map<number, Candle>();
  let start = 0, count = 0;
  let hour: Candle | null = null;
  for (const bar of candles) {
    const key = Math.floor(bar.t / atrHourMs) * atrHourMs;
    if (!hour || key !== start) { start = key; count = 0; hour = { ...bar, t: key }; }
    if (bar.t !== start + count * slot) continue;
    hour = { ...hour, h: Math.max(hour.h, bar.h), l: Math.min(hour.l, bar.l), c: bar.c };
    count += 1;
    if (count * slot === atrHourMs) hours.set(start, hour);
  }
  return (now) => {
    const end = Math.floor(now / atrHourMs) * atrHourMs;
    const rows = Array.from({ length: length + 1 }, (_, index) => hours.get(end - (length + 1 - index) * atrHourMs));
    return rows.every((row): row is Candle => row !== undefined) ? averagingAtrPct(rows, length, now) : null;
  };
}

export interface BacktestResult {
  readonly symbol: string;
  readonly from: number;
  readonly to: number;
  readonly days: number;
  readonly candleMinutes: number;
  readonly returnPct: number;
  readonly monthlyPct: number;
  readonly trades: number;
  readonly wins: number;
  readonly stops: number;
  readonly liquidations: number;
  readonly maxDrawdownPct: number;
  readonly maxMarginUsedPct: number;
  readonly mostOrdersUsed: number;
  /** Traded value per 1,000 of starting balance, both sides counted. */
  readonly volumePer1000: number;
  /** Still open at the end, with its result at the last close. */
  readonly openAtEnd: { orders: number; resultPct: number } | null;
  readonly feesPct: number;
  /** Net funding paid (minus: received) as a percent of the starting balance, or null when no funding history was given. */
  readonly fundingPct: number | null;
}

/** One funding payment: longs pay shorts `rate` of the position's value at `t` (shorts pay longs when negative). */
export interface FundingPoint {
  readonly t: number;
  readonly rate: number;
}

const TAKER = 0.055 / 100;
const MAKER = 0.02 / 100;
const MAINTENANCE = 0.5 / 100;

/**
 * Replay settings over candles. Rules, chosen to err against the bot:
 *
 *   - The first order fills at the candle's open, as a market order.
 *   - Inside a candle the price runs open, worst point, best point, close
 *     (the move against the trade first). Every order and exit is met in the
 *     order the price reaches it; the target and stop follow the average.
 *   - A jump between one candle's close and the next open meets anything
 *     passed at the open.
 *   - Averaging orders and the target are resting limits (maker fee); the first
 *     order, trailing entries, stops and trailing exits are market (taker fee). Funding is paid
 *     or received on the open trade when its history is given.
 *   - A trailing entry arms at its level and fills on a bounce that far from
 *     the lowest price since. A trailing take-profit closes that far below the
 *     highest price after the target was reached.
 *   - An order is skipped when the free balance cannot pay its margin.
 */
export function backtest(
  settings: AveragingSettings, candles: readonly Candle[], candleMinutes: number,
  /**
   * For a bot that waits for a signal: may a trade open at the open of candle
   * `i`? A bot that trades both ways is told the direction instead.
   */
  canEnter?: (i: number) => boolean | TradeSide | null,
  /** Funding payments over the same time, oldest first. Without them funding is not counted. */
  funding?: readonly FundingPoint[] | null,
): BacktestResult {
  let long = settings.side !== "short"; // a two-way bot sets it at each entry
  const inverse = settings.category === "inverse";
  const L = settings.leverage;
  let steps = ladder(settings);
  const shares = marginShares(settings);
  const splitLevels = averagingSplitProblems(settings).length ? [] : averagingSplits(settings);
  const splitEven = settings.splitBreakEven === "first" ? settings.splitBreakEvenOffsetPct ?? 0.12 : null;
  const timed = settings.averagingMode === "timed";
  const waitMs = timed && !averagingStepProblem(settings) ? settings.stepEverySec! * 1000 : Infinity;
  const needsAtr = averagingNeedsAtr(settings);
  const atrAt = needsAtr && !averagingAtrProblem(settings) ? replayAtrSource(candles, candleMinutes, settings.atrLength ?? 14) : () => null;
  let finalPct = settings.tpPct;
  const start = 1000;
  let cash = start; // in the margin currency (coin for inverse, USDT otherwise)
  let peakEquity = start;
  let maxDd = 0;
  let maxMargin = 0;
  let trades = 0, wins = 0, stops = 0, liqs = 0, mostOrders = 0;
  let volume = 0; // in USD value
  let fees = 0;
  let fundingPaid = 0, fundingAt = 0;
  let tradeFundingReceived = 0;
  let nextAllowed = -Infinity;
  let doneTrades = 0;
  const startPrice = candles[0]?.o ?? 0;
  const startValueUsd = inverse ? start * startPrice : start; // for volume per 1000

  // Position. `qty` is base units (linear) or USD contracts (inverse).
  let open = false;
  let qty = 0, cost = 0, invCost = 0, margin = 0, filled = 0, firstPrice = 0, cycleBalance = start;
  let lastAdditionAt = 0;
  let splitQty = 0;
  let splitEvenStop: number | null = null;
  const splitFilled = new Set<number>();
  let trailActive = false, trailPeak = 0;
  // A stop-limit whose price was jumped past rests on the book until met.
  let restingExit: number | null = null;
  // The deal moves through the same machine the runtime uses.
  let deal: DealState = DEAL.initial;
  const move = (event: Parameters<typeof step>[2]) => { deal = step(DEAL, deal, event as any); };

  const avg = () => (inverse ? qty / invCost : cost / qty);
  // Profit in the margin currency at a price.
  const pnlAt = (price: number) => {
    if (!open) return 0;
    if (inverse) return (long ? 1 : -1) * qty * (1 / avg() - 1 / price);
    return (long ? 1 : -1) * qty * (price - avg());
  };
  const valueUsd = (price: number, q: number) => (inverse ? q : q * price);

  const fill = (price: number, share: number, fee: number) => {
    const m = (cycleBalance * share) / 100;
    // Free balance: what is not already posted as margin. With cross margin
    // an open loss eats into it too, so it counts at the price of this order.
    const free = cash - margin + (settings.marginMode === "cross" ? Math.min(0, pnlAt(price)) : 0);
    if (m > free) return false;
    const valueInMargin = m * L;
    const q = inverse ? valueInMargin * price : valueInMargin / price;
    qty += q;
    cost += q * price;
    invCost += q / price;
    margin += m;
    const f = valueInMargin * fee;
    cash -= f;
    fees += f;
    volume += valueUsd(price, q);
    filled += 1;
    return true;
  };

  const fillSplit = (price: number, index: number) => {
    const part = (qty + splitQty) * splitLevels[index].share / 100;
    splitFilled.add(index);
    if (!(part > 0 && part < qty)) return;
    if (splitEven !== null && splitEvenStop === null) splitEvenStop = avg() * (long ? 1 + splitEven / 100 : 1 - splitEven / 100);
    const fraction = part / qty;
    const fee = (inverse ? part / price : part * price) * MAKER;
    cash += pnlAt(price) * fraction - fee;
    fees += fee;
    volume += valueUsd(price, part);
    qty -= part;
    splitQty += part;
    cost *= 1 - fraction;
    invCost *= 1 - fraction;
    margin *= 1 - fraction;
  };

  const close = (price: number, fee: number, kind: "target" | "stop" | "liq") => {
    // Isolated: the position's margin is lost. Cross: the whole account backs it.
    const result = kind === "liq" && settings.marginMode === "isolated" ? -margin : pnlAt(price);
    const valueInMargin = inverse ? qty / price : qty * price;
    const f = kind === "liq" ? 0 : valueInMargin * fee;
    cash += result - f;
    fees += f;
    volume += valueUsd(price, qty);
    trades += 1;
    doneTrades += 1;
    if (kind === "target") wins += 1;
    if (kind === "stop") stops += 1;
    if (kind === "liq") liqs += 1;
    mostOrders = Math.max(mostOrders, filled);
    if (kind === "liq") move("closedOnExchange");
    else { move("close"); move("done"); }
    move("rest");
    open = false;
    qty = cost = invCost = margin = filled = 0;
    trailActive = false;
    restingExit = null;
  };

  /** Risk at a price the open position passes through. */
  const measure = (price: number) => {
    if (!open) return;
    const equity = cash + pnlAt(price);
    maxMargin = Math.max(maxMargin, margin / Math.max(1e-9, cash));
    maxDd = Math.max(maxDd, (peakEquity - equity) / peakEquity);
  };

  const levelPrice = (index: number) => firstPrice * (long ? 1 - steps[index] / 100 : 1 + steps[index] / 100);
  const toward = (price: number, pct: number) => price * (long ? 1 - pct / 100 : 1 + pct / 100); // against the trade
  const away = (price: number, pct: number) => price * (long ? 1 + pct / 100 : 1 - pct / 100); // with the trade
  // `a` is at or past `b` in the direction against the trade.
  const worse = (a: number, b: number) => (long ? a <= b : a >= b);
  const stopPrice = () => {
    const initial = settings.stopPct > 0 ? toward(avg(), settings.stopPct) : null;
    if (splitEvenStop !== null && splitEven !== null) {
      const candidate = away(avg(), splitEven);
      splitEvenStop = long ? Math.max(splitEvenStop, candidate, initial ?? 0) : Math.min(splitEvenStop, candidate, initial ?? Infinity);
    }
    if (initial === null || splitEvenStop === null) return initial ?? splitEvenStop;
    return long ? Math.max(initial, splitEvenStop) : Math.min(initial, splitEvenStop);
  };
  // Forced close. Isolated: when the loss reaches the position's margin (a
  // coin-margined loss grows faster on the way down, so it comes sooner).
  // Cross: when the whole account's equity falls to the maintenance margin.
  const liqPrice = (): number | null => {
    const a = avg();
    if (settings.marginMode === "isolated") {
      if (inverse) {
        if (long) return a * (L / (L + 1) + MAINTENANCE);
        return L > 1 ? a * (L / (L - 1) - MAINTENANCE) : null; // a 1x coin-margined short cannot be closed out
      }
      return a * (long ? 1 - 1 / L + MAINTENANCE : 1 + 1 / L - MAINTENANCE);
    }
    let price: number;
    if (inverse) {
      if (long) price = (qty * (1 + MAINTENANCE)) / (cash + qty / a);
      else {
        const d = qty / a - cash;
        if (d <= 0) return null;
        price = (qty * (1 - MAINTENANCE)) / d;
      }
    } else {
      price = long ? (qty * a - cash) / (qty * (1 - MAINTENANCE)) : (cash + qty * a) / (qty * (1 + MAINTENANCE));
    }
    return price > 0 && Number.isFinite(price) ? price : null;
  };

  // Per trade: an averaging order the balance cannot pay is not placed again;
  // a trailing entry, once its level is reached, follows the price until the
  // bounce.
  let levelsBlocked = false;
  let entryArmed = false, entryExtreme = 0;
  const resetTrade = () => { levelsBlocked = false; entryArmed = false; splitQty = 0; splitEvenStop = null; splitFilled.clear(); tradeFundingReceived = 0; };
  const targetPrice = () => away(avg(), settings.fundingOffset === "actual" && !inverse && funding
    ? fundingAdjustedTarget(finalPct, tradeFundingReceived, qty * avg(), splitLevels.at(-1)?.pct)
    : finalPct);

  type Barrier = { price: number; kind: "level" | "arm" | "stop" | "liq" | "trail" | "target" | "trailArm" | "rebound" | "resting" }
    | { price: number; kind: "split"; index: number };

  /**
   * Move the price from `from` to `to`, meeting every order and exit on the
   * way in the order the price reaches it. With `gap`, nothing could trade in
   * between, so anything passed is met at `to`. Returns true if the trade closed.
   */
  const walk = (from: number, to: number, gap: boolean): boolean => {
    if (!open || from === to) return false;
    const against = worse(to, from);
    let at = from;
    for (let guard = 0; guard < 1000; guard++) {
      const barriers: Barrier[] = [];
      const resting = restingExit !== null;
      if (against) {
        if (!timed && !resting && !entryArmed && !levelsBlocked && filled < settings.orders && filled < steps.length && (!long || steps[filled] < 100)) {
          barriers.push({ price: levelPrice(filled), kind: settings.trailingEntryPct ? "arm" : "level" });
        }
        const sp = resting ? null : stopPrice();
        if (sp !== null) barriers.push({ price: sp, kind: "stop" });
        const lp = liqPrice();
        if (lp !== null) barriers.push({ price: lp, kind: "liq" });
        if (trailActive && !resting) barriers.push({ price: toward(trailPeak, settings.trailingTpPct), kind: "trail" });
      } else {
        if (resting) barriers.push({ price: restingExit!, kind: "resting" });
        else {
          if (!trailActive) barriers.push({ price: targetPrice(), kind: settings.trailingTpPct > 0 ? "trailArm" : "target" });
          splitLevels.forEach(({ pct }, index) => {
            if (!splitFilled.has(index)) barriers.push({ price: away(avg(), pct), kind: "split", index });
          });
          if (entryArmed) barriers.push({ price: away(entryExtreme, settings.trailingEntryPct), kind: "rebound" });
        }
      }
      // Reached on this move: between where the price is and where it goes.
      const reached = barriers.filter((b) => (against ? worse(b.price, at) && worse(to, b.price) : worse(at, b.price) && worse(b.price, to)));
      // Nearest first; on a tie an exit goes before an order.
      const order = (kind: Barrier["kind"]) => (kind === "level" || kind === "arm" || kind === "rebound" ? 1 : 0);
      reached.sort((x, y) => Math.abs(x.price - at) - Math.abs(y.price - at) || order(x.kind) - order(y.kind));
      const first = reached[0];
      if (!first) break;
      const price = gap ? to : first.price;
      if (against) measure(price);
      switch (first.kind) {
        case "level":
          if (fill(price, shares[filled], MAKER)) { if (deal === "open") { move("averaged"); move("protected"); } }
          else levelsBlocked = true;
          break;
        case "arm":
          entryArmed = true;
          entryExtreme = price;
          break;
        case "rebound":
          entryArmed = false;
          if (fill(price, shares[filled], TAKER)) { if (deal === "open") { move("averaged"); move("protected"); } }
          else levelsBlocked = true;
          break;
        case "stop": {
          // A stop-limit sells at the market once triggered, never worse than
          // its limit; past the limit it rests until the price comes back.
          const limit = settings.stopType === "limit" ? toward(first.price, settings.stopLimitPct) : null;
          if (limit !== null && worse(price, limit) && price !== limit) { restingExit = limit; break; }
          close(price, TAKER, "stop");
          return true;
        }
        case "resting":
          close(price, TAKER, "stop");
          return true;
        case "liq":
          close(price, 0, "liq");
          return true;
        case "trail": // a trailing exit is a market order
          close(price, TAKER, "target");
          return true;
        case "target":
          close(price, MAKER, "target");
          return true;
        case "split":
          fillSplit(price, first.index);
          break;
        case "trailArm":
          trailActive = true;
          trailPeak = price;
          move("targetReached");
          break;
      }
      // After a jump every price passed is met at the far side, so the walk
      // stays where it started until nothing more was passed.
      if (!gap) at = price;
    }
    if (open) {
      if (against) {
        measure(to);
        if (entryArmed) entryExtreme = long ? Math.min(entryExtreme, to) : Math.max(entryExtreme, to);
      } else {
        if (trailActive) trailPeak = long ? Math.max(trailPeak, to) : Math.min(trailPeak, to);
        // A high on the way counts, so a later fall from it is a dip.
        peakEquity = Math.max(peakEquity, cash + pnlAt(to));
      }
    }
    return !open;
  };

  let lastClose: number | null = null;
  for (let index = 0; index < candles.length; index++) {
    const candle = candles[index];
    // Funding due up to this open is paid on the trade that was open then.
    let newlyPaid = 0;
    for (; funding && fundingAt < funding.length && funding[fundingAt].t <= candle.t; fundingAt++) {
      if (!open || index === 0) continue;
      const paid = (long ? 1 : -1) * funding[fundingAt].rate * (inverse ? qty / candle.o : qty * candle.o);
      cash -= paid;
      fundingPaid += paid;
      newlyPaid += paid;
    }
    if (deal === "cooldown" && candle.t >= nextAllowed) move("rest");
    // A jump between candles: anything passed is met at the open.
    let closed = lastClose !== null && walk(lastClose, candle.o, true);
    if (open && newlyPaid !== 0) {
      tradeFundingReceived -= newlyPaid;
      if (settings.fundingOffset === "actual" && !inverse && !trailActive && restingExit === null && worse(targetPrice(), candle.o)) {
        if (settings.trailingTpPct > 0) {
          trailActive = true;
          trailPeak = candle.o;
          move("targetReached");
        } else {
          close(candle.o, TAKER, "target");
          closed = true;
        }
      }
    }
    const flat = !closed && deal === "flat" && (settings.maxTrades === 0 || doneTrades < settings.maxTrades) && cash > 0;
    let entry = flat ? (canEnter ? canEnter(index) : settings.side !== "both") : false;
    if (entry && needsAtr) {
      const atr = atrAt(candle.t);
      const target = averagingTargetPct(settings, atr);
      if (atr === null || target === null) entry = false;
      else { steps = ladder(settings, atr); finalPct = target; }
    }
    if (entry) {
      if (entry !== true) long = entry === "long";
      move("enter");
      open = true;
      firstPrice = candle.o;
      cycleBalance = cash;
      resetTrade();
      if (fill(candle.o, shares[0], TAKER)) {
        lastAdditionAt = candle.t;
        move("filled");
        move("protected");
      } else {
        move("rejected");
        open = false;
      }
    }
    if (timed && open && deal === "open" && filled < shares.length && candle.t - lastAdditionAt >= waitMs) {
      if (fill(candle.o, shares[filled], TAKER)) { move("averaged"); move("protected"); lastAdditionAt = candle.t; }
    }
    // Inside a candle the move against the trade comes first:
    // open, worst point, best point, close.
    const worst = long ? candle.l : candle.h;
    const best = long ? candle.h : candle.l;
    if (!closed) closed = walk(candle.o, worst, false);
    if (!closed) closed = walk(worst, best, false);
    if (!closed) closed = walk(best, candle.c, false);
    if (closed) nextAllowed = candle.t + candleMinutes * 60_000 + settings.cooldownSec * 1000;
    lastClose = candle.c;
    // The worst points were measured on the way; a new high is set at the close.
    peakEquity = Math.max(peakEquity, cash + (open ? pnlAt(candle.c) : 0));
    maxDd = Math.max(maxDd, (peakEquity - (cash + (open ? pnlAt(candle.c) : 0))) / peakEquity);
  }

  const last = candles[candles.length - 1];
  const endEquity = cash + (open && last ? pnlAt(last.c) : 0);
  const from = candles[0]?.t ?? 0;
  const to = last ? last.t + candleMinutes * 60_000 : 0;
  const days = (to - from) / 86_400_000;
  const r = (value: number, places = 2) => Number(value.toFixed(places));
  const returnPct = ((endEquity - start) / start) * 100;
  return {
    symbol: settings.symbol,
    from, to,
    days: r(days, 1),
    candleMinutes,
    returnPct: r(returnPct),
    monthlyPct: r(days > 0 ? (returnPct / days) * 30 : 0),
    trades, wins, stops, liquidations: liqs,
    maxDrawdownPct: r(maxDd * 100),
    maxMarginUsedPct: r(maxMargin * 100),
    mostOrdersUsed: Math.max(mostOrders, filled),
    volumePer1000: r((volume / startValueUsd) * 1000, 0),
    openAtEnd: open && last ? { orders: filled, resultPct: r((pnlAt(last.c) / Math.max(1e-9, cycleBalance)) * 100) } : null,
    feesPct: r((fees / start) * 100),
    fundingPct: funding ? r((fundingPaid / start) * 100) : null,
  };
}

/** Fill a draft from the page onto a base, keeping only known fields. */
export function applyAveragingDraft(base: AveragingSettings, draft: unknown): AveragingSettings {
  const next = structuredClone(base) as any;
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return next;
  for (const field of AVERAGING_FIELDS) {
    const value = (draft as any)[field.path];
    if (value === undefined) continue;
    if (field.kind === "number") next[field.path] = value === "" || value === null ? null : Number(value);
    else next[field.path] = String(value).trim();
  }
  // Stops are market orders on every exchange: a stop-limit can miss its
  // fill in a fast fall and leave the trade open, so it is not offered.
  next.stopType = "market";
  next.stopLimitPct = 0;
  next.symbol = String(next.symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  next.category = /USD$/.test(next.symbol) && !/USDT$/.test(next.symbol) ? "inverse" : "linear";
  return next;
}

/** Where the averaging builder starts: a small, unborrowed ladder. */
export const AVERAGING_DEFAULT: AveragingSettings = {
  ...BASE, symbol: "SOLUSDT", category: "linear", leverage: 1, firstOrderPct: 5, amountScale: 1.1, orders: 18, activeOrders: 10,
  priceStepPct: 1.13, priceStepScale: 1.18, trailingEntryPct: 0, tpPct: 1, trailingTpPct: 0, stopType: "market", stopLimitPct: 0,
};
