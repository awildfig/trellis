/**
 * Turning a stored deal row into the shapes the routes report.
 *
 * Nothing here reads a clock beyond `Date.now()`, a venue or a bot runtime:
 * every number is either copied from the row (`quoteSpent`, `avgEntry`,
 * `baseSize`, the ladder in `openedWith`) or computed from those fields the way
 * the product computes it. That distinction is the point of the module. A
 * figure this file cannot derive is `null`, never `0`, because `0` reads as
 * "checked, and it is zero" and would overstate or understate a real position.
 *
 * The measured evidence for the shapes is `harness/fixtures-state/deal-ref.json`
 * (one open deal) and a closed-deal probe recorded in `spec/deals.md`; the
 * arithmetic for a close is `spec/bot-engine.md` 4.2.
 */

import type { OwnedRow } from "./deals.ts";
import { BOOT_AT } from "./runtime.ts";

type Row = Record<string, any>;
type NameOf = (botId: string) => string;

function finite(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function openedWith(row: Row): Row {
  return row.state?.openedWith && typeof row.state.openedWith === "object" ? row.state.openedWith : {};
}

function sideOf(row: Row): "long" | "short" {
  return String(row.state?.side ?? "long") === "short" ? "short" : "long";
}

function levels(row: Row): number[] {
  const list = openedWith(row).levels;
  if (!Array.isArray(list)) return [];
  return list.map((value) => Number(value)).filter((value) => Number.isFinite(value));
}

/**
 * A take-profit or DCA price from the entry and a percentage. Long rungs sit
 * below the entry and the take profit above it; short is the mirror. The
 * product's own floating-point result is reproduced by using the same
 * expression (`entry * (1 - pct / 100)`), which is why a 70% rung prints as
 * `19500.000000000004` rather than `19500`.
 */
function distance(entry: number, pct: number, up: boolean): number {
  return up ? entry * (1 + pct / 100) : entry * (1 - pct / 100);
}

/** The rung sizes the row implies: the first add, then each one by the multiplier. */
function rungSize(row: Row, index: number): number {
  const opened = openedWith(row);
  const first = finite(opened.firstDcaUsd) ?? 0;
  const multiplier = finite(opened.dcaMultiplier) ?? 1;
  return first * multiplier ** index;
}

/**
 * `Wv` (`server.deob.js:7711362`): seconds under a minute, then `Nm Ns`, then
 * `Nh Nm`. The venueSync sentence quotes an elapsed time, and the product's own
 * rounding is the difference between "at the restart 59s ago" and "1m ago".
 */
function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

function ladder(row: Row): Row[] {
  const entry = finite(row.state?.avgEntry) ?? finite(row.state?.originalEntry) ?? 0;
  const up = sideOf(row) === "short";
  const filled = finite(row.state?.filledSos) ?? 0;
  return levels(row).map((pct, index) => {
    const n = index + 1;
    return {
      checking: false,
      filled: n <= filled,
      n,
      next: n === filled + 1,
      pct,
      price: distance(entry, pct, up),
      resting: false,
      size: rungSize(row, index),
      sizeRule: rungSize(row, index),
      sizeStated: false,
    };
  });
}

/** The exit block, which is the frozen `openedWith` snapshot in the row. */
function exitBlock(row: Row): Row {
  const opened = openedWith(row);
  const tpType = String(opened.tpType ?? "fixed");
  return {
    dcaMaxResting: finite(opened.dcaMaxResting) ?? 0,
    slBufferPct: finite(opened.slBufferPct) ?? 0,
    slLadder: Boolean(opened.slLadder),
    slLadderMode: String(opened.slLadderMode ?? "level"),
    slLadderTrigger: finite(opened.slLadderTrigger) ?? 1,
    slOffsetType: String(opened.slOffsetType ?? "initial"),
    slPct: finite(opened.slPct) ?? 0,
    tpLadder: opened.tpLadder ?? null,
    // A single fixed take profit is the only mode a stored row can prove.
    tpMode: opened.tpLadder ? "ladder" : tpType === "fixed" ? "single" : tpType,
    tpPct: finite(opened.tpPct) ?? 0,
  };
}

/**
 * `positions[]`: one open deal, decorated the way spec/state.md describes.
 *
 * The decorations that need a venue read (a live mark, unrealised P&L, where a
 * stop actually rests, whether the exchange still holds the position) are the
 * ones reported as unknown. The ones the row can answer are answered, including
 * the two the UI draws as the deal's picture: every DCA rung's price and size,
 * and the take profit the exit block asks for.
 */
export function positionRow(row: OwnedRow, context: string, market: string, now = Date.now()): Row {
  const state = row.state as Row;
  const opened = openedWith(row);
  const entry = finite(state.avgEntry) ?? 0;
  const filled = finite(state.filledSos) ?? 0;
  const lv = levels(row);
  const exit = exitBlock(row);
  const tpTarget = distance(entry, Number(exit.tpPct), sideOf(row) === "long");

  return {
    avgEntry: entry,
    baseSize: finite(state.baseSize) ?? 0,
    botId: row.botId,
    botPaused: false,
    closing: false,
    counterEntry: null,
    ctx: context,
    dcaExecution: "limit",
    dcaLevels: ladder(row),
    dcaPlan: {
      configuredCount: lv.length,
      filledCount: filled,
      lastAttemptAt: null,
      lastPlacementError: null,
      mode: String(opened.dcaMode ?? "static"),
      nextRetryAt: null,
      pendingCode: null,
      pendingReason: null,
      plannedCount: lv.length,
      restingCount: 0,
      shortLabel: null,
    },
    dcaSizeUnit: null,
    dealId: String(row.dealId ?? row.symbol),
    enteredOnPct: finite(row.enteredOnPct),
    episodeOpenedAt: finite(row.openedAt),
    exchangeClosed: null,
    exit,
    exitProtection: null,
    filledSos: filled,
    hedgeBadge: null,
    hedgeBotId: null,
    hedgeCarry: null,
    hedgeInfo: null,
    hedgeLadder: null,
    hedgeLive: false,
    hedgeOpen: false,
    hedgeOwnsExit: false,
    hedgePctOfMain: 0,
    hedgeState: null,
    leverage: finite(row.leverage),
    logicalBotId: null,
    mainClosedRecorded: false,
    mainExposureClosed: false,
    // There is no price feed behind this build, so there is no mark and no
    // unrealised figure. Reporting 0 would be a claim about a live position.
    mark: null,
    mkt: market,
    nativeCoreDegraded: null,
    nextLevelPct: filled < lv.length ? lv[filled] : null,
    originalEntry: finite(state.originalEntry) ?? entry,
    priceStale: true,
    resolvedRungs: state.resolvedRungs ?? null,
    resolvedTpPct: finite(state.resolvedTpPct),
    side: sideOf(row),
    sizeUsd: finite(state.quoteSpent) ?? 0,
    slPrice: null,
    stop: {
      code: "stop-off",
      conditionalId: null,
      placedAt: null,
      // `eJe` (`server.deob.js:4399671`) keeps one ladder of stop states. With a
      // live position whose stop trigger is unreadable it answers `stop-off`
      // with this sentence and residency `refused`: the deal deliberately has no
      // stop, which is not the same claim as "no stop was ever asked for". The
      // wording is the product's, so the UI's warning reads as it always has.
      reason: "The stop is off \u2014 nothing closes this position on an adverse move.",
      residency: "refused",
      triggerPrice: null,
    },
    symbol: String(row.symbol),
    timeStop: null,
    timedDca: null,
    totalLevels: lv.length,
    tpFunding: null,
    tpLadder: null,
    tpOff: false,
    tpResting: false,
    tpStatus: {
      configured: false,
      count: 0,
      error: null,
      monitor: null,
      note: null,
      owner: "main",
      phase: "main",
      physical: "absent",
      since: now,
    },
    tpTarget,
    trail: null,
    triggerPrice: null,
    uPnlPct: null,
    uPnlUsd: null,
    unorderable: null,
    venueFacts: {
      absentSince: null,
      hold: null,
      openedAt: finite(row.openedAt),
      readAppliedAt: null,
      restored: true,
      seenAt: null,
      tickLock: null,
    },
    venueSync: {
      // `f6` (`server.deob.js:7715179`), the `restored && readAppliedAt ===
      // null` arm: a row restored from this app's own file has not been checked
      // against the exchange yet, and says so with the product's own chip. The
      // position book behind that arm does not exist in this build, so the
      // elapsed time is measured from this process's boot, which is what the arm
      // uses when it has a book but no applied read.
      bucket: "unverified",
      chip: "Syncing with the exchange",
      note: `Restored from this app's saved state at the restart ${elapsedLabel(now - BOOT_AT)} ago and not yet checked against the exchange's position list.`,
      since: BOOT_AT,
      state: "syncing",
    },
  };
}

/** The five verification keys every closed row carries (spec/state.md). */
function verification(): Row {
  return {
    verified: null,
    verifyStatus: null,
    verifyNote: null,
    verifyComponents: null,
    reconcileDelta: null,
  };
}

/**
 * `closed[]` in the state document: the stored row plus the decorations the
 * route adds (`market`, `quote`, `pnlUsd` from the quote, the verification
 * block, `mkt`) and `replay`, which is `no-record` because this build keeps no
 * episode log to replay against.
 *
 * The owning `botId` is not part of a closed row. The reference decorates open
 * positions with it (`S(...)`, spec/state.md) and never adds it here, so it is
 * dropped from the copy rather than carried through from the book reader.
 */
export function closedStateRow(row: OwnedRow, market: string): Row {
  const rest: Row = { ...row };
  delete rest.botId;
  const ts = finite(row.ts);
  const duration = finite(row.durationMs);
  const openedAt = ts !== null && duration !== null && duration > 0 ? ts - duration : null;
  return {
    ...rest,
    openedAt,
    market: "linear",
    quote: "USDT",
    pnlUsd: finite(row.closedPnl),
    ...verification(),
    mkt: market,
    replay: "no-record",
  };
}

/**
 * A `/api/pnl/trades` row from the context's own closed list. This is the
 * product's third fallback (spec/pnl.md step 3): `openedAt = ts - durationMs`
 * when both are finite and positive, `market` `linear`, `quote` `USDT`, `bot`
 * defaulting to `bot1`, and `pnlUsd` the closed P&L unconverted. `botId` is the
 * reader's label, not a trade field, so it does not reach the answer.
 */
export function tradeRow(row: OwnedRow, nameOf: NameOf): Row {
  const rest: Row = { ...row };
  delete rest.botId;
  const ts = finite(row.ts);
  const duration = finite(row.durationMs);
  const openedAt = ts !== null && duration !== null && duration > 0 ? ts - duration : null;
  const bot = String(row.bot ?? row.botId ?? "bot1");
  return {
    ...rest,
    openedAt,
    bot,
    botName: nameOf(bot),
    dcas: null,
    fills: null,
    closeKind: row.closeKind ?? null,
    market: "linear",
    quote: "USDT",
    pnlUsd: finite(row.closedPnl),
    ...verification(),
    replay: "no-record",
  };
}

export interface Summary {
  readonly netProfit: number;
  readonly closedTrades: number;
  readonly winRate: number;
  readonly profitFactor: number | null;
  readonly unrealized: number | null;
  readonly deployed: number;
  readonly gross: number;
}

/**
 * The `pnl` block of the state document, from the books rather than a venue
 * summary. `netProfit` and `gross` are the book's own running total, which is
 * what the bot has actually booked; `profitFactor` is null until there is a
 * losing trade, because dividing by no losses has no answer.
 */
export function pnlSummary(open: readonly OwnedRow[], closed: readonly OwnedRow[], realizedTotal: number): Summary {
  const wins = closed.filter((row) => (finite(row.closedPnl) ?? 0) > 0);
  const losses = closed.filter((row) => (finite(row.closedPnl) ?? 0) < 0);
  const winSum = wins.reduce((sum, row) => sum + (finite(row.closedPnl) ?? 0), 0);
  const lossSum = losses.reduce((sum, row) => sum + (finite(row.closedPnl) ?? 0), 0);
  const deployed = open.reduce((sum, row) => sum + (finite(row.state?.quoteSpent) ?? 0), 0);
  return {
    netProfit: realizedTotal,
    closedTrades: closed.length,
    winRate: closed.length ? (wins.length / closed.length) * 100 : 0,
    profitFactor: closed.length ? (lossSum < 0 ? winSum / Math.abs(lossSum) : null) : 0,
    unrealized: open.length ? null : 0,
    deployed,
    gross: realizedTotal,
  };
}

/** `daily`: one row per UTC day, ascending, wins strictly positive (spec/pnl.md). */
export function dailyRows(closed: readonly OwnedRow[]): Row[] {
  const days = new Map<string, { day: string; net: number; trades: number; wins: number }>();
  for (const row of closed) {
    const ts = finite(row.ts);
    if (ts === null) continue;
    const day = new Date(ts).toISOString().slice(0, 10);
    const bucket = days.get(day) ?? { day, net: 0, trades: 0, wins: 0 };
    const pnl = finite(row.closedPnl) ?? 0;
    bucket.net += pnl;
    bucket.trades += 1;
    if (pnl > 0) bucket.wins += 1;
    days.set(day, bucket);
  }
  return [...days.values()].sort((left, right) => left.day.localeCompare(right.day));
}

/** `perPair`: net per symbol, largest first. */
export function perPairRows(closed: readonly OwnedRow[]): Row[] {
  const pairs = new Map<string, { symbol: string; net: number }>();
  for (const row of closed) {
    const symbol = String(row.symbol ?? "");
    if (!symbol) continue;
    const bucket = pairs.get(symbol) ?? { symbol, net: 0 };
    bucket.net += finite(row.closedPnl) ?? 0;
    pairs.set(symbol, bucket);
  }
  return [...pairs.values()].sort((left, right) => right.net - left.net);
}

/**
 * `recentOpens`: the three most recently opened deals. An open deal still knows
 * the entry percentage it entered on; a closed row has lost that, so the key is
 * simply absent there rather than filled with a guess.
 */
export function recentOpens(open: readonly OwnedRow[], closed: readonly OwnedRow[]): Row[] {
  const entries: Array<{ at: number; row: Row }> = [];
  for (const row of open) {
    const at = finite(row.openedAt);
    if (at === null) continue;
    entries.push({
      at,
      row: {
        symbol: String(row.symbol),
        side: sideOf(row),
        openedAt: at,
        open: true,
        enteredOnPct: finite(row.enteredOnPct),
      },
    });
  }
  for (const row of closed) {
    const ts = finite(row.ts);
    const duration = finite(row.durationMs);
    if (ts === null || duration === null || duration <= 0) continue;
    entries.push({
      at: ts - duration,
      row: { symbol: String(row.symbol), side: sideOf(row), openedAt: ts - duration, open: false },
    });
  }
  return entries
    .sort((left, right) => right.at - left.at)
    .slice(0, 3)
    .map((entry) => entry.row);
}

/** The local day figure: today's closed P&L, in the server's own day boundary. */
export function dayPnl(closed: readonly OwnedRow[], now = Date.now()): number {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const from = start.getTime();
  return closed.reduce((sum, row) => {
    const ts = finite(row.ts);
    if (ts === null || ts < from) return sum;
    return sum + (finite(row.closedPnl) ?? 0);
  }, 0);
}

/** `best`, `worst` and `avgDurMs` over the closed rows. */
export function bestWorstAverage(closed: readonly OwnedRow[]): { best: number; worst: number; avgDurMs: number } {
  const pnls = closed.map((row) => finite(row.closedPnl)).filter((value): value is number => value !== null);
  const durations = closed
    .map((row) => finite(row.durationMs))
    .filter((value): value is number => value !== null);
  return {
    best: pnls.length ? Math.max(...pnls) : 0,
    worst: pnls.length ? Math.min(...pnls) : 0,
    avgDurMs: durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : 0,
  };
}

/** The bot name behind a deal row, from the registrations this install has. */
export function botNameLookup(bots: readonly Row[], fallback: string): NameOf {
  return (botId: string) => {
    const bot = bots.find((candidate) => String(candidate?.id ?? "") === botId);
    return bot && typeof bot.name === "string" && bot.name ? bot.name : fallback;
  };
}
