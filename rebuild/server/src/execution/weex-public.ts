/**
 * WEEX's size rules, read from the venue's public data.
 *
 * `WeexVenue` refuses to price or place a new entry without a `marketData`
 * cache, and says so: *"instrument rules come from the public-data cache and
 * none was injected"* (weex.ts, `instrumentsList`). That refusal is right —
 * WEEX's rules come from public market data rather than from a signed
 * endpoint — and this file is what supplies the cache, so a WEEX account can
 * reach the order path.
 *
 * Discovery reads:
 *
 *   GET /capi/v3/market/exchangeInfo        the instrument rows
 *   GET /capi/v3/market/apiTradingSymbols   which of them the API may trade
 *
 * on the host `WEEX_PUBLIC_REST ?? TRELLIS_WEEX_REST ?? api-contract.weex.com`,
 * refreshed every 30 minutes. Those two paths
 * are unsigned, which is why a public host is a separate setting from the signed
 * one.
 *
 * What is read and what is not: the row filters for a tradable perpetual, and
 * the two precisions. A *pair scanner* would also join a 24-hour ticker and a
 * premium row to every instrument, because it needs a price and a funding rate;
 * an order only needs the step, the minimum and the caps, so this reader does not
 * invent values for fields it does not fetch. A row whose step is unreadable is
 * skipped rather than defaulted: an `unreadable` row is recorded instead of
 * traded.
 */

import { asNumber, asText, isSuccessStatus, Transport, type FetchLike } from "./wire.ts";
import { hasRepeatedJsonMembers, matchingOrderEcho } from "./position-order-read.ts";
import { WeexEntryDataInvalid, weexEntryInstrument, weexSymbolEcho, type WeexInstrument, type WeexMarketData } from "./weex.ts";

/** The public-data host setting, checked before the signed host. */
export const WEEX_PUBLIC_REST_ENV = "WEEX_PUBLIC_REST";
export const WEEX_PUBLIC_DEFAULT = "https://api-contract.weex.com";

/** The census is refreshed every 30 minutes. */
const CENSUS_TTL_MS = 30 * 60_000;

/** The envelope codes WEEX treats as success (weex.ts `SUCCESS_CODES`). */
const SUCCESS_CODES = new Set(["", "0", "00000", "200", "200000", "SUCCESS"]);

export interface WeexPublicOptions {
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** `WEEX_PUBLIC_REST`, then the signed host, then the venue's own. */
export function weexPublicBaseUrl(env: NodeJS.ProcessEnv, signedBaseUrl?: string): string {
  const configured = String(env[WEEX_PUBLIC_REST_ENV] ?? "").trim();
  if (configured) return configured.replace(/\/$/, "");
  if (signedBaseUrl) return signedBaseUrl.replace(/\/$/, "");
  return WEEX_PUBLIC_DEFAULT;
}

const ROW_CONTAINERS = ["data", "list", "rows", "symbols"];
const CONTRACT_SYMBOLS = ["symbol", "contractCode"];
const ELIGIBLE_SYMBOLS = [...CONTRACT_SYMBOLS, "instId"];
const QUOTE_ASSETS = ["quoteAsset", "quoteCoin", "marginCoin"];
const RAW_ENTRY_FIELDS = new Set([
  ...ROW_CONTAINERS, ...ELIGIBLE_SYMBOLS, ...QUOTE_ASSETS, "code", "contractType", "forwardContractFlag",
  "quantityPrecision", "pricePrecision", "minOrderSize", "maxOrderSize", "maxPositionSize", "marketOpenLimitSize",
]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function entryRows(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const record = recordOf(value);
  const fields = record ? ROW_CONTAINERS.filter((key) => Object.hasOwn(record, key)) : [];
  if (record && fields.length === 1) {
    const key = fields[0];
    if (Array.isArray(record[key])) return record[key] as unknown[];
    if (key === "data") {
      const nested = recordOf(record.data);
      const containers = nested ? ROW_CONTAINERS.filter((field) => Object.hasOwn(nested, field)) : [];
      if (nested && containers.length === 1 && Array.isArray(nested[containers[0]])) {
        return nested[containers[0]] as unknown[];
      }
    }
  }
  throw new WeexEntryDataInvalid("WEEX public entry data has no unambiguous instrument row container");
}

function entrySymbol(row: unknown, keys: readonly string[], uncertain: Set<string>): string | null {
  const record = recordOf(row);
  const symbols = record ? keys.map((key) => weexSymbolEcho(record[key])).filter((value) => value !== null) : [];
  const first = symbols[0];
  if (!record || !first) {
    // WEEX lists a few pairs whose names are not plain letters and digits (Chinese names).
    // They cannot be traded here, and one of them must not stop every other pair.
    const named = record && keys.some((key) => typeof record[key] === "string" && record[key].trim() !== "");
    if (named) return null;
    throw new WeexEntryDataInvalid("WEEX public entry data has an unverifiable instrument identity");
  }
  if (matchingOrderEcho(record, keys, first, true, weexSymbolEcho)) return first;
  for (const symbol of symbols) uncertain.add(symbol);
  return null;
}

/** One exchangeInfo row, in the units `WeexVenue` trades. */
function instrumentOf(row: unknown, eligible: ReadonlySet<string>): WeexInstrument | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const rawSymbol = asText(record.symbol) || asText(record.contractCode);
  const symbol = rawSymbol.trim().toUpperCase();
  // A symbol is upper-case alphanumerics, 3 to 40 of them.
  if (!/^[A-Z0-9]{3,40}$/.test(symbol)) return null;
  if (eligible.size && !eligible.has(symbol)) return null;

  const contractType = asText(record.contractType).toUpperCase();
  const quote = (
    asText(record.quoteAsset) ||
    asText(record.quoteCoin) ||
    asText(record.marginCoin)
  ).toUpperCase();
  const forward = record.forwardContractFlag === true || record.forwardContractFlag === "true";
  // A perpetual, USDT-margined, forward contract, and nothing else.
  if (!contractType.endsWith("PERPETUAL") || quote !== "USDT" || !forward) return null;

  // The precision is decimal places, and the step is 10^-n.
  const qtyDp = asNumber(record.quantityPrecision);
  const pxDp = asNumber(record.pricePrecision);
  if (qtyDp === null || !Number.isInteger(qtyDp) || qtyDp < -12 || qtyDp > 18) return null;
  if (pxDp === null || !Number.isInteger(pxDp) || pxDp < -12 || pxDp > 18) return null;
  const qtyStep = Number(`1e${-qtyDp}`);
  const priceStep = Number(`1e${-pxDp}`);
  if (!(qtyStep > 0) || !(priceStep > 0)) return null;

  const minQty = asNumber(record.minOrderSize);
  const maxOrderQty = asNumber(record.maxOrderSize);
  const maxPositionQty = asNumber(record.maxPositionSize);
  const marketOpenLimitQty = asNumber(record.marketOpenLimitSize);
  // Every bound the adapter pre-refuses against must be present: a missing cap
  // would silently remove a refusal, which is worse than skipping the pair.
  if (!(minQty !== null && minQty > 0)) return null;
  if (!(maxOrderQty !== null && maxOrderQty > 0)) return null;
  if (!(maxPositionQty !== null && maxPositionQty > 0)) return null;
  if (!(marketOpenLimitQty !== null && marketOpenLimitQty > 0)) return null;

  const maxLeverage = asNumber(record.maxLeverage);
  return {
    symbol,
    qtyStep,
    priceStep,
    // One pair (VVVUSDT) states a minimum below its own step; the smallest size that can be sent is one step.
    minQty: Math.max(minQty, qtyStep),
    maxOrderQty,
    maxPositionQty,
    ...(typeof record.maxPositionSize === "string" ? { maxPositionQtyText: record.maxPositionSize } : {}),
    marketOpenLimitQty,
    ...(maxLeverage !== null && maxLeverage > 0 ? { maxLeverage } : {}),
  };
}

export function createWeexPublicData(options: WeexPublicOptions = {}): WeexMarketData {
  const transport = new Transport({
    venue: "weex-public",
    baseUrl: options.baseUrl ?? WEEX_PUBLIC_DEFAULT,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const now = options.now ?? Date.now;

  async function read(path: string, exactPositionCap = false, forEntry = false): Promise<unknown[]> {
    const answer = await transport.json({ method: "GET", path });
    const envelope =
      answer.body && typeof answer.body === "object" ? (answer.body as Record<string, unknown>) : {};
    if (!isSuccessStatus(answer.status) || !SUCCESS_CODES.has(asText(envelope.code))) {
      throw new Error(
        `weex public data ${path}: ${asText(envelope.msg) || answer.text || `HTTP ${answer.status}`} ` +
          `(${asText(envelope.code) || answer.status})`,
      );
    }
    if (forEntry) {
      if (answer.bodyUnreadable || !answer.text) throw new Error(`WEEX public entry data for ${path} could not be read`);
      if (hasRepeatedJsonMembers(answer.text, RAW_ENTRY_FIELDS)) {
        throw new WeexEntryDataInvalid(`WEEX public entry data for ${path} repeats a field`);
      }
    }
    // `OK`: the rows are the body itself, or under data/list/rows/symbols.
    let data = envelope.data ?? answer.body;
    if (exactPositionCap && !answer.bodyUnreadable && answer.text) {
      if (hasRepeatedJsonMembers(answer.text, new Set(["maxPositionSize"]))) {
        throw new Error("WEEX exchangeInfo repeats the position maximum");
      }
      const parsed = JSON.parse(answer.text, (key, value, context) => {
        if (key !== "maxPositionSize" || typeof value !== "number") return value;
        if (!context?.source) throw new Error("WEEX exchangeInfo has no exact position maximum");
        return context.source;
      });
      if (forEntry) return entryRows(parsed);
      data = parsed?.data ?? parsed;
    }
    if (forEntry) return entryRows(answer.body);
    if (Array.isArray(data)) return data;
    if (data && typeof data === "object") {
      for (const key of ROW_CONTAINERS) {
        const rows = (data as Record<string, unknown>)[key];
        if (Array.isArray(rows)) return rows;
      }
    }
    return [];
  }

  async function load(forEntry: boolean) {
    const [exchangeInfo, apiSymbols] = await Promise.all([
      read("/capi/v3/market/exchangeInfo", true, forEntry),
      read("/capi/v3/market/apiTradingSymbols", false, forEntry),
    ]);
    const uncertain = new Set<string>();
    const eligible = new Set(
      apiSymbols
        .map((row) => {
          if (forEntry) {
            const symbol = weexSymbolEcho(row);
            return symbol ?? entrySymbol(row, ELIGIBLE_SYMBOLS, uncertain);
          }
          if (typeof row === "string") return row.trim().toUpperCase();
          if (!row || typeof row !== "object") return "";
          const record = row as Record<string, unknown>;
          return (asText(record.symbol) || asText(record.contractCode) || asText(record.instId))
            .trim()
            .toUpperCase();
        })
        .filter((symbol): symbol is string => Boolean(symbol)),
    );
    const rows: WeexInstrument[] = [];
    for (const row of exchangeInfo) {
      const symbol = forEntry ? entrySymbol(row, ELIGIBLE_SYMBOLS, uncertain) : null;
      if (forEntry && (!symbol || (apiSymbols.length > 0 && !eligible.has(symbol)))) continue;
      const instrument = instrumentOf(row, eligible);
      if (symbol) {
        const record = row as Record<string, unknown>;
        const quote = QUOTE_ASSETS.map((key) => record[key]).find((value): value is string => typeof value === "string");
        if (!instrument || !quote || !matchingOrderEcho(record, QUOTE_ASSETS, quote.toUpperCase(), true,
          (value) => typeof value === "string" && value.length > 0 ? value.toUpperCase() : null)) {
          uncertain.add(symbol);
          continue;
        }
      }
      if (instrument) rows.push(instrument);
    }
    if (!rows.length && (!forEntry || !exchangeInfo.length)) {
      // An empty census is not "WEEX has no pairs"; it is a read this build must
      // not act on. The adapter refuses every entry without a row, so saying so
      // here is the same refusal one step earlier and with a better sentence.
      const InvalidCensus = forEntry ? WeexEntryDataInvalid : Error;
      throw new InvalidCensus(
        "weex public data: exchangeInfo named no tradable USDT perpetual; refusing to price anything from an empty census",
      );
    }
    return { rows, uncertain };
  }

  function census(forEntry: boolean) {
    type Result = Awaited<ReturnType<typeof load>>;
    let cached: { capturedAt: number; value: Result } | null = null;
    let loading: Promise<Result> | null = null;
    async function read() {
      if (cached && now() - cached.capturedAt < CENSUS_TTL_MS) return cached.value;
      if (!loading) {
        cached = null;
        loading = load(forEntry).then((value) => {
          cached = { capturedAt: now(), value };
          return value;
        }).finally(() => { loading = null; });
      }
      return loading;
    }
    return { read, invalidate: () => { cached = null; } };
  }

  const generic = census(false);
  const entry = census(true);
  return {
    async instruments() {
      return (await generic.read()).rows;
    },
    async entryInstrument(symbol) {
      const { rows, uncertain } = await entry.read();
      try {
        if (uncertain.has(symbol)) {
          throw new WeexEntryDataInvalid(`WEEX position maximum or instrument identity could not be verified for ${symbol}`);
        }
        return weexEntryInstrument(rows, symbol);
      } catch (error) {
        entry.invalidate();
        throw error;
      }
    },
  };
}
