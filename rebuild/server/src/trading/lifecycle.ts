/**
 * The two lifecycles of manual trading, written as state machines.
 *
 * Every order the desk sends and every exchange account it connects moves
 * through named states, and only along the arrows listed here. A move that is
 * not listed throws, so a bug shows up as a refusal instead of a journal that
 * says something impossible (an order "filled" after it was "refused").
 *
 * Each record keeps its path: `history` lists every state it has been in, with
 * the time it got there.
 */

export interface Machine<S extends string> {
  readonly name: string;
  readonly initial: S;
  /** For each state, the states it may move to. An empty list ends the life. */
  readonly moves: Readonly<Record<S, readonly S[]>>;
}

export interface Step<S extends string> {
  readonly state: S;
  readonly at: number;
}

export interface Tracked<S extends string> {
  state: S;
  history: Step<S>[];
}

export class IllegalMove extends Error {
  constructor(machine: string, from: string, to: string) {
    super(`${machine}: cannot move from ${from} to ${to}`);
    this.name = "IllegalMove";
  }
}

export function canMove<S extends string>(machine: Machine<S>, from: S, to: S): boolean {
  return (machine.moves[from] ?? []).includes(to);
}

export function isFinal<S extends string>(machine: Machine<S>, state: S): boolean {
  return (machine.moves[state] ?? []).length === 0;
}

/** Start a record in the machine's first state. */
export function begin<S extends string>(machine: Machine<S>, at: number): Tracked<S> {
  return { state: machine.initial, history: [{ state: machine.initial, at }] };
}

/** Move a record to `to`, or throw `IllegalMove`. Moving to the same state is a no-op. */
export function move<S extends string>(machine: Machine<S>, record: Tracked<S>, to: S, at: number): void {
  if (record.state === to) return;
  if (!canMove(machine, record.state, to)) throw new IllegalMove(machine.name, record.state, to);
  record.state = to;
  record.history = [...(record.history ?? []), { state: to, at }];
}

/* ------------------------------------------------------------------ orders */

/**
 * One order, from the moment it is written down to its end.
 *
 *   sending   written to the journal, not yet answered by the exchange
 *   placed    the exchange has it (a limit order waiting, or a market order
 *             whose fill is still being read)
 *   filled    it traded
 *   done      an action that is not an order (stop change, close everything)
 *             went through
 *   refused   the exchange said no; nothing happened
 *   unknown   the answer was lost and the order was not found; never re-sent
 *   cancelled a waiting order was taken off
 *
 * `unknown` can still become `placed` or `filled` when a later look finds it.
 */
export type OrderState = "sending" | "placed" | "filled" | "done" | "refused" | "unknown" | "cancelled";

export const ORDER: Machine<OrderState> = {
  name: "order",
  initial: "sending",
  moves: {
    sending: ["placed", "filled", "done", "refused", "unknown"],
    placed: ["filled", "cancelled"],
    unknown: ["placed", "filled", "cancelled"],
    filled: [],
    done: [],
    refused: [],
    cancelled: [],
  },
};

/* ---------------------------------------------------------------- accounts */

/**
 * One exchange account connection.
 *
 *   checking      the key is being tried against the exchange
 *   refused       the check failed; the key was not kept
 *   connected     the key is kept and the exchange answers it
 *   key-problem   a later read was turned away (key deleted, expired, IP
 *                 changed); trading is held until the exchange answers again
 *   disconnected  removed by the person; the key is deleted
 */
export type ConnectionState = "checking" | "refused" | "connected" | "key-problem" | "disconnected";

export const CONNECTION: Machine<ConnectionState> = {
  name: "connection",
  initial: "checking",
  moves: {
    checking: ["connected", "refused"],
    connected: ["key-problem", "disconnected"],
    "key-problem": ["connected", "disconnected"],
    refused: [],
    disconnected: [],
  },
};
