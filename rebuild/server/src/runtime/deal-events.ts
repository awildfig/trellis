/**
 * What happened to a bot's trade, worked out from its deal record each time
 * the record is saved: opened, closed, result booked, needs attention. The
 * activity log and Discord alerts are both fed from here, so they always agree.
 */

import type { DealRecord, DealStore } from "./deal-manager.ts";

export interface DealEvent {
  readonly kind: "opened" | "closed" | "result" | "unprotected";
  readonly botId: string;
  readonly symbol: string;
  readonly side: "long" | "short";
  readonly price?: number;
  readonly pnl?: number | null;
  readonly orders?: number;
}

const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "\u2212" : ""}${Math.abs(value).toFixed(2)} USDT`;

/** One sentence a person can read in a Discord channel or the activity list. */
export function sentenceFor(event: DealEvent, botName: string): string {
  const trade = `${event.symbol} ${event.side}`;
  switch (event.kind) {
    case "opened": return `${botName} opened a ${trade}${event.price ? ` at ${event.price}` : ""}.`;
    case "closed": return event.pnl == null
      ? `${botName} closed its ${trade}. The result follows once the exchange has booked it.`
      : `${botName} closed its ${trade}: ${signed(event.pnl)}.`;
    case "result": return `${botName}'s ${trade} was booked at ${signed(event.pnl ?? 0)}.`;
    case "unprotected": return `${botName}'s ${trade} could not get its stop placed on the exchange after three tries, so Trellis is closing the trade. Check it on Positions.`;
  }
}

/** The events between two saves of one bot's record. */
export function dealEvents(before: DealRecord | null, after: DealRecord): DealEvent[] {
  const events: DealEvent[] = [];
  const base = { botId: after.botId, symbol: after.symbol, side: after.side } as const;
  const wasOpen = !!before && before.seq === after.seq && ["open", "trailing", "unprotected", "closing"].includes(before.state);
  const isOpen = ["open", "trailing", "unprotected"].includes(after.state);
  if (isOpen && !wasOpen && after.filled > 0) events.push({ ...base, kind: "opened", price: after.firstPrice || undefined });
  // The third failed try moves the trade from unprotected to closing in the same save.
  const sameTrade = !!before && before.seq === after.seq;
  if (sameTrade && before!.state === "unprotected" && after.state === "closing"
    && (after.protectFailures ?? 0) >= 3 && (before!.protectFailures ?? 0) < 3) {
    events.push({ ...base, kind: "unprotected" });
  }
  const known = new Map((before?.trades ?? []).map((trade) => [trade.seq, trade]));
  for (const trade of after.trades ?? []) {
    const earlier = known.get(trade.seq);
    const at = { botId: after.botId, symbol: trade.symbol, side: trade.side } as const;
    if (!earlier) events.push({ ...at, kind: "closed", pnl: trade.pnl, orders: trade.orders });
    else if (earlier.pnl === null && trade.pnl !== null) events.push({ ...at, kind: "result", pnl: trade.pnl });
  }
  return events;
}

/**
 * A deal store that reports what each save changed. The listener must not throw.
 *
 * The file store hands back the live record, which a tick then changes in
 * place, so the watcher keeps its own copy of each record as it was last read
 * or saved and compares against that.
 */
export function watchedDealStore(store: DealStore, onEvent: (event: DealEvent) => void): DealStore {
  const seen = new Map<string, DealRecord | null>();
  const remember = (botId: string, record: DealRecord | null) => { seen.set(botId, record ? structuredClone(record) : null); };
  return {
    get(botId) {
      const record = store.get(botId);
      if (!seen.has(botId)) remember(botId, record);
      return record;
    },
    all: () => store.all(),
    put(record) {
      let events: DealEvent[] = [];
      try { events = dealEvents(seen.has(record.botId) ? seen.get(record.botId)! : store.get(record.botId), record); } catch { events = []; }
      store.put(record);
      remember(record.botId, record);
      for (const event of events) { try { onEvent(event); } catch { /* an alert never stops a bot */ } }
    },
  };
}
