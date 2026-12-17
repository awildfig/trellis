/**
 * The opt-in tick loop.
 *
 * `runTick` decides one context once; something has to call it on a clock. This
 * file is that caller, and it is deliberately the only thing `TRELLIS_TICK_MS`
 * starts: with the variable unset the server places no orders on its own.
 *
 * What the loop does not own is the market data. A tick is handed a snapshot,
 * and the snapshot comes from a source. There are three: the default, which
 * answers with nothing so a server with no feed decides nothing; the ring
 * (`ringSnapshotSource`), which is what a live feed uses; and a file
 * (`fileSnapshotSource`), for an install pointed at a local venue.
 *
 * `TRELLIS_TICK_SIGNAL_FILE` is the one source an install can select without a feed
 * worker: a JSON document in the shape of `TickSnapshot`, re-read on every tick.
 * It exists so an install can be driven end to end by a test or by an operator
 * pointing it at a local venue; with the variable unset
 * the loop keeps the empty default and decides nothing.
 *
 * The loop never overlaps itself: a slow venue call makes the next interval
 * late, not concurrent, so two ticks cannot both find the same symbol empty.
 */

import { botsHalted } from "./bot-safety.ts";
import { readFileSync } from "node:fs";
import type { EngineClient } from "../engine/index.ts";
import type { ExecutionService } from "../execution/service.ts";
import type { ContextSettingsPublished, Settings } from "../state/store.ts";
import type { LiqRing } from "../feed/ring.ts";
import { manualPairs } from "../feed/universe.ts";
import { LiqOverlay, selectedLiqSources } from "./liq-overlay.ts";
import { contextMarket, PrintClaims, TICK_BOT_ID, runTick, type TickSnapshot } from "./tick.ts";

export interface TickSourceInput {
  readonly context: string;
  readonly botId: string;
  readonly settings: Settings;
  readonly now: number;
  readonly monotonicNow?: number;
}

/** Where one context's current facts come from. Empty by default, by design. */
export type TickSource = (input: TickSourceInput) => TickSnapshot | Promise<TickSnapshot>;

export interface TickSchedulerOptions {
  readonly tickMs: number;
  readonly settings: Settings;
  readonly dataFile: string;
  readonly engine: Pick<EngineClient, "call">;
  readonly execution: ExecutionService;
  readonly source?: TickSource;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly log?: (line: string) => void;
}

export interface TickScheduler {
  stop(): void;
  /** Ticks that ran to completion, across every context. */
  readonly ticks: number;
  /** The last failure, or null. A failure never stops the loop. */
  readonly lastError: string | null;
}

/** With no source and no feed: a tick with no facts decides nothing. */
const EMPTY_SNAPSHOT: TickSnapshot = { watched: [], prints: [], bands: {} };

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * A snapshot from a JSON file, for an install pointed at a local venue.
 *
 * The file is the `TickSnapshot` shape itself: `watched`, `prints`, `bands`,
 * and optionally `marks`, `volume24h` and `paused`. It is re-read on every tick
 * so a producer can replace it without restarting the loop, and a file that is
 * missing, half-written or malformed is an empty snapshot with one log line per
 * distinct problem — never a throw, because a tick that throws must not stop the
 * clock.
 */
export function fileSnapshotSource(path: string, log: (line: string) => void = () => {}): TickSource {
  let lastProblem = "";
  return () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      const problem = (error as Error)?.message ?? String(error);
      if (problem !== lastProblem) {
        log(`[tick] signal file ${path} has no usable snapshot: ${problem}; this tick decides nothing`);
        lastProblem = problem;
      }
      return EMPTY_SNAPSHOT;
    }
    lastProblem = "";
    if (!isRecord(parsed)) return EMPTY_SNAPSHOT;
    return {
      watched: Array.isArray(parsed.watched) ? parsed.watched.map((value) => String(value)) : [],
      prints: Array.isArray(parsed.prints) ? (parsed.prints as unknown as TickSnapshot["prints"]) : [],
      bands: isRecord(parsed.bands) ? (parsed.bands as TickSnapshot["bands"]) : {},
      ...(isRecord(parsed.marks) ? { marks: parsed.marks as Record<string, number> } : {}),
      ...(isRecord(parsed.volume24h) ? { volume24h: parsed.volume24h as Record<string, number> } : {}),
      ...(parsed.paused === true ? { paused: true } : {}),
    };
  };
}


/** Resolve manual pairs and auto universe facts through the same path for every consumer. */
export function contextWatchList(
  settings: Settings, context: string, universe: readonly string[] = [],
): readonly string[] {
  const document = settings.contexts?.[context];
  if (!document) return [];
  return manualPairs({
    ...document,
    universalBlacklist: document.universalBlacklist ?? settings.universalBlacklist,
  }) ?? universe;
}

interface RingSnapshotSource {
  (input: TickSourceInput): TickSnapshot;
  readonly settingsPublished: ContextSettingsPublished;
}

/** The install-wide feed supplies candidates. Each context owns its routing and pending groups. */
export function ringSnapshotSource(
  feed: () => { readonly ring: LiqRing } | null,
  options: {
    readonly venue?: (context: string) => string | undefined;
    /** The universe worker's auto watch list for this context. */
    readonly watched?: (context: string) => readonly string[];
    /** The band cache's records for this context, keyed by symbol. */
    readonly bands?: (context: string) => TickSnapshot["bands"];
    readonly marks?: (context: string) => Readonly<Record<string, number>>;
    /** 24 h turnover per symbol, for Gate A's volume floor. */
    readonly volume24h?: (context: string) => Readonly<Record<string, number>>;
  } = {},
): RingSnapshotSource {
  const overlays = new Map<string, LiqOverlay>();
  let previousRing: LiqRing | undefined;

  function currentRing(): LiqRing | undefined {
    const ring = feed()?.ring;
    if (ring !== previousRing) {
      overlays.clear();
      previousRing = ring;
    }
    return ring;
  }

  function sourcesFor(context: string, document: Settings | undefined): string[] {
    if (!document) return [];
    const configured = document.entry?.liqSources;
    return selectedLiqSources(configured, contextMarket(context), Array.isArray(configured) ? undefined : options.venue?.(context));
  }

  const settingsPublished: ContextSettingsPublished = (previous, current) => {
    const ring = currentRing();
    if (!ring) return;
    // Publish after the synchronous settings commit, before the next feed event can run.
    const sequence = ring.latestEntrySequence;
    for (const [context, overlay] of overlays) {
      const before = previous?.[context];
      const after = current?.[context];
      if (Boolean(before) === Boolean(after) && before?.entry?.liqSources === after?.entry?.liqSources) continue;
      try {
        overlay.publishSelection(sourcesFor(context, before), sourcesFor(context, after), sequence);
      } catch {
        // If the venue default cannot be resolved, keep the usual read-time reset.
        overlay.invalidatePublication();
      }
    }
  };

  function snapshot(input: TickSourceInput): TickSnapshot {
    const ring = currentRing();
    const { context, settings } = input;
    const document = settings.contexts?.[context];
    if (!ring || !document) return EMPTY_SNAPSHOT;
    const sources = sourcesFor(context, document);
    const watched = contextWatchList(settings, context, options.watched?.(context));
    let overlay = overlays.get(context);
    if (!overlay) overlays.set(context, overlay = new LiqOverlay());
    const prints = overlay.read(ring, sources, watched, input.now, input.monotonicNow ?? performance.now());
    return {
      watched,
      prints,
      bands: options.bands?.(input.context) ?? {},
      ...(options.marks ? { marks: options.marks(input.context) } : {}),
      ...(options.volume24h ? { volume24h: options.volume24h(input.context) } : {}),
    };
  }
  return Object.assign(snapshot, { settingsPublished });
}
/**
 * Start the loop. `tickMs` has already been validated by the caller, because a
 * boot that refuses is the caller's job (`src/env.ts`).
 */
export function startTickScheduler(options: TickSchedulerOptions): TickScheduler {
  const log = options.log ?? ((line: string) => console.log(line));
  const source = options.source ?? (() => EMPTY_SNAPSHOT);
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  // File snapshots have no context identity. Claim them once across the loop;
  // routed signals already have distinct object identities per context.
  const claims = new PrintClaims();
  let ticks = 0;
  let lastError: string | null = null;
  let running = false;
  let stopped = false;

  async function tickOnce(): Promise<void> {
    if (running || stopped) return;
    running = true;
    try {
      for (const context of contextsToTick(options.settings)) {
        if (stopped) return;
        try {
          const snapshot = await source({
            context, botId: TICK_BOT_ID, settings: options.settings, now: now(), monotonicNow: monotonicNow(),
          });
          const outcome = await runTick(
            {
              context,
              botId: TICK_BOT_ID,
              settings: options.settings,
              dataFile: options.dataFile,
              engine: options.engine,
              execution: options.execution,
              log,
              claims,
              now,
              monotonicNow,
              // Stop all bots, pressed after this tick began, also stops this entry.
              hasScheduledSlot: () => !botsHalted(options.settings) && hasEnabledBot1Slot(options.settings.contexts?.[context]),
            },
            snapshot,
          );
          // A tick that entered nothing is not worth a line per second; the
          // decisions live in `outcome.attempts` for whoever wants them.
          if (outcome.deals.length > 0) {
            log(`[tick] ${context}/${TICK_BOT_ID}: ${outcome.deals.length} deal(s) opened`);
          }
        } catch (error) {
          // A tick that throws is a bug, not a market event: report it, keep the
          // clock running, and never let one context stop another.
          lastError = (error as Error)?.message ?? String(error);
          log(`[tick] ${context}/${TICK_BOT_ID} failed: ${lastError}`);
        }
      }
      ticks += 1;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => {
    void tickOnce();
  }, options.tickMs);
  // A loop must not be the reason a process will not exit.
  timer.unref?.();

  log(`[tick] loop started: every ${options.tickMs} ms`);

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    get ticks() {
      return ticks;
    },
    get lastError() {
      return lastError;
    },
  };
}

function hasEnabledBot1Slot(document: Settings | null | undefined): boolean {
  const slot = document?.botSlots?.[TICK_BOT_ID];
  return Boolean(slot) && slot.enabled !== false;
}

/**
 * The contexts this loop ticks: every context with a `bot1` slot that is not
 * switched off (one `liq-scalper` per context, slot `bot1`; D3 refuses entries
 * for a paused bot, so the loop skips it rather than asking).
 */
export function contextsToTick(settings: Settings): string[] {
  const contexts = settings?.contexts;
  if (!contexts || typeof contexts !== "object") return [];
  if (botsHalted(settings)) return []; // Stop all bots
  return Object.keys(contexts).filter((id) => hasEnabledBot1Slot(contexts[id]));
}
