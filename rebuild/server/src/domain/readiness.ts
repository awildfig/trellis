/**
 * Exchange readiness: how far each exchange has been checked, as a state
 * machine instead of a yes/no flag.
 *
 *   practice ──▶ public-checked ──▶ key-checked ──▶ offered
 *       ▲              │                  │             │
 *       └──────────────┴──────────────────┴─────────────┘  (a check failed)
 *
 * - `practice`: the adapter passes the shared suite on the exchange's practice
 *   copy (test/conformance/), nothing more.
 * - `public-checked`: prices and pair rules were read from the real exchange.
 * - `key-checked`: account, orders and stops were checked with a real or demo
 *   key on the real exchange (the live sitting, docs/verification).
 * - `offered`: the owner said yes; the exchange is listed as ready, with no
 *   Preview label.
 *
 * Every state but `offered` is shown as Preview while the preview switch is
 * on (the default) and hidden when it is off. A move is only to the next state,
 * or back to `practice` when a check fails. Each move carries the evidence that
 * justified it.
 */

export const READINESS_STATES = ["practice", "public-checked", "key-checked", "offered"] as const;
export type ReadinessState = (typeof READINESS_STATES)[number];

export const READINESS_MOVES: Readonly<Record<ReadinessState, readonly ReadinessState[]>> = {
  practice: ["public-checked"],
  "public-checked": ["key-checked", "practice"],
  "key-checked": ["offered", "practice"],
  offered: ["practice"],
};

export interface ReadinessStep {
  readonly state: ReadinessState;
  /** Day of the check, YYYY-MM-DD. */
  readonly on: string;
  /** What showed it: a PR, a test, a live-check evidence file, or the owner's word. */
  readonly evidence: string;
}

export interface Readiness {
  readonly state: ReadinessState;
  readonly history: readonly ReadinessStep[];
}

/** A short label for each state, for the Accounts screen's list. */
export const READINESS_WORDS: Readonly<Record<ReadinessState, string>> = {
  practice: "Practice copy",
  "public-checked": "Prices checked",
  "key-checked": "Key checked",
  offered: "Offered",
};

/** Each state in a sentence, shown when the label is pointed at. */
export const READINESS_DETAIL: Readonly<Record<ReadinessState, string>> = {
  practice: "Checked on a practice copy only",
  "public-checked": "Prices and pair rules checked on the real exchange; not yet with a key",
  "key-checked": "Checked with a key on the real exchange; waiting for the go to offer it",
  offered: "Offered to everyone",
};

/** The next readiness, or a sentence saying why the move is not allowed. */
export function moveReadiness(current: Readiness, step: ReadinessStep): Readiness | string {
  if (!READINESS_MOVES[current.state].includes(step.state)) {
    return `An exchange that is "${current.state}" cannot move to "${step.state}". Allowed: ${READINESS_MOVES[current.state].join(", ")}.`;
  }
  if (!step.evidence.trim()) return "Each move needs the evidence that justified it.";
  return { state: step.state, history: [...current.history, step] };
}

/**
 * Replays a history from its first step. Bybit's first step is `offered`: the
 * owner chose it as the first exchange (17 Dec); its key check is in the live
 * sitting. Every other exchange starts at `practice`.
 */
export function replayReadiness(history: readonly ReadinessStep[]): Readiness | string {
  const [first, ...rest] = history;
  if (!first) return "A readiness history needs at least one step.";
  let current: Readiness = { state: first.state, history: [first] };
  for (const step of rest) {
    const next = moveReadiness(current, step);
    if (typeof next === "string") return next;
    current = next;
  }
  return current;
}

/** Where each exchange stands. Change only with the evidence for the move. */
export const READINESS_HISTORY: Readonly<Record<string, readonly ReadinessStep[]>> = {
  bybit: [{ state: "offered", on: "2026-12-17", evidence: "Owner: Bybit is the first exchange; live key checks L-02 to L-15 in the live sitting" }],
  binance: [{ state: "practice", on: "2026-12-17", evidence: "test/conformance suite (PR 7)" }],
  bitget: [
    { state: "practice", on: "2026-12-17", evidence: "test/conformance suite (PR 7)" },
    { state: "public-checked", on: "2026-12-18", evidence: "Live public check of price and pair rules (PR 33)" },
  ],
  bitunix: [
    { state: "practice", on: "2026-12-17", evidence: "test/conformance suite (PR 7)" },
    { state: "public-checked", on: "2026-12-18", evidence: "Live public check of price and pair rules (PR 33)" },
  ],
  blofin: [
    { state: "practice", on: "2026-12-17", evidence: "test/conformance suite (PR 7)" },
    { state: "public-checked", on: "2026-12-18", evidence: "Live public check of price and pair rules, live and demo (PR 33)" },
  ],
  aster: [
    { state: "practice", on: "2026-12-17", evidence: "test/conformance suite (PR 7)" },
    { state: "public-checked", on: "2026-12-18", evidence: "Live public check of price and pair rules (PR 33)" },
  ],
  weex: [
    { state: "practice", on: "2026-12-17", evidence: "test/conformance suite (PR 7)" },
    { state: "public-checked", on: "2026-12-18", evidence: "Live public check of price and pair rules; mark price path fixed (PR 33)" },
  ],
};

/** An exchange's readiness; an exchange with no history is `practice`. */
export function readinessOf(id: string): Readiness {
  const replayed = replayReadiness(READINESS_HISTORY[id] ?? []);
  return typeof replayed === "string" ? { state: "practice", history: [] } : replayed;
}

/** Listed with a form: always once offered, otherwise only with the preview switch on. */
export function isListed(state: ReadinessState, previewOn: boolean): boolean {
  return state === "offered" || previewOn;
}
