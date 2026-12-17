/**
 * TradingView alerts, as a state machine.
 *
 * An alert that reaches the desk is checked first (right secret, a bot that
 * can act on it, the right pair). One that passes waits for the bot's next
 * round; the bot then takes it (opens or closes a trade). An open alert that
 * the bot could not use within `ALERT_FRESH_MS` expires, so an old alert can
 * never open a trade long after the moment it described.
 *
 *   received --take----> taken
 *   received --ignore--> ignored   (bot busy, switched off, wrong pair)
 *   received --expire--> expired
 *   (an alert refused at the door is stored as ignored straight away)
 */

import { step, type Machine } from "./lifecycle.ts";

export type AlertState = "received" | "taken" | "ignored" | "expired";
export type AlertEvent = "take" | "ignore" | "expire";

export const ALERT: Machine<AlertState, AlertEvent> = {
  name: "Alert",
  initial: "received",
  moves: {
    received: { take: "taken", ignore: "ignored", expire: "expired" },
    taken: {},
    ignored: {},
    expired: {},
  },
  words: {
    received: "waiting for the bot",
    taken: "acted on",
    ignored: "not used",
    expired: "too old to use",
  },
};

/** An open alert older than this is not used. */
export const ALERT_FRESH_MS = 120_000;

export type AlertAction = "open" | "close";

export interface AlertRecord {
  id: string;
  at: number;
  action: AlertAction | null;
  state: AlertState;
  note: string;
  history: { state: AlertState; at: number }[];
}

export function moveAlert(alert: AlertRecord, event: AlertEvent, now: number, note?: string): AlertRecord {
  alert.state = step(ALERT, alert.state, event);
  alert.history.push({ state: alert.state, at: now });
  if (note) alert.note = note;
  return alert;
}

export type ParsedAlert =
  | { ok: true; action: AlertAction; symbol: string | null }
  | { ok: false; reason: string };

/**
 * Reads what an alert asks for. The message is the JSON the bot's page gives
 * the person to paste into TradingView:
 *
 *   {"secret": "...", "action": "open"}
 *
 * `action` may also be TradingView's own `{{strategy.order.action}}`: "buy"
 * opens a long bot's trade and closes a short bot's; "sell" the reverse. So a
 * TradingView strategy's alerts work as they are. `symbol` is optional; when
 * given (for example `{{ticker}}`) it must be the bot's pair.
 */
export function parseAlert(body: Record<string, unknown>, side: "long" | "short", pair: string): ParsedAlert {
  const raw = String(body.action ?? body.side ?? "").trim().toLowerCase();
  let action: AlertAction | null = null;
  if (raw === "open" || raw === "enter" || raw === "start") action = "open";
  else if (raw === "close" || raw === "exit" || raw === "flat") action = "close";
  else if (raw === "buy" || raw === "long") action = side === "long" ? "open" : "close";
  else if (raw === "sell" || raw === "short") action = side === "short" ? "open" : "close";
  if (!action) return { ok: false, reason: raw ? `The alert asked for "${raw}". Use open or close (or buy and sell).` : "The alert did not say open or close." };
  const given = body.symbol ?? body.ticker;
  let symbol: string | null = null;
  if (typeof given === "string" && given.trim()) {
    // TradingView tickers can carry an exchange prefix and a .P suffix: BYBIT:SOLUSDT.P
    symbol = given.trim().toUpperCase().replace(/^[A-Z0-9_]+:/, "").replace(/\.P$/, "");
    if (symbol !== pair.toUpperCase()) return { ok: false, reason: `The alert was for ${symbol}; this bot trades ${pair}.` };
  }
  return { ok: true, action, symbol };
}
