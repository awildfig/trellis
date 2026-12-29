/**
 * The emergency stop for every bot, and the check of each exchange account
 * against the deal book.
 *
 * Stopping all bots is one flag in the settings, `botsHalted`. While it is set
 * no bot of any kind opens a new trade; trades already open are still looked
 * after (their stop and target stay on the exchange) unless the person also
 * asked to close everything, which moves every open deal to closing.
 *
 * The check runs at start and then every half minute while Trellis runs: it
 * reads each connected account's open positions and lists the ones no bot's
 * deal accounts for. Trellis never touches those; it shows them so the person
 * can decide.
 */

import type { DealStore } from "./deal-manager.ts";
import { openDeals } from "../state/deals.ts";
import { dealIsOpen, dealStoreFor } from "./deal-manager.ts";
import { gridStoreFor, heldBySide } from "./grid-runner.ts";
import { hedgeStoreFor } from "./hedge-runner.ts";
import { liveLegs } from "../domain/hedge-engine.ts";

export function botsHalted(settings: Record<string, any> | null | undefined): boolean {
  return settings?.botsHalted === true;
}

export interface Unmanaged {
  readonly ctx: string;
  readonly symbol: string;
  readonly side: "long" | "short";
  readonly size: number;
}

export interface Reconciliation {
  /** When each account was last read, by settings context. */
  readonly checkedAt: Record<string, number>;
  /** Positions on the exchange that no open deal accounts for. */
  readonly unmanaged: Unmanaged[];
  /** Accounts that could not be read on the last check, with the reason. */
  readonly failed: Record<string, string>;
}

let latest: Reconciliation = { checkedAt: {}, unmanaged: [], failed: {} };

export function lastReconciliation(): Reconciliation {
  return latest;
}

export interface PositionReader {
  positions(): Promise<{ symbol: string; side: "long" | "short"; size: number }[]>;
}

/** Compare each account's open positions with the open deals recorded for it. */
export async function reconcile(
  contexts: string[],
  readerFor: (ctx: string) => PositionReader | null,
  store: DealStore,
  now: number,
  /** Pairs another kind of bot (a grid, a hedge bot) owns count as managed. */
  pairTaken?: (ctx: string, symbol: string, side?: "long" | "short") => boolean,
): Promise<Reconciliation> {
  // Only the accounts asked about are reported; one that was removed drops out.
  const checkedAt: Record<string, number> = Object.fromEntries(Object.entries(latest.checkedAt).filter(([ctx]) => contexts.includes(ctx)));
  const failed: Record<string, string> = {};
  const unmanaged: Unmanaged[] = [];
  for (const ctx of contexts) {
    let reader: PositionReader | null = null;
    try { reader = readerFor(ctx); } catch { /* reported below, and never stops the other accounts' check */ }
    if (!reader) {
      // Never read: no account here. Read before: the account could not be
      // opened this time, so keep what it showed and say it was not checked.
      if (latest.checkedAt[ctx] !== undefined) {
        failed[ctx] = "The account could not be opened.";
        unmanaged.push(...latest.unmanaged.filter((row) => row.ctx === ctx));
      }
      continue;
    }
    try {
      const positions = await reader.positions();
      checkedAt[ctx] = now;
      // Read the deal book after the exchange answered: a deal that opened while
      // the read was in flight is already in it.
      const deals = store.all().filter(dealIsOpen);
      for (const pos of positions) {
        if (!(pos.size > 0)) continue;
        const owned = deals.some((deal) => (deal.account ?? ctx) === ctx && deal.symbol === pos.symbol && deal.side === pos.side);
        if (!owned && !pairTaken?.(ctx, pos.symbol, pos.side)) unmanaged.push({ ctx, symbol: pos.symbol, side: pos.side, size: pos.size });
      }
    } catch (error) {
      failed[ctx] = (error as Error).message;
      // Keep what the last good read showed for this account.
      unmanaged.push(...latest.unmanaged.filter((row) => row.ctx === ctx));
    }
  }
  latest = { checkedAt, unmanaged, failed };
  return latest;
}

/**
 * Trades the liquidation scalper keeps in its own deal books (positions-*.json),
 * by account: the account check counts their pairs as a bot's, and Stop all
 * bots reports them.
 */
export function scalperTrades(dataFile: string, ctx: string): { botId: string; symbol: string; side: "long" | "short" }[] {
  try {
    return openDeals(dataFile, ctx).map((row) => ({
      botId: row.botId, symbol: String(row.symbol ?? row.pair ?? ""), side: (row.state?.side ?? row.side) === "short" ? "short" as const : "long" as const,
    })).filter((row) => row.symbol);
  } catch {
    return [];
  }
}

/**
 * A pair the scalper's books hold on that account. With a side, only that leg
 * (the account check); without, either leg (an averaging bot keeps off the pair).
 */
export function scalperPairTaken(dataFile: string): (ctx: string, symbol: string, side?: "long" | "short") => boolean {
  return (ctx, symbol, side) => scalperTrades(dataFile, ctx).some((row) => row.symbol === symbol && (!side || row.side === side));
}

export interface LegBotTrade {
  botId: string;
  ctx: string;
  symbol: string;
  side: "long" | "short";
  kind: "grid" | "hedge-attach";
  state: string;
}

/** A grid that has not stopped owns its pair, on both sides. */
const gridActive = (state: string) => state !== "stopped" && state !== "deleted";

/**
 * What grids and the Hedge bot hold right now: a grid's filled steps on each
 * side, and a hedge's open steps on the side opposite the trade it protects.
 */
export function legBotTrades(dataFile: string): LegBotTrade[] {
  const rows: LegBotTrade[] = [];
  try {
    for (const grid of gridStoreFor(dataFile).all()) {
      if (!gridActive(grid.state)) continue;
      const held = heldBySide(grid);
      for (const side of ["long", "short"] as const) {
        if (held[side] > 0) rows.push({ botId: grid.id, ctx: grid.ctx, symbol: grid.symbol, side, kind: "grid", state: grid.state });
      }
    }
    for (const hedge of hedgeStoreFor(dataFile).all()) {
      if (hedge.state === "off" || !hedge.mainSide || !liveLegs(hedge).length) continue;
      const side = hedge.mainSide === "long" ? "short" as const : "long" as const;
      rows.push({ botId: hedge.key, ctx: hedge.ctx, symbol: hedge.symbol, side, kind: "hedge-attach", state: hedge.state });
    }
  } catch {
    // An unreadable store shows nothing rather than stopping the safety view.
  }
  return rows;
}

/**
 * Who owns a position, for the account check: the scalper's books, any grid
 * still running on the pair (either side, since its orders can fill at any
 * moment), and the side a Hedge bot's steps are on.
 */
/**
 * Where an averaging bot may not open a deal: a pair a scalper trades, or a
 * pair an active grid owns (a grid needs its pair to itself, both sides). A
 * hedge does not block it: the Hedge bot is meant to hedge bot trades.
 */
export function averagingPairTaken(dataFile: string): (ctx: string, symbol: string, side?: "long" | "short") => boolean {
  const scalper = scalperPairTaken(dataFile);
  return (ctx, symbol, side) => {
    if (scalper(ctx, symbol, side)) return true;
    try {
      return gridStoreFor(dataFile).all().some((g) => g.ctx === ctx && g.symbol === symbol && gridActive(g.state));
    } catch {
      return true; // an unreadable grid book: wait rather than risk sharing a pair
    }
  };
}

export function otherBotsOwn(dataFile: string): (ctx: string, symbol: string, side?: "long" | "short") => boolean {
  const scalper = scalperPairTaken(dataFile);
  return (ctx, symbol, side) => {
    if (scalper(ctx, symbol, side)) return true;
    try {
      if (gridStoreFor(dataFile).all().some((g) => g.ctx === ctx && g.symbol === symbol && gridActive(g.state))) return true;
      return hedgeStoreFor(dataFile).all().some((h) => h.ctx === ctx && h.symbol === symbol && h.state !== "off" && !!h.mainSide
        && liveLegs(h).length > 0 && (!side || side !== h.mainSide));
    } catch {
      return false;
    }
  };
}

/** Tests only. */
export function resetReconciliation(): void {
  latest = { checkedAt: {}, unmanaged: [], failed: {} };
}

/**
 * What the desk is running on one account, in words, so an account is not
 * disconnected from under a bot: averaging bots that are switched on or still
 * hold a trade, grids that have not stopped, and pairs the Hedge bot watches.
 */
export function runningOnAccount(dataFile: string, settings: Record<string, any> | null | undefined, accountId: string): string[] {
  const mine = (ctx: string | undefined) => String(ctx ?? "").startsWith(`${accountId}:`);
  const out: string[] = [];
  try {
    const deals = dealStoreFor(dataFile);
    for (const [ctx, context] of Object.entries((settings?.contexts ?? {}) as Record<string, any>)) {
      if (!mine(ctx)) continue;
      for (const [id, bot] of Object.entries((context?.averagingBots ?? {}) as Record<string, any>)) {
        const open = dealIsOpen(deals.get(id));
        if (bot?.enabled || open) out.push(`${bot?.name || "a bot"}${open ? " (trade open)" : ""}`);
      }
    }
    for (const [ctx, context] of Object.entries((settings?.contexts ?? {}) as Record<string, any>)) {
      if (mine(ctx) && context?.manualBot?.enabled) out.push(context.manualBot.name || "the Manual bot");
    }
    for (const grid of gridStoreFor(dataFile).all()) {
      if (mine(grid.ctx) && gridActive(grid.state)) out.push(grid.name || `${grid.symbol} grid`);
    }
    for (const hedge of hedgeStoreFor(dataFile).all()) {
      if (mine(hedge.ctx) && hedge.state !== "off") out.push(`the hedge on ${hedge.symbol}`);
    }
  } catch {
    // An unreadable store cannot prove the account is free; say nothing extra.
  }
  return out;
}
