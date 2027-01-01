import { CRUISER } from "../domain/cruiser.ts";
import { AVERAGING_DEFAULT, type AveragingSettings } from "../domain/averaging-bot.ts";
import { accounts, type Settings } from "../state/store.ts";
import type { DealRecord, DealStore } from "./deal-manager.ts";

export function cruiserContext(settings: Settings, ctx: string): boolean {
  return ctx.toLowerCase().endsWith(":futures") && accounts(settings).some((account) => account.contextId === ctx && account.venue.toLowerCase() === "bybit");
}

export function cruiserSettings(symbol = ""): AveragingSettings {
  const [tp1Pct, tp2Pct, tp3Pct, tpPct] = CRUISER.targets;
  return {
    ...AVERAGING_DEFAULT,
    symbol, side: "short", category: "linear", marginMode: "cross",
    leverage: CRUISER.leverage, firstOrderPct: CRUISER.marginPct,
    orders: 1, activeOrders: 1,
    trailingEntryPct: 0, trailingTpPct: 0, stopPct: 0, stopType: "market",
    tpPct, tp1Pct, tp2Pct, tp3Pct, targets: "4", tp1Share: 25, tp2Share: 25, tp3Share: 25,
    splitBreakEven: "first", splitBreakEvenOffsetPct: 0,
  };
}

/** Stable across restarts. Order ids hash this key; the parent stays local. */
export const cruiserDealId = (parent: string, symbol: string): string => `${parent}:${symbol}`;

export function cruiserOwnsDeal(parent: string, ctx: string, record: DealRecord): boolean {
  return record.account === ctx && record.botId === cruiserDealId(parent, record.symbol);
}

export function cruiserDeals(store: DealStore, parent: string, ctx: string): DealRecord[] {
  return store.all().filter((record) => cruiserOwnsDeal(parent, ctx, record));
}
