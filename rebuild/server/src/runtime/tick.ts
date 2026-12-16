/**
 * One decision tick for one context: the missing link between the engine and the
 * exchange.
 *
 * The engine answers `trigger` frame by frame (proven in `rebuild/engine`), and
 * the execution service places, holds and reconciles an order (proven against
 * `harness/fake-venue`), but nothing turned a market signal into an engine
 * decision and then an order. This module is that path, and only that path: one
 * pass over the prints a context has seen, each print through the gates the
 * liquidation scalper documents, one `trigger` frame per print that survives
 * Gate A, and, on an entry, one order and one deal row.
 *
 *   1. print selection and freshness  spec/bot-liq-scalper.md §1.1, §1.2, §1.3
 *   2. Gate A, Node-side, before the core asks    spec/bot-liq-scalper.md §3.1
 *   3. the `trigger` frame                          spec/payloads.md §3
 *   4. Gate B, the core's verdict                   spec/entry-gate.md § `trigger`
 *   5. Gate C, Node-side, after the verdict         spec/bot-liq-scalper.md §3.3
 *   6. Gate D, capacity and cooldown                spec/bot-liq-scalper.md §3.4, §4
 *   7. size, order, acknowledgement, deal row       spec/bot-engine.md §1.2, §2.1
 *
 * The rule this file is built on is the one `spec/licence.md` states and the
 * engine client already keeps: refusing to open is a business decision, refusing
 * to close is how you lose money. Every branch here either does what the spec
 * records or does nothing. Where the spec is silent the branch says
 * `Open: <question>` and the answer is "no order".
 *
 * Nothing here reads a market feed. The tick is handed a snapshot (watched
 * symbols, band records, prints, marks) because reading the feed is the
 * scheduler`s job; see it for the three sources and what an empty snapshot
 * means.
 */

import { EngineTransportError, type EngineClient } from "../engine/index.ts";
import { ExecutionService, ExecutionRefusal, PositionEntryUnbooked, mintClientId } from "../execution/service.ts";
import type { PositionEntryReceipt, PositionEntryResult } from "../execution/position-entry.ts";
import { decimalCountOfStep, stepFloor } from "../execution/format.ts";
import type { VenueAdapter } from "../execution/index.ts";
import { ENTRY_EXPIRY, isFreshPrint, printExpiry } from "../feed/freshness.ts";
import { namesOkxLane, overlayTiming } from "./liq-overlay.ts";
import {
  bookPositionFill, dealBotIds, pendingCleanupSymbols, readDealBook, verifyBookedPositionFill, writeDealBook,
  type DealBook, type DealRow,
} from "../state/deals.ts";
import type { Settings } from "../state/store.ts";

/** Band staleness: `max(3 x timeframe, 15 min)` (§2.3, `RX` / `WHt`). */
const BAND_STALE_CANDLES = 3;
const BAND_STALE_FLOOR_MS = 15 * 60 * 1000;

/** The print claim window and its cap (§1.1, `pEe` at :14247 and :14447). */
const CLAIM_WINDOW_MS = 60_000;
const CLAIM_CAP = 20_000;

/** The liq-scalper slot (§ bots.md: one `liq-scalper` per context, slot `bot1`). */
export const TICK_BOT_ID = "bot1";

export type LiqSide = "long" | "short";

/**
 * One accepted liquidation print, in the shape the hub hands a bot (§1.1).
 *
 * `triggers` is the flag `:246685` reads: a print with `triggers: false` is
 * recorded and never opens a deal. It is optional because a producer that never
 * sets it produces trigger prints (the hub only skips an explicit false).
 */
export interface LiqPrint {
  readonly source: string;
  readonly src?: string;
  readonly sources?: readonly string[];
  readonly symbol: string;
  readonly side: LiqSide;
  readonly sizeUsd: number;
  readonly price: number;
  readonly ts: number;
  readonly triggers?: boolean;
  readonly printCount?: number;
  readonly timestampOrigin?: string;
  readonly venueTimestamp?: number | null;
  readonly observationId?: string;
  readonly [ENTRY_EXPIRY]?: number;
}

/**
 * One band cache record, as much of it as the request needs (§2.1).
 *
 * `long` and `short` are the widths the core returned, as the cache stores them:
 * fractions. The settings carry percents (§2.2, `entry.longBandPct = 2` is 2%),
 * so the request builder divides by 100. That conversion is not cosmetic: the
 * two ops disagree about the unit and the wire is observable (§2.2).
 */
export interface BandRecord {
  readonly symbol: string;
  readonly ready: boolean;
  /** Band width as a fraction, e.g. 0.02 for 2%. */
  readonly long: number;
  readonly short: number;
  readonly candles: number;
  readonly target: number;
  readonly computedAt: number;
  /** The eight-part cache key for these band inputs (§2.2). */
  readonly cfgKey: string;
  /** `null` when the band is not ready or is stale (§2.3, `liveVwap`). */
  readonly vwap: number | null;
  /** The cache's own staleness sentence, when it has one (§2.3). */
  readonly staleReason?: string | null;
}

/**
 * What one tick is allowed to know about the context.
 *
 * `watched` is the pair list the bot actually runs. spec/bot-liq-scalper.md §7.1
 * records that the resolver filling `watched()` was not read, so the only source
 * this slice can name is `entry.manualPairs`; a snapshot may pass a resolved list
 * and the manual list is the fallback.
 */
export interface TickSnapshot {
  readonly watched: readonly string[];
  readonly prints: readonly LiqPrint[];
  readonly bands: Readonly<Record<string, BandRecord>>;
  /** The execution venue's live price per symbol: the `mark` on the wire. */
  readonly marks?: Readonly<Record<string, number>>;
  /** 24 h rolling volume per symbol, for Gate A's volume floor (§3.1 A5-A6). */
  readonly volume24h?: Readonly<Record<string, number>>;
  /** `deps.paused()` in the reference: the bot is halted (§3.1 A1, §3.4 D3). */
  readonly paused?: boolean;
}

/** The `entry` block this tick reads, normalised once so every gate agrees. */
export interface EntrySettings {
  readonly entrySizeUsd: number;
  readonly sizeType: "dollar" | "percent";
  readonly leverage: number | null;
  readonly minLiqUsd: number;
  readonly liqSizeMode: "usd" | "percentile" | "both";
  readonly liqSizePercentile: number;
  readonly longBandPct: number;
  readonly shortBandPct: number;
  readonly side: "long" | "short" | "both";
  readonly maxOpenPairs: number;
  readonly maxPerSide: number;
  readonly maxLong: number | null;
  readonly maxShort: number | null;
  /** `cOe`: 0 when absent, `null` when the saved value is unusable (§4.2). */
  readonly minEntryIntervalSec: number | null;
  readonly vwmaPeriod: number;
  readonly vwmaTimeframe: string;
  readonly pairMode: "manual" | "auto";
  readonly manualPairs: readonly string[];
  readonly tradeMode: "position" | "stacked";
  readonly takerFeePct: number;
  readonly blacklist: readonly string[];
  readonly minVolume24hUsd: number;
}

export interface TickDeps {
  readonly context: string;
  readonly botId: string;
  readonly settings: Settings;
  readonly dataFile: string;
  readonly engine: Pick<EngineClient, "call">;
  readonly execution: ExecutionService;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly log?: (line: string) => void;
  /** Supplied by the scheduler to recheck the published slot for this context. */
  readonly hasScheduledSlot?: () => boolean;
  /**
   * The claim ledger. Share one across ticks so a print that arrives in two
   * consecutive snapshots is still one signal (§1.1).
   */
  readonly claims?: PrintClaims;
}

export type TickStage =
  | "duplicate"
  | "stale"
  | "gate-a"
  | "engine"
  | "gate-c"
  | "gate-d"
  | "size"
  | "submit"
  | "fill"
  | "entered";

/** One print's answer, with the sentence a human or the log can read. */
export interface TickAttempt {
  readonly symbol: string;
  readonly side: LiqSide;
  readonly stage: TickStage;
  readonly reason: string;
}

/** What one tick did. `deals` are the rows written, never the rows planned. */
export interface TickOutcome {
  readonly context: string;
  readonly botId: string;
  readonly considered: number;
  readonly attempts: readonly TickAttempt[];
  readonly deals: readonly DealRow[];
}

/** A local refusal with a sentence: the tick's own "no", raised before the wire. */
class TickRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TickRefusal";
  }
}

/* -------------------------------------------------------------------------- */
/* The settings block                                                          */
/* -------------------------------------------------------------------------- */

function numberOr(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * `cOe` (:15347-:15368): 0 for an absent field, the value for a safe integer in
 * 0..604800, and `null` for anything else. `null` is a hard block, not "off",
 * and the sentence says so (§4.2).
 */
function entryInterval(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return 0;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0 || number > 604800) return null;
  return number;
}

/**
 * Read the `entry` block a context's liq-scalper runs with.
 *
 * Defaults are `spec/bot-config.md`'s read-path defaults, not invented ones:
 * `liqSizeMode` is `usd` and `liqSizePercentile` 90 when absent (:9291, :9000),
 * `sizeType` is `dollar` unless it is exactly `percent` (bot-engine §2.1), and
 * any `entry.side` other than `long`/`short` normalises to `both` (§5.1).
 */
export function readEntrySettings(settings: Settings, context: string): EntrySettings | null {
  const document = settings?.contexts?.[context];
  if (!document) return null;
  const entry = document.entry ?? {};
  const filters = document.filters ?? {};
  const strategy = document.strategy ?? {};
  const mode = String(entry.liqSizeMode ?? "usd");
  const side = String(entry.side ?? "both");
  return {
    entrySizeUsd: numberOr(entry.entrySizeUsd, 0),
    sizeType: entry.sizeType === "percent" ? "percent" : "dollar",
    leverage: optionalNumber(entry.leverage),
    minLiqUsd: numberOr(entry.minLiqUsd, 0),
    liqSizeMode: mode === "percentile" || mode === "both" ? mode : "usd",
    liqSizePercentile: numberOr(entry.liqSizePercentile, 90),
    longBandPct: numberOr(entry.longBandPct, 0),
    shortBandPct: numberOr(entry.shortBandPct, 0),
    side: side === "long" || side === "short" ? side : "both",
    maxOpenPairs: numberOr(entry.maxOpenPairs, 0),
    maxPerSide: numberOr(entry.maxPerSide, 0),
    maxLong: optionalNumber(entry.maxLong),
    maxShort: optionalNumber(entry.maxShort),
    minEntryIntervalSec: entryInterval(entry.minEntryIntervalSec),
    vwmaPeriod: numberOr(entry.vwmaPeriod, 5),
    vwmaTimeframe: String(entry.vwmaTimeframe ?? "1m"),
    pairMode: entry.pairMode === "manual" ? "manual" : "auto",
    manualPairs: Array.isArray(entry.manualPairs) ? entry.manualPairs.map(normaliseSymbol) : [],
    tradeMode: entry.tradeMode === "stacked" ? "stacked" : "position",
    takerFeePct: numberOr(strategy.takerFeePct, 0),
    blacklist: Array.isArray(filters.blacklist) ? filters.blacklist.map(normaliseSymbol) : [],
    minVolume24hUsd: numberOr(filters.minRolling24hVolumeUsdt, 0),
  };
}

/**
 * The pairs a `manual` context watches. §7.1 lists the resolver as unread, so a
 * snapshot may hand in a resolved list; absent one, the manual pair list is the
 * only list this slice can name, and `auto` with no resolved list watches
 * nothing rather than inventing a universe.
 */
export function watchedSymbols(entry: EntrySettings): string[] {
  return entry.pairMode === "manual" ? [...entry.manualPairs] : [];
}

/* -------------------------------------------------------------------------- */
/* The print claim                                                             */
/* -------------------------------------------------------------------------- */

/**
 * `pEe`'s exact-key claim (§1.1): `source|nativeSymbol|ts|side|price|sizeUsd.toFixed(4)`.
 *
 * The other spelling the reference accepts (`source|observation:<id>`) needs a
 * producer timestamp origin, which this slice has no field for, so a print that
 * carries one is claimed on the exact key like every other print. Open: whether
 * an observation-id producer exists in this slice. Two genuinely different
 * prints that agree on all six fields are one print, and that is deliberate:
 * deduping on `(symbol, ts)` alone would drop prints the original kept.
 */
export function printClaimKey(print: LiqPrint): string {
  return [
    print.source,
    normaliseSymbol(print.symbol),
    print.ts,
    print.side,
    print.price,
    Number(print.sizeUsd).toFixed(4),
  ].join("|");
}

/** The claim ledger: one entry per key, a 60 s window, a 20,000 key cap (§1.1). */
export class PrintClaims {
  private readonly claimed = new Map<string, number>();
  private readonly routed = new WeakSet<LiqPrint>();

  /** True the first time a key is seen inside the window, false after that. */
  claim(print: LiqPrint, now: number, routed = false): boolean {
    // The feed already claimed the native identities before the context overlay routed them.
    if (routed) {
      if (this.routed.has(print)) return false;
      this.routed.add(print);
      return true;
    }
    for (const [key, at] of this.claimed) {
      if (now - at > CLAIM_WINDOW_MS) this.claimed.delete(key);
    }
    const key = printClaimKey(print);
    const seen = this.claimed.get(key);
    if (seen !== undefined && now - seen <= CLAIM_WINDOW_MS) return false;
    if (this.claimed.size >= CLAIM_CAP) {
      // A cap is a memory ceiling, not a policy: the oldest claim goes first, so
      // a busy install keeps the window it can afford instead of growing forever.
      const oldest = [...this.claimed.entries()].sort((left, right) => left[1] - right[1])[0];
      if (oldest) this.claimed.delete(oldest[0]);
    }
    this.claimed.set(key, now);
    return true;
  }
}

/* -------------------------------------------------------------------------- */
/* The `trigger` request                                                       */
/* -------------------------------------------------------------------------- */

export interface TriggerRequestInput {
  readonly context: string;
  readonly botId: string;
  readonly symbol: string;
  readonly print: LiqPrint;
  readonly band: BandRecord | null;
  readonly entry: EntrySettings;
  readonly now: number;
  readonly marks: Readonly<Record<string, number>>;
}

/**
 * Build the `trigger` body (spec/payloads.md §3).
 *
 * Envelope keys are the client's (`src/engine/client.ts` writes them in the
 * order the core's queue-deadline peek requires), so everything here is the body.
 *
 * The four decisions that are easy to get wrong, each measured in
 * `spec/entry-gate.md`:
 *
 *   - band widths are FRACTIONS on this op (`band.long = 0.02` is 2%), while the
 *     settings carry percents; divide by 100 here and nowhere else;
 *   - `liqSizeMode: "both"` is refused by the core, so the caller collapses it to
 *     `percentile` before sending (entry-gate, "What the probes settled");
 *   - `contextKey` and `botId` are both the bot id, not the account (:9874);
 *   - a band that is not ready sends `vwap: null` and `mark: 0` (:9859), which is
 *     a decision the core words, not a malformed request.
 */
export function triggerRequest(input: TriggerRequestInput): Record<string, unknown> {
  const { botId, symbol, print, band, entry, now } = input;
  const ready = band ? bandIsReady(band, entry, now) : false;
  const vwap = ready ? band?.vwap ?? null : null;
  const mark = vwap === null ? 0 : Number(input.marks[symbol] ?? 0);
  const cfgKey = band?.cfgKey ?? "";
  return {
    contextKey: botId,
    botId,
    symbol,
    configRevision: cfgKey,
    inputRevision: band ? `${cfgKey}@${band.computedAt}` : "no-band",
    // The fixture family sets this to the band's computedAt (trigger-band-cold:
    // observedAtMs 1700000000000 with the same computedAt), so the rebuild does.
    observedAtMs: band?.computedAt ?? now,
    side: print.side,
    sizeUsd: print.sizeUsd,
    minLiqUsd: entry.minLiqUsd,
    liqSizeMode: entry.liqSizeMode === "both" ? "percentile" : entry.liqSizeMode,
    liqSizePercentile: entry.liqSizePercentile,
    // Open: the percentile table (spec/bot-liq-scalper.md §1.4, /api/liq/percentiles)
    // has no reader in this slice, so the threshold is always null. In percentile
    // mode the core then refuses with "No liquidation size history for this pair
    // yet", which is the safe answer rather than a floor invented here.
    liqSizeThreshold: null,
    band: ready
      ? {
          ready: true,
          long: entry.longBandPct / 100,
          short: entry.shortBandPct / 100,
          candles: band?.candles ?? 0,
          target: band?.target ?? 0,
        }
      : band
        ? { ready: false, long: entry.longBandPct / 100, short: entry.shortBandPct / 100, candles: band.candles, target: band.target }
        : null,
    // We can always measure the band's age, so the probe is wired (§2.4).
    staleWired: true,
    staleReason: band?.staleReason ?? null,
    vwap,
    mark,
  };
}

/**
 * `ready = record.ready && cfgKey matches && now - computedAt <= RX` (§2.3).
 *
 * The key half is the record's own: this slice has no resolver for the eight
 * inputs, so there is no second key to compare against and a record is trusted
 * about its own key. The age half is recomputed because nobody else re-evaluates
 * a record between cache writes.
 */
function bandIsReady(band: BandRecord, entry: EntrySettings, now: number): boolean {
  if (!band.ready) return false;
  const age = now - band.computedAt;
  if (!Number.isFinite(age) || age < 0) return false;
  return age <= bandStaleWindowMs(entry);
}

/** `RX(refreshMs) = max(3 x tfMs, 15 min)` (§2.3). */
function bandStaleWindowMs(entry: EntrySettings): number {
  return Math.max(BAND_STALE_CANDLES * timeframeMs(entry.vwmaTimeframe), BAND_STALE_FLOOR_MS);
}

/** `1m`/`5m`/`1h`/`4h`/`1d` to milliseconds. An unreadable span falls back to 1m. */
function timeframeMs(text: string): number {
  const match = /^(\d+)\s*([mhd])$/i.exec(String(text ?? "").trim());
  if (!match) return 60_000;
  const unit = match[2].toLowerCase();
  const size = Number(match[1]);
  const factor = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  return size * factor;
}

/* -------------------------------------------------------------------------- */
/* The tick                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Run exactly one decision tick for one context.
 *
 * Prints are walked oldest first: Open: the ring's iteration order is not
 * recorded, and oldest first means the earliest signal wins and a later print
 * for the same symbol meets the entry the first one produced.
 */
export async function runTick(deps: TickDeps, snapshot: TickSnapshot): Promise<TickOutcome> {
  const clock = deps.now ?? Date.now;
  const monotonicClock = deps.monotonicNow ?? (() => performance.now());
  // File snapshots have no producer clock. Anchor them once on arrival too,
  // so time spent deciding earlier prints does not extend their budget.
  const tickStarted = clock();
  const tickStartedMono = monotonicClock();
  const log = deps.log ?? ((line: string) => console.log(line));
  const attempts: TickAttempt[] = [];
  const deals: DealRow[] = [];
  const outcome = (considered: number): TickOutcome => ({
    context: deps.context,
    botId: deps.botId,
    considered,
    attempts,
    deals,
  });

  const entry = readEntrySettings(deps.settings, deps.context);
  if (!entry) {
    log(`[tick] ${deps.context}/${deps.botId}: the context is not in the settings document, so nothing is decided`);
    return outcome(0);
  }

  const claims = deps.claims ?? new PrintClaims();
  const watched = new Set(
    (snapshot.watched.length > 0 ? snapshot.watched : watchedSymbols(entry)).map(normaliseSymbol),
  );
  const volume24h = snapshot.volume24h ?? {};
  const marks = snapshot.marks ?? {};
  const inFlight = new Map<string, LiqSide>();
  let considered = 0;

  for (const print of [...snapshot.prints].sort((left, right) => Number(left.ts) - Number(right.ts))) {
    const symbol = normaliseSymbol(print.symbol);
    if (print.side !== "long" && print.side !== "short") continue;
    const side: LiqSide = print.side;

    // A print for a pair the bot is not watching is counted, not traded (§1.2
    // rule 3); `triggers: false` prints are recorded and never open a deal
    // (§1.2 rule 1). Neither is a decision, so neither is an attempt.
    if (!watched.has(symbol)) continue;
    if (print.triggers === false) continue;

    const now = clock();
    const route = overlayTiming(print);
    if (!route && namesOkxLane(print)) continue;
    const freshAt = route?.freshAt ?? print.ts;
    const expiry = route?.expiresAt ?? print[ENTRY_EXPIRY] ?? printExpiry(freshAt, tickStarted, tickStartedMono);
    const fresh = () => isFreshPrint(freshAt, expiry, clock(), monotonicClock());

    // §1.1: one claim per exact key inside the 60 s window.
    if (!claims.claim(print, now, route !== undefined)) {
      attempts.push({ symbol, side, stage: "duplicate", reason: "the same print was already claimed inside the 60 s window" });
      continue;
    }

    // §1.3: the print's own freshness ceiling, before the gate is asked.
    if (!fresh()) {
      attempts.push({
        symbol,
        side,
        stage: "stale",
        reason:
          Number(freshAt) > now
            ? `the print timestamp ${freshAt} is ahead of the clock ${now}, so freshness cannot be proved`
            : "Liquidation print is no longer fresh",
      });
      continue;
    }

    considered += 1;

    if (deps.botId === TICK_BOT_ID) {
      // A fresh print may wake an existing reservation. It supplies no order
      // decision or booking terms, so current entry gates do not own this read.
      try {
        const recovered = await deps.execution.recoverPositionEntry(
          deps.context, symbol, positionBooking(deps.dataFile), positionBookVerification(deps.dataFile),
        );
        if (recovered) {
          const placed = positionEntryOutcome(recovered, inFlight, log);
          attempts.push({ symbol, side: recovered.receipt.leg, stage: placed.stage, reason: placed.reason });
          if (placed.deal) deals.push(placed.deal);
          continue;
        }
      } catch (error) {
        const placed = positionEntryFailure(error, inFlight, log, `[tick] ${deps.context}/${deps.botId} ${symbol} ${side}`);
        attempts.push({ symbol, side: error instanceof PositionEntryUnbooked ? error.receipt.leg : side,
          stage: placed.stage, reason: placed.reason });
        continue;
      }
    }

    // Keep the turnover observed for this decision across the later policy checks.
    const turnover = volume24h[symbol];
    // Gate A: Node, before the core is asked (§3.1).
    const refusedA = gateA({ entry, symbol, side, paused: snapshot.paused === true, turnover });
    if (refusedA) {
      attempts.push({ symbol, side, stage: "gate-a", reason: refusedA });
      continue;
    }

    // Gate B: the core's verdict (spec/entry-gate.md, the `trigger` ladder).
    const body = triggerRequest({
      context: deps.context,
      botId: deps.botId,
      symbol,
      print,
      band: snapshot.bands[symbol] ?? null,
      entry,
      now,
      marks,
    });

    let reply: Record<string, unknown>;
    try {
      reply = await deps.engine.call<Record<string, unknown>>("trigger", body);
    } catch (error) {
      // A transport failure is not a decision and never becomes one: the link
      // says why, and no order is placed (src/engine/README.md, point 7).
      const reason = `engine unavailable: ${(error as Error)?.message ?? String(error)}`;
      const code = error instanceof EngineTransportError ? ` (${error.code})` : "";
      attempts.push({ symbol, side, stage: "engine", reason: `${reason}${code}` });
      log(`[tick] ${deps.context}/${deps.botId} ${symbol}: ${reason}${code}; no order was placed`);
      // Every remaining print would ask the same dead link, so the tick ends.
      break;
    }

    const verdict = isRecord(reply.verdict) ? reply.verdict : null;
    if (!verdict) {
      // A refusal that is not a decision: `kind: "error"`, or a shape this client
      // does not know (spec/entry-gate.md, "Refusals that are not decisions").
      attempts.push({ symbol, side, stage: "engine", reason: refusalSentence(reply) });
      continue;
    }
    if (verdict.kind !== "enter") {
      // The reason is the sentence the UI shows, so it is copied, not reworded
      // (spec/entry-gate.md: `enteredOn` and `reason` are part of the contract).
      attempts.push({
        symbol,
        side,
        stage: "engine",
        reason:
          typeof verdict.reason === "string"
            ? verdict.reason
            : `the engine answered kind "${String(verdict.kind)}" without a reason`,
      });
      continue;
    }
    if (verdict.side !== "long" && verdict.side !== "short") {
      attempts.push({ symbol, side, stage: "engine", reason: "the engine said enter without a usable side" });
      continue;
    }
    const enteredSide: LiqSide = verdict.side;

    // Settings can publish while the worker is deciding. Re-read bot1's
    // eligibility policy at Gate C (§3.3). The tick still owns its other inputs.
    const isBot1 = deps.botId === TICK_BOT_ID;
    const policy = isBot1 ? readEntrySettings(deps.settings, deps.context) : entry;
    const refusedC = gateC({
      entry,
      symbol,
      side: enteredSide,
      fresh,
      paused: snapshot.paused === true,
      turnover,
    }, policy, isBot1 ? deps.hasScheduledSlot : undefined);
    if (refusedC) {
      attempts.push({ symbol, side: enteredSide, stage: "gate-c", reason: refusedC });
      continue;
    }

    // Gates D, size, order, deal row.
    const placed = await enter({
      deps,
      entry,
      snapshot,
      symbol,
      side: enteredSide,
      turnover,
      now,
      fresh,
      inFlight,
      distPct: numberOf(verdict.distPct),
      enteredOn: typeof verdict.enteredOn === "string" ? verdict.enteredOn : null,
      log,
    });
    attempts.push({ symbol, side: enteredSide, stage: placed.stage, reason: placed.reason });
    if (placed.deal) deals.push(placed.deal);
  }

  return outcome(considered);
}

/* -------------------------------------------------------------------------- */
/* Gate A and Gate C                                                           */
/* -------------------------------------------------------------------------- */

interface GateInput {
  readonly entry: EntrySettings;
  readonly symbol: string;
  readonly side: LiqSide;
  readonly paused: boolean;
  readonly turnover: number | undefined;
}

function entryPolicyRefusal(
  policy: EntrySettings | null, symbol: string, side: LiqSide, turnover: number | undefined,
  hasScheduledSlot?: () => boolean,
): string | null {
  if (!policy) return "Entry context no longer exists";
  if (hasScheduledSlot && !hasScheduledSlot()) return "Scheduled bot slot is no longer enabled";

  // A2: the side filter, applied to the side that would be entered (§5.1).
  if (policy.side !== "both" && policy.side !== side) {
    return policy.side === "long" ? "Longs only (side filter)" : "Shorts only (side filter)";
  }

  // A3: the blacklist.
  if (policy.blacklist.includes(symbol)) return "Blacklisted";

  // A4: a manual pair list.
  if (policy.pairMode === "manual" && !policy.manualPairs.includes(symbol)) return "Not in this bot's pair list";

  // A5 and A6: the volume floor. A5 fails closed when the gate is configured and
  // the 24 h volume is unknown. A7 (a maximum) has no field in the settings this
  // slice reads, so it is not asked: Open: the name of the maximum-volume field.
  // Open: the `$<x>M` rendering of the two numbers; the refusal is right either
  // way, only the digits are ours.
  if (policy.minVolume24hUsd > 0) {
    const volume = Number(turnover);
    if (!Number.isFinite(volume)) return "24h volume unknown — volume gate fails closed";
    if (volume < policy.minVolume24hUsd) {
      return `24h volume $${(volume / 1e6).toFixed(1)}M below min $${(policy.minVolume24hUsd / 1e6).toFixed(1)}M`;
    }
  }
  return null;
}

/**
 * Gate A, in check order (§3.1). A reason from an earlier gate always wins, and
 * each reason is the sentence the feed row shows.
 */
function gateA(input: GateInput, policy: EntrySettings | null = input.entry, hasScheduledSlot?: () => boolean): string | null {
  const { symbol, side, turnover } = input;

  // A1 / D3: the bot is halted.
  if (input.paused) return "Bot is paused — no new entries";

  // A8: the `both` composite sentence needs the percentile table and the dollar
  // floor composed (§3.1 A8). Open: compose it here once a percentile table is
  // wired. Until then `both` is sent as `percentile` and the core refuses with
  // its own percentile sentence, so no entry is possible and no sentence is
  // invented.
  return entryPolicyRefusal(policy, symbol, side, turnover, hasScheduledSlot);
}

/** Gate C repeats Gate A and adds the post-verdict freshness re-check (§3.3). */
function gateC(
  input: GateInput & { readonly fresh: () => boolean }, policy: EntrySettings | null, hasScheduledSlot?: () => boolean,
): string | null {
  const again = gateA(input, policy, hasScheduledSlot);
  if (again) return again;
  if (!input.fresh()) return "Liquidation print is no longer fresh";
  return null;
}

/* -------------------------------------------------------------------------- */
/* Gates D, sizing, the order and the deal row                                 */
/* -------------------------------------------------------------------------- */

interface EnterInput {
  readonly deps: TickDeps;
  readonly entry: EntrySettings;
  readonly snapshot: TickSnapshot;
  readonly symbol: string;
  readonly side: LiqSide;
  readonly now: number;
  readonly turnover: number | undefined;
  readonly fresh: () => boolean;
  readonly inFlight: Map<string, LiqSide>;
  readonly distPct: number | null;
  readonly enteredOn: string | null;
  readonly log: (line: string) => void;
}

interface EnterResult {
  readonly stage: TickStage;
  readonly reason: string;
  readonly deal?: DealRow;
}

/**
 * Everything between a verdict and a booked deal: Gate D in order (§3.4), the
 * configured notional (§2.1 of bot-engine), one order through the execution
 * service, and one open row in this bot's book.
 */
async function enter(input: EnterInput): Promise<EnterResult> {
  const { deps, entry, symbol, side, now, turnover, log } = input;
  const prefix = `[tick] ${deps.context}/${deps.botId}`;
  const fail = (stage: TickStage, reason: string): EnterResult => ({ stage, reason });

  const isRegularPositionEntry = deps.botId === TICK_BOT_ID && entry.tradeMode === "position";
  const book = readDealBook(deps.dataFile, deps.context, deps.botId, { verifyAbsence: isRegularPositionEntry });
  if (book.problems.length > 0) {
    for (const problem of book.problems) log(`${prefix} ${problem.file} ${problem.reason}`);
    // The store tolerates a broken book by serving what it can (spec/deals.md),
    // but an entry is not a read: the counters that keep this bot inside its caps
    // are exactly what a broken book makes unknowable, so nothing is opened.
    return fail("gate-d", "the deal book cannot be read, so capacity cannot be counted and nothing was opened");
  }
  const rows = rawOpen(book);
  const own = rows.filter(isOwnOpen);
  const onSymbol = own.filter((row) => normaliseSymbol(row.symbol) === symbol);

  const market = contextMarket(deps.context);
  // D18: spot is long-only.
  if (market === "spot" && side === "short") {
    return fail("gate-d", "Spot is long-only — a short needs coins you don't own");
  }

  // D19: an opposite side already open on this pair. Whether the venue is one-way
  // is not read here, so the bot's own book is the evidence: Open: the venue's
  // position mode, which the reference reads per market. Refusing is the safe
  // direction, because an entry that the venue treats as a close is not an entry.
  if (onSymbol.some((row) => rowSide(row) !== side)) {
    return fail("gate-d", "One-way market: opposite side already open on this pair");
  }

  // D20: a previous close's cleanup is still pending, keyed `dealId + ":" + side`
  // (§4.3). The `#` suffix of a stacked dealId is not part of the symbol.
  if (pendingCleanupSymbols(book).has(symbol)) {
    return fail("gate-d", "Previous close cleanup is still pending on this pair");
  }

  // D22 / D23: the deal cap for this mode. Position mode is one deal per symbol.
  if (entry.tradeMode === "stacked") {
    // Open: spec/bot-liq-scalper.md §3.4 D22 names a per pair and side cap but
    // spec/bot-config.md does not name the field it reads, so this tick refuses a
    // stacked entry rather than trading without the cap.
    return fail("gate-d", "a stacked entry is refused: the per pair and side cap is not wired in this tick");
  }
  if (onSymbol.length > 0) return fail("gate-d", "Already in position");

  // D24: an entry in flight on this pair.
  if (input.inFlight.has(symbol)) return fail("gate-d", "Entry already in flight");

  // D25: the bot-wide open cap, counting deals and entries in flight (§4.1).
  if (own.length + input.inFlight.size >= entry.maxOpenPairs) return fail("gate-d", "Max pairs open");

  // D26: the symbol is claimed by another bot or grid on this context.
  const claimed = claimElsewhereReason(deps, symbol);
  if (claimed) return fail("gate-d", claimed);

  // D27: the per-side cap, `maxLong`/`maxShort` first, then `maxPerSide` (§4.1).
  const sideCap = side === "long" ? entry.maxLong ?? entry.maxPerSide : entry.maxShort ?? entry.maxPerSide;
  const sideCount =
    own.filter((row) => rowSide(row) === side).length +
    [...input.inFlight.values()].filter((value) => value === side).length;
  if (sideCount >= sideCap) return fail("gate-d", side === "long" ? "Max longs open" : "Max shorts open");

  // D32: the entry cooldown, measured open to open (§4.2).
  const cooldown = cooldownReason(entry, book.document.lastNewEntryAt, input.inFlight.size > 0, deps.now?.() ?? Date.now());
  if (cooldown) return fail("gate-d", cooldown);

  // Open: D4-D17 (provider, leverage cap, volatility, funding, market cap, ATR
  // plans) and D31 (SL cooldown) read sources this slice has no reader for. They
  // are named here rather than guessed: an unasked gate is visible, an invented
  // pass is not. D33 is marketplace-only and this bot is not a copy; D34 is a
  // shutdown state the scheduler owns.

  const accountId = ExecutionService.accountOfContext(deps.context);
  let adapter: VenueAdapter;
  try {
    adapter = deps.execution.venue(accountId);
    const targets = (await adapter.instruments()).filter((instrument) => instrument.symbol === symbol);
    if (targets.length !== 1 || targets[0].market !== market) {
      return fail("submit", `${adapter.venue}: ${symbol} is not a verified ${market} instrument for ${deps.context}`);
    }
  } catch (error) {
    const reason = (error as Error)?.message ?? String(error);
    return fail("submit", reason);
  }

  // The notional the bot is configured for (§2.1 of bot-engine).
  let quote: number;
  try {
    quote = await configuredQuote(entry, adapter);
  } catch (error) {
    return fail("size", (error as Error)?.message ?? String(error));
  }
  if (!(quote > 0)) return fail("size", `the configured entry size is ${quote}, so no order was sent`);

  // The live price is the one the request carried; the core already refused a
  // non-positive mark, so a missing one here is a fact about this snapshot.
  const mark = Number(input.snapshot.marks?.[symbol] ?? 0);
  if (!(mark > 0)) return fail("size", "No live price for symbol");

  // The service prices a base quantity, so the notional is converted at the mark.
  // Open: the reference's `marketByQuote` lets the adapter derive the base from
  // the quote; the service's `TicketRequest` takes base units, and converting
  // here is the same arithmetic the adapter would do, at the mark the request
  // already used.
  let qty = quote / mark;
  const rules = await adapter.marketRules(symbol).catch(() => null);
  if (rules) {
    // Floor, never round: the order may come out smaller than the configured
    // notional, never larger. The step is the venue's published one, and the same
    // step `service.plan` stages against (spec/execution.md 7.3).
    const step = rules.marketQtyStep && rules.marketQtyStep > 0 ? rules.marketQtyStep : rules.qtyStep;
    qty = stepFloor(step, decimalCountOfStep(step), qty);
    const notional = qty * mark;
    const tooSmall =
      !(qty > 0) ||
      (rules.minQty > 0 && qty < rules.minQty) ||
      (rules.minNotional !== null && rules.minNotional > 0 && notional < rules.minNotional);
    if (tooSmall) {
      // Open: spec/execution.md has no sentence for a configured size that floors
      // below the venue's own minimum; ours says what happened and sends nothing.
      return fail("size", `${symbol}: ${quote} of notional floors to ${qty} at ${mark}, below the venue's minimum, so no order was sent`);
    }
  }

  const clientId = mintClientId("en", botNumber(deps.botId), now);
  const ticket = {
    symbol,
    side: side === "long" ? ("buy" as const) : ("sell" as const),
    positionSide: side,
    type: "market" as const,
    qty,
  };

  let plan;
  try {
    plan = await deps.execution.plan(accountId, ticket, clientId);
  } catch (error) {
    if (error instanceof ExecutionRefusal) return fail("submit", error.message);
    return fail("submit", (error as Error)?.message ?? String(error));
  }

  const staleReason = "Liquidation print is no longer fresh";
  if (!input.fresh()) return fail("stale", staleReason);
  // Planning and adapter preparation can each outlast the published policy.
  const currentPolicyRefusal = () => deps.botId === TICK_BOT_ID
    ? entryPolicyRefusal(readEntrySettings(deps.settings, deps.context), symbol, side, turnover, deps.hasScheduledSlot)
    : null;
  const refused = currentPolicyRefusal();
  if (refused) return fail("submit", refused);
  const beforeSend = () => {
    if (!input.fresh()) throw new ExecutionRefusal(409, staleReason);
    const refused = currentPolicyRefusal();
    if (refused) throw new ExecutionRefusal(409, refused);
  };
  if (isRegularPositionEntry) {
    try {
      const result = await deps.execution.submitPositionEntry(deps.context, market, plan, {
        openedAt: now,
        enteredOnPct: input.distPct,
        enteredOn: input.enteredOn,
        entrySizeUsd: quote,
        leverage: entry.leverage,
        takerFeePct: entry.takerFeePct,
        bookExisted: book.exists,
      }, positionBooking(deps.dataFile), beforeSend);
      return positionEntryOutcome(result, input.inFlight, log);
    } catch (error) {
      return positionEntryFailure(error, input.inFlight, log, `${prefix} ${symbol} ${side}`);
    }
  }

  let submitted;
  try {
    // The hold, the client id and the read back are the service's (§8.3-8.5); a
    // refusal here is definite, ambiguous or held, and every one of them means no
    // deal row.
    submitted = await deps.execution.submit(accountId, ticket, plan, { beforeSend });
  } catch (error) {
    const reason = error instanceof ExecutionRefusal ? error.message : (error as Error)?.message ?? String(error);
    log(`${prefix} ${symbol} ${side} order refused: ${reason}`);
    return fail("submit", reason);
  }

  const filled = submitted.reconciliation.state;
  if (!(filled.filledBase > 0)) {
    // spec/bot-engine.md §1.4: a deal is open (S1) only after the main fill, so an
    // acknowledgement with no fill is a pending entry, not a deal. Open: the
    // pending-entry record (S0) is not modelled in this slice; the position is
    // unmanaged until a fill read finds it, and the log says so.
    const reason = `${adapter.venue}: order ${submitted.orderId} was acknowledged but no fill was read, so no deal was booked`;
    log(`${prefix} ${symbol} ${side} ${reason}`);
    return fail("fill", reason);
  }

  const filledQuote = filled.filledQuote > 0 ? filled.filledQuote : qty * (filled.avgPrice || mark);
  const avgEntry = filled.avgPrice > 0 ? filled.avgPrice : filledQuote / filled.filledBase;
  const dealId =
    entry.tradeMode === "stacked"
      ? `${symbol}#${(rows.length + 1).toString(36)}${now.toString(36).slice(-5)}`
      : symbol;

  // The row is the product's (spec/bot-engine.md §1.2): the state flags are
  // orthogonal, and `isOpen` is true only because a fill was just read.
  const row: DealRow = {
    dealId,
    symbol,
    openedAt: now,
    enteredOnPct: input.distPct,
    leverage: entry.leverage,
    state: {
      side,
      isOpen: true,
      baseSize: filled.filledBase,
      quoteSpent: entryBasis(filledQuote, side, entry.takerFeePct),
      avgEntry,
      filledSos: 0,
      nextLevelIndex: 0,
      levelArmed: false,
      realizedPnl: 0,
      tpArmed: false,
      tpPeak: 0,
      openedAtSource: "tick",
      openedWith: {
        orderId: submitted.orderId,
        clientId: submitted.clientId,
        venue: adapter.venue,
        entrySizeUsd: quote,
        leverage: entry.leverage,
        takerFeePct: entry.takerFeePct,
      },
    },
  };

  const open = [...rows, row];
  // `noteNewEntry` advances a running maximum on a successful open.
  const last = Number(book.document.lastNewEntryAt);
  book.document.lastNewEntryAt = Math.max(Number.isFinite(last) ? last : 0, now);
  try {
    writeDealBook(book, { open });
  } catch (error) {
    const reason = `${adapter.venue}: order ${submitted.orderId} is live but the deal book could not be written (${(error as Error)?.message ?? String(error)})`;
    log(`${prefix} ${symbol} ${side} ${reason}`);
    return { stage: "entered", reason, deal: row };
  }

  input.inFlight.set(symbol, side);
  log(
    `${prefix} entered ${symbol} ${side} ${filled.filledBase} @ ${avgEntry} ` +
      `(order ${submitted.orderId}, deal ${dealId}${input.enteredOn ? `, ${input.enteredOn}` : ""})`,
  );
  return {
    stage: "entered",
    reason: input.enteredOn ?? `entered ${symbol} ${side} ${filled.filledBase}`,
    deal: row,
  };
}

function positionRow({ symbol, clientId, orderId, venue, leg, fill, terms }: PositionEntryReceipt): DealRow {
  return {
    dealId: symbol,
    symbol,
    openedAt: terms.openedAt,
    enteredOnPct: terms.enteredOnPct,
    leverage: terms.leverage,
    state: {
      side: leg,
      isOpen: true,
      baseSize: fill.base,
      quoteSpent: entryBasis(fill.quote, leg, terms.takerFeePct),
      avgEntry: fill.avgPrice,
      filledSos: 0,
      nextLevelIndex: 0,
      levelArmed: false,
      realizedPnl: 0,
      tpArmed: false,
      tpPeak: 0,
      openedAtSource: "tick",
      openedWith: { orderId, clientId, venue, entrySizeUsd: terms.entrySizeUsd,
        leverage: terms.leverage, takerFeePct: terms.takerFeePct },
    },
  };
}

function positionBooking(dataFile: string) {
  return (receipt: PositionEntryReceipt) => {
    const row = positionRow(receipt);
    if (!Number.isFinite(row.state.quoteSpent)) throw new Error("the original fee basis cannot be represented");
    return bookPositionFill(dataFile, {
      context: receipt.context, botId: receipt.botId, exists: receipt.terms.bookExisted,
    }, row);
  };
}

function positionBookVerification(dataFile: string) {
  return (receipt: PositionEntryReceipt) => {
    const row = positionRow(receipt);
    if (!Number.isFinite(row.state.quoteSpent)) return false;
    return verifyBookedPositionFill(dataFile, {
      context: receipt.context, botId: receipt.botId, exists: receipt.terms.bookExisted,
    }, row);
  };
}

function positionEntryOutcome(
  { receipt, booking, cleanupPending }: PositionEntryResult,
  inFlight: Map<string, LiqSide>, log: (line: string) => void,
): EnterResult {
  const { symbol, leg, orderId, clientId, terms, fill } = receipt;
  inFlight.set(symbol, leg);
  const description = booking === "already-booked" ? `order ${orderId} was already booked` :
    terms.enteredOn ?? `entered ${symbol} ${leg} ${fill.base}`;
  const cleanup = cleanupPending ? `; reservation cleanup pending for client ${clientId}` : "";
  const prefix = `[tick] ${receipt.context}/${receipt.botId}`;
  if (booking === "booked") {
    log(`${prefix} entered ${symbol} ${leg} ${fill.base} @ ${fill.avgPrice} ` +
      `(order ${orderId}, deal ${symbol}${terms.enteredOn ? `, ${terms.enteredOn}` : ""})${cleanup}`);
  } else if (cleanupPending) {
    log(`${prefix} ${description}${cleanup}`);
  }
  const reason = description + cleanup;
  return { stage: "entered", reason, ...(booking === "booked" ? { deal: positionRow(receipt) } : {}) };
}

function positionEntryFailure(
  error: unknown, inFlight: Map<string, LiqSide>, log: (line: string) => void, prefix: string,
): EnterResult {
  const reason = (error as Error)?.message ?? String(error);
  if (error instanceof PositionEntryUnbooked) {
    inFlight.set(error.receipt.symbol, error.receipt.leg);
    log(`[tick] ${error.receipt.context}/${error.receipt.botId} ${reason}`);
    return { stage: "fill", reason };
  }
  log(`${prefix} order refused: ${reason}`);
  return { stage: "submit", reason };
}

/**
 * The configured notional (§2.1 of bot-engine):
 *
 *     g = entry.entrySizeUsd
 *     if sizeType === "percent": g = equity * entry.entrySizeUsd / 100, and an
 *     unknown balance refuses with the product's own sentence.
 */
async function configuredQuote(entry: EntrySettings, adapter: VenueAdapter): Promise<number> {
  if (entry.sizeType !== "percent") return entry.entrySizeUsd;
  const usage = await adapter.balances();
  const equity = usage.equityUsd;
  if (!(typeof equity === "number" && equity > 0)) {
    throw new TickRefusal("wallet balance unknown — percent-sized entry refused");
  }
  return (equity * entry.entrySizeUsd) / 100;
}

/**
 * The fee-adjusted basis (§2.1): a long starts with a slightly worse cost basis
 * and a short with a slightly better one, and realised P&L inherits that.
 */
function entryBasis(quote: number, side: LiqSide, takerFeePct: number): number {
  const fee = (quote * takerFeePct) / 100;
  return side === "short" ? quote - fee : quote + fee;
}

/** `cooldown-entry`: off, elapsed, in flight, invalid, and the boundary (§4.2). */
function cooldownReason(
  entry: EntrySettings,
  lastNewEntryAt: unknown,
  inFlight: boolean,
  now: number,
): string | null {
  if (entry.minEntryIntervalSec === null) {
    return (
      'Entry cooldown: the saved "Minimum time between new entries" is not a valid number of seconds; ' +
      "no new entry until it is corrected"
    );
  }
  if (inFlight) return "Entry cooldown: another new entry from this bot is still being placed";
  if (entry.minEntryIntervalSec === 0) return null;
  const last = Number(lastNewEntryAt);
  if (!Number.isFinite(last) || last <= 0) return null;
  const elapsed = now - last;
  const intervalMs = entry.minEntryIntervalSec * 1000;
  if (elapsed >= intervalMs) return null;
  return `Entry cooldown: next entry allowed in ${formatDuration(intervalMs - elapsed)}.`;
}

/** `fmtDuration` (spec/strategy.md): Ns under a minute, Nm under an hour, Nh[ Mm]. */
export function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000 + 0.5);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/* -------------------------------------------------------------------------- */
/* Book helpers                                                                */
/* -------------------------------------------------------------------------- */

/** The raw `open` array, so a rewrite carries rows this store would filter out. */
function rawOpen(book: DealBook): DealRow[] {
  const open = book.document.open;
  return Array.isArray(open) ? (open as DealRow[]) : [];
}

/**
 * Whether a row consumes this bot's capacity (§4.1): `isOpen !== false`, not
 * `=== true`, so a row with no flag counts as open, and a marketplace copy does
 * not consume local capacity.
 */
function isOwnOpen(row: DealRow): boolean {
  if (row.marketplaceOwner) return false;
  const state = row.state as DealRow | undefined;
  return state?.isOpen !== false;
}

function rowSide(row: DealRow): LiqSide {
  const state = row.state as DealRow | undefined;
  return String(state?.side ?? "long") === "short" ? "short" : "long";
}

/**
 * D26: another bot or grid on this context holds an open deal on the symbol.
 *
 * A book that cannot be read makes the claim unknowable, and an unknown claim is
 * a refusal: opening a symbol another bot believes it owns is the failure this
 * gate exists to prevent.
 */
function claimElsewhereReason(deps: TickDeps, symbol: string): string | null {
  for (const other of dealBotIds(deps.dataFile, deps.context)) {
    if (other === deps.botId) continue;
    const book = readDealBook(deps.dataFile, deps.context, other);
    if (book.problems.length > 0) {
      return `${book.path} cannot be read, so whether ${symbol} is claimed by ${other} is unknown and nothing was opened`;
    }
    if (rawOpen(book).some((row) => isOwnOpen(row) && normaliseSymbol(row.symbol) === symbol)) {
      return "Symbol held by another bot/grid";
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function normaliseSymbol(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

/** Keep the market named by the context when verifying the execution target. */
export function contextMarket(context: string): string {
  const separator = context.lastIndexOf(":");
  return separator < 0 ? "futures" : context.slice(separator + 1).toLowerCase();
}

/** `Bot1` -> 1, for the `LQ<bot>-<kind>-...` client id (spec/execution.md 8.2). */
function botNumber(botId: string): number {
  const match = /(\d+)/.exec(botId);
  return match ? Number(match[1]) : 0;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function numberOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The core's own sentence for a reply that carried no verdict. */
function refusalSentence(reply: Record<string, unknown>): string {
  for (const key of ["message", "detail", "reason"] as const) {
    if (typeof reply[key] === "string" && reply[key]) return reply[key] as string;
  }
  return "the engine answered without a verdict";
}
