/**
 * The liquidation print ring: one install-wide tape of accepted prints, and the
 * claim ledger that makes a print unique.
 *
 * The rules are recovered from the shipped bundle and written down in
 * `spec/liq-feeds.md`. The offsets below are the reference's own:
 *
 *   - the tape `JY` (`:243640`), capped at 600 (`:243657`), fed by `VM0`
 *     (`:243660`);
 *   - the accept rule (`:243662`): a print is taken only when `source` is a
 *     string and `ts`, `price` and `sizeUsd` are finite — and, because the
 *     stored row is keyed on it and `/api/liq` prints it, only when `side` is a
 *     usable side;
 *   - the claim ledger `H9t` / `Pk` (`:14247`, `:14447`, `:243642`): a 60 s
 *     window, a 20,000 entry cap, keyed by `pEe`;
 *   - the stored row (`:243647`): `ts, symbol, native, base, side, price,
 *     sizeUsd, src`, then `...oc(r)` (`:243656`);
 *   - the symbol normaliser `QJ`/`my` (`:14256`, `:14273`);
 *   - the per-source receipt map `N9t` (`:243643`, `:243662`);
 *   - the screener read (`:263273`): the ring filtered by the source set, then
 *     `slice(-250).reverse()`, so newest first.
 *
 * The module is pure and injectable: the clock is an argument with a default,
 * the store never reads the network, and nothing here logs or throws. `feed/liq.ts`
 * is the producer that fills it.
 */

/** The tape cap (`:243657`): `JY.length > 600 && JY.splice(0, length - 600)`. */
import { ENTRY_EXPIRY, printExpiry } from "./freshness.ts";

export const RING_CAP = 600;

/** The claim window and its ceiling (`Pk`, `:14447`, built at `:243642`). */
export const CLAIM_WINDOW_MS = 60_000;
export const CLAIM_CAP = 20_000;

/** How many rows `/api/liq/screener` shows (`slice(-250)`, `:263273`). */
export const SCREENER_ROWS = 250;

export type LiqSide = "long" | "short";

/**
 * A print as a producer hands it over, before the accept rule.
 *
 * `nativeSymbol` and `base` are the venue's own spellings; the ring stores both
 * plus the normalised `symbol`, which is what the UI and the bots match on
 * (`:14273`).
 */
export interface LiqPrintInput {
  readonly source?: unknown;
  readonly nativeSymbol?: unknown;
  readonly base?: unknown;
  readonly side?: unknown;
  readonly price?: unknown;
  readonly sizeUsd?: unknown;
  readonly ts?: unknown;
  readonly triggers?: boolean;
  /**
   * `"venue"` when `ts` is the venue's own timestamp, `"observation"` when the
   * print was stamped on arrival (`BS`, `:243000`-ish; see `spec/liq-feeds.md`).
   */
  readonly timestampOrigin?: unknown;
  readonly venueTimestamp?: unknown;
  readonly observationId?: unknown;
  readonly sizeEstimated?: true;
}

/** One stored row. The key order is the reference's (`:243647`). */
export interface RingPrint {
  readonly ts: number;
  readonly symbol: string;
  readonly native: string;
  readonly base: string;
  readonly side: LiqSide;
  readonly price: number;
  readonly sizeUsd: number;
  readonly src: string;
  readonly timestampOrigin?: string;
  readonly venueTimestamp?: number | null;
  readonly observationId?: string;
  readonly sizeEstimated?: true;
  readonly [ENTRY_EXPIRY]: number;
}

export interface EntryCandidate {
  readonly row: RingPrint;
  readonly sequence: number;
  readonly receivedAt: number;
  readonly receivedMono: number;
  readonly freshAt: number;
  readonly expiresAt: number;
}

/** What one source has produced: `N9t` in the reference (`:243643`). */
export interface SourceReceipt {
  readonly events: number;
  readonly lastAt: number | null;
}

type Row = Record<string, any>;

/** `/api/liq/screener?ctx=...` answers these, newest first (`:263273`). */
export interface LiqAggregate {
  readonly count: number;
  readonly longUsd: number;
  readonly shortUsd: number;
  readonly biggest: RingPrint | null;
}

function isRecord(value: unknown): value is Row {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/* ------------------------------------------------------------------ */
/* Symbols                                                             */
/* ------------------------------------------------------------------ */

/** `ia` (`:14263`): the two venue base aliases the reference knows. */
const BASE_ALIASES: Readonly<Record<string, string>> = { XBT: "BTC", XDG: "DOGE" };

export function normaliseBase(base: string): string {
  const upper = base.toUpperCase();
  return Object.hasOwn(BASE_ALIASES, upper) ? BASE_ALIASES[upper] : upper;
}

/**
 * `my` (`:14256`): a venue symbol to `{base, quote}`.
 *
 * `_PERP`, `-SWAP` and every dash are stripped, then the quote is read off the
 * tail: `USDT`, `USDC` (or a bare `PERP`, which the reference treats as USDC),
 * `USD`. Anything else is not a pair this product covers and answers null.
 */
export function splitVenueSymbol(nativeSymbol: unknown): { base: string; quote: string } | null {
  const text = String(nativeSymbol ?? "")
    .toUpperCase()
    .replace(/_PERP$/, "")
    .replace(/-SWAP$/, "")
    .replace(/-/g, "");
  if (!text) return null;
  const pair = (base: string, quote: string) => (base ? { base: normaliseBase(base), quote } : null);
  if (text.endsWith("USDT")) return pair(text.slice(0, -4), "USDT");
  if (text.endsWith("USDC") || text.endsWith("PERP")) return pair(text.slice(0, -4), "USDC");
  if (text.endsWith("USD")) return pair(text.slice(0, -3), "USD");
  return null;
}

/**
 * `QJ` (`:14273`): `base + quote`, upper case as the fallback.
 *
 * The fallback is not a pair the product trades; it is the reference keeping an
 * unrecognised venue symbol visible on the tape instead of dropping it.
 */
export function ringSymbol(nativeSymbol: unknown): string {
  const split = splitVenueSymbol(nativeSymbol);
  return split ? `${split.base}${split.quote}` : String(nativeSymbol ?? "").toUpperCase();
}

/* ------------------------------------------------------------------ */
/* The accept rule                                                     */
/* ------------------------------------------------------------------ */

/**
 * `VM0` (`:243662`): which field refuses a print, or null when it is accepted.
 *
 * The order is the reference's, field by field, so a print that is wrong twice
 * still names the first thing wrong with it. `side` is checked last because
 * `VM0` itself does not check it: it trusts the producer's normaliser, and the
 * producer here is `feed/liq.ts`, which only ever emits the two sides.
 */
export function refusedBy(print: unknown): string | null {
  if (!isRecord(print)) return "print";
  if (typeof print.source !== "string") return "source";
  if (!Number.isFinite(print.ts)) return "ts";
  if (!Number.isFinite(print.price)) return "price";
  if (!Number.isFinite(print.sizeUsd)) return "sizeUsd";
  if (print.side !== "long" && print.side !== "short") return "side";
  return null;
}

/* ------------------------------------------------------------------ */
/* The claim                                                           */
/* ------------------------------------------------------------------ */

/**
 * `pEe` (`:14247`): the dedupe key.
 *
 * A producer that stamps its own arrival time supplies an `observationId`, and
 * the key is `source|observation:<id>`: two prints of the same size at the same
 * price in the same millisecond are genuinely different observations, and the
 * reference keeps them. Every other print is keyed on the six venue fields, with
 * the size at four decimals so float noise cannot split one print in two.
 */
export function claimKey(print: LiqPrintInput): string {
  if (print.timestampOrigin !== undefined && print.timestampOrigin !== "venue" && print.observationId) {
    return `${String(print.source)}|observation:${String(print.observationId)}`;
  }
  return `${String(print.source)}|${String(print.nativeSymbol)}|${String(print.ts)}|${String(print.side)}|${String(print.price)}|${Number(print.sizeUsd).toFixed(4)}`;
}

/**
 * `Pk` (`:14447`): the claim ledger behind `H9t`.
 *
 * A key claimed inside the window is a duplicate. The window is the reference's
 * 60 s, measured from the claim; the cap is a memory ceiling, oldest first, so a
 * busy install keeps the window it can afford instead of growing forever.
 *
 * The reference also prunes at most once a second, which can keep a key a
 * fraction of a second past the window; this prunes on every claim, so the window
 * is exactly the 60 s the spec states and never shorter. The cap is applied after
 * the age sweep, in insertion order, exactly as `Pk` does it.
 */
export class ClaimLedger {
  private readonly seen = new Map<string, number>();
  private readonly windowMs: number;
  private readonly hardCap: number;

  constructor(windowMs = CLAIM_WINDOW_MS, hardCap = CLAIM_CAP) {
    this.windowMs = windowMs;
    this.hardCap = hardCap;
  }

  /** True the first time a key is seen inside the window, false inside it. */
  claim(print: LiqPrintInput, now: number): boolean {
    const key = claimKey(print);
    const claimedAt = this.seen.get(key);
    if (claimedAt !== undefined && now - claimedAt <= this.windowMs) return false;
    this.seen.set(key, now);
    this.prune(now);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  private prune(now: number): void {
    for (const [key, at] of this.seen) {
      if (now - at > this.windowMs) this.seen.delete(key);
    }
    if (this.seen.size <= this.hardCap) return;
    let excess = this.seen.size - this.hardCap;
    for (const key of this.seen.keys()) {
      if (excess <= 0) break;
      this.seen.delete(key);
      excess -= 1;
    }
  }
}

/* ------------------------------------------------------------------ */
/* The ring                                                            */
/* ------------------------------------------------------------------ */

export interface LiqRingOptions {
  /** The tape cap, 600 in the reference. Injectable so a test can prove it. */
  readonly cap?: number;
  readonly claimWindowMs?: number;
  readonly claimCap?: number;
  readonly monotonicNow?: () => number;
}

/**
 * The tape and its ledger.
 *
 * `ingest` is the whole write path: the accept rule, the receipt, the claim, the
 * store, the cap. It never throws and answers the stored row, or null when the
 * print was refused or was a duplicate.
 */
export class LiqRing {
  private readonly tape: RingPrint[] = [];
  // Each lane, including the home lane, has capacity independent of every other lane and the tape.
  private readonly entryQueues = new Map<string, EntryCandidate[]>();
  private readonly receipts = new Map<string, { events: number; lastAt: number | null }>();
  private readonly ledger: ClaimLedger;
  private readonly cap: number;
  private readonly monotonicNow: () => number;
  private entrySequence = 0;
  private received = 0;

  constructor(options: LiqRingOptions = {}) {
    this.cap = Number.isFinite(options.cap) && Number(options.cap) > 0 ? Math.floor(Number(options.cap)) : RING_CAP;
    this.ledger = new ClaimLedger(options.claimWindowMs ?? CLAIM_WINDOW_MS, options.claimCap ?? CLAIM_CAP);
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
  }

  /**
   * One print in. `now` is the clock the claim and the receipt are measured on.
   *
   * A refused print is not a print at all; a duplicate is still a receipt, which
   * is why `prints` can exceed `size` — that is exactly how the reference's
   * `liqPrints` and its 600-row tape relate (`:246661`, `:243657`).
   */
  ingest(print: LiqPrintInput | null | undefined, now = Date.now(), decodedBy?: string): RingPrint | null {
    if (refusedBy(print)) return null;
    const accepted = print as LiqPrintInput;
    const monotonicNow = this.monotonicNow();
    const source = String(accepted.source);
    const receipt = this.receipts.get(source) ?? { events: 0, lastAt: null };
    this.receipts.set(source, { events: receipt.events + 1, lastAt: now });
    this.received += 1;

    if (!this.ledger.claim(accepted, now)) return null;

    const native = String(accepted.nativeSymbol ?? "");
    const split = splitVenueSymbol(native);
    const ts = Number(accepted.ts);
    const expiry = accepted.timestampOrigin !== undefined && accepted.timestampOrigin !== "venue"
      ? -Infinity : printExpiry(ts, now, monotonicNow);
    const row: RingPrint = Object.freeze({
      ts: Number(accepted.ts),
      symbol: ringSymbol(native),
      native,
      base: typeof accepted.base === "string" ? accepted.base : (split?.base ?? ""),
      side: accepted.side as LiqSide,
      price: Number(accepted.price),
      sizeUsd: Number(accepted.sizeUsd),
      src: source,
      // `...oc(r)` (`:243656`): only the keys the producer supplied, in order.
      ...(accepted.timestampOrigin === undefined ? {} : { timestampOrigin: String(accepted.timestampOrigin) }),
      ...(accepted.venueTimestamp === undefined ? {} : { venueTimestamp: toNumberOrNull(accepted.venueTimestamp) }),
      ...(accepted.observationId === undefined ? {} : { observationId: String(accepted.observationId) }),
      ...(accepted.sizeEstimated ? { sizeEstimated: true } : {}),
      [ENTRY_EXPIRY]: expiry,
    });
    this.tape.push(row);
    if (this.tape.length > this.cap) this.tape.splice(0, this.tape.length - this.cap);
    if (accepted.triggers !== false) this.queueEntry(row, decodedBy, now, monotonicNow);
    return row;
  }

  private queueEntry(row: RingPrint, decodedBy: string | undefined, now: number, monotonicNow: number): void {
    const unannotated = row.timestampOrigin === undefined && row.venueTimestamp === undefined &&
      row.observationId === undefined;
    const localOkx = decodedBy === "okx" && isOkxLane(row.src) && unannotated;
    const venue = decodedBy === row.src && (row.src.startsWith("bybit-") || row.src.startsWith("binance-")) &&
      row.timestampOrigin === "venue" && row.observationId === undefined &&
      (row.venueTimestamp === undefined || row.venueTimestamp === row.ts);
    if ((!localOkx && !venue) || !(row.sizeUsd > 0)) return;

    const freshAt = localOkx ? now : row.ts;
    const expiresAt = localOkx ? printExpiry(now, now, monotonicNow) : row[ENTRY_EXPIRY];
    if (!Number.isFinite(expiresAt)) return;

    let queue = this.entryQueues.get(row.src);
    if (!queue) this.entryQueues.set(row.src, queue = []);
    queue.push({ row, sequence: ++this.entrySequence, receivedAt: now, receivedMono: monotonicNow, freshAt, expiresAt });
    if (queue.length > this.cap) queue.shift();
  }

  /** Rows on the tape, at most the cap. */
  get size(): number {
    return this.tape.length;
  }

  /** Prints received inside the accept rule, duplicates included: `liqPrints`. */
  get prints(): number {
    return this.received;
  }

  /** What one source last produced (`N9t`, `:243662`). */
  receipt(source: string): SourceReceipt {
    const receipt = this.receipts.get(source);
    return receipt ? { events: receipt.events, lastAt: receipt.lastAt } : { events: 0, lastAt: null };
  }

  /** The whole tape, oldest first, as a copy. */
  all(): readonly RingPrint[] {
    return [...this.tape];
  }

  /** The ring filtered by a source set, oldest first (`A`, `:263251`). */
  bySource(sources: Iterable<string>): RingPrint[] {
    const wanted = sources instanceof Set ? (sources as Set<string>) : new Set(sources);
    return this.tape.filter((row) => wanted.has(row.src));
  }

  /**
   * `/api/liq/screener` rows (`:263273`): filtered, then `slice(-250).reverse()`.
   *
   * The filter runs before the row limit, over the shared tape.
   */
  latest(sources: Iterable<string>, limit = SCREENER_ROWS): RingPrint[] {
    const rows = Math.floor(limit);
    if (!(rows > 0)) return [];
    return this.bySource(sources).slice(-rows).reverse();
  }

  /** Read in arrival order. Keep earlier bucket members until the overlay checks the entire bucket. */
  entryCandidates(sources: readonly string[], after: number): EntryCandidate[] {
    return sources.flatMap((source) => (this.entryQueues.get(source) ?? []).filter((row) => row.sequence > after))
      .sort((left, right) => left.sequence - right.sequence);
  }

  get latestEntrySequence(): number {
    return this.entrySequence;
  }

  /**
   * `agg5m` (`:263252`-`:263256`): the fixed five minutes before `now`.
   *
   * `biggest` compares with a strict `>`, so a tie keeps the earlier print — the
   * row the tape already held, not the last one read.
   */
  aggregate(sources: Iterable<string>, now = Date.now()): LiqAggregate {
    const since = now - 5 * 60_000;
    let count = 0;
    let longUsd = 0;
    let shortUsd = 0;
    let biggest: RingPrint | null = null;
    for (const row of this.bySource(sources)) {
      if (row.ts < since || row.ts > now || (row.venueTimestamp ?? 0) > now) continue;
      count += 1;
      if (row.side === "long") longUsd += row.sizeUsd;
      else shortUsd += row.sizeUsd;
      if (!biggest || row.sizeUsd > biggest.sizeUsd) biggest = row;
    }
    return { count, longUsd, shortUsd, biggest };
  }
}

export function isOkxLane(source: string): boolean {
  return source === "okx-usdt" || source === "okx-usdc" || source === "okx-inverse";
}

function toNumberOrNull(value: unknown): number | null {
  const number = Number(value);
  return value === null || !Number.isFinite(number) ? null : number;
}
