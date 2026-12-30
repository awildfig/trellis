/**
 * The Hedge bot's rules, as two state machines and one pure decision.
 *
 * A hedge watches one open trade (the "main" trade) on one pair. When price
 * moves against it, the hedge opens a counter trade on the other side in
 * steps, so a further fall costs less. Each step ("leg") is its own small
 * trade with its own life:
 *
 *   opening ──filled──▶ open ──inProfit──▶ protected ──trail──▶ protected
 *      │                  │                    │
 *      └─refused─▶ failed └──close──▶ closing ◀┘──close
 *                                       │          protected ──stopFilled──▶ closed
 *                                       └──done──▶ closed
 *
 * A leg opens unprotected (it exists to absorb losses). Once it is itself in
 * profit by the "lock in" distance, a stop goes on the exchange that keeps
 * part of that profit, and it follows price as the leg gains more.
 *
 * The pair as a whole:
 *
 *   off ─attach─▶ waiting ─mainOpened─▶ watching ─legOpened─▶ hedging
 *                   ▲                     ▲  │                   │
 *                   │                     │  └─mainClosed─▶ waiting
 *                   │                     └─────legsClosed───────┤
 *                   │                                            ▼
 *                   └──────────unwoundNoMain────────────── unwinding
 *   off ◀──unwoundDetach / detach (no legs)──────────────────────┘
 *
 * `unwinding` closes every leg (and, for the shared target, the main trade
 * too) and waits until the exchange confirms. It is entered when the shared
 * target is reached, when the main trade closes on its own, when the person
 * asks to close the steps, and when the person stops hedging.
 *
 * `decide` never touches an exchange: it reads the record and the facts and
 * says what should happen next. The runner does it, writes the record before
 * each order, and moves the machines only on the exchange's answer.
 */

import type { Machine } from "./lifecycle.ts";

/* ------------------------------------------------------------- machines */

export type HedgeState = "off" | "waiting" | "watching" | "hedging" | "unwinding";
export type HedgeEvent =
  | "attach" | "detach" | "mainOpened" | "mainClosed" | "legOpened" | "legsClosed"
  | "unwind" | "unwoundKeepMain" | "unwoundNoMain" | "unwoundDetach";

export const HEDGE: Machine<HedgeState, HedgeEvent> = {
  name: "Hedge",
  initial: "off",
  moves: {
    off: { attach: "waiting" },
    waiting: { mainOpened: "watching", detach: "off" },
    watching: { legOpened: "hedging", mainClosed: "waiting", detach: "off" },
    hedging: { legsClosed: "watching", mainClosed: "unwinding", unwind: "unwinding", detach: "unwinding" },
    unwinding: { unwoundKeepMain: "watching", unwoundNoMain: "waiting", unwoundDetach: "off" },
  },
  words: {
    off: "not hedging",
    waiting: "waiting for a trade to hedge",
    watching: "watching the trade",
    hedging: "hedging",
    unwinding: "closing the hedge",
  },
};

export type LegState = "opening" | "open" | "protected" | "closing" | "closed" | "failed";
export type LegEvent = "filled" | "refused" | "inProfit" | "trail" | "close" | "stopFilled" | "done";

export const HEDGE_LEG: Machine<LegState, LegEvent> = {
  name: "Hedge step",
  initial: "opening",
  moves: {
    opening: { filled: "open", refused: "failed" },
    open: { inProfit: "protected", close: "closing" },
    protected: { trail: "protected", close: "closing", stopFilled: "closed" },
    closing: { done: "closed" },
    closed: {},
    failed: {},
  },
  words: {
    opening: "opening",
    open: "open, no stop yet",
    protected: "open, profit locked by a stop",
    closing: "closing",
    closed: "closed",
    failed: "not opened",
  },
};

/* --------------------------------------------------------------- config */

export interface HedgeLevel {
  /** How far price has moved against the main trade, in %, before this step. */
  readonly distance: number;
  /** The total hedge this step aims for, as % of the main trade's size. */
  readonly size: number;
}

export interface HedgeConfig {
  readonly levels: readonly HedgeLevel[];
  /** A step's own profit, in %, before its stop goes on. */
  readonly lockAt: number;
  /** How far behind price that stop sits, in %. */
  readonly lockGap: number;
  /** Most hedge without a stop, as % of the main trade's size. */
  readonly maxWithoutStop: number;
  /** Smallest step, as % of the main trade's size. */
  readonly minStep: number;
  /** After a step closes on its stop, no new step until price moves this % further against the trade. */
  readonly safeZone: number;
  /** Close everything when main and hedge together are up this %. 0 turns it off. */
  readonly sharedTarget: number;
  /** What the shared target is a % of: the main trade only, or main and hedge together. */
  readonly sharedTargetOf: "main" | "combined";
  readonly trail: boolean;
  /** How far price must run past a stop, in %, before the stop is moved up. */
  readonly trailAfter: number;
  /** How far the stop moves each time, in %. */
  readonly trailStep: number;
  readonly trailCooldownMs: number;
  readonly autoAttach?: boolean;
  readonly autoAttachPairs?: readonly string[];
  readonly takeProfitOwnership?: boolean;
}

export const HEDGE_DEFAULT: HedgeConfig = {
  levels: [
    { distance: 8, size: 20 }, { distance: 12, size: 40 }, { distance: 16, size: 60 }, { distance: 20, size: 100 },
  ],
  lockAt: 4,
  lockGap: 1,
  maxWithoutStop: 35,
  minStep: 10,
  safeZone: 0.4,
  sharedTarget: 0.7,
  sharedTargetOf: "combined",
  trail: true,
  trailAfter: 10,
  trailStep: 2,
  trailCooldownMs: 3_600_000,
};

const num = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

/** Read the saved `hedge` settings (older field names included) into a config. */
export function hedgeConfigOf(saved: Record<string, any> | undefined): HedgeConfig {
  const s = saved ?? {};
  const levels = Array.isArray(s.levels)
    ? s.levels
        .map((l: any) => ({ distance: num(l?.distance, NaN), size: num(l?.size, NaN) }))
        .filter((l: HedgeLevel) => l.distance > 0 && l.size > 0)
        .sort((a: HedgeLevel, b: HedgeLevel) => a.distance - b.distance)
    : HEDGE_DEFAULT.levels;
  return {
    levels,
    lockAt: num(s.lockAt ?? s.tpActivation, HEDGE_DEFAULT.lockAt),
    lockGap: num(s.lockGap ?? s.tpOffset, HEDGE_DEFAULT.lockGap),
    maxWithoutStop: Math.min(100, num(s.maxWithoutStop, HEDGE_DEFAULT.maxWithoutStop)),
    minStep: num(s.minStep ?? s.minTranchePct, HEDGE_DEFAULT.minStep),
    safeZone: num(s.safeZone, HEDGE_DEFAULT.safeZone),
    sharedTarget: num(s.sharedTarget ?? s.pairedTP, HEDGE_DEFAULT.sharedTarget),
    sharedTargetOf: (s.sharedTargetOf ?? s.pairedTPDenominator) === "main" ? "main" : "combined",
    trail: (s.trail ?? s.hedgeTrailEnabled) !== false,
    trailAfter: num(s.trailAfter ?? s.hedgeTrailTriggerProfit, HEDGE_DEFAULT.trailAfter),
    trailStep: num(s.trailStep ?? s.hedgeTrailAdvancePct, HEDGE_DEFAULT.trailStep),
    trailCooldownMs: num(s.trailCooldownMs ?? s.hedgeTrailCooldownMs, HEDGE_DEFAULT.trailCooldownMs),
    autoAttach: s.autoAttach === true && Array.isArray(s.autoAttachPairs),
    autoAttachPairs: Array.isArray(s.autoAttachPairs) ? [...new Set<string>(s.autoAttachPairs.filter((pair: unknown): pair is string => typeof pair === "string" && /^[A-Z0-9]{2,20}USDT$/.test(pair)))].slice(0, 12) : [],
    takeProfitOwnership: s.takeProfitOwnership === true,
  };
}

/** Plain-language problems with a config, empty when it can run. */
export function hedgeConfigProblems(cfg: HedgeConfig): string[] {
  const out: string[] = [];
  if (!cfg.levels.length) out.push("Add at least one hedge step.");
  if (!(cfg.lockAt > 0)) out.push("The profit that turns a step's stop on must be above 0%.");
  if (!(cfg.lockGap > 0) || cfg.lockGap >= cfg.lockAt) out.push("The stop's gap must be above 0% and smaller than the profit that turns it on.");
  if (!(cfg.maxWithoutStop > 0)) out.push("The most hedge without a stop must be above 0%.");
  if (cfg.sharedTarget < 0) out.push("The shared target cannot be negative.");
  if (cfg.autoAttach && !cfg.autoAttachPairs?.length) out.push("List at least one pair to hedge automatically.");
  if (cfg.takeProfitOwnership && !(cfg.sharedTarget > 0)) out.push("Set a shared target before handing the main target to the hedge.");
  if (cfg.takeProfitOwnership && !cfg.autoAttach) out.push("Enable automatic attachment to hand off a bot's take profit.");
  return out;
}

/* --------------------------------------------------------------- record */

export interface HedgeLeg {
  id: number;
  state: LegState;
  /** Size in coins, on the exchange's step. */
  qty: number;
  entry: number;
  /** Which step (1 = first) opened it. */
  level: number;
  stop: number | null;
  openClientId: string;
  stopClientId: string | null;
  stopOrderId: string | null;
  closeClientId: string | null;
  exit: number | null;
  pnl: number | null;
  openedAt: number;
  closedAt: number | null;
  lastTrailAt: number | null;
  /** Why it closed, in words. */
  closedBy: string | null;
  history: { state: LegState; at: number }[];
  /** When the stop now on the exchange was sent, and the size it was sent for. */
  stopSentAt?: number | null;
  stopQty?: number | null;
  /** A stop sent whose answer has not been read yet. Written down before it is sent, so it is never sent twice. */
  newStop?: { clientId: string; price: number; qty: number; sentAt: number; trail: boolean } | null;
  /** This step is closing because price came back to its stop. */
  stopOut?: boolean;
  /** Set while its stop is being taken down before a close: when that began. */
  stopDownSince?: number | null;
  /** Coins and profit already taken when an order closed only part of the step. */
  takenQty?: number;
  takenPnl?: number;
}

/** A stop that is no longer wanted but not yet known to be gone from the exchange. */
export interface OldStop {
  clientId: string;
  orderId: string | null;
  sentAt: number;
  legId: number;
}

export interface HedgeRetry {
  failures: number;
  at: number;
}

export interface HedgeRecord {
  /** `${ctx}|${symbol}` */
  key: string;
  /** Short id, part of every order id. */
  hid: string;
  ctx: string;
  symbol: string;
  state: HedgeState;
  /** The side of the trade being hedged. The hedge sits on the other side. */
  mainSide: "long" | "short" | null;
  legs: HedgeLeg[];
  /** Recently closed legs, newest last. */
  closed: HedgeLeg[];
  nextLegId: number;
  /** Order counter, part of every order id. */
  orders: number;
  /** No new leg while price is on the safe side of this. */
  safeZone: number | null;
  /** Profit taken by legs in this hedge cycle (since the last flat). */
  cycleRealized: number;
  /** Profit taken by legs since attaching. */
  realized: number;
  /** Set while unwinding: why, and whether the main trade closes too. */
  unwind: {
    reason: string; closeMain: boolean; detach: boolean; mainClientId: string | null;
    /** What is left of the main trade to close, and when its close was sent. */
    mainQty?: number; mainSentAt?: number;
  } | null;
  /** Stops still to be taken off the exchange. */
  oldStops?: OldStop[];
  /** Since when the exchange has held less than the steps say. Believed only when a second round sees it too. */
  shortSince?: number | null;
  /** Last settled size of the trade being hedged. */
  mainSize?: number | null;
  /** Reduce the hedge to this size before considering another hedge step. */
  shrink?: {
    target: number;
    order?: { legId: number; clientId: string; sentAt: number };
    retry?: HedgeRetry;
  } | null;
  /** Wait between definitive refusals to open a new step. */
  stepRetry?: HedgeRetry | null;
  /** The exact managed trade an automatic attachment may protect. */
  autoFor?: { botId: string; seq: number; openedAt: number };
  /** The managed deal's own runner must perform a shared-target close. */
  mainExitRequested?: boolean;
  note: string | null;
  attachedAt: number;
  updatedAt: number;
  history: { state: HedgeState; at: number }[];
}

export function newHedgeRecord(ctx: string, symbol: string, hid: string, now: number): HedgeRecord {
  return {
    key: `${ctx}|${symbol}`, hid, ctx, symbol, state: "off", mainSide: null, legs: [], closed: [], nextLegId: 1,
    orders: 0, safeZone: null, cycleRealized: 0, realized: 0, unwind: null, note: null,
    attachedAt: now, updatedAt: now, history: [{ state: "off", at: now }],
  };
}

/** Legs still holding (or about to hold) coins on the exchange. */
export function liveLegs(record: HedgeRecord): HedgeLeg[] {
  return record.legs.filter((l) => l.state !== "closed" && l.state !== "failed");
}

export function hedgeQty(record: HedgeRecord): number {
  return liveLegs(record).reduce((sum, l) => sum + l.qty, 0);
}

/* ------------------------------------------------------------- decision */

export interface MainTrade {
  readonly size: number;
  readonly entry: number;
}

export interface HedgeFacts {
  readonly price: number;
  readonly main: MainTrade | null;
  readonly now: number;
  readonly minQty: number;
  readonly minNotional: number | null;
  readonly qtyStep: number;
}

export type HedgeIntent =
  | { do: "open"; qty: number; level: number }
  | { do: "protect"; legId: number; stop: number }
  | { do: "trail"; legId: number; stop: number }
  | { do: "closeLeg"; legId: number; reason: string }
  | { do: "unwind"; reason: string; closeMain: boolean }
  | { do: "clearSafeZone" };

/** How far price is against a trade on `side` from `entry`, in % (0 when in its favour). */
export function against(side: "long" | "short", entry: number, price: number): number {
  if (!(entry > 0)) return 0;
  const d = side === "long" ? entry - price : price - entry;
  return Math.max(0, (d / entry) * 100);
}

/** Profit of main and hedge together, in USDT, plus what the cycle has already taken. */
export function combinedPnl(record: HedgeRecord, main: MainTrade, price: number): number {
  const side = record.mainSide ?? "long";
  const sign = side === "long" ? 1 : -1;
  const mainPnl = (price - main.entry) * main.size * sign;
  const hedgePnl = liveLegs(record)
    .filter((l) => l.state !== "opening")
    .reduce((sum, l) => sum + (l.entry - price) * l.qty * sign, 0);
  return record.cycleRealized + mainPnl + hedgePnl;
}

/** The combined result as % of what the shared target measures against. */
export function combinedPct(record: HedgeRecord, cfg: HedgeConfig, main: MainTrade, price: number): number {
  let basis = main.size * main.entry;
  if (cfg.sharedTargetOf === "combined") {
    basis += liveLegs(record).filter((l) => l.state !== "opening").reduce((sum, l) => sum + l.qty * l.entry, 0);
  }
  return basis > 0 ? (combinedPnl(record, main, price) / basis) * 100 : 0;
}

/** The stop for a leg that has reached its lock-in profit. */
export function lockStop(side: "long" | "short", legEntry: number, cfg: HedgeConfig): number {
  // The hedge is on the other side: for a long main trade it is a short, which
  // profits as price falls, so its stop sits below its entry.
  return side === "long" ? legEntry * (1 - cfg.lockGap / 100) : legEntry * (1 + cfg.lockGap / 100);
}

/**
 * What should happen next, at most one order-sending intent per leg, and at
 * most one new leg per call. Pure: the same inputs always give the same answer.
 */
export function decideHedge(record: HedgeRecord, cfg: HedgeConfig, facts: HedgeFacts): HedgeIntent[] {
  const out: HedgeIntent[] = [];
  const { price, main, now } = facts;
  const side = record.mainSide;
  if (record.state === "off" || record.state === "unwinding" || !(price > 0)) return out;
  const busy = record.legs.some((l) => l.state === "opening" || l.state === "closing");
  const legs = liveLegs(record);

  // The trade being hedged is gone: nothing left to hedge.
  if (!main || !side) {
    if (legs.length) out.push({ do: "unwind", reason: "The trade being hedged closed.", closeMain: false });
    return out;
  }

  // The shared target: main and hedge together are far enough up.
  if (cfg.sharedTarget > 0 && legs.length && !busy) {
    const pct = combinedPct(record, cfg, main, price);
    if (pct >= cfg.sharedTarget) {
      out.push({ do: "unwind", reason: `Main trade and hedge together reached the ${cfg.sharedTarget}% target.`, closeMain: true });
      return out;
    }
  }

  // Each leg: lock in profit, follow price, or close on a stop the exchange missed.
  for (const leg of legs) {
    if (leg.state === "open") {
      // The leg's own profit, measured like a trade on the hedge's side.
      if (against(side, leg.entry, price) >= cfg.lockAt) {
        out.push({ do: "protect", legId: leg.id, stop: lockStop(side, leg.entry, cfg) });
      }
    } else if (leg.state === "protected" && leg.stop) {
      const crossed = side === "long" ? price >= leg.stop : price <= leg.stop;
      if (crossed) {
        out.push({ do: "closeLeg", legId: leg.id, reason: "Price came back to the step's stop." });
        continue;
      }
      if (cfg.trail && cfg.trailAfter > 0 && cfg.trailStep > 0 && (leg.lastTrailAt === null || now - leg.lastTrailAt >= cfg.trailCooldownMs)) {
        const gap = side === "long" ? ((leg.stop - price) / leg.stop) * 100 : ((price - leg.stop) / leg.stop) * 100;
        if (gap >= cfg.trailAfter) {
          // Move the stop towards price, never closer than 0.5% to it.
          const next = side === "long"
            ? Math.max(price * 1.005, leg.stop * (1 - cfg.trailStep / 100))
            : Math.min(price * 0.995, leg.stop * (1 + cfg.trailStep / 100));
          const better = side === "long" ? next < leg.stop : next > leg.stop;
          if (better && Math.abs(next - leg.stop) / leg.stop >= 0.001) out.push({ do: "trail", legId: leg.id, stop: next });
        }
      }
    }
  }

  // The safe zone clears once price moves far enough against the trade again.
  if (record.safeZone !== null) {
    const cleared = side === "long" ? price <= record.safeZone : price >= record.safeZone;
    if (!cleared) return out;
    out.push({ do: "clearSafeZone" });
  }

  if (busy || now < (record.stepRetry?.at ?? 0)) return out;

  // A new leg, when price is past a step and the hedge is short of its size.
  const dist = against(side, main.entry, price);
  let matched = -1;
  cfg.levels.forEach((level, i) => {
    if (dist >= level.distance) matched = i;
  });
  if (matched < 0) return out;
  const level = cfg.levels[matched]!;
  const wanted = (main.size * level.size) / 100 - hedgeQty(record);
  if (wanted <= 0) return out;
  const unprotected = legs.filter((l) => l.state === "open").reduce((sum, l) => sum + l.qty, 0);
  const room = Math.max(0, (main.size * cfg.maxWithoutStop) / 100 - unprotected);
  const step = facts.qtyStep > 0 ? facts.qtyStep : 1e-9;
  const qty = Math.floor(Math.min(wanted, room) / step + 1e-9) * step;
  const smallest = Math.max((main.size * cfg.minStep) / 100, facts.minQty, facts.minNotional ? facts.minNotional / price : 0);
  if (!(qty > 0) || qty < smallest - step * 1e-6) return out;
  out.push({ do: "open", qty: Number(qty.toFixed(12)), level: matched + 1 });
  return out;
}

/* ---------------------------------------------------------------- replay */

export interface HedgeCandle {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
}

export interface HedgeReplay {
  readonly from: number;
  readonly to: number;
  readonly days: number;
  readonly side: "long" | "short";
  /** Size of the main trade, in USDT, each time it opens. */
  readonly tradeUsdt: number;
  /** Times main trade and hedge closed together at the shared target. */
  readonly targetsHit: number;
  readonly stepsOpened: number;
  readonly stepsStopped: number;
  /** Main trade and hedge together, closed results plus what is open at the end. */
  readonly withHedge: number;
  readonly worstWithHedge: number;
  /** The same main trade held the whole time with no hedge. */
  readonly withoutHedge: number;
  readonly worstWithoutHedge: number;
}

/**
 * Replay the hedge over candles against a main trade of `tradeUsdt`, opened at
 * the first candle and opened again straight after each shared target. Inside
 * a candle price goes open → low → high → close when it closed up, and
 * open → high → low → close when it closed down. Fees are left out.
 */
export function replayHedge(cfg: HedgeConfig, candles: readonly HedgeCandle[], side: "long" | "short", tradeUsdt = 1000): HedgeReplay {
  const first = candles[0];
  const last = candles[candles.length - 1];
  const sign = side === "long" ? 1 : -1;
  let main: MainTrade | null = first ? { size: tradeUsdt / first.o, entry: first.o } : null;
  const record: HedgeRecord = { ...newHedgeRecord("replay", "X", "replay", 0), state: "watching", mainSide: side };
  let closedTotal = 0;
  let targets = 0;
  let opened = 0;
  let stopped = 0;
  let worst = 0;
  let worstPlain = 0;
  const plainSize = first ? tradeUsdt / first.o : 0;
  const closeLeg = (leg: HedgeLeg, at: number, stopFill: boolean) => {
    leg.state = "closed";
    leg.exit = at;
    leg.pnl = (leg.entry - at) * leg.qty * sign;
    record.cycleRealized += leg.pnl;
    if (stopFill) {
      stopped += 1;
      if (cfg.safeZone > 0) record.safeZone = side === "long" ? at * (1 - cfg.safeZone / 100) : at * (1 + cfg.safeZone / 100);
    }
    record.legs = record.legs.filter((l) => l !== leg);
  };
  const at = (price: number, now: number) => {
    // Stops on the exchange fire first, at their own price.
    for (const leg of liveLegs(record)) {
      if (leg.state === "protected" && leg.stop && (side === "long" ? price >= leg.stop : price <= leg.stop)) closeLeg(leg, leg.stop, true);
    }
    for (const intent of decideHedge(record, cfg, { price, main, now, minQty: 0, minNotional: null, qtyStep: 0 })) {
      if (intent.do === "open") {
        record.legs.push({
          id: record.nextLegId++, state: "open", qty: intent.qty, entry: price, level: intent.level, stop: null,
          openClientId: "", stopClientId: null, stopOrderId: null, closeClientId: null, exit: null, pnl: null,
          openedAt: now, closedAt: null, lastTrailAt: null, closedBy: null, history: [],
        });
        opened += 1;
      } else if (intent.do === "protect" || intent.do === "trail") {
        const leg = record.legs.find((l) => l.id === intent.legId);
        if (leg) { leg.state = "protected"; leg.stop = intent.stop; if (intent.do === "trail") leg.lastTrailAt = now; }
      } else if (intent.do === "closeLeg") {
        const leg = record.legs.find((l) => l.id === intent.legId);
        if (leg) closeLeg(leg, price, true);
      } else if (intent.do === "clearSafeZone") {
        record.safeZone = null;
      } else if (intent.do === "unwind" && main) {
        for (const leg of liveLegs(record)) closeLeg(leg, price, false);
        closedTotal += record.cycleRealized + (price - main.entry) * main.size * sign;
        record.cycleRealized = 0;
        record.safeZone = null;
        targets += 1;
        main = null; // opened again at the next candle
        break;
      }
    }
    const open = main ? combinedPnl(record, main, price) : record.cycleRealized;
    const equity = closedTotal + open;
    worst = Math.min(worst, equity);
    worstPlain = Math.min(worstPlain, first ? (price - first.o) * plainSize * sign : 0);
  };
  for (const candle of candles) {
    if (!main) main = { size: tradeUsdt / candle.o, entry: candle.o };
    const path = candle.c >= candle.o ? [candle.o, candle.l, candle.h, candle.c] : [candle.o, candle.h, candle.l, candle.c];
    for (const price of path) at(price, candle.t);
  }
  const end = last?.c ?? 0;
  const withHedge = closedTotal + (main ? combinedPnl(record, main, end) : record.cycleRealized);
  const from = first?.t ?? 0;
  const to = last?.t ?? 0;
  return {
    from, to, days: Math.max(0, (to - from) / 86_400_000), side, tradeUsdt, targetsHit: targets,
    stepsOpened: opened, stepsStopped: stopped, withHedge, worstWithHedge: worst,
    withoutHedge: first ? (end - first.o) * plainSize * sign : 0, worstWithoutHedge: worstPlain,
  };
}
