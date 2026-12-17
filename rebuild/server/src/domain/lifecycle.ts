/**
 * The state machines bots and deals live by.
 *
 * Every state is named, every allowed move is listed, and anything not listed
 * is refused with a sentence. Routes, the runtime and the backtest all move
 * bots and deals through `step`, so "can this happen now?" has one answer.
 */

export interface Machine<S extends string, E extends string> {
  readonly name: string;
  readonly initial: S;
  /** For each state, the events it accepts and where each leads. */
  readonly moves: Readonly<Record<S, Partial<Readonly<Record<E, S>>>>>;
  /** Plain words for each state, as the screens show them. */
  readonly words: Readonly<Record<S, string>>;
}

export class TransitionRefused extends Error {
  readonly machine: string;
  readonly from: string;
  readonly event: string;
  constructor(machine: string, from: string, event: string) {
    super(`${machine}: "${event}" is not allowed while it is ${from}.`);
    this.name = "TransitionRefused";
    this.machine = machine;
    this.from = from;
    this.event = event;
  }
}

export function can<S extends string, E extends string>(machine: Machine<S, E>, from: S, event: E): boolean {
  return machine.moves[from]?.[event] !== undefined;
}

export function step<S extends string, E extends string>(machine: Machine<S, E>, from: S, event: E): S {
  const next = machine.moves[from]?.[event];
  if (next === undefined) throw new TransitionRefused(machine.name, machine.words[from] ?? from, event);
  return next;
}

/** The events a state accepts, for drawing only the buttons that can work. */
export function allowed<S extends string, E extends string>(machine: Machine<S, E>, from: S): E[] {
  return Object.keys(machine.moves[from] ?? {}) as E[];
}

/* -------------------------------------------------------------------------- */
/* Bot                                                                         */
/* -------------------------------------------------------------------------- */

export type BotState = "none" | "off" | "running" | "paused" | "stopping" | "attention" | "deleted";
export type BotEvent =
  | "create"      // saved, switched off
  | "start"       // checks passed
  | "pause"       // no new trades; open deals still managed
  | "resume"
  | "stop"        // no new trades and close every open deal
  | "stopped"     // every deal closed
  | "problem"     // something needs a person: unprotected deal, exchange unreachable
  | "resolved"    // the problem is gone; the bot waits paused
  | "delete";     // only with no open deals

export const BOT: Machine<BotState, BotEvent> = {
  name: "Bot",
  initial: "none",
  moves: {
    none: { create: "off" },
    off: { start: "running", delete: "deleted", problem: "attention" },
    running: { pause: "paused", stop: "stopping", problem: "attention" },
    paused: { resume: "running", stop: "stopping", problem: "attention", delete: "deleted" },
    stopping: { stopped: "off", problem: "attention" },
    attention: { resolved: "paused", stop: "stopping" },
    deleted: {},
  },
  words: {
    none: "not set up",
    off: "switched off",
    running: "running",
    paused: "paused",
    stopping: "closing its trades",
    attention: "waiting for you",
    deleted: "deleted",
  },
};

/**
 * A stored slot's state. Older slots only carry `created` and `enabled`; they
 * read as `none`, `off` or `running` so nothing stored before this changes
 * meaning.
 */
export function botStateOf(slot: Record<string, any> | undefined): BotState {
  if (!slot || slot.created !== true) return "none";
  const stored = slot.state as BotState | undefined;
  if (stored && stored in BOT.moves && stored !== "none" && stored !== "deleted") {
    // `enabled` is what the bot loop reads; it wins if the two disagree.
    if (slot.enabled === true && stored !== "running") return "running";
    if (slot.enabled !== true && stored === "running") return "off";
    return stored;
  }
  return slot.enabled === true ? "running" : "off";
}

/** The loop only ticks a bot that may open trades. */
export function opensTrades(state: BotState): boolean {
  return state === "running";
}

/* -------------------------------------------------------------------------- */
/* Deal                                                                        */
/* -------------------------------------------------------------------------- */

export type DealState =
  | "flat"         // nothing open; may start a trade
  | "cooldown"     // just closed; waiting before the next
  | "entering"     // first order sent, not yet confirmed
  | "unprotected"  // filled, its stop or target not yet confirmed on the exchange
  | "open"         // filled and protected as configured
  | "trailing"     // target reached, following the price
  | "closing"      // close sent, not yet confirmed
  | "closed";

export type DealEvent =
  | "enter" | "filled" | "rejected" | "protected" | "protectFailed"
  | "averaged" | "targetReached" | "close" | "closedOnExchange" | "done" | "rest";

export const DEAL: Machine<DealState, DealEvent> = {
  name: "Deal",
  initial: "flat",
  moves: {
    flat: { enter: "entering" },
    cooldown: { rest: "flat" },
    entering: { filled: "unprotected", rejected: "flat" },
    // A deal that cannot be protected is closed straight away.
    unprotected: { protected: "open", protectFailed: "closing", close: "closing", closedOnExchange: "closed" },
    // An averaging fill re-places the stop and target, so the deal is briefly
    // unprotected again until the exchange confirms them.
    open: { averaged: "unprotected", targetReached: "trailing", close: "closing", closedOnExchange: "closed" },
    trailing: { averaged: "trailing", close: "closing", closedOnExchange: "closed" },
    closing: { done: "closed", closedOnExchange: "closed" },
    closed: { rest: "cooldown" },
  },
  words: {
    flat: "waiting for a trade",
    cooldown: "pausing between trades",
    entering: "opening",
    unprotected: "placing its stop and target",
    open: "open",
    trailing: "following the price",
    closing: "closing",
    closed: "closed",
  },
};
