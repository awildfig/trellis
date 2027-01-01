/**
 * The desk's book: what every kind of bot holds and has closed on one market,
 * read from the stores the bots themselves write (averaging deals, grids,
 * hedges) and the account as the exchange reports it.
 *
 * The state document is built from the scalper's own books. This module lays
 * the rest over it, so the Dashboard, My bots and Deals show the same trades
 * the exchange holds, whichever bot opened them.
 */

import { CRUISER } from "../domain/cruiser.ts";
import { cruiserDeals } from "../runtime/cruiser-preset.ts";
import { dealIsOpen, dealStoreFor } from "../runtime/deal-manager.ts";
import { gridStoreFor, heldBySide, type GridRecord } from "../runtime/grid-runner.ts";
import { hedgeStoreFor } from "../runtime/hedge-runner.ts";
import { liveLegs, type HedgeRecord } from "../domain/hedge-engine.ts";
import { DEAL, botStateOf, BOT } from "../domain/lifecycle.ts";
import { MANUAL_TRADE } from "../domain/manual-bot.ts";
import { isManaged, manualBotOf, manualHolds, manualRunning, manualStoreFor } from "../runtime/manual-runner.ts";

type Row = Record<string, any>;

/** The live account, as much of it as the book needs. */
export interface BookAccount {
  readonly label: string;
  readonly exchange: string;
  readonly kind: string;
  readonly equity: number | null;
  readonly usdtEquity: number | null;
  readonly walletBalance: number | null;
  readonly marginMode: string | null;
  readonly readAt: number;
  readonly positions: readonly {
    symbol: string; side: "long" | "short"; size: number; avgPrice: number; markPrice: number | null;
    unrealisedPnl: number | null; stopLoss: number | null; takeProfit: number | null;
  }[];
}

export interface DeskBook {
  readonly bots: Row[];
  readonly open: Row[];
  readonly waiting: Row[];
  readonly hedges: Row[];
  readonly closed: Row[];
}

const gridActive = (state: string) => state !== "stopped" && state !== "deleted";

/** Who on the desk owns a position, in words, or null when no bot does. */
export function ownerOf(dataFile: string, settings: Row | null | undefined, ctx: string, symbol: string, side: "long" | "short"): string | null {
  try {
    for (const deal of dealStoreFor(dataFile).all()) {
      if ((deal.account ?? "") === ctx && deal.symbol === symbol && deal.side === side && dealIsOpen(deal)) {
        const bots = settings?.contexts?.[ctx]?.averagingBots;
        return bots?.[deal.botId]?.name || (deal.cruiserEntry ? bots?.[deal.botId.split(":", 1)[0]]?.name || CRUISER.name : "Averaging bot");
      }
    }
    for (const grid of gridStoreFor(dataFile).all()) {
      if (grid.ctx === ctx && grid.symbol === symbol && gridActive(grid.state)) return grid.name || `${symbol} grid`;
    }
    for (const hedge of hedgeStoreFor(dataFile).all()) {
      if (hedge.ctx !== ctx || hedge.symbol !== symbol || hedge.state === "off" || !hedge.mainSide) continue;
      const hedgeSide = hedge.mainSide === "long" ? "short" : "long";
      if (side === hedgeSide && liveLegs(hedge).length) return "Hedge bot";
    }
    if (settings && manualHolds(dataFile, settings, ctx, symbol, side)) return `You, with ${manualBotOf(settings, ctx)?.name || "Manual bot"}`;
  } catch {
    // An unreadable store names no owner.
  }
  return null;
}

function averagingRows(dataFile: string, settings: Row, ctx: string, account: BookAccount | null, book: { bots: Row[]; open: Row[]; waiting: Row[]; closed: Row[] }): void {
  const bots = (settings.contexts?.[ctx]?.averagingBots ?? {}) as Record<string, Row>;
  const deals = dealStoreFor(dataFile);
  for (const [id, bot] of Object.entries(bots)) {
    const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
    const name = String(bot.name || "Averaging bot");
    const side = ["short", "both"].includes(bot.settings?.side) ? bot.settings.side : "long";
    book.bots.push({
      id, ctx, name, type: "averaging", created: true, enabled: state === "running", running: state === "running",
      state, stateWords: BOT.words[state], side: { label: side }, symbol: bot.settings?.symbol ?? null, href: `#/bots/${id}`,
    });
    const cruiser = bot.starter === CRUISER.id;
    const records = cruiser ? cruiserDeals(deals, id, ctx) : [deals.get(id)];
    for (const record of records) {
      if (!record || (record.account && record.account !== ctx)) continue;
      if (dealIsOpen(record)) {
        const live = account?.positions.find((p) => p.symbol === record.symbol && p.side === record.side && p.size > 0) ?? null;
        const row: Row = {
          dealId: `${record.botId}:${record.seq}`, botId: id, botName: name, kind: "averaging", ctx,
          pair: record.symbol, symbol: record.symbol, side: record.side,
          size: live?.size ?? null, entry: live?.avgPrice ?? (record.firstPrice || null), avgEntry: live?.avgPrice ?? (record.firstPrice || null),
          mark: live?.markPrice ?? null, pnl: live?.unrealisedPnl ?? null,
          stop: live?.stopLoss ?? null, target: live?.takeProfit ?? null,
          ordersFilled: record.filled, ordersTotal: Number(bot.settings?.orders) || null,
          state: record.state, stateWords: DEAL.words[record.state], note: record.note,
          openedAt: record.openedAt ?? record.startedAt, href: `#/bots/${id}`,
        };
        // Until the entry has filled there is no position, only an order on its way.
        if (record.state === "entering" || (!live && record.filled === 0)) book.waiting.push(row);
        else book.open.push(row);
      }
      for (const trade of record.trades ?? []) {
        book.closed.push({
          botId: id, botName: name, kind: "averaging", ctx, pair: trade.symbol, symbol: trade.symbol, side: trade.side,
          closedPnl: trade.pnl, pnl: trade.pnl, closedAt: trade.closedAt, ts: trade.closedAt, openedAt: trade.openedAt,
          durationMs: trade.closedAt - trade.openedAt, orders: trade.orders, entry: trade.entry, seq: trade.seq,
        });
      }
    }
  }
}

/** The Manual bot's row, the trades it looks after and the ones that closed. */
function manualRows(dataFile: string, settings: Row, ctx: string, account: BookAccount | null, book: { bots: Row[]; open: Row[]; closed: Row[] }): void {
  const bot = manualBotOf(settings, ctx);
  if (!bot) return;
  const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
  const running = manualRunning(bot);
  const name = String(bot.name || "Manual bot");
  const base = { botId: "manual", botName: name, kind: "manual", ctx };
  book.bots.push({
    id: "manual", ctx, name, type: "manual", created: true, enabled: running, running,
    state, stateWords: BOT.words[state], side: { label: bot.settings?.side ?? "both" }, symbol: null, href: "#/bots/manual",
  });
  const saved = manualStoreFor(dataFile).get(ctx);
  if (!saved) return;
  // Switched off, it looks after nothing: the trades are simply yours.
  for (const trade of running ? Object.values(saved.trades).filter(isManaged) : []) {
    const live = account?.positions.find((p) => p.symbol === trade.symbol && p.side === trade.side && p.size > 0) ?? null;
    book.open.push({
      ...base, dealId: `manual:${trade.seq}`, pair: trade.symbol, symbol: trade.symbol, side: trade.side,
      size: live?.size ?? trade.size, entry: live?.avgPrice ?? trade.entry, avgEntry: live?.avgPrice ?? trade.entry,
      mark: live?.markPrice ?? trade.mark, pnl: live?.unrealisedPnl ?? trade.pnl, stop: live?.stopLoss ?? trade.stopNow, target: live?.takeProfit ?? trade.targetNow,
      state: trade.state, stateWords: MANUAL_TRADE.words[trade.state], note: trade.note, openedAt: trade.openedAt ?? trade.foundAt, href: "#/bots/manual",
    });
  }
  for (const trade of saved.closed) {
    book.closed.push({
      ...base, pair: trade.symbol, symbol: trade.symbol, side: trade.side, closedPnl: trade.pnl, pnl: trade.pnl, closedAt: trade.closedAt, ts: trade.closedAt,
      openedAt: trade.openedAt, durationMs: trade.closedAt - trade.openedAt, orders: null, entry: trade.entry, seq: trade.seq,
    });
  }
}

function gridRows(dataFile: string, ctx: string, account: BookAccount | null, book: { bots: Row[]; open: Row[] }): void {
  for (const grid of gridStoreFor(dataFile).all() as GridRecord[]) {
    if (grid.ctx !== ctx || grid.state === "deleted") continue;
    const name = grid.name || `${grid.symbol} grid`;
    const running = grid.state === "running" || grid.state === "starting";
    book.bots.push({
      id: `grid-${grid.id}`, ctx, name, type: "grid", created: true, enabled: gridActive(grid.state), running,
      state: grid.state, side: { label: grid.spec.direction === "neutral" ? "both" : grid.spec.direction }, symbol: grid.symbol,
      href: "#/grids", profit: grid.profit, trips: grid.trips,
    });
    if (!gridActive(grid.state)) continue;
    const held = heldBySide(grid);
    for (const side of ["long", "short"] as const) {
      if (!(held[side] > 0)) continue;
      const live = account?.positions.find((p) => p.symbol === grid.symbol && p.side === side && p.size > 0) ?? null;
      book.open.push({
        dealId: `grid-${grid.id}:${side}`, botId: `grid-${grid.id}`, botName: name, kind: "grid", ctx,
        pair: grid.symbol, symbol: grid.symbol, side, size: live?.size ?? held[side],
        entry: live?.avgPrice ?? null, avgEntry: live?.avgPrice ?? null, mark: live?.markPrice ?? null, pnl: live?.unrealisedPnl ?? null,
        stop: live?.stopLoss ?? null, target: live?.takeProfit ?? null, state: grid.state, note: grid.note, href: "#/grids",
      });
    }
  }
}

function hedgeRows(dataFile: string, ctx: string, account: BookAccount | null, book: { bots: Row[]; hedges: Row[] }): void {
  for (const hedge of hedgeStoreFor(dataFile).all() as HedgeRecord[]) {
    if (hedge.ctx !== ctx || hedge.state === "off") continue;
    const id = `hedge-${hedge.hid}`;
    book.bots.push({
      id, ctx, name: `Hedge on ${hedge.symbol}`, type: "hedge", created: true, enabled: true, running: true,
      state: hedge.state, side: { label: hedge.mainSide ? (hedge.mainSide === "long" ? "short" : "long") : "both" }, symbol: hedge.symbol,
      href: "#/hedge", profit: hedge.realized,
    });
    const legs = liveLegs(hedge);
    if (!hedge.mainSide || !legs.length) continue;
    const side = hedge.mainSide === "long" ? "short" : "long";
    const live = account?.positions.find((p) => p.symbol === hedge.symbol && p.side === side && p.size > 0) ?? null;
    const qty = legs.reduce((sum, leg) => sum + leg.qty, 0);
    book.hedges.push({
      dealId: `${id}:${side}`, botId: id, botName: "Hedge bot", kind: "hedge", ctx,
      pair: hedge.symbol, symbol: hedge.symbol, side, size: live?.size ?? qty,
      entry: live?.avgPrice ?? null, avgEntry: live?.avgPrice ?? null, mark: live?.markPrice ?? null, pnl: live?.unrealisedPnl ?? null,
      state: hedge.state, note: hedge.note, steps: legs.length, href: "#/hedge",
    });
  }
}

/** Everything the new bots hold and have closed on one market. Never throws. */
export function deskBook(dataFile: string, settings: Row, ctx: string, account: BookAccount | null): DeskBook {
  const book = { bots: [] as Row[], open: [] as Row[], waiting: [] as Row[], hedges: [] as Row[], closed: [] as Row[] };
  for (const fill of [
    () => averagingRows(dataFile, settings, ctx, account, book),
    () => manualRows(dataFile, settings, ctx, account, book),
    () => gridRows(dataFile, ctx, account, book),
    () => hedgeRows(dataFile, ctx, account, book),
  ]) {
    try { fill(); } catch { /* one unreadable store does not hide the others */ }
  }
  book.closed.sort((a, b) => Number(b.closedAt) - Number(a.closedAt));
  return book;
}

export interface BookFacts {
  /** The market has a stored key the desk can trade with. */
  readonly keyStored: boolean;
  readonly hedgeRunning: boolean;
  /** Why the live account could not be read, when it could not. */
  readonly accountError?: string | null;
}

const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * Lay the book over a state document, in place. The scalper's rows stay; the
 * slots nobody set up go, and every other bot's rows join them.
 */
export function overlayBook(document: Row, book: DeskBook, account: BookAccount | null, facts: BookFacts, now = Date.now()): void {
  const scalperCards = (Array.isArray(document.bots) ? document.bots as Row[] : []).filter((card) => card && card.created);
  document.bots = [...scalperCards, ...book.bots];
  document.positions = [...(Array.isArray(document.positions) ? document.positions : []), ...book.open];
  document.pendingEntries = [...(Array.isArray(document.pendingEntries) ? document.pendingEntries : []), ...book.waiting];
  document.hedgeOnlyPositions = [...(Array.isArray(document.hedgeOnlyPositions) ? document.hedgeOnlyPositions : []), ...book.hedges];
  const closed = [...(Array.isArray(document.closed) ? document.closed as Row[] : []).map((row) => ({ ...row, closedAt: row.closedAt ?? row.ts })), ...book.closed]
    .sort((a, b) => Number(b.closedAt ?? 0) - Number(a.closedAt ?? 0));
  document.closed = closed.slice(0, 200);

  const openCount = Number(document.openCount ?? 0) + book.open.length;
  document.openCount = openCount;
  // Averaging bots, grids and hedges are not bound by the scalper's limit on open pairs.
  document.maxOpen = Math.max(Number(document.maxOpen ?? 0), openCount);

  // Results, with the new bots' closed trades counted in.
  const results = book.closed.map((row) => finite(row.closedPnl)).filter((value): value is number => value !== null);
  if (results.length) {
    const startOfDay = new Date(now); startOfDay.setUTCHours(0, 0, 0, 0);
    const today = book.closed.filter((row) => Number(row.closedAt) >= startOfDay.getTime()).map((row) => finite(row.closedPnl) ?? 0);
    document.dayPnl = (finite(document.dayPnl) ?? 0) + today.reduce((a, b) => a + b, 0);
    const pnl = (document.pnl && typeof document.pnl === "object" ? document.pnl : {}) as Row;
    const before = Number(pnl.closedTrades ?? 0);
    const winsBefore = Math.round((Number(pnl.winRate ?? 0) / 100) * before);
    const wins = winsBefore + results.filter((value) => value > 0).length;
    const count = before + results.length;
    document.pnl = { ...pnl, netProfit: (finite(pnl.netProfit) ?? 0) + results.reduce((a, b) => a + b, 0), closedTrades: count, winRate: count ? (wins / count) * 100 : 0 };
    document.best = Math.max(finite(document.best) ?? -Infinity, ...results);
    document.worst = Math.min(finite(document.worst) ?? Infinity, ...results);
    const holds = book.closed.map((row) => finite(row.durationMs)).filter((value): value is number => value !== null && value > 0);
    if (holds.length && !(Number(document.avgDurMs) > 0)) document.avgDurMs = holds.reduce((a, b) => a + b, 0) / holds.length;
  }

  // The account: a stored key means the market can trade, whatever the seed said.
  if (facts.keyStored) delete document.tradingBlocked;
  document.hedgeStubbed = !(facts.keyStored && facts.hedgeRunning);
  document.accountReadError = facts.accountError ?? null;
  if (account) {
    document.equity = account.equity;
    document.usdtEquity = account.usdtEquity;
    document.walletBalance = account.walletBalance;
    document.usdtWalletBalance = account.walletBalance;
    document.accountReadAt = account.readAt;
  }
  const contexts = Array.isArray(document.contexts) ? document.contexts as Row[] : [];
  if (contexts[0]) {
    contexts[0] = {
      ...contexts[0],
      bots: (document.bots as Row[]).length,
      botsRunning: (document.bots as Row[]).filter((card) => card.running).length,
      deals: openCount,
      noTrade: !facts.keyStored,
      ...(account ? { venue: account.exchange === "bybit" ? (account.kind === "demo" ? "Bybit Demo" : "Bybit") : account.exchange, equity: account.equity, marginMode: account.marginMode } : {}),
    };
    document.contexts = contexts;
  }
  // Positions are read from the exchange on every round; there is no separate stream to be "off".
  if (facts.keyStored) document.posStream = { ...(document.posStream ?? {}), health: "polling", why: "read from the exchange every few seconds" };
}
