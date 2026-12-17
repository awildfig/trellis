/**
 * The venue universe: Bybit's public instrument list, carved into the watch set.
 *
 * With an account present the reference fetches Bybit's public endpoints, builds
 * the tradeable universe, filters it, and reports the result in `GET /api/state`
 * (`watched`, `universeCount`, `filteredOut`, `notSubscribed`, `noLiqCoverage`,
 * `watchBudget`, the refresh clock). The rebuild had no worker, so it reported
 * zeros. This module is that worker.
 *
 * The rules are recovered from the shipped bundle and written down with their
 * offsets in `spec/feed-universe.md`; the tests in `test/universe.test.mjs` pin
 * them against an injected payload.
 *
 * Two properties matter more than the code:
 *
 *   - **Off by default.** Nothing here runs unless `CURRENTS_UNIVERSE=1`, and every
 *     request goes through an injected fetch function. The HTTP differential
 *     corpus therefore stays offline and deterministic.
 *   - **Facts, not guesses.** A failed fetch leaves the previous carve in place
 *     and counts a failure; it never invents a universe.
 */

import { withBybitBrokerHeaders } from "../bybit-broker.ts";

/* ------------------------------------------------------------------ */
/* The payload shapes the venue publishes                              */
/* ------------------------------------------------------------------ */

export interface RawInstrument {
  readonly symbol?: unknown;
  readonly status?: unknown;
  readonly contractType?: unknown;
  readonly baseCoin?: unknown;
  readonly quoteCoin?: unknown;
  readonly symbolType?: unknown;
  readonly launchTime?: unknown;
  readonly deliveryTime?: unknown;
  readonly fundingInterval?: unknown;
  readonly leverageFilter?: { readonly maxLeverage?: unknown } | null;
  readonly lotSizeFilter?: {
    readonly maxOrderQty?: unknown;
    readonly maxMktOrderQty?: unknown;
    readonly minOrderQty?: unknown;
    readonly qtyStep?: unknown;
    readonly minNotionalValue?: unknown;
  } | null;
}

export interface RawTicker {
  readonly symbol?: unknown;
  readonly lastPrice?: unknown;
  readonly turnover24h?: unknown;
  readonly fundingRate?: unknown;
}

export interface RawSpotInstrument {
  readonly symbol?: unknown;
  readonly baseCoin?: unknown;
  readonly stTag?: unknown;
}

/** The public responses one carve needs. */
export interface VenuePayload {
  readonly instruments: readonly RawInstrument[];
  readonly tickers: readonly RawTicker[];
  /** The spot list, read only for its ST badges (`excludeStTagged`). */
  readonly spotInstruments: readonly RawSpotInstrument[];
  /** Announcement titles and bodies, read only for delisting notices. */
  readonly announcements: readonly string[];
  /**
   * Bybit's website contract-spec feed, when a build has one. The reference
   * scrapes it for the futures-level ST badge; a rebuild that does not scrape a
   * website passes nothing and gets the spot-badge proxy only.
   */
  readonly stFutures?: ReadonlyMap<string, boolean> | null;
}

/* ------------------------------------------------------------------ */
/* The settings the filters are read from                              */
/* ------------------------------------------------------------------ */

export interface UniverseFilters {
  readonly blacklist: readonly string[];
  readonly excludeDelisting: boolean;
  readonly excludeStTagged: boolean;
  readonly excludedCategories: readonly string[];
  readonly maxFundingAbs: number;
  readonly minLeverage: number;
  readonly minMarketOrderSizeUsd: number;
  readonly minPositionSizeUsd: number;
  readonly minRolling24hVolumeUsdt: number;
  readonly maxRolling24hVolumeUsdt: number;
  readonly minAssetMarketCapUsd: string | null;
  readonly refreshMin: number;
}

type Row = Record<string, any>;

/** The funding horizon every rate is normalised to (`TXe`, `:92109`). */
const FUNDING_HORIZON_MIN = 480;

/** The new-listing window (`VOt`, `:91263`). */
const NEW_LISTING_WINDOW_MS = 30 * 86_400_000;

/** The category name the new-listing rule is keyed by (`TD`, `:91264`). */
const NEW_LISTING_CATEGORY = "New listing (≤30d)";

/** `symbolType` to the category name the UI shows (`_Xe`, `:92110`). */
const SYMBOL_TYPES: Record<string, string> = {
  "": "Main (regular crypto)",
  innovation: "Innovation Zone",
  commodity: "Commodity",
  stock: "Stock",
  forex: "Forex",
  etf: "ETF",
};

const FILTER_KEYS = [
  "minLeverage",
  "minPositionSizeUsd",
  "minMarketOrderSizeUsd",
  "maxFundingAbs",
  "minRolling24hVolumeUsdt",
  "minAssetMarketCapUsd",
] as const;

/** `maxFundingAbs` when the filter is disabled: no rate can reach it (`sSt`). */
const FUNDING_OFF = 1e9;

/* ------------------------------------------------------------------ */
/* Small formatters, copied because they are quoted in the UI          */
/* ------------------------------------------------------------------ */

/** `bD` (`:61377`): $1.23M, $12k, $7. */
function money(value: number): string {
  if (!Number.isFinite(value)) return "?";
  const magnitude = Math.abs(value);
  if (magnitude >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (magnitude >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (magnitude >= 1e3) return `${(value / 1e3).toFixed(0)}k`;
  return `${Math.round(value)}`;
}

/** `qXe` (`:92128`): a minute count as "8h" or "90m". */
function minutesLabel(minutes: number): string {
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/** `uN` (`:712`): clamp a refresh interval, never faster than the floor. */
export function clampRefreshMin(value: unknown): number {
  const parsed = Number(value);
  // `dN` is the floor (`:951`); the reference calls it `refreshFloorMin`.
  const floor = 10;
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.max(floor, Math.round(parsed));
}

/** The refresh interval a context asks for, in minutes (`:253293`). */
export function refreshMinFor(filters: Row | undefined, env: NodeJS.ProcessEnv = process.env): number {
  const raw = filters?.refreshMin ?? Number(env.UNIVERSE_REFRESH_MIN || 60);
  return clampRefreshMin(raw);
}

/** The watch budget: `ZD()` (`:92132`), a positive floor of `UNIVERSE_MAX`. */
export function watchBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.UNIVERSE_MAX;
  if (raw === undefined || raw.trim() === "") return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

/* ------------------------------------------------------------------ */
/* Normalisation                                                       */
/* ------------------------------------------------------------------ */

function finite(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function numeric(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface Instrument {
  readonly symbol: string;
  readonly status: string;
  readonly contractType: string;
  readonly baseCoin: string;
  readonly quoteCoin: string;
  readonly maxLeverage: number;
  readonly maxOrderQty: number;
  readonly maxMktOrderQty: number;
  readonly launchTimeMs: number;
  readonly fundingIntervalMin: number;
  readonly symbolType: string;
  readonly deliveryTimeMs: number;
  readonly minOrderQty: number | null;
  readonly qtyStep: number | null;
  readonly minNotionalValue: number | null;
}

/** `uEe` (`:13984`): one row of `/v5/market/instruments-info`. */
export function normaliseInstrument(row: RawInstrument): Instrument {
  const lot = row.lotSizeFilter ?? null;
  return {
    symbol: String(row.symbol ?? ""),
    status: String(row.status ?? ""),
    contractType: String(row.contractType ?? ""),
    baseCoin: String(row.baseCoin ?? ""),
    quoteCoin: String(row.quoteCoin ?? ""),
    maxLeverage: numeric(row.leverageFilter?.maxLeverage),
    maxOrderQty: numeric(lot?.maxOrderQty),
    // Bybit omits maxMktOrderQty on some contracts; the limit cap stands in.
    maxMktOrderQty: numeric(lot?.maxMktOrderQty ?? lot?.maxOrderQty),
    launchTimeMs: numeric(row.launchTime),
    fundingIntervalMin: Number.isFinite(Number(row.fundingInterval)) ? Number(row.fundingInterval) : 0,
    symbolType: String(row.symbolType ?? ""),
    deliveryTimeMs: Number.isFinite(Number(row.deliveryTime)) ? Number(row.deliveryTime) : 0,
    minOrderQty: finite(lot?.minOrderQty),
    qtyStep: finite(lot?.qtyStep),
    minNotionalValue: finite(lot?.minNotionalValue),
  };
}

/** `sG` (`:13969`): the contracts that belong to this market. */
export function belongsToMarket(instrument: Instrument, market: string): boolean {
  if (market === "futures") {
    return instrument.contractType === "LinearPerpetual" && instrument.quoteCoin === "USDT";
  }
  if (market === "usdc") {
    return instrument.contractType === "LinearPerpetual" && instrument.quoteCoin === "USDC";
  }
  if (market === "inverse") return instrument.contractType === "InversePerpetual";
  return false;
}

export interface Ticker {
  readonly lastPrice: number;
  readonly turnover24h: number;
  readonly fundingRate: number;
}

/** `RJ` (`:14011`): the 24h ticker board, keyed by symbol. */
export function normaliseTickers(rows: readonly RawTicker[]): Map<string, Ticker> {
  const board = new Map<string, Ticker>();
  for (const row of rows) {
    const symbol = String(row.symbol ?? "");
    if (!symbol) continue;
    board.set(symbol, {
      lastPrice: numeric(row.lastPrice),
      turnover24h: numeric(row.turnover24h),
      fundingRate: numeric(row.fundingRate ?? 0),
    });
  }
  return board;
}

/** `n8t` (`:14112`): every `XXXUSDT` token in an announcement. */
export function delistingSymbols(announcements: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const text of announcements) {
    for (const match of String(text ?? "").matchAll(/\b([A-Z0-9]{1,15}USDT)\b/g)) found.add(match[1]);
  }
  return found;
}

/** The base coins the spot list marks `stTag === "1"` (`S8`, `:92169`). */
export function stTaggedBases(rows: readonly RawSpotInstrument[]): Set<string> {
  const bases = new Set<string>();
  for (const row of rows) {
    if (String(row.stTag ?? "0") !== "1") continue;
    const base = String(row.baseCoin ?? "").toUpperCase();
    if (base) bases.add(base);
  }
  return bases;
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */

/**
 * `If` and `oSt` (`:742`, `:734`): the filters a carve runs with.
 *
 * The entry leverage is a floor on `minLeverage`: an install that sizes at 12×
 * cannot trade a 5× contract, so the reference raises the filter to 12 rather
 * than opening a deal it would refuse later.
 */
export function carveFilters(settings: Row): UniverseFilters {
  const raw: Row = settings?.filters ?? {};
  const disabled = Array.isArray(raw.disabled) ? (raw.disabled as unknown[]).map(String) : [];
  // `h6e` (`:582`): a disabled filter is switched off by rewriting its value.
  const filtered: Row = { ...raw };
  for (const key of FILTER_KEYS) {
    if (!disabled.includes(key)) continue;
    if (key === "maxFundingAbs") filtered.maxFundingAbs = FUNDING_OFF;
    else if (key === "minAssetMarketCapUsd") filtered.minAssetMarketCapUsd = "0";
    else filtered[key] = 0;
  }

  const declared = Number(filtered.minLeverage);
  const floor = Number.isFinite(declared) && declared > 0 ? declared : 0;
  const entryLeverage = Number(settings?.entry?.leverage);
  const minLeverage = !Number.isFinite(entryLeverage) || entryLeverage <= 0 ? floor : Math.max(floor, entryLeverage);

  const blacklist = new Set<string>((Array.isArray(filtered.blacklist) ? filtered.blacklist : []).map(String));
  const universal = Array.isArray(settings?.universalBlacklist) ? settings.universalBlacklist : [];
  for (const symbol of universal) blacklist.add(String(symbol).toUpperCase());

  return {
    blacklist: [...blacklist],
    excludeDelisting: Boolean(filtered.excludeDelisting),
    excludeStTagged: Boolean(filtered.excludeStTagged),
    excludedCategories: Array.isArray(filtered.excludedCategories) ? filtered.excludedCategories.map(String) : [],
    maxFundingAbs: Number.isFinite(Number(filtered.maxFundingAbs)) ? Number(filtered.maxFundingAbs) : FUNDING_OFF,
    minLeverage,
    minMarketOrderSizeUsd: Number(filtered.minMarketOrderSizeUsd) || 0,
    minPositionSizeUsd: Number(filtered.minPositionSizeUsd) || 0,
    minRolling24hVolumeUsdt: Number(filtered.minRolling24hVolumeUsdt) || 0,
    maxRolling24hVolumeUsdt: Number(filtered.maxRolling24hVolumeUsdt) || 0,
    minAssetMarketCapUsd:
      filtered.minAssetMarketCapUsd === undefined || filtered.minAssetMarketCapUsd === null
        ? null
        : String(filtered.minAssetMarketCapUsd),
    refreshMin: clampRefreshMin(filtered.refreshMin ?? 60),
  };
}

/** `Rg` (`:756`): the manual pair list, or null when the mode is automatic. */
export function manualPairs(settings: Row): string[] | null {
  if ((settings?.entry?.pairMode ?? "auto") !== "manual") return null;
  const blacklist = new Set<string>(
    [...(settings?.filters?.blacklist ?? []), ...(settings?.universalBlacklist ?? [])].map((symbol: unknown) =>
      String(symbol).toUpperCase(),
    ),
  );
  const pairs = (settings?.entry?.manualPairs ?? []) as unknown[];
  const seen = new Set<string>();
  for (const pair of pairs) {
    const symbol = String(pair).toUpperCase().trim();
    if (symbol && !blacklist.has(symbol)) seen.add(symbol);
  }
  return [...seen];
}

/* ------------------------------------------------------------------ */
/* The carve                                                           */
/* ------------------------------------------------------------------ */

export type RejectFilter =
  | "blacklist"
  | "listingStatus"
  | "excludeDelisting"
  | "excludeStTagged"
  | "marketData"
  | "maxFundingAbs"
  | "minRolling24hVolumeUsdt"
  | "minAssetMarketCapUsd"
  | "installTurnover"
  | "minLeverage"
  | "minPositionSizeUsd"
  | "minMarketOrderSizeUsd"
  | "newListing30d"
  | "excludedCategories";

export interface Reject {
  readonly symbol: string;
  readonly reason: string;
  readonly filterKey: RejectFilter;
  readonly refSymbol: string;
}

export interface Unsubscribed {
  readonly symbol: string;
  readonly rank: number;
  readonly turnover24h: number;
  readonly turnoverVenue: string;
  readonly refSymbol: string;
}

export interface Carve {
  /** The watch set: unique reference symbols, in turnover order. */
  readonly watched: string[];
  readonly watchedPairs: readonly { readonly symbol: string; readonly refSymbol: string }[];
  /** Pairs a filter refused, with the sentence the UI shows. */
  readonly rejected: Reject[];
  /** Pairs that passed every filter and lost to the watch budget, by rank. */
  readonly unsubscribed: Unsubscribed[];
  /** Pairs the market has no liquidation coverage for (native catalogues). */
  readonly noLiqCoverage: readonly { readonly symbol: string }[];
}

export interface CarveOptions {
  readonly filters: UniverseFilters;
  readonly payload: VenuePayload;
  /** `MIN_TURNOVER`: an install-wide floor on 24h turnover in USDT. */
  readonly minTurnoverUsd?: number;
  /** `UNIVERSE_MAX`: the watch budget, 0 for "no cap". */
  readonly cap?: number;
  readonly market?: string;
  readonly venueLabel?: string;
  readonly now?: number;
}

/**
 * `tCe` (`:92310`): the carve.
 *
 * Two passes, and the order inside each is the contract, because a pair can
 * fail several rules and the row keeps the first one it hit:
 *
 *   1. structural — blacklist, no reference symbol, not trading, announced
 *      delisting, ST badge;
 *   2. data and thresholds — ticker present, funding, rolling volume, market
 *      cap, install turnover, leverage, order capacities, listing age,
 *      category, scheduled delivery.
 *
 * The survivors are sorted by 24h turnover descending (a stable sort, so the
 * venue's own order breaks ties) and cut at the watch budget.
 */
export function carveUniverse(options: CarveOptions): Carve {
  const { filters, payload } = options;
  const market = options.market ?? "futures";
  const label = options.venueLabel ?? "Bybit";
  const now = options.now ?? Date.now();
  const minTurnover = Number(options.minTurnoverUsd ?? 0) || 0;
  const cap = Number(options.cap ?? 0) || 0;

  const tickers = normaliseTickers(payload.tickers);
  const delisting = filters.excludeDelisting ? delistingSymbols(payload.announcements) : new Set<string>();
  const spotBases = filters.excludeStTagged ? stTaggedBases(payload.spotInstruments) : new Set<string>();
  const futuresBadges = payload.stFutures ?? null;

  const rejected: Reject[] = [];
  const noLiqCoverage: { symbol: string }[] = [];

  const rows = payload.instruments
    .map((row) => normaliseInstrument(row))
    .filter((instrument) => belongsToMarket(instrument, market))
    .map((instrument) => ({
      symbol: instrument.symbol,
      ref: instrument.symbol,
      instrument,
      ticker: tickers.get(instrument.symbol),
    }));

  const turnoverOf = (row: (typeof rows)[number]): number => row.ticker?.turnover24h ?? 0;

  /** Pass 1: the rules that need only the instrument row. */
  const structural = rows.filter((row) => {
    if (filters.blacklist.includes(row.symbol) || filters.blacklist.includes(row.ref)) {
      rejected.push({ symbol: row.symbol, reason: "blacklisted", filterKey: "blacklist", refSymbol: row.ref });
      return false;
    }
    if (!row.ref) {
      // A native catalogue entry with no reference symbol: nothing to watch on
      // this venue's feed. `noLiqCoverage` is where that is reported.
      noLiqCoverage.push({ symbol: row.symbol });
      return false;
    }
    if (row.instrument.status !== "Trading") {
      rejected.push({
        symbol: row.symbol,
        reason: "not actively trading on Bybit",
        filterKey: "listingStatus",
        refSymbol: row.ref,
      });
      return false;
    }
    if (filters.excludeDelisting && delisting.has(row.ref)) {
      rejected.push({
        symbol: row.symbol,
        reason: "delisting announced on Bybit",
        filterKey: "excludeDelisting",
        refSymbol: row.ref,
      });
      return false;
    }
    if (filters.excludeStTagged) {
      const badge = futuresBadges?.get(row.ref.toUpperCase());
      const status = badge === true ? "st" : badge === false ? "not_st" : "unknown";
      if (status === "st") {
        rejected.push({
          symbol: row.symbol,
          reason: "ST-tagged on Bybit (futures badge)",
          filterKey: "excludeStTagged",
          refSymbol: row.ref,
        });
        return false;
      }
      if (status === "unknown" && spotBases.has(row.instrument.baseCoin.toUpperCase())) {
        rejected.push({
          symbol: row.symbol,
          reason: "ST-tagged on Bybit Spot (proxy — no futures badge published for this contract)",
          filterKey: "excludeStTagged",
          refSymbol: row.ref,
        });
        return false;
      }
    }
    return true;
  });

  /**
   * Pass 2: the data and threshold rules.
   *
   * The reference skips a rule when the venue fact behind it is unavailable
   * (`w`, `:92316`). The rebuild reads every fact it filters on, so no rule is
   * skipped here — except the ones whose input it does not have at all, which
   * are documented where they are tested (market cap, the futures ST badge).
   */
  const passing = structural.filter((row) => {
    const instrument = row.instrument;
    const ticker = row.ticker;
    if (!ticker) {
      rejected.push({ symbol: row.symbol, reason: "no ticker data", filterKey: "marketData", refSymbol: row.ref });
      return false;
    }

    // Funding is normalised to the 8h horizon before it is compared, so a
    // 4h-interval contract is judged at twice its printed rate and an 8h one at
    // its face value (`hKt`, `:92124`).
    if (Number.isFinite(ticker.fundingRate) && Number.isFinite(instrument.fundingIntervalMin) && instrument.fundingIntervalMin > 0) {
      const percent = ticker.fundingRate * 100;
      const perHorizon = percent * (FUNDING_HORIZON_MIN / instrument.fundingIntervalMin);
      if (Math.abs(perHorizon) > filters.maxFundingAbs) {
        rejected.push({
          symbol: row.symbol,
          reason:
            `${label} funding ${percent.toFixed(3)}%/${minutesLabel(instrument.fundingIntervalMin)} = ` +
            `${perHorizon.toFixed(3)}% per ${minutesLabel(FUNDING_HORIZON_MIN)} > ${filters.maxFundingAbs}%`,
          filterKey: "maxFundingAbs",
          refSymbol: row.ref,
        });
        return false;
      }
    }

    if (filters.minRolling24hVolumeUsdt > 0 || filters.maxRolling24hVolumeUsdt > 0) {
      const volume = ticker.turnover24h;
      const floor = filters.minRolling24hVolumeUsdt;
      const ceiling = filters.maxRolling24hVolumeUsdt;
      if (floor > 0 && volume < floor) {
        rejected.push({
          symbol: row.symbol,
          reason: `${label} 24h volume $${money(volume)} < $${money(floor)} (turnover24h)`,
          filterKey: "minRolling24hVolumeUsdt",
          refSymbol: row.ref,
        });
        return false;
      }
      if (ceiling > 0 && volume > ceiling) {
        rejected.push({
          symbol: row.symbol,
          reason: `${label} 24h volume $${money(volume)} > $${money(ceiling)} (turnover24h)`,
          filterKey: "minRolling24hVolumeUsdt",
          refSymbol: row.ref,
        });
        return false;
      }
    }

    // A market-cap floor needs a market-cap provider. Without one the rule is
    // off, which is what the seed install asks for (`minAssetMarketCapUsd`
    // absent) and what the reference does when it has no fact function.
    if (filters.minAssetMarketCapUsd !== null && Number(filters.minAssetMarketCapUsd) > 0) {
      rejected.push({
        symbol: row.symbol,
        reason: `no verified market cap is published for ${row.symbol} — it is unknown, not zero, and the at least $${money(Number(filters.minAssetMarketCapUsd))} rule refuses it`,
        filterKey: "minAssetMarketCapUsd",
        refSymbol: row.ref,
      });
      return false;
    }

    if (minTurnover > 0 && ticker.turnover24h < minTurnover) {
      rejected.push({
        symbol: row.symbol,
        reason: `Bybit 24h turnover $${(ticker.turnover24h / 1e6).toFixed(1)}M < $${(minTurnover / 1e6).toFixed(0)}M`,
        filterKey: "installTurnover",
        refSymbol: row.ref,
      });
      return false;
    }

    if (filters.minLeverage > 0 && Number.isFinite(instrument.maxLeverage) && instrument.maxLeverage > 0) {
      if (instrument.maxLeverage < filters.minLeverage) {
        rejected.push({
          symbol: row.symbol,
          reason: `${label} max leverage ${instrument.maxLeverage}× < ${filters.minLeverage}×`,
          filterKey: "minLeverage",
          refSymbol: row.ref,
        });
        return false;
      }
    }

    const price = ticker.lastPrice || 0;
    if (filters.minPositionSizeUsd > 0 && Number.isFinite(instrument.maxOrderQty) && instrument.maxOrderQty > 0 && price > 0) {
      const capacity = instrument.maxOrderQty * price;
      if (capacity < filters.minPositionSizeUsd) {
        rejected.push({
          symbol: row.symbol,
          reason: `${label} max limit order $${Math.round(capacity)} < $${filters.minPositionSizeUsd}`,
          filterKey: "minPositionSizeUsd",
          refSymbol: row.ref,
        });
        return false;
      }
    }

    if (filters.minMarketOrderSizeUsd > 0 && Number.isFinite(instrument.maxMktOrderQty) && instrument.maxMktOrderQty > 0 && price > 0) {
      const capacity = instrument.maxMktOrderQty * price;
      if (capacity < filters.minMarketOrderSizeUsd) {
        rejected.push({
          symbol: row.symbol,
          reason: `${label} max market order $${Math.round(capacity)} < $${filters.minMarketOrderSizeUsd}`,
          filterKey: "minMarketOrderSizeUsd",
          refSymbol: row.ref,
        });
        return false;
      }
    }

    if (filters.excludedCategories.includes(NEW_LISTING_CATEGORY) && instrument.launchTimeMs > 0) {
      if (now - instrument.launchTimeMs < NEW_LISTING_WINDOW_MS) {
        rejected.push({
          symbol: row.symbol,
          reason: `new listing ≤30d on ${label}`,
          filterKey: "newListing30d",
          refSymbol: row.ref,
        });
        return false;
      }
    }

    if (filters.excludedCategories.length) {
      const category = SYMBOL_TYPES[instrument.symbolType.toLowerCase()];
      if (category && filters.excludedCategories.includes(category)) {
        rejected.push({
          symbol: row.symbol,
          reason: `category ${category} excluded (Bybit symbolType "${instrument.symbolType}")`,
          filterKey: "excludedCategories",
          refSymbol: row.ref,
        });
        return false;
      }
    }

    if (filters.excludeDelisting && instrument.deliveryTimeMs > 0) {
      const date = new Date(instrument.deliveryTimeMs).toISOString().slice(0, 10);
      rejected.push({
        symbol: row.symbol,
        reason: `delisting scheduled on Bybit (${date})`,
        filterKey: "excludeDelisting",
        refSymbol: row.ref,
      });
      return false;
    }

    return true;
  });

  passing.sort((left, right) => turnoverOf(right) - turnoverOf(left));

  const budget = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : passing.length;
  const kept = passing.slice(0, budget);
  const watchedPairs = kept.map((row) => ({ symbol: row.symbol, refSymbol: row.ref }));
  const watched = [...new Set(watchedPairs.map((pair) => pair.refSymbol))];
  const unsubscribed = passing.slice(budget).map((row, index) => ({
    symbol: row.symbol,
    rank: budget + index + 1,
    turnover24h: turnoverOf(row),
    turnoverVenue: label,
    refSymbol: row.ref,
  }));

  return { watched, watchedPairs, rejected, unsubscribed, noLiqCoverage };
}

/** The sentence the UI prints for a pair that lost to the watch budget (`wM0`, `:242534`). */
export function unsubscribedReason(row: Unsubscribed, budget: number): string {
  return `passed every filter — outside the ${budget}-pair watch budget (#${row.rank} by 24h turnover)`;
}

/* ------------------------------------------------------------------ */
/* The worker                                                          */
/* ------------------------------------------------------------------ */

/** What `GET /api/state` reports from the worker. */
export interface UniverseFacts {
  readonly watched: readonly string[];
  readonly universeCount: number;
  readonly refreshMin: number;
  readonly lastUniverseRefresh: number;
  readonly nextUniverseRefresh: number | null;
  readonly refreshPending: boolean;
  readonly nativeUniverseWarmFailure: NativeWarmFailure | null;
  readonly filteredOut: readonly Reject[];
  readonly notSubscribed: readonly (Unsubscribed & { readonly reason: string })[];
  readonly noLiqCoverage: readonly { readonly symbol: string }[];
  readonly watchBudget: number;
}

/** `nativeUniverseWarmFailure` (`:243947`): a failure that has repeated. */
export interface NativeWarmFailure {
  readonly endpoint: string;
  readonly failures: number;
  readonly since: number;
  readonly lastAt: number;
  readonly lastError: string;
}

/** How many consecutive failures before the state reports one (`oD0`, `:243939`). */
export const WARM_FAILURE_REPORT_AT = 3;

export const BYBIT_REST = "https://api.bybit.com";

/** The endpoints one refresh reads (`:13947`, `:14013`, `:14087`, `:14122`). */
export const UNIVERSE_ENDPOINTS = {
  instruments: "/v5/market/instruments-info",
  tickers: "/v5/market/tickers",
  announcements: "/v5/announcements/index",
} as const;

/** The page cap on the instrument list (`lEe`, `:14149`). */
const INSTRUMENT_PAGE_CAP = 20;

export type FetchJson = (url: string) => Promise<any>;

/** The default fetch: global `fetch`, no dependency, 15 s timeout (`Qye`, `:14147`). */
export const defaultFetchJson: FetchJson = async (url) => {
  const response = await fetch(url, {
    headers: withBybitBrokerHeaders({ accept: "application/json" }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`bybit ${url.split("?")[0]} ${response.status}`);
  const body = (await response.json()) as Row;
  if (body.retCode !== 0 && body.ret_code !== 0) {
    throw new Error(`bybit ${url.split("?")[0]} retCode ${body.retCode ?? body.ret_code}: ${body.retMsg ?? body.ret_msg ?? ""}`);
  }
  return body.result ?? {};
};

/** Bybit's cursor-paged public instrument census, shared by both feed workers. */
export async function readBybitInstruments(
  category: "linear" | "inverse",
  baseUrl: string,
  fetchJson: FetchJson,
  log: (line: string) => void,
): Promise<RawInstrument[]> {
  const rows: RawInstrument[] = [];
  const seen = new Set<string>();
  let cursor = "";
  for (let page = 0; page < INSTRUMENT_PAGE_CAP; page += 1) {
    const query = new URLSearchParams({ category, limit: "1000" });
    if (cursor) query.set("cursor", cursor);
    const result = await fetchJson(`${baseUrl}${UNIVERSE_ENDPOINTS.instruments}?${query}`);
    const list = Array.isArray(result?.list) ? (result.list as RawInstrument[]) : [];
    rows.push(...list);
    cursor = String(result?.nextPageCursor ?? "");
    if (!cursor) return rows;
    if (seen.has(cursor)) {
      log(`[universe] ${category} instruments: repeated page cursor — stopping at ${rows.length} rows`);
      return rows;
    }
    seen.add(cursor);
  }
  log(`[universe] ${category} instruments: hit the ${INSTRUMENT_PAGE_CAP}-page cap at ${rows.length} rows`);
  return rows;
}

export interface UniverseWorkerOptions {
  readonly fetchJson?: FetchJson;
  readonly baseUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The clock, so the refresh arithmetic is testable. */
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** The context's settings document, read fresh for every refresh. */
  readonly settingsFor: (ctx: string) => Row;
}

interface ContextState {
  facts: UniverseFacts | null;
  lastUniverseRefresh: number;
  refreshMin: number;
  refreshPending: boolean;
  failure: NativeWarmFailure | null;
  failureCount: number;
  failureSince: number;
}

/**
 * The universe worker: one carve per context, refreshed on the context's own
 * interval.
 *
 * It never throws at the caller. A refresh that fails keeps the previous carve,
 * counts the failure, and reports it only once it has repeated
 * `WARM_FAILURE_REPORT_AT` times, which is the reference's rule (`:243947`): one
 * quiet timeout is noise, three in a row is a fact about the install.
 */
export class UniverseWorker {
  private readonly contexts = new Map<string, ContextState>();
  private readonly fetchJson: FetchJson;
  private readonly baseUrl: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly settingsFor: (ctx: string) => Row;

  constructor(options: UniverseWorkerOptions) {
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.baseUrl = options.baseUrl ?? BYBIT_REST;
    this.env = options.env ?? process.env;
    this.clock = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line) => console.log(line));
    this.settingsFor = options.settingsFor;
  }

  /** The state for a context, created on first use with the boot timestamp (`:245817`). */
  private stateOf(ctx: string): ContextState {
    let state = this.contexts.get(ctx);
    if (!state) {
      const settings = this.settingsFor(ctx);
      const filters = settings.contexts?.[ctx]?.filters ?? settings.filters;
      state = {
        facts: null,
        lastUniverseRefresh: this.clock(),
        refreshMin: refreshMinFor(filters, this.env),
        refreshPending: false,
        failure: null,
        failureCount: 0,
        failureSince: 0,
      };
      this.contexts.set(ctx, state);
    }
    return state;
  }

  /** What the state document reports, or null before the first carve. */
  facts(ctx: string): UniverseFacts | null {
    return this.contexts.get(ctx)?.facts ?? null;
  }

  /**
   * `zqe` (`:249806`): refresh when the context's interval has elapsed.
   *
   * A `refreshMin` of 0 means "never", which is why it is tested before the
   * arithmetic rather than after: a 0 interval would otherwise refresh on every
   * tick.
   */
  isStale(ctx: string, now = this.clock()): boolean {
    const state = this.stateOf(ctx);
    const settings = this.settingsFor(ctx);
    const filters = settings.contexts?.[ctx]?.filters ?? settings.filters;
    state.refreshMin = refreshMinFor(filters, this.env);
    if (state.refreshMin <= 0) return false;
    return now - state.lastUniverseRefresh >= state.refreshMin * 60_000;
  }

  /** One carve. Returns the facts on success, null when the fetch failed. */
  async refresh(ctx: string): Promise<UniverseFacts | null> {
    const state = this.stateOf(ctx);
    const settings = this.settingsFor(ctx);
    const contextSettings: Row = settings.contexts?.[ctx] ?? {};
    const rawFilters: Row = contextSettings.filters ?? settings.filters ?? {};
    const filters = carveFilters({ ...settings, ...contextSettings, filters: rawFilters, entry: contextSettings.entry ?? settings.entry });
    state.refreshMin = refreshMinFor(rawFilters, this.env);

    if (state.refreshPending) return state.facts;
    state.refreshPending = true;
    try {
      const startedAt = this.clock();
      const payload = await this.read();
      const budget = watchBudget(this.env);
      const carve = carveUniverse({
        filters,
        payload,
        cap: budget,
        minTurnoverUsd: Number(this.env.MIN_TURNOVER || 0) || 0,
        market: ctx.slice(ctx.lastIndexOf(":") + 1) === "spot" ? "spot" : "futures",
        now: startedAt,
      });

      const refreshedAt = this.clock();
      state.lastUniverseRefresh = refreshedAt;
      state.facts = {
        watched: carve.watched,
        universeCount:
          carve.watched.length + carve.rejected.length + carve.unsubscribed.length + carve.noLiqCoverage.length,
        refreshMin: state.refreshMin,
        lastUniverseRefresh: refreshedAt,
        // `:253764`: `p > 0 ? g + p * 6e4 : null` — a zero interval has no next.
        nextUniverseRefresh: state.refreshMin > 0 ? refreshedAt + state.refreshMin * 60_000 : null,
        refreshPending: false,
        nativeUniverseWarmFailure: null,
        filteredOut: carve.rejected,
        notSubscribed: carve.unsubscribed.map((row) => ({ ...row, reason: unsubscribedReason(row, budget) })),
        noLiqCoverage: carve.noLiqCoverage,
        watchBudget: budget,
      };
      state.failure = null;
      state.failureCount = 0;
      state.failureSince = 0;

      this.log(
        `[universe ${ctx}] refresh: ${carve.watched.length} watched, ${carve.rejected.length} filtered out, ` +
          `${carve.unsubscribed.length} outside the budget, ${carve.noLiqCoverage.length} without coverage`,
      );
      return state.facts;
    } catch (error) {
      state.failureCount += 1;
      const at = this.clock();
      if (!state.failureSince) state.failureSince = at;
      const record: NativeWarmFailure = {
        endpoint: UNIVERSE_ENDPOINTS.instruments,
        failures: state.failureCount,
        since: state.failureSince,
        lastAt: at,
        lastError: redact(error),
      };
      state.failure = record;
      // The rule at `:243947`/`:243939`: report at three consecutive failures.
      if (state.facts) {
        state.facts = {
          ...state.facts,
          nativeUniverseWarmFailure: state.failureCount >= WARM_FAILURE_REPORT_AT ? record : null,
        };
      }
      this.log(
        state.failureCount >= WARM_FAILURE_REPORT_AT
          ? `[universe ${ctx}] Bybit's instrument list failed ${state.failureCount} consecutive times: ${record.lastError}`
          : `[universe ${ctx}] refresh failed: ${record.lastError}; retrying`,
      );
      return state.facts;
    } finally {
      state.refreshPending = false;
      if (state.facts) {
        state.facts = {
          ...state.facts,
          nativeUniverseWarmFailure: state.failureCount >= WARM_FAILURE_REPORT_AT ? state.failure : null,
          refreshPending: false,
        };
      }
    }
  }

  /** Everything one refresh reads, through the injected fetch. */
  private async read(): Promise<VenuePayload> {
    const base = this.baseUrl;
    const instruments = await readBybitInstruments("linear", base, this.fetchJson, this.log);
    const tickers = await this.readList(`${base}${UNIVERSE_ENDPOINTS.tickers}?category=linear`);
    const spotInstruments = await this.readList(`${base}${UNIVERSE_ENDPOINTS.instruments}?category=spot`).catch(
      () => [] as Row[],
    );
    // `hEe` (`:14119`): a delisting check that fails is "none announced this
    // pass", not a failed refresh.
    const announcements = await this.readList(
      `${base}${UNIVERSE_ENDPOINTS.announcements}?locale=en-US&type=delistings&limit=50`,
    )
      .then((rows) => rows.map((row) => `${row.title ?? ""} ${row.description ?? ""}`))
      .catch(() => [] as string[]);
    return { instruments, tickers, spotInstruments, announcements };
  }

  private async readList(url: string): Promise<Row[]> {
    const result = await this.fetchJson(url);
    return Array.isArray(result?.list) ? (result.list as Row[]) : [];
  }
}

/** `i8e` (`:243942`): a failure sentence with URLs and keys stripped. */
function redact(error: unknown): string {
  const raw = String((error as Row)?.message ?? error ?? "unknown error");
  return (
    raw
      .replace(/https?:\/\/\S+/gi, "[remote endpoint]")
      .replace(/\b(api[_-]?key|signature|secret|token)=([^\s&]+)/gi, "$1=[redacted]")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim()
      .slice(0, 240) || "unknown error"
  );
}

/** Is the worker switched on for this process? Off unless asked (`CURRENTS_UNIVERSE=1`). */
export function universeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CURRENTS_UNIVERSE ?? "").trim() === "1";
}
