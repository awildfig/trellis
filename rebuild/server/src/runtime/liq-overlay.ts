import { BYBIT_LIQ_SOURCE, LIQ_SOURCE_CATALOGUE } from "../feed/liq.ts";
import { ENTRY_EXPIRY, isFreshPrint } from "../feed/freshness.ts";
import { isOkxLane, normaliseBase, splitVenueSymbol, type EntryCandidate, type LiqRing } from "../feed/ring.ts";
import type { LiqPrint } from "./tick.ts";

const WINDOW_MS = 1_000;
const GRACE_MS = 400;
const LANES = new Set(LIQ_SOURCE_CATALOGUE.map(({ id }) => id));

/** Real-context defaults and the regular overlay's closed source vocabulary (spec/liq-feeds.md). */
export function selectedLiqSources(configured: unknown, market: string, venue?: string): string[] {
  if (Array.isArray(configured)) {
    const selected = [...new Set(configured.filter((lane): lane is string => LANES.has(lane)))];
    return selected.length ? selected : [BYBIT_LIQ_SOURCE];
  }
  if (market === "usdc") return [BYBIT_LIQ_SOURCE, "bybit-usdc"];
  if (market === "inverse") return [BYBIT_LIQ_SOURCE, "bybit-inverse"];
  if (market === "futures" && venue === "binance") return ["binance-usdt"];
  if (market === "futures" && venue && venue !== "bybit" && venue !== "okx") return ["binance-usdt", BYBIT_LIQ_SOURCE];
  return [BYBIT_LIQ_SOURCE];
}

interface RouteTiming {
  readonly freshAt: number;
  readonly expiresAt: number;
  readonly localSources?: readonly string[];
}

// The local route proof lives on the signal's identity. JSON and copied objects cannot carry it.
const routeTimes = new WeakMap<LiqPrint, RouteTiming>();

function namedSources(signal: LiqPrint): readonly string[] {
  return [signal.source, ...(signal.src ? [signal.src] : []), ...(Array.isArray(signal.sources) ? signal.sources : [])];
}

export function namesOkxLane(signal: LiqPrint): boolean {
  return namedSources(signal).some(isOkxLane);
}

export function overlayTiming(signal: LiqPrint): RouteTiming | undefined {
  const timing = routeTimes.get(signal);
  const localSources = timing?.localSources;
  if (localSources && (
    signal.timestampOrigin !== undefined || signal.venueTimestamp !== undefined || signal.observationId !== undefined ||
    !namedSources(signal).every((source) => localSources.includes(source))
  )) return undefined;
  return timing;
}

interface Bucket {
  readonly symbol: string;
  readonly side: LiqPrint["side"];
  readonly closesAt: number;
  readonly sources: Set<string>;
  printCount: number;
  sizeUsd: number;
  ts: number;
  price: number;
  freshAt: number;
  expiresAt: number;
  venueTimestamp?: number;
}

function startBucket(symbol: string, candidate: EntryCandidate, closesAt: number): Bucket {
  const { row, freshAt, expiresAt } = candidate;
  return {
    symbol, side: row.side, closesAt, sources: new Set([row.src]), printCount: 1,
    sizeUsd: row.sizeUsd, ts: row.ts, price: row.price, freshAt, expiresAt,
    venueTimestamp: row.timestampOrigin === "venue" ? row.ts : undefined,
  };
}

function addPrint(bucket: Bucket, candidate: EntryCandidate): void {
  const { row } = candidate;
  bucket.sources.add(row.src);
  bucket.printCount += 1;
  bucket.sizeUsd += row.sizeUsd;
  if (row.ts >= bucket.ts) {
    bucket.ts = row.ts;
    bucket.price = row.price;
  }
  bucket.freshAt = Math.min(bucket.freshAt, candidate.freshAt);
  bucket.expiresAt = Math.min(bucket.expiresAt, candidate.expiresAt);
  if (row.timestampOrigin === "venue") {
    bucket.venueTimestamp = Math.min(bucket.venueTimestamp ?? row.ts, row.ts);
  }
}

function selectionKey(sources: readonly string[]): string {
  return JSON.stringify([...sources].sort());
}

interface SourcePublication {
  readonly key: string;
  readonly sequence: number;
  readonly retained: readonly string[];
}

/** One context owns its feed cursor and its pending target/side/time buckets. */
export class LiqOverlay {
  private readonly pending = new Map<string, Bucket>();
  private cursor = 0;
  private selection?: { key: string; sources: readonly string[] };
  private publication?: SourcePublication;

  publishSelection(before: readonly string[], after: readonly string[], sequence: number): void {
    if (!this.selection) return;
    const key = selectionKey(after);
    if (key === selectionKey(before)) return;
    // Retention spans every effective save until the next read, even if a save
    // restores the observed set. The read decides whether to reset its cursor.
    this.publication = {
      key, sequence,
      retained: (this.publication?.retained ?? this.selection.sources)
        .filter((source) => before.includes(source) && after.includes(source)),
    };
  }

  invalidatePublication(): void {
    this.publication = undefined;
  }

  read(
    ring: LiqRing, sources: readonly string[], watched: readonly string[], now: number, monotonicNow: number,
  ): LiqPrint[] {
    const key = selectionKey(sources);
    let scanSources = sources;
    let after = this.cursor;
    if (this.selection && key !== this.selection.key) {
      this.pending.clear();
      this.cursor = ring.latestEntrySequence;
      // Resume retained lanes from the save to include arrivals before this read.
      // Every other lane starts at the current cursor, as on an unsignalled change.
      const publication = this.publication?.key === key ? this.publication : undefined;
      scanSources = publication?.retained ?? [];
      after = publication?.sequence ?? this.cursor;
    }
    this.selection = { key, sources };
    this.publication = undefined;

    const targets = new Map<string, Set<string>>();
    const watchedSet = new Set(watched);
    for (const symbol of watchedSet) {
      const base = splitVenueSymbol(symbol)?.base;
      if (!base) continue;
      let matches = targets.get(base);
      if (!matches) targets.set(base, matches = new Set());
      matches.add(symbol);
    }

    const prints: LiqPrint[] = [];
    const emit = (bucket: Bucket) => {
      if (!watchedSet.has(bucket.symbol) || !Number.isFinite(bucket.sizeUsd) ||
          !isFreshPrint(bucket.freshAt, bucket.expiresAt, now, monotonicNow)) return;
      const sources = Object.freeze([...bucket.sources]);
      const signal: LiqPrint = Object.freeze({
        source: sources[0],
        sources,
        symbol: bucket.symbol,
        side: bucket.side,
        ts: bucket.ts,
        price: bucket.price,
        sizeUsd: bucket.sizeUsd,
        printCount: bucket.printCount,
        ...(bucket.venueTimestamp === undefined ? {} : {
          timestampOrigin: "venue",
          venueTimestamp: bucket.venueTimestamp,
        }),
        [ENTRY_EXPIRY]: bucket.expiresAt,
      });
      routeTimes.set(signal, {
        freshAt: bucket.freshAt,
        expiresAt: bucket.expiresAt,
        ...(bucket.venueTimestamp === undefined ? { localSources: sources } : {}),
      });
      prints.push(signal);
    };

    for (const candidate of ring.entryCandidates(scanSources, after)) {
      const { row, sequence, receivedAt, receivedMono } = candidate;
      this.cursor = Math.max(this.cursor, sequence);
      for (const target of targets.get(normaliseBase(row.base)) ?? []) {
        if (sources.length === 1) {
          emit(startBucket(target, candidate, receivedMono));
          continue;
        }
        const eventTime = row.timestampOrigin === "venue" ? row.ts : receivedAt;
        const cell = Math.floor(eventTime / WINDOW_MS);
        const bucketKey = `${target}|${row.side}|${cell}`;
        const bucket = this.pending.get(bucketKey);
        if (bucket && receivedMono < bucket.closesAt) {
          addPrint(bucket, candidate);
          continue;
        }
        if (bucket) emit(bucket);
        const wait = Math.max(0, (cell + 1) * WINDOW_MS + GRACE_MS - receivedAt);
        this.pending.set(bucketKey, startBucket(target, candidate, receivedMono + wait));
      }
    }
    for (const [bucketKey, bucket] of this.pending) {
      if (!watchedSet.has(bucket.symbol) || monotonicNow >= bucket.closesAt) {
        this.pending.delete(bucketKey);
        emit(bucket);
      }
    }
    return prints;
  }
}
