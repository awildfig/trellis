/** Public liquidation sources coordinated through one install-wide tape. */
import { randomUUID } from "node:crypto";
import { PublicLiqStream, messageOf, type FeedHealth, type LiqFeedFacts, type LiqStreamOptions, type SocketFactory } from "./liq-stream.ts";
import { binancePrints, okxPrints, okxSource, type OkxContract } from "./liq-venues.ts";
import { BYBIT_REST, belongsToMarket, defaultFetchJson, normaliseInstrument, readBybitInstruments, type FetchJson } from "./universe.ts";

import {
  LiqRing,
  splitVenueSymbol,
  type LiqPrintInput,
  type RingPrint,
} from "./ring.ts";

export { backoffDelay, type LiqFeedFacts } from "./liq-stream.ts";

type Row = Record<string, any>;

export const BYBIT_LIQ_SOCKET = "wss://stream.bybit.com/v5/public/linear";
export const BYBIT_LIQ_SOURCE = "bybit-usdt";
const BYBIT_TOPIC_PREFIX = "allLiquidation.";

/* ------------------------------------------------------------------ */
/* Normalisation                                                       */
/* ------------------------------------------------------------------ */

export interface PrintOptions {
  readonly source: string;
  /** The clock the observation timestamp is read from. */
  readonly now: number;
  /** Keep only this quote: `USDT` for the home lane, `USDC` for its sibling. */
  readonly quote?: string;
  /** The observation id minter (`randomUUID` in the reference). */
  readonly newId?: () => string;
}

/**
 * `BS` (`:243000`-ish): the print's timestamp and where it came from.
 *
 * The venue's own `T` is used only when it is a positive number no later than
 * the clock: a future timestamp cannot prove freshness, so it is recorded as an
 * observation instead. `venueTimestamp` keeps the venue's value either way, and
 * only an observation carries an `observationId`, which is what keeps two reads
 * of the same print from deduping into one (`pEe`, `:14247`).
 */
export function timestampOf(
  value: unknown,
  now: number,
  newId: () => string,
): Pick<LiqPrintInput, "ts" | "timestampOrigin" | "venueTimestamp" | "observationId"> {
  const usable = (typeof value === "number" || typeof value === "string") && String(value).trim() !== "";
  const parsed = usable ? Number(value) : Number.NaN;
  const positive = Number.isFinite(parsed) && parsed > 0;
  if (positive && parsed <= now) return { ts: parsed, timestampOrigin: "venue" };
  return {
    ts: now,
    timestampOrigin: "observation",
    venueTimestamp: positive ? parsed : null,
    observationId: newId(),
  };
}

/**
 * `nme` (`:797000`): one venue row to one print, or null when the row is not a
 * liquidation this product can key.
 *
 * `side` is the order's side, not the position's: the reference maps `"Buy"` to
 * `long` (`RN`, `:14239`), and the bot's gates read it that way, so the mapping
 * is copied rather than corrected.
 */
export function bybitLiquidationPrint(row: unknown, options: PrintOptions): LiqPrintInput | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const data = row as Row;
  const nativeSymbol = String(data.s ?? "").trim();
  const split = splitVenueSymbol(nativeSymbol);
  // `!x || !n` in `nme`: a venue symbol this product cannot split is not a print.
  if (!nativeSymbol || !split) return null;
  if (options.quote && split.quote !== options.quote) return null;

  const price = Number.parseFloat(String(data.p ?? "0"));
  const size = Number.parseFloat(String(data.v ?? "0"));
  if (!(price > 0) || !(size > 0)) return null;

  const orderSide = String(data.S ?? "");
  if (orderSide !== "Buy" && orderSide !== "Sell") return null;

  return {
    source: options.source,
    nativeSymbol,
    base: split.base,
    side: orderSide === "Buy" ? "long" : "short",
    price,
    // `sizeUsd` is already dollars on a linear contract; an inverse contract
    // quotes size in USD, which is the one branch the reference special-cases.
    sizeUsd: options.source === "bybit-inverse" ? size : size * price,
    ...timestampOf(data.T, options.now, options.newId ?? randomUUID),
  };
}

interface BybitOptions extends LiqStreamOptions {
  readonly url?: string;
  readonly source?: string;
  readonly quote?: string;
  readonly symbols?: readonly string[];
}

export class BybitLiqFeed extends PublicLiqStream {
  constructor(options: BybitOptions = {}) {
    const source = options.source ?? BYBIT_LIQ_SOURCE;
    const quote = options.quote ?? "USDT";
    super({
      ...options,
      source,
      urls: [options.url ?? BYBIT_LIQ_SOCKET],
      ping: '{"op":"ping"}',
      subscription: (op, args, req_id) => JSON.stringify({ op, args, req_id }),
      subscriptionReply: (row) => {
        if (typeof row.req_id !== "string" || (row.op !== "subscribe" && row.op !== "unsubscribe")) return;
        if (typeof row.success !== "boolean") return;
        return { id: row.req_id, operation: row.op, error: row.success ? undefined : String(row.ret_msg || "Bybit refused the request") };
      },
      *decode(message, now, newId) {
        if (!message || typeof message !== "object" || Array.isArray(message)) return;
        const { topic, data } = message as Row;
        if (typeof topic === "string" && !topic.startsWith(BYBIT_TOPIC_PREFIX)) return;
        for (const row of Array.isArray(data) ? data : [data]) {
          const print = bybitLiquidationPrint(row, { source, quote, now, newId });
          if (print) yield print;
        }
      },
    });
    this.watch(options.symbols ?? []);
  }

  watch(symbols: readonly string[]): void {
    this.setTopics(symbols.filter((symbol) => /^[A-Z0-9]+$/.test(symbol)).map((symbol) => BYBIT_TOPIC_PREFIX + symbol));
  }
}

/* ------------------------------------------------------------------ */
/* The catalogue and the source status rows                            */
/* ------------------------------------------------------------------ */

/** `g_` (`:14407`): the closed vocabulary of liquidation sources. */
export interface LiqSourceEntry {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly note?: string;
}

export const LIQ_SOURCE_CATALOGUE: readonly LiqSourceEntry[] = [
  { id: "bybit-usdt", label: "Bybit USDT Perps", group: "Bybit", note: "the home feed — unsampled, drives the universe" },
  { id: "bybit-usdc", label: "Bybit USDC Perps", group: "Bybit" },
  { id: "bybit-inverse", label: "Bybit Inverse Perps", group: "Bybit" },
  {
    id: "binance-usdt",
    label: "Binance USDT Perps",
    group: "Binance",
    note: "sampled: max 1 liq/symbol/sec; geo-blocked from some server locations",
  },
  { id: "binance-inverse", label: "Binance Inverse Perps", group: "Binance", note: "sampled; size estimated when contract metadata is missing; geo-blocked from some server locations" },
  {
    id: "okx-usdt",
    label: "OKX USDT Perps",
    group: "OKX",
    note: "partial feed: OKX says it does not represent total liquidation coverage",
  },
  { id: "okx-usdc", label: "OKX USDC Perps", group: "OKX", note: "partial feed; requires supported USDC swap instruments" },
  {
    id: "okx-inverse",
    label: "OKX Inverse Perps",
    group: "OKX",
    note: "partial feed: OKX says it does not represent total liquidation coverage",
  },
];

/** One row of `GET /api/liq/sources`, in the reference's key order (`:802203`). */
export interface LiqSourceRow {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly enabled: boolean;
  readonly recording: boolean;
  readonly state: "live" | "error" | "connecting" | "off";
  readonly events: number;
  readonly lastEventAt: number | null;
  readonly note: string;
}

/** `wsHealth()` to the source row's four states (`:802207`). */
export function sourceState(health: FeedHealth): LiqSourceRow["state"] {
  if (health === "live") return "live";
  if (health === "stale") return "error";
  if (health === "connecting") return "connecting";
  return "off";
}

/** `/api/liq/sources` displays all eight lanes against the context's selection. */
export function liqSourceStatus(feed: PublicLiqStream | LiqHub | null, selected: readonly string[]): LiqSourceRow[] {
  const enabled = new Set(selected);
  return LIQ_SOURCE_CATALOGUE.map((entry) => {
    const stream = feed instanceof LiqHub ? feed.streamFor(entry.id) : feed?.source === entry.id ? feed : undefined;
    const health = stream?.health() ?? "off";
    const receipt = stream?.receipt(entry.id) ?? { events: 0, lastAt: null };
    const transportState = sourceState(health);
    const { state, note } = feed instanceof LiqHub
      ? feed.laneStatus(entry.id, transportState) : { state: transportState, note: "" };
    const error = transportState === "error" ? `error: ${(stream?.error ?? "no frames from the venue").slice(0, 80)}` : "";
    return {
      id: entry.id,
      label: entry.label,
      group: entry.group,
      enabled: enabled.has(entry.id),
      recording: true,
      state,
      events: receipt.events,
      lastEventAt: receipt.lastAt,
      note: [error, note, entry.note ?? ""].filter(Boolean).join(" · "),
    };
  });
}

/**
 * What the tape holds for a context's source set, newest first, as the screener
 * route answers it (`:263273`). Empty when the ring has no row for any of them.
 */
export function tapeFor(feed: { readonly ring: LiqRing } | null, sources: readonly string[]): RingPrint[] {
  return feed ? feed.ring.latest(sources) : [];
}

/* ------------------------------------------------------------------ */
/* The process-wide ingester                                           */
/* ------------------------------------------------------------------ */

const METADATA_REFRESH_MS = 6 * 60 * 60_000;
const METADATA_RETRY_MS = 60_000;

interface LiqHubOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly connect?: SocketFactory;
  readonly fetchBybit?: FetchJson;
  readonly fetchPublic?: FetchJson;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
}

async function fetchPublic(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/**
 * One install-wide ring with six independent transports. OKX publishes all
 * three of its source rows on one SWAP subscription.
 */
export class LiqHub {
  readonly ring: LiqRing;
  private readonly home: BybitLiqFeed;
  private readonly bybitUsdc: BybitLiqFeed;
  private readonly bybitInverse: BybitLiqFeed;
  private readonly streams: ReadonlyMap<string, PublicLiqStream>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly readBybit: FetchJson;
  private readonly readPublic: FetchJson;
  private readonly log: (line: string) => void;
  private readonly binanceSizes = new Map<string, number>();
  private okxContracts = new Map<string, OkxContract>();
  private okxLaneCounts: ReadonlyMap<string, number> | null = null;
  private readonly notes = new Map<string, string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private running = false;
  private generation = 0;

  constructor(options: LiqHubOptions = {}) {
    const env = options.env ?? process.env;
    this.env = env;
    this.readBybit = options.fetchBybit ?? defaultFetchJson;
    this.readPublic = options.fetchPublic ?? fetchPublic;
    this.log = options.log ?? console.log;
    this.ring = new LiqRing({ monotonicNow: options.monotonicNow });
    const common = { ring: this.ring, connect: options.connect, log: this.log, now: options.now };
    const linearUrl = env.CURRENTS_BYBIT_WS?.trim() || BYBIT_LIQ_SOCKET;
    this.home = new BybitLiqFeed({ ...common, url: linearUrl });
    this.bybitUsdc = new BybitLiqFeed({ ...common, url: linearUrl, source: "bybit-usdc", quote: "USDC" });
    this.bybitInverse = new BybitLiqFeed({
      ...common,
      url: env.CURRENTS_BYBIT_INVERSE_WS?.trim() || "wss://stream.bybit.com/v5/public/inverse",
      source: "bybit-inverse",
      quote: "USD",
    });
    const binance = (source: "binance-usdt" | "binance-inverse", host: string, override?: string) => {
      const urls = override ? [override] : [
        `wss://${host}/market/ws/!forceOrder@arr`,
        `wss://${host}/ws/!forceOrder@arr`,
      ];
      return new PublicLiqStream({
        ...common, source, urls,
        // Binance sends protocol ping frames even when it has no prints. Node
        // answers them automatically and exposes the close when the link fails.
        staleMs: Infinity,
        decode: (message, now, newId) =>
          binancePrints(message, source, this.binanceSizes, (time) => timestampOf(time, now, newId)),
      });
    };
    const okx = new PublicLiqStream({
      ...common, source: "okx",
      urls: [env.CURRENTS_OKX_WS?.trim() || "wss://ws.okx.com/ws/v5/public"],
      topics: ["SWAP"],
      subscription: (op, topics, id) =>
        JSON.stringify({ id, op, args: topics.map((instType) => ({ channel: "liquidation-orders", instType })) }),
      ping: "ping", pingMs: 25_000, staleMs: 90_000,
      subscriptionReply: (row) => {
        if (typeof row.id !== "string") return;
        if (row.event === "error") return { id: row.id, error: String(row.msg || "OKX refused the subscription") };
        if ((row.event === "subscribe" || row.event === "unsubscribe") &&
            row.arg?.channel === "liquidation-orders" && row.arg.instType === "SWAP") {
          return { id: row.id, operation: row.event };
        }
      },
      decode: (message, now) => okxPrints(message, this.okxContracts, now),
    });
    this.streams = new Map([
      [BYBIT_LIQ_SOURCE, this.home], ["bybit-usdc", this.bybitUsdc], ["bybit-inverse", this.bybitInverse],
      ["binance-usdt", binance("binance-usdt", "fstream.binance.com", env.CURRENTS_BINANCE_FWS?.trim())],
      ["binance-inverse", binance("binance-inverse", "dstream.binance.com", env.CURRENTS_BINANCE_DWS?.trim())],
      ["okx", okx],
    ]);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    for (const stream of this.streams.values()) stream.start();
    const bybitBase = this.env.CURRENTS_BYBIT_REST?.trim() || BYBIT_REST;
    for (const [market, category, feed] of [
      ["usdc", "linear", this.bybitUsdc],
      ["inverse", "inverse", this.bybitInverse],
    ] as const) {
      this.refresh(generation, feed.source, async () => {
        const rows = await readBybitInstruments(category, bybitBase, this.readBybit, this.log);
        const symbols = rows.map(normaliseInstrument)
          .filter((row) => row.status === "Trading" && belongsToMarket(row, market))
          .map((row) => row.symbol);
        return () => {
          feed.watch(symbols);
          this.notes.set(feed.source, `${symbols.length} instruments subscribed`);
        };
      });
    }
    this.refresh(generation, "binance-inverse", async () => {
      const base = this.env.CURRENTS_BINANCE_DAPI?.trim() || "https://dapi.binance.com";
      const reply = await this.readPublic(`${base}/dapi/v1/exchangeInfo`);
      const sizes = new Map<string, number>();
      for (const row of Array.isArray(reply?.symbols) ? reply.symbols : []) {
        const size = Number(row?.contractSize);
        if (row?.symbol && Number.isFinite(size) && size > 0) sizes.set(String(row.symbol), size);
      }
      if (!sizes.size) throw new Error("no contract sizes received");
      return () => {
        this.binanceSizes.clear();
        for (const [symbol, size] of sizes) this.binanceSizes.set(symbol, size);
        this.notes.delete("binance-inverse");
      };
    });
    this.refresh(generation, "okx", async () => {
      const base = this.env.CURRENTS_OKX_REST?.trim() || "https://www.okx.com";
      const reply = await this.readPublic(`${base}/api/v5/public/instruments?instType=SWAP`);
      if (!Array.isArray(reply?.data)) throw new Error("no contract values received");
      const contracts = new Map<string, OkxContract>();
      const laneCounts = new Map<string, number>();
      for (const row of reply.data) {
        const value = Number(row?.ctVal);
        const source = okxSource(row?.instId);
        if (!source || (row.state && row.state !== "live") || !Number.isFinite(value) || value <= 0) continue;
        contracts.set(String(row.instId), { value, inverse: row.ctType === "inverse" });
        laneCounts.set(source, (laneCounts.get(source) ?? 0) + 1);
      }
      return () => {
        this.okxContracts = contracts;
        this.okxLaneCounts = laneCounts;
        this.notes.delete("okx");
      };
    });
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.generation += 1;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const stream of this.streams.values()) stream.stop();
  }

  watchHome(symbols: readonly string[]): void {
    const bases = new Set(symbols.map((symbol) => splitVenueSymbol(symbol)?.base).filter(Boolean));
    const usdt = [...bases].map((base) => `${base}USDT`);
    this.home.watch(usdt);
    this.notes.set(BYBIT_LIQ_SOURCE, usdt.length ? `${usdt.length} watched instruments` : "Waiting for watched USDT instruments");
  }

  streamFor(source: string): PublicLiqStream | undefined {
    return this.streams.get(source.startsWith("okx-") ? "okx" : source);
  }

  laneStatus(source: string, transportState: LiqSourceRow["state"]): Pick<LiqSourceRow, "state" | "note"> {
    if (!source.startsWith("okx-")) return { state: transportState, note: this.notes.get(source) ?? "" };
    const issue = this.notes.get("okx");
    if (transportState !== "live") return { state: transportState, note: issue ?? "" };
    const instruments = this.okxLaneCounts?.get(source) ?? 0;
    if (instruments) return { state: "live", note: issue ? `Using cached instrument metadata · ${issue}` : "" };
    if (issue) return { state: "error", note: `Socket subscribed · ${issue}` };
    return this.okxLaneCounts
      ? { state: "off", note: "Socket subscribed · no supported live instruments for this source" }
      : { state: "connecting", note: "Socket subscribed · waiting for instrument metadata" };
  }

  facts(): LiqFeedFacts {
    return this.home.facts();
  }

  private refresh(generation: number, source: string, read: () => Promise<() => void>): void {
    const run = async () => {
      let delay = METADATA_REFRESH_MS;
      try {
        const apply = await read();
        if (this.generation !== generation) return;
        apply();
      } catch (error) {
        if (this.generation !== generation) return;
        const message = messageOf(error).replace(/https?:\/\/\S+/g, "[endpoint]").slice(0, 80);
        this.notes.set(source, `Instrument metadata unavailable: ${message}`);
        this.log(`[liq] ${source}: ${this.notes.get(source)}`);
        delay = METADATA_RETRY_MS;
      }
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        void run();
      }, delay);
      timer.unref?.();
      this.timers.add(timer);
    };
    void run();
  }
}

let shared: LiqHub | null = null;

/** Is the feed switched on for this process? Off unless asked (`CURRENTS_LIQ_FEED=1`). */
export function liqFeedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CURRENTS_LIQ_FEED ?? "").trim() === "1";
}

/** Lazily initialize the public-feed hub when this process has enabled it. */
export function ensureLiqFeed(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.log(line),
): LiqHub | null {
  if (!liqFeedEnabled(env)) return null;
  if (shared) return shared;
  const feed = new LiqHub({ env, log });
  shared = feed;
  feed.start();
  return feed;
}

/** `feedHealth` and `liqPrints`, or null when the feed was never switched on. */
export function liqFeedFacts(): LiqFeedFacts | null {
  return shared ? shared.facts() : null;
}

export function stopLiqFeed(): void {
  shared?.stop();
  shared = null;
}
