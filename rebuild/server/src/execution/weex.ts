/**
 * WEEX USDT-M futures.
 *
 * WEEX is the venue with the most opinionated refusals in the bundle and the
 * one place where the original is plainly wrong. Both are reproduced faithfully
 * in shape and deliberately in the second case:
 *
 *  - **No number is reformatted here.** `quantity` and `price` go out through
 *    `YK` (187351), WEEX's twin of `As` — plain decimal, exponent notation
 *    expanded, no step applied at submit. Steps exist (`BEe`, 49001) and are used
 *    only to *pre-refuse* on min/max (188265-188268).
 *  - **`contracts` is a refusal** (188204): `WEEX linear orders use base
 *    quantity; contracts are unsupported`.
 *  - **The side must agree with the leg** (188211-188212), and `clientId` is
 *    mandatory (188205). The canonical id is re-encoded by `cF` into a broker id
 *    (48837); that encoding depends on tables this slice does not decode, so the
 *    id is sent unchanged after a length check, and that gap is named here
 *    rather than guessed.
 *  - **`cancelOrder` (188571-188580) never verifies the answer.** Every other
 *    adapter does. Spec 5.6 says a rebuild should not copy that, so this
 *    implementation re-reads the order and refuses to report success while the
 *    venue still shows it resting.
 *
 * Market rules come from the shared public-data cache in the original
 * (`this.marketData.instruments()`, 187985), not from a signed endpoint, so they
 * are injected here: pass `marketData` or WEEX will refuse new entries for want
 * of an eligibility check, exactly as `assertEntryAllowed` does (188264).
 */

import {
  asNumber,
  asText,
  firstNumber,
  firstOf,
  isSuccessStatus,
  sortedQuery,
  type FetchLike,
  Transport,
  VenueHttpError,
  weexSignature,
} from "./wire.ts";
import { classifySubmit } from "./classify.ts";
import { compareNonnegativeDecimals, multiplyNonnegativeDecimals, plainDecimal, sumNonnegativeDecimals } from "./format.ts";
import {
  decimalEcho, exactOrderAmount, hasRepeatedJsonMembers, lowerEcho, matchingOrderEcho, matchingWeexOwnership, orderEcho,
  preserveOrderId, stringEcho,
} from "./position-order-read.ts";
import {
  type AccountUsage,
  type ClientIdLookup,
  type Instrument,
  type MarketRules,
  type OrderRequest,
  type OrderState,
  type PlacedOrder,
  type Position,
  type PositionOrderRead,
  type PositionSide,
  VenueOrderUnreadable,
  VenueRefusal,
  VenueSubmitError,
  type VenueAdapter,
  type WeexOrderOwnership,
} from "./types.ts";

/** `L8t` (48960): the only strings that count as a WEEX success. */
const SUCCESS_CODES = new Set(["", "0", "00000", "200", "200000", "SUCCESS"]);

/** `MGe` (187417): the order-history page cap a client-id lookup will walk. */
const HISTORY_PAGE_CAP = 8;
const ORDER_IDS = ["orderId", "id"];
const CLIENT_IDS = ["clientOrderId", "newClientOrderId", "origClientOrderId"];
const POSITION_LEGS = ["positionSide", "posSide", "holdSide"];
const SYMBOLS = ["symbol", "contractCode"];
const RAW_OWNERSHIP_FIELDS = new Set([...ORDER_IDS, ...CLIENT_IDS, ...POSITION_LEGS, ...SYMBOLS, "side", "data", "code"]);
const EXECUTED_BASE = ["executedQty", "cumFillSize", "filledQty"];
const EXECUTED_QUOTE = ["cumQuote", "cumFillValue", "executedValue"];
const EXECUTION_AVERAGE = ["avgPrice", "averagePrice"];
const RAW_EXECUTION_AMOUNTS = new Set([...EXECUTED_BASE, ...EXECUTED_QUOTE, ...EXECUTION_AVERAGE]);
const RAW_DETAIL_FIELDS = new Set([...RAW_OWNERSHIP_FIELDS, ...RAW_EXECUTION_AMOUNTS, "status", "orderStatus"]);
const POSITION_SIZES = ["size", "positionAmt", "qty"] as const;
const POSITION_SIDES = ["side", "positionSide"];
const RAW_POSITION_FIELDS = new Set([...POSITION_SIZES, ...SYMBOLS, ...POSITION_SIDES, "data", "code"]);

/** A successful preflight read was explicitly rejected by local entry validation. */
export class WeexEntryDataInvalid extends Error {}

function positionDecimal(value: unknown): string | null {
  if (typeof value !== "string") return decimalEcho(value, true);
  const text = value.trim().replace(/^\+/, "");
  if (/^-0+(?:\.0+)?(?:e[+-]?\d+)?$/i.test(text)) return "0";
  return decimalEcho(text.replace(/^\./, "0.").replace(/\.(?=e|$)/i, ""), true);
}

export function weexEntryInstrument(rows: readonly WeexInstrument[], symbol: string): WeexInstrument | undefined {
  const matching = rows.filter((row) => row.symbol === symbol);
  const first = matching[0];
  if (!first) return undefined;
  const cap = positionLimit(first);
  if (cap === null || matching.some((row) => {
    const other = positionLimit(row);
    return other === null || compareNonnegativeDecimals(cap, other) !== 0;
  })) {
    throw new WeexEntryDataInvalid(`WEEX position maximum could not be verified for ${symbol}`);
  }
  return first;
}

function positionLimit(row: WeexInstrument): string | null {
  const limit = positionDecimal(row.maxPositionQtyText === undefined ? row.maxPositionQty : row.maxPositionQtyText);
  return limit !== null && Number(limit) === row.maxPositionQty && row.maxPositionQty > 0 ? limit : null;
}

export function weexSymbolEcho(value: unknown): string | null {
  const symbol = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z0-9]{3,40}$/.test(symbol) ? symbol : null;
}

function entryPositionIdentity(record: Record<string, unknown>): Pick<Position, "symbol" | "side"> {
  const symbol = weexSymbolEcho(firstOf(record, SYMBOLS));
  const side = lowerEcho(firstOf(record, POSITION_SIDES));
  if (!symbol || (side !== "long" && side !== "short") ||
      !matchingOrderEcho(record, SYMBOLS, symbol, true, weexSymbolEcho) ||
      !matchingOrderEcho(record, POSITION_SIDES, side, true, lowerEcho)) {
    throw new WeexEntryDataInvalid("WEEX allPosition returned an unverifiable position symbol or side");
  }
  return { symbol, side };
}

function entryPositionSize(record: Record<string, unknown>): string {
  let size: string | null = null;
  for (const field of POSITION_SIZES) {
    if (!Object.hasOwn(record, field)) continue;
    const value = positionDecimal(record[field]);
    if (value === null || (size !== null && compareNonnegativeDecimals(size, value) !== 0)) {
      throw new WeexEntryDataInvalid("WEEX allPosition returned an unverifiable position size");
    }
    size ??= value;
  }
  if (size === null) throw new WeexEntryDataInvalid("WEEX allPosition returned an unverifiable position size");
  return size;
}

function exactWeexOrderId(row: unknown): string | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const record = row as Record<string, unknown>;
  const orderId = orderEcho(record.orderId ?? record.id);
  return orderId && matchingOrderEcho(record, ORDER_IDS, orderId, true) ? orderId : null;
}

/** The public-data instrument row WEEX trades from (`BEe`, 49001-49010). */
export interface WeexInstrument {
  readonly symbol: string;
  readonly qtyStep?: number;
  readonly priceStep?: number;
  readonly minQty: number;
  readonly maxOrderQty: number;
  readonly marketOpenLimitQty: number;
  readonly maxPositionQty: number;
  readonly maxPositionQtyText?: string;
  readonly maxLeverage?: number;
}

export interface WeexMarketData {
  instruments(): Promise<readonly WeexInstrument[]>;
  entryInstrument?(symbol: string): Promise<WeexInstrument | undefined>;
  /** Optional: a fresh, eligible price. The original refuses entries without one. */
  freshEligiblePrice?(symbol: string): Promise<number | null>;
}

export interface WeexOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  marketData?: WeexMarketData;
  /** `WEEX_DISABLE_ENTRIES` equivalent: refuses new exposure, allows closes. */
  disableEntries?: boolean;
}

export class WeexVenue implements VenueAdapter {
  readonly venue = "weex" as const;
  readonly label = "WEEX";

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly transport: Transport;
  private readonly marketData: WeexMarketData | null;
  private readonly disableEntries: boolean;

  private signedOffsetMs = 0;
  private signedAt = 0;
  private refreshingClock: Promise<void> | null = null;
  private cachedInstruments: readonly WeexInstrument[] | null = null;

  constructor(
    apiKey: string,
    apiSecret: string,
    passphrase: string,
    options: WeexOptions = {},
  ) {
    if (!apiKey || !apiSecret) throw new VenueRefusal("weex: apiKey and secret are required");
    if (!passphrase) throw new VenueRefusal("WEEX requires an API passphrase");
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.passphrase = passphrase;
    this.marketData = options.marketData ?? null;
    this.disableEntries = options.disableEntries === true;
    this.transport = new Transport({
      venue: "weex",
      baseUrl: options.baseUrl ?? "https://api-contract.weex.com",
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }

  /* ---------------------------------------------------------------- wire */

  private async signingTimestamp(): Promise<string> {
    if (!this.signedAt || Date.now() - this.signedAt >= 30 * 60_000) {
      if (!this.refreshingClock) {
        this.refreshingClock = (async () => {
          const sentAt = Date.now();
          const answer = await this.transport.json({
            method: "GET",
            path: "/capi/v3/market/time",
          });
          const body =
            answer.body && typeof answer.body === "object"
              ? (answer.body as Record<string, unknown>)
              : {};
          const data =
            body.data && typeof body.data === "object"
              ? (body.data as Record<string, unknown>)
              : body;
          const serverTime = asNumber(data.serverTime);
          if (!isSuccessStatus(answer.status) || serverTime === null) {
            throw new Error("weex: signed clock could not be read from /capi/v3/market/time");
          }
          this.signedOffsetMs = Math.round(serverTime - (sentAt + Date.now()) / 2);
          this.signedAt = Date.now();
        })();
      }
      try {
        await this.refreshingClock;
      } finally {
        this.refreshingClock = null;
      }
    }
    return String(Date.now() + this.signedOffsetMs);
  }

  /**
   * `callOnce` (187868-187982): `timestamp + METHOD + path + ?sortedQuery +
   * body`, HMAC-SHA256, base64 — WEEX sorts the query before signing, which is
   * the one difference from Bitget's otherwise identical recipe.
   */
  private async call(
    method: string,
    path: string,
    query: Record<string, unknown> = {},
    body?: unknown,
    beforeSend?: OrderRequest["beforeSend"],
    exact: boolean | "position-sizes" = false,
  ): Promise<unknown> {
    const queryString = sortedQuery(query);
    const bodyString = body === undefined ? "" : JSON.stringify(body);
    const timestamp = await this.signingTimestamp();
    const signature = weexSignature({
      secret: this.apiSecret,
      timestamp,
      method,
      path,
      queryString,
      body: bodyString,
    });

    const answer = await this.transport.json({
      method,
      path,
      query: queryString,
      body: bodyString || undefined,
      beforeSend,
      headers: {
        "ACCESS-KEY": this.apiKey,
        "ACCESS-SIGN": signature,
        "ACCESS-TIMESTAMP": timestamp,
        "ACCESS-PASSPHRASE": this.passphrase,
        "Content-Type": "application/json",
        "User-Agent": "wickhunter-rebuild/0.1",
      },
    });

    const envelope =
      answer.body && typeof answer.body === "object" ? (answer.body as Record<string, unknown>) : {};
    const exactIds = exact === true;
    const exactDetail = exactIds && method === "GET" && path === "/capi/v3/order";
    if (exactIds && !answer.bodyUnreadable && answer.text &&
        hasRepeatedJsonMembers(answer.text, exactDetail ? RAW_DETAIL_FIELDS : RAW_OWNERSHIP_FIELDS)) {
      throw new VenueOrderUnreadable("WEEX bot entry response repeats an identity or execution field");
    }
    const code = asText(envelope.code);
    if (!isSuccessStatus(answer.status) || !SUCCESS_CODES.has(code)) {
      throw new VenueHttpError(
        `weex ${path}: ${asText(envelope.msg) || answer.text || `HTTP ${answer.status}`} (${code || answer.status})`,
        {
          status: answer.status,
          code: code || undefined,
          bodyUnreadable: answer.bodyUnreadable === true,
        },
      );
    }
    if (exactIds) {
      if (answer.bodyUnreadable || !answer.text || Array.isArray(envelope) || !Object.hasOwn(envelope, "data")) {
        throw new VenueOrderUnreadable("WEEX bot entry response has no readable data envelope");
      }
      return JSON.parse(answer.text, (key, value, context) => {
        if (ORDER_IDS.includes(key)) return preserveOrderId(value, context);
        if (exactDetail && RAW_EXECUTION_AMOUNTS.has(key) && typeof value === "number") return context?.source ?? null;
        return value;
      }).data;
    }
    if (exact === "position-sizes") {
      if (answer.bodyUnreadable || !answer.text) throw new Error("WEEX allPosition response could not be read");
      if (!Object.hasOwn(envelope, "data")) throw new WeexEntryDataInvalid("WEEX allPosition has no verifiable data envelope");
      if (hasRepeatedJsonMembers(answer.text, RAW_POSITION_FIELDS)) {
        throw new WeexEntryDataInvalid("WEEX allPosition repeats a position field");
      }
      return JSON.parse(answer.text, (key, value, context) => {
        if (!POSITION_SIZES.some((name) => name === key) || typeof value !== "number") return value;
        if (!context?.source) throw new Error("WEEX allPosition has no exact position size");
        return context.source;
      }).data;
    }
    return envelope.data;
  }

  /* ------------------------------------------------------------- census */

  private async instrumentsList(): Promise<readonly WeexInstrument[]> {
    if (this.cachedInstruments) return this.cachedInstruments;
    if (!this.marketData) {
      throw new VenueRefusal(
        "weex: instrument rules come from the public-data cache and none was injected; " +
          "refusing to size or pre-refuse an order without them",
      );
    }
    this.cachedInstruments = await this.marketData.instruments();
    return this.cachedInstruments;
  }

  async instruments(): Promise<Instrument[]> {
    const rows = await this.instrumentsList();
    return rows.map((row) => ({
      symbol: row.symbol,
      qtyStep: row.qtyStep ?? 0,
      priceStep: row.priceStep ?? 0,
      minQty: row.minQty,
      minNotional: null,
      maxQty: row.maxOrderQty,
      market: "futures",
    }));
  }

  async marketRules(symbol: string): Promise<MarketRules | null> {
    const row = (await this.instrumentsList()).find((candidate) => candidate.symbol === symbol);
    if (!row) return null;
    return {
      symbol,
      qtyStep: row.qtyStep ?? 0,
      priceStep: row.priceStep ?? 0,
      minQty: row.minQty,
      minNotional: null,
      maxQty: row.maxOrderQty,
    };
  }

  /** `Hx` (49016-49021): upper-case, `^[A-Z0-9]{3,40}$`, else throw. */
  private symbolOf(symbol: string): string {
    const upper = String(symbol ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{3,40}$/.test(upper)) {
      throw new VenueRefusal(`Invalid WEEX symbol: ${JSON.stringify(symbol)}`);
    }
    return upper;
  }

  /**
   * `assertEntryAllowed` (188259-188268): a new entry needs a fresh eligible
   * price, an instrument row, and four legal bounds. Closes skip it.
   */
  private async assertEntryAllowed(request: OrderRequest, symbol: string, quantity: string): Promise<void> {
    if (this.marketData?.freshEligiblePrice) {
      const price = await this.marketData.freshEligiblePrice(symbol);
      if (!(typeof price === "number" && Number.isFinite(price) && price > 0)) {
        throw VenueSubmitError.beforeOrderDispatch(
          `WEEX entry refused: ${symbol} is ineligible or its market data is stale`,
        );
      }
    }
    const row = this.marketData?.entryInstrument
      ? await this.marketData.entryInstrument(symbol)
      : weexEntryInstrument(await (this.marketData?.instruments() ?? this.instrumentsList()), symbol);
    if (!row) {
      throw VenueSubmitError.beforeOrderDispatch(`WEEX entry refused: ${symbol} is not API-eligible`);
    }
    if (request.qty < row.minQty) {
      throw VenueSubmitError.beforeOrderDispatch(
        `WEEX entry quantity ${request.qty} is below ${symbol} minimum ${row.minQty}`,
      );
    }
    if (request.qty > row.maxOrderQty) {
      throw VenueSubmitError.beforeOrderDispatch(
        `WEEX entry quantity ${request.qty} exceeds ${symbol} order maximum ${row.maxOrderQty}`,
      );
    }
    if (request.type === "market" && request.qty > row.marketOpenLimitQty) {
      throw VenueSubmitError.beforeOrderDispatch(
        `WEEX market entry quantity ${request.qty} exceeds ${symbol} market maximum ${row.marketOpenLimitQty}`,
      );
    }
    const sizes = new Map<Position, string>();
    const open = (await this.positions({ symbol, side: request.positionSide, sizes }))
      .filter((position) => position.symbol === symbol && position.side === request.positionSide)
      .map((position) => sizes.get(position) ?? plainDecimal(position.size));
    const total = sumNonnegativeDecimals([...open, quantity]);
    const limit = positionLimit(row);
    const comparison = total !== null && limit !== null
      ? compareNonnegativeDecimals(total, limit) : null;
    if (comparison === null) throw new WeexEntryDataInvalid("WEEX position maximum could not be verified");
    if (comparison === 1) {
      throw VenueSubmitError.beforeOrderDispatch(
        `WEEX entry would exceed ${symbol} ${request.positionSide} position maximum ${row.maxPositionQty}`,
      );
    }
  }

  /* -------------------------------------------------------------- orders */

  /** The canonical client id check `cF` starts with (48839). */
  private clientIdOf(clientId: string): string {
    if (!clientId) {
      throw new VenueRefusal("WEEX order refused: canonical clientId is mandatory");
    }
    if (clientId.length > 32) {
      throw new VenueRefusal(
        "WEEX order refused: canonical client ID exceeds its 32-character maximum",
      );
    }
    return clientId;
  }

  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    const symbol = this.symbolOf(request.symbol);
    if (request.contracts !== undefined) {
      throw new VenueRefusal("WEEX linear orders use base quantity; contracts are unsupported");
    }
    if (!request.clientId) {
      throw new VenueRefusal("WEEX order refused: canonical clientId is mandatory");
    }
    if (!Number.isFinite(request.qty) || request.qty <= 0) {
      throw new VenueRefusal("WEEX order refused: quantity must be positive");
    }
    if (request.type === "limit" && (!Number.isFinite(request.price) || Number(request.price) <= 0)) {
      throw new VenueRefusal("WEEX order refused: limit price must be positive");
    }
    if (request.side !== "buy" && request.side !== "sell") {
      throw new VenueRefusal("WEEX order refused: side must be buy or sell");
    }
    if (request.positionSide !== "long" && request.positionSide !== "short") {
      throw new VenueRefusal("WEEX order refused: positionSide must be long or short");
    }
    if (request.type !== "market" && request.type !== "limit") {
      throw new VenueRefusal("WEEX order refused: type must be market or limit");
    }
    const closing = request.closing === true || request.reduceOnly === true;
    const required = request.positionSide === "long" ? (closing ? "sell" : "buy") : closing ? "buy" : "sell";
    if (request.side !== required) {
      throw new VenueRefusal(
        `WEEX order refused: ${closing ? "closing" : "opening"} ${request.positionSide} requires ${required.toUpperCase()}`,
      );
    }
    if (this.disableEntries && !closing) {
      throw new VenueRefusal("WEEX new entries are disabled by WEEX_DISABLE_ENTRIES");
    }

    const clientId = this.clientIdOf(request.clientId);
    const quantity = plainDecimal(request.qty);
    if (!closing) {
      try {
        await this.assertEntryAllowed(request, symbol, quantity);
      } catch (error) {
        if (error instanceof WeexEntryDataInvalid) throw VenueSubmitError.beforeOrderDispatch(error.message);
        throw error;
      }
    }

    const body: Record<string, unknown> = {
      symbol,
      side: request.side.toUpperCase(),
      positionSide: request.positionSide.toUpperCase(),
      type: request.type.toUpperCase(),
      quantity,
      reduceOnly: closing,
      newClientOrderId: clientId,
    };
    if (request.type === "limit") {
      body.price = plainDecimal(Number(request.price));
      body.timeInForce = request.postOnly ? "POST_ONLY" : "GTC";
    }

    try {
      const data = await this.call("POST", "/capi/v3/order", {}, body, request.beforeSend, request.exactOrderId);
      const orderId = request.exactOrderId ? exactWeexOrderId(data) : firstOf(data, ORDER_IDS);
      if (!orderId) {
        throw new VenueSubmitError("ambiguous", "WEEX place-order response carried no orderId");
      }
      if (request.exactOrderId) {
        this.verifyPositionIdentity(data, symbol, orderId, { clientId, side: request.side, leg: request.positionSide });
      }
      return { orderId };
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw classifySubmit("weex", error);
    }
  }

  /**
   * `cancelOrder` (188571-188580) sends the DELETE and returns without reading
   * the answer. This build then re-reads the order and refuses to claim success
   * while it still reads as live — the defect spec 5.6 warns about.
   */
  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    if (!orderId) throw new VenueRefusal("WEEX cancel requires an order ID");
    await this.call("DELETE", "/capi/v3/order", { orderId });
    const state = await this.getOrder(symbol, orderId);
    if (state && (state.status === "resting" || state.status === "partial")) {
      throw new Error(
        `weex: cancel ${orderId} was acknowledged but the order still reads ${state.status}; ` +
          `a cancel that returns 200 and did nothing is not a cancel`,
      );
    }
  }

  /** `CGe` (187360-187398): the status vocabulary, including `NEW` with a fill. */
  private parseOrder(row: unknown): OrderState {
    const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
    const statusWord = firstOf(record, ["status", "orderStatus"]).toUpperCase();
    const orderQty = optionalDecimal(record, ["origQty", "quantity", "size"]);
    const orderPrice = optionalDecimal(record, ["price", "orderPrice"]);
    if (orderQty !== undefined && !(orderQty > 0)) {
      throw new Error("WEEX order quantity/price cannot be negative or zero");
    }
    if (orderPrice !== undefined && orderPrice < 0) {
      throw new Error("WEEX order quantity/price cannot be negative or zero");
    }
    const filledBase = optionalDecimal(record, EXECUTED_BASE);
    if (filledBase === undefined) {
      throw new Error("WEEX order lookup omitted executed quantity");
    }
    const avgPrice = optionalDecimal(record, EXECUTION_AVERAGE) ?? 0;
    const filledQuote = optionalDecimal(record, EXECUTED_QUOTE);
    if (filledBase < 0 || avgPrice < 0 || (filledQuote ?? 0) < 0) {
      throw new Error("WEEX order execution totals cannot be negative");
    }
    let status: OrderState["status"];
    if (statusWord === "FILLED") status = "filled";
    else if (["CANCELED", "CANCELLED", "REJECTED", "EXPIRED"].includes(statusWord)) status = "gone";
    else if (statusWord === "PARTIALLY_FILLED") status = "partial";
    else if (["NEW", "OPEN", "PENDING", "ACCEPTED", "CANCELING"].includes(statusWord)) {
      status = filledBase > 0 ? "partial" : "resting";
    } else {
      throw new Error(`WEEX returned unknown order status ${JSON.stringify(statusWord || "<missing>")}`);
    }
    if ((status === "filled" || statusWord === "PARTIALLY_FILLED") && !(filledBase > 0)) {
      throw new Error(`WEEX ${statusWord} order returned no positive executed quantity`);
    }
    const price =
      avgPrice > 0 ? avgPrice : filledBase > 0 && (filledQuote ?? 0) > 0 ? (filledQuote as number) / filledBase : 0;
    if (filledBase > 0 && !(price > 0)) {
      throw new Error("WEEX filled order returned no positive average price or executed quote quantity");
    }
    const quote = filledQuote !== undefined && filledQuote > 0 ? filledQuote : filledBase * price;
    return {
      status,
      filledBase,
      filledQuote: quote,
      avgPrice: price,
      ...(orderQty !== undefined ? { orderQty } : {}),
      ...(orderPrice !== undefined && orderPrice > 0 ? { orderPrice } : {}),
    };
  }

  private verifyPositionIdentity(
    row: unknown, symbol: string, orderId: string, position: PositionOrderRead, symbolRequired = false,
  ): Record<string, unknown> {
    const record = row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : {};
    if (exactWeexOrderId(record) !== orderId ||
        !matchingOrderEcho(record, SYMBOLS, symbol, symbolRequired, stringEcho) ||
        !matchingOrderEcho(record, CLIENT_IDS, position.clientId, false, stringEcho) ||
        !matchingOrderEcho(record, ["side"], position.side, false, lowerEcho) ||
        !matchingOrderEcho(record, POSITION_LEGS, position.leg, false, lowerEcho)) {
      throw new VenueOrderUnreadable("WEEX order response omits or contradicts the original bot entry identity");
    }
    return record;
  }

  private ownership(symbol: string, orderId: string, position: PositionOrderRead, source: WeexOrderOwnership["source"]): WeexOrderOwnership {
    return { symbol, orderId, source, clientId: position.clientId, side: position.side, leg: position.leg };
  }

  private readOwnedDetail(record: Record<string, unknown>, proof: WeexOrderOwnership): OrderState {
    const state = this.parseOrder(record);
    if (!(state.filledBase > 0)) return { ...state, weexOwnership: proof };
    const base = exactOrderAmount(record, EXECUTED_BASE, "WEEX", true);
    const supplied = exactOrderAmount(record, EXECUTED_QUOTE, "WEEX", true);
    const average = exactOrderAmount(record, EXECUTION_AVERAGE, "WEEX", true);
    const quote = supplied ?? (base && average && multiplyNonnegativeDecimals(base, average));
    if (!base || !quote || !(Number(quote) > 0 && Number.isFinite(Number(quote)))) {
      throw new VenueOrderUnreadable("WEEX bot order detail has no exact positive executed quantity and quote");
    }
    return { ...state, weexOwnership: proof, weexExecution: {
      base, quote, quoteSource: supplied === null ? "derived" : "supplied",
      ...(average === null ? {} : { average }),
    } };
  }

  async getOrder(symbol: string, orderId: string, position?: PositionOrderRead): Promise<OrderState | null> {
    try {
      const data = await this.call("GET", "/capi/v3/order", { orderId }, undefined, undefined, Boolean(position));
      if (!data || typeof data !== "object") {
        throw new VenueOrderUnreadable("WEEX order lookup returned an invalid success payload");
      }
      if (position) {
        const upper = this.symbolOf(symbol);
        const record = this.verifyPositionIdentity(data, upper, orderId, position, true);
        let proof = position.weexOwnership;
        if (CLIENT_IDS.some((key) => Object.hasOwn(record, key))) {
          proof = this.ownership(upper, orderId, position, "detail-client");
        } else if (!matchingWeexOwnership(proof, upper, orderId, position)) {
          proof = await this.findPositionOwnership(upper, position) ?? undefined;
          if (!matchingWeexOwnership(proof, upper, orderId, position)) {
            throw new VenueOrderUnreadable("WEEX bot order detail has no independently verified client ID");
          }
        }
        return this.readOwnedDetail(record, proof);
      }
      return this.parseOrder(data);
    } catch (error) {
      // `DGe`/`AGe` (187607-187615): absence needs a readable body and a code
      // that means "no such order", never a 500 with the same code.
      if (error instanceof VenueHttpError) {
        const code = error.code ?? "";
        const message = error.message;
        const absentCode = ["-2011", "-2013", "-3200", "-3613"].includes(code);
        if (
          !error.bodyUnreadable &&
          absentCode &&
          /not (exist|found)|unknown order|does not exist/i.test(message) &&
          error.status >= 200 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          return null;
        }
        if (
          !error.bodyUnreadable &&
          (code === "FAILED_ORDER_NOT_FOUND" || message.trim().endsWith("FAILED_ORDER_NOT_FOUND")) &&
          error.status >= 200 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          return null;
        }
      }
      throw error;
    }
  }

  /* ---------------------------------------------------- client-id lookup */

  /**
   * The order carrying this client id (`getOrderByClientId`, 188619-188665).
   *
   * WEEX has no "read this client id" endpoint in this path; the reference asks
   * the two books it already keeps: the open orders first, then order history
   * from the id's own mint time (or the last 24 hours when the id is foreign),
   * page by page. Matching is on any of the three names WEEX uses for the same
   * field. Absence is only concluded when the history was read to its end; a walk
   * that hits the page cap without a match refuses to call the order gone,
   * because a truncated read is not evidence.
   */
  async getOrderByClientId(symbol: string, clientId: string, position?: PositionOrderRead): Promise<ClientIdLookup | null> {
    const wanted = this.clientIdOf(clientId);
    const upper = this.symbolOf(symbol);
    if (position) {
      if (position.clientId !== wanted) throw new VenueOrderUnreadable("WEEX bot client lookup left its original owner");
      const proof = await this.findPositionOwnership(upper, position);
      if (!proof) return null;
      // The lists establish the mapping. Only the detail read can supply execution amounts.
      return { orderId: proof.orderId, state: {
        status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0, filledBaseStated: false, weexOwnership: proof,
      } };
    }
    const carries = (row: unknown) => firstOf(row, CLIENT_IDS) === wanted;
    const lookupOf = (row: unknown): ClientIdLookup => {
      const orderId = firstOf(row, ORDER_IDS);
      if (!orderId) throw new VenueOrderUnreadable("WEEX client-id lookup returned a row without orderId");
      return { orderId, state: this.parseOrder(row) };
    };
    for (const row of await this.openOrderRows(upper)) if (carries(row)) return lookupOf(row);

    const now = Date.now();
    const minted = mintedAtOf(clientId);
    const from = minted !== null ? minted - 10 * 60_000 : now - 24 * 3_600_000;
    const { rows, truncated } = await this.orderHistoryRows(upper, from, now + 60_000);
    for (const row of rows) if (carries(row)) return lookupOf(row);
    if (truncated) {
      throw new Error(
        `WEEX client-id lookup ${wanted} could not be resolved within ${HISTORY_PAGE_CAP} order-history pages ` +
          `(${HISTORY_PAGE_CAP * 500} rows scanned); refusing to declare it absent`,
      );
    }
    return null;
  }

  private async findPositionOwnership(symbol: string, position: PositionOrderRead): Promise<WeexOrderOwnership | null> {
    const now = Date.now();
    const minted = mintedAtOf(position.clientId);
    const startTime = Math.max(0, Math.floor(minted === null ? now - 24 * 3_600_000 : minted - 10 * 60_000));
    const endTime = now + 60_000;
    const open = await this.positionList("/capi/v3/openOrders", { symbol }, 100, 20);
    const history = await this.positionList("/capi/v3/order/history", { symbol, startTime, endTime }, 500, HISTORY_PAGE_CAP);
    const rows = [...open, ...history];
    const wanted = rows.filter((row) => row.clientId === position.clientId);
    if (!wanted.length) return null;
    const orderId = wanted[0].orderId;
    if (wanted.some((row) => row.orderId !== orderId) ||
        rows.some((row) => row.orderId === orderId && row.clientId !== position.clientId)) {
      throw new VenueOrderUnreadable("WEEX bot entry lists contain competing order or client identities");
    }
    for (const row of wanted) this.verifyPositionIdentity(row.record, symbol, orderId, position, true);
    return this.ownership(symbol, orderId, position, "complete-lists");
  }

  private async positionList(
    path: string, query: { symbol: string; startTime?: number; endTime?: number }, limit: number, cap: number,
  ) {
    const rows: Array<{ orderId: string; clientId: string; record: Record<string, unknown> }> = [];
    const pages = new Set<string>();
    for (let page = 0; page < cap; page++) {
      const list = await this.call("GET", path, { ...query, limit, page }, undefined, undefined, true);
      if (!Array.isArray(list) || list.length > limit) {
        throw new VenueOrderUnreadable("WEEX bot entry ownership list did not return a readable page");
      }
      const pairs: string[] = [];
      for (const record of list) {
        const orderId = exactWeexOrderId(record);
        const key = orderId && CLIENT_IDS.find((alias) => Object.hasOwn(record, alias));
        const clientId = key ? stringEcho(record[key]) : null;
        if (!orderId || !clientId || !matchingOrderEcho(record, CLIENT_IDS, clientId, true, stringEcho) ||
            !matchingOrderEcho(record, SYMBOLS, query.symbol, true, stringEcho)) {
          throw new VenueOrderUnreadable("WEEX bot entry ownership list contains an unreadable row identity");
        }
        pairs.push(JSON.stringify([orderId, clientId]));
        rows.push({ orderId, clientId, record });
      }
      const signature = JSON.stringify(pairs.sort());
      if (pages.has(signature)) throw new VenueOrderUnreadable("WEEX bot entry ownership list repeats a page");
      pages.add(signature);
      if (list.length < limit) return rows;
    }
    throw new VenueOrderUnreadable("WEEX bot entry ownership list was truncated");
  }

  /** `openOrderRows` (188727-188748): open orders, 100 a page, 20 pages of cap. */
  private async openOrderRows(symbol: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const data = await this.call("GET", "/capi/v3/openOrders", { symbol, limit: 100, page });
      const list = Array.isArray(data) ? data : [];
      for (const row of list) {
        const id = firstOf(row, ["orderId", "id"]);
        if (!id) throw new Error("WEEX openOrders returned a row without orderId");
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push(row);
      }
      if (page === 19 && list.length === 100) {
        throw new Error("WEEX open-order pagination exceeded the safety cap");
      }
      if (list.length < 100) break;
    }
    return rows;
  }

  /**
   * `orderHistoryRows` (188666-188696): pages of 500 inside a window, de-duplicated
   * by order id, refusing to loop on a page that repeats itself.
   */
  private async orderHistoryRows(
    symbol: string,
    from: number,
    to: number,
  ): Promise<{ rows: unknown[]; truncated: boolean }> {
    const rows: unknown[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < HISTORY_PAGE_CAP; page += 1) {
      const data = await this.call("GET", "/capi/v3/order/history", {
        symbol,
        startTime: Math.max(0, Math.floor(from)),
        endTime: Math.floor(to),
        limit: 500,
        page,
      });
      const list = Array.isArray(data) ? data : [];
      let fresh = 0;
      for (const row of list) {
        const id = firstOf(row, ["orderId", "id"]);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        rows.push(row);
        fresh += 1;
      }
      if (list.length < 500) return { rows, truncated: false };
      if (fresh === 0) {
        throw new Error("WEEX order-history repeated a full page; refusing to declare the client id absent");
      }
    }
    return { rows, truncated: true };
  }

  /* ------------------------------------------------------------ account */

  /** `readPositions` (188849-188900). */
  async positions(entryScope?: Pick<Position, "symbol" | "side"> & { sizes: Map<Position, string> }): Promise<Position[]> {
    const data = await this.call("GET", "/capi/v3/account/position/allPosition", {}, undefined, undefined,
      entryScope ? "position-sizes" : false);
    const InvalidPosition = entryScope ? WeexEntryDataInvalid : Error;
    if (!Array.isArray(data)) {
      throw new InvalidPosition("WEEX allPosition returned an unexpected non-array payload");
    }
    const positions: Position[] = [];
    for (const row of data) {
      if (!row || typeof row !== "object") {
        throw new InvalidPosition("WEEX allPosition returned a non-object position row");
      }
      const record = row as Record<string, unknown>;
      const exact = entryScope ? entryPositionIdentity(record) : undefined;
      if (entryScope && exact && (exact.symbol !== entryScope.symbol || exact.side !== entryScope.side)) continue;
      const exactSize = exact && entryPositionSize(record);
      const sizeField = exactSize === undefined ? POSITION_SIZES.find((key) => asNumber(record[key]) !== null) : undefined;
      const size = Number(exactSize ?? (sizeField === undefined ? undefined : record[sizeField]));
      if (!Number.isFinite(size) || size < 0) {
        throw new Error("WEEX allPosition returned a missing or invalid position size");
      }
      const sideWord = exact?.side.toUpperCase() ?? firstOf(record, POSITION_SIDES).toUpperCase();
      if (sideWord !== "LONG" && sideWord !== "SHORT") {
        throw new Error(
          `WEEX allPosition returned unknown position side ${JSON.stringify(sideWord || "<missing>")}`,
        );
      }
      const symbol = exact?.symbol ?? this.symbolOf(firstOf(record, SYMBOLS));
      if (size === 0) continue;
      const notional = Math.abs(firstNumber(record, ["openValue", "positionValue"], 0));
      const entry = firstNumber(record, ["avgEntry", "entryPrice", "averageOpenPrice"], 0);
      const avgEntry = entry > 0 ? entry : notional / size;
      if (!Number.isFinite(avgEntry) || avgEntry <= 0) {
        throw new InvalidPosition("WEEX allPosition returned a positive position without a valid entry value");
      }
      const position: Position = {
        symbol,
        side: sideWord === "LONG" ? "long" : "short",
        size,
        avgEntry,
        leverage: firstNumber(record, ["leverage"], Number.NaN) || null,
      };
      if (exactSize !== undefined) entryScope?.sizes.set(position, exactSize);
      positions.push(position);
    }
    return positions;
  }

  /** `readWalletValues` (188049-188091). */
  async balances(): Promise<AccountUsage> {
    const data = await this.call("GET", "/capi/v3/account/balance");
    const rows = Array.isArray(data)
      ? data
      : Array.isArray((data as Record<string, unknown> | null)?.list)
        ? ((data as Record<string, unknown>).list as unknown[])
        : [];
    const usdt = rows.find(
      (row) => firstOf(row, ["asset", "coin"]).toUpperCase() === "USDT",
    ) as Record<string, unknown> | undefined;
    if (!usdt) {
      return { equityUsd: null, walletBalanceUsd: null, marginUsedUsd: null, marginUsedPct: null };
    }
    const equity = firstNumber(usdt, ["balance", "equity", "accountEquity"]);
    const wallet = firstNumber(usdt, ["walletBalance"]);
    const unrealized = firstNumber(usdt, ["unrealizePnl", "unrealizedPnl"]);
    if (Number.isFinite(equity)) {
      return {
        equityUsd: equity,
        walletBalanceUsd: Number.isFinite(wallet) ? wallet : Number.isFinite(unrealized) ? equity - unrealized : null,
        marginUsedUsd: null,
        marginUsedPct: null,
      };
    }
    const available = firstNumber(usdt, ["availableBalance", "available"]);
    if (!Number.isFinite(available)) {
      return { equityUsd: null, walletBalanceUsd: null, marginUsedUsd: null, marginUsedPct: null };
    }
    const frozen = firstNumber(usdt, ["frozen"], 0) || 0;
    const pnl = firstNumber(usdt, ["unrealizePnl", "unrealizedPnl"], 0) || 0;
    return {
      equityUsd: available + frozen + pnl,
      walletBalanceUsd: null,
      marginUsedUsd: null,
      marginUsedPct: null,
    };
  }
}

function optionalDecimal(record: Record<string, unknown>, names: readonly string[]): number | undefined {
  for (const name of names) {
    const value = record[name];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * `lg0` (187440): the mint time a canonical client id carries, in its third
 * segment, base36 (or all-digits). A foreign id, or one outside
 * 2020-01-01 .. now+1d, has no usable stamp and the caller falls back to a
 * 24-hour window instead of trusting it.
 */
function mintedAtOf(clientId: string, now = Date.now()): number | null {
  const stamp = clientId.split("-")[2] ?? "";
  if (!stamp) return null;
  const value = /^[0-9]{9,}$/.test(stamp) ? Number(stamp) : parseInt(stamp.toLowerCase(), 36);
  if (!Number.isFinite(value) || value < 1_577_836_800_000 || value > now + 86_400_000) return null;
  return value;
}
