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

export type AlertAction = "open" | "close" | "reverse" | "close-all" | "pause" | "resume" | "set-exits" | "add";
export type SignalSide = "long" | "short";

export interface AlertCommand {
  readonly alertId: string;
  readonly direction?: SignalSide;
  readonly firstOrderPct?: number;
  readonly stopPct?: number;
  readonly tpPct?: number;
}

export interface AlertRecord {
  id: string;
  at: number;
  action: AlertAction | null;
  state: AlertState;
  note: string;
  history: { state: AlertState; at: number }[];
  command?: AlertCommand & { symbol: string; account: string; seq?: number; side?: SignalSide; closing?: boolean };
}

export function moveAlert(alert: AlertRecord, event: AlertEvent, now: number, note?: string): AlertRecord {
  alert.state = step(ALERT, alert.state, event);
  alert.history.push({ state: alert.state, at: now });
  if (note) alert.note = note;
  return alert;
}

export type ParsedAlert =
  | { ok: true; action: AlertAction; symbol: string | null; command?: AlertCommand }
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
export function parseAlert(body: Record<string, unknown>, side: SignalSide | "both", pair: string): ParsedAlert {
  const requested = body.action ?? body.side;
  const raw = typeof requested === "string" ? requested.trim().toLowerCase() : "";
  let action: AlertAction | null = null;
  if (raw === "open" || raw === "enter" || raw === "start") action = "open";
  else if (raw === "close" || raw === "exit" || raw === "flat") action = "close";
  else if (raw === "buy" || raw === "long") action = side === "short" ? "close" : "open";
  else if (raw === "sell" || raw === "short") action = side === "long" ? "close" : "open";
  else if (raw === "reverse" || raw === "close-all" || raw === "pause" || raw === "resume" || raw === "set-exits" || raw === "add") action = raw;
  if (!action) return { ok: false, reason: raw ? "Use open, close, reverse, close-all, pause, resume or set-exits." : "The alert did not say open or close." };
  const given = body.symbol ?? body.ticker;
  let symbol: string | null = null;
  if (typeof given === "string" && given.trim()) {
    // TradingView tickers can carry an exchange prefix and a .P suffix: BYBIT:SOLUSDT.P
    symbol = given.trim().toUpperCase().replace(/^[A-Z0-9_]+:/, "").replace(/\.P$/, "");
    if (symbol !== pair.toUpperCase()) return { ok: false, reason: `The alert was for ${symbol}; this bot trades ${pair}.` };
  }
  const commands = ["alertId", "direction", "firstOrderPct", "stopPct", "tpPct"];
  const extended = (action !== "open" && action !== "close") || side === "both" || commands.some((key) => Object.hasOwn(body, key));
  if (!extended) return { ok: true, action, symbol };
  if (!symbol || typeof body.alertId !== "string" || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(body.alertId)) {
    return { ok: false, reason: "This command needs the bot's symbol and a unique alertId of up to 100 letters, digits, dots, colons, underscores or hyphens." };
  }
  const direction = body.direction ?? (side === "both" && ["buy", "sell", "long", "short"].includes(raw) ? (raw === "buy" || raw === "long" ? "long" : "short") : undefined);
  if (direction !== undefined && (direction !== "long" && direction !== "short" || action !== "open" && action !== "reverse" || side !== "both" && side !== direction)) {
    return { ok: false, reason: "The alert direction must be long or short and match this bot's allowed direction." };
  }
  if ((action === "reverse" || action === "open" && side === "both") && !direction) return { ok: false, reason: "Give the alert direction as long or short." };
  const { firstOrderPct, stopPct, tpPct } = body;
  const percent = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 100;
  if (firstOrderPct !== undefined && (action !== "open" && action !== "reverse" && action !== "add" || !percent(firstOrderPct) || firstOrderPct < 0.1)) {
    return { ok: false, reason: "Use firstOrderPct from 0.1 to 100 for an entry, reversal or add." };
  }
  if ((stopPct !== undefined || tpPct !== undefined) && (action !== "set-exits" ||
      stopPct !== undefined && (!percent(stopPct) || stopPct > 90) || tpPct !== undefined && (!percent(tpPct) || tpPct < 0.1 || tpPct > 50))) {
    return { ok: false, reason: "Use a positive stopPct up to 90 or a tpPct from 0.1 to 50 for set-exits." };
  }
  if (action === "set-exits" && stopPct === undefined && tpPct === undefined) return { ok: false, reason: "Give stopPct or tpPct to change an exit." };
  return { ok: true, action, symbol, command: {
    alertId: body.alertId, ...(direction ? { direction } : {}),
    ...(percent(firstOrderPct) ? { firstOrderPct } : {}), ...(percent(stopPct) ? { stopPct } : {}), ...(percent(tpPct) ? { tpPct } : {}),
  } };
}
