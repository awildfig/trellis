/**
 * The band warm loop: the clock under the band cache.
 *
 * `BandCache` knows what a band is; this worker knows when to ask for one. It is
 * the same split the tick loop has (`runtime/scheduler.ts`): the cache is pure
 * enough to test without a timer, and the loop is the only thing a flag starts.
 *
 * The loop is serial and capped per pass on purpose. A venue answers a few dozen
 * kline requests a second at best, and a warm pass that fires all 600 pairs at
 * once is how an install gets rate-limited on its first boot. Four pairs a pass,
 * one pass a second, is a full universe in about two and a half minutes - inside
 * the five-minute refresh window, with room for the failures.
 *
 * Off unless `CURRENTS_BANDS=1`. With the flag unset nothing here is constructed, so
 * the corpus, every test and a fresh install keep the literal zeros they were
 * verified against.
 */

import { BandCache, DEFAULT_MAX_CANDLES, type BandRecord } from "../engine/bands/cache.ts";
import type { EngineClient } from "../engine/index.ts";
import type { CandleFetcher } from "../engine/bands/cache.ts";

type Row = Record<string, any>;

export interface BandWorkerOptions {
  readonly engine: EngineClient;
  readonly fetchCandles: CandleFetcher;
  /** The context's settings document, read fresh on every pass. */
  readonly settingsFor: () => Row | undefined;
  readonly botId?: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** Pairs warmed per pass. */
  readonly maxPerPass?: number;
  /** How often the pass runs. */
  readonly intervalMs?: number;
  readonly maxCandles?: number;
}

export class BandWorker {
  readonly cache: BandCache;
  private readonly settingsFor: () => Row | undefined;
  private readonly log: (line: string) => void;
  private readonly maxPerPass: number;
  private readonly intervalMs: number;
  private readonly clock: () => number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  private passes = 0;
  private lastError: string | null = null;

  constructor(options: BandWorkerOptions) {
    this.settingsFor = options.settingsFor;
    this.log = options.log ?? ((line) => console.log(line));
    this.maxPerPass = Math.max(1, options.maxPerPass ?? 4);
    this.intervalMs = Math.max(250, options.intervalMs ?? 1_000);
    this.clock = options.now ?? (() => Date.now());
    this.cache = new BandCache({
      engine: options.engine,
      fetchCandles: options.fetchCandles,
      botId: options.botId ?? "bot1",
      now: options.now,
      log: this.log,
      maxCandles: options.maxCandles ?? maxCandlesFromEnv(),
    });
  }

  get lastFailure(): string | null {
    return this.lastError;
  }

  get completedPasses(): number {
    return this.passes;
  }

  /** The records a tick reads. Safe before the first pass. */
  snapshot(): Record<string, BandRecord> {
    return this.cache.snapshot();
  }

  /** Start warming. Idempotent; the first pass runs immediately. */
  start(watchedFor: () => readonly string[]): void {
    if (this.timer) return;
    this.stopped = false;
    const pass = async (): Promise<void> => {
      if (this.running || this.stopped) return;
      this.running = true;
      try {
        const settings = this.cache.syncConfig(this.settingsFor());
        const watched = watchedFor();
        if (settings.refusal || settings.targetRefusal) {
          // One line per pass would be a flood; the sentence is already on every
          // record the UI reads, and the cache reports a key change once.
          return;
        }
        if (watched.length === 0) return;
        await this.cache.warmDue(watched, this.maxPerPass);
        this.passes += 1;
      } catch (error) {
        // A warm pass that throws is a bug in the cache, not a market event: it
        // is reported once and the clock keeps running.
        this.lastError = (error as Error)?.message ?? String(error);
        this.log(`[bands] pass failed: ${this.lastError}`);
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => {
      void pass();
    }, this.intervalMs);
    this.timer.unref?.();
    void pass();
    this.log(`[bands] warm loop started: ${this.maxPerPass} pair(s) every ${this.intervalMs} ms`);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/** `CURRENTS_BANDS=1` switches the loop on. Anything else leaves it off. */
export function bandsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CURRENTS_BANDS ?? "").trim() === "1";
}

/** `CURRENTS_BANDS_MAX_CANDLES` raises the per-pair window cap on a big machine. */
export function maxCandlesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CURRENTS_BANDS_MAX_CANDLES ?? "").trim();
  const value = Number(raw);
  return Number.isFinite(value) && value >= 50 ? Math.floor(value) : DEFAULT_MAX_CANDLES;
}

/** `CURRENTS_BANDS_PER_PASS` trades boot latency for venue pressure. */
export function perPassFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CURRENTS_BANDS_PER_PASS ?? "").trim();
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 4;
}
