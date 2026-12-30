/**
 * WEEX USDT-M futures.
 *
 * WEEX is the venue with the most opinionated refusals:
 *
 *  - **No number is reformatted here.** `quantity` and `price` go out as plain
 *    decimals, and a size or price off the pair's step is refused before
 *    sending (the order ticket rounds and shows the size first).
 *  - **Hedge mode is required.** WEEX has no API call to switch it, so a
 *    one-way account is refused with a plain instruction to switch in the app.
 *  - **`contracts` is a refusal**: `WEEX linear orders use base
 *    quantity; contracts are unsupported`.
 *  - **The side must agree with the leg**, and `clientId` is mandatory. The id
 *    is sent unchanged after a length check; WEEX broker-id encoding is not
 *    implemented, and that gap is named here rather than guessed.
 *  - **A cancel is verified.** The DELETE answer alone does not prove the order
 *    is gone, so this adapter re-reads the order and refuses to report success
 *    while the venue still shows it resting.
 *
 * Market rules come from a shared public-data cache, not from a signed
 * endpoint, so they are injected here: pass `marketData` or WEEX will refuse new
 * entries for want of an eligibility check.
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
import { gridAssert } from "./format.ts";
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
  type AccountPositionMode,
  type CredentialCheck,
  type MarginMode,
  type OpenOrder,
  type ProtectionIdentity,
  type ProtectionIntent,
  type ProtectionRead,
  type VenueProtection,
  type StepStopRequest,
  type StepStops,
  type VenueSetup,
  VenueOrderUnreadable,
  VenueRefusal,
  VenueSubmitError,
  type VenueAdapter,
  type WeexOrderOwnership,
} from "./types.ts";
import type { ClosedTrade } from "./types.ts";
import { closesFromFills, newestSince, num, weekWindows } from "./closed-history.ts";

/** The only strings that count as a WEEX success. */
const SUCCESS_CODES = new Set(["", "0", "00000", "200", "200000", "SUCCESS"]);

/** Codes where WEEX itself does not say whether the request took effect: unknown error, system error. */
const UNKNOWN_OUTCOME_CODES = new Set(["-1000", "-1054"]);
/** `CONTRACT_ORDER_NOT_EXIST`. */
const ORDER_NOT_EXIST = "-3200";
/** Timestamp refused as invalid or expired: this computer's clock moved since it was last compared. */
const CLOCK_CODES = new Set(["-1043", "-1046"]);

/** WEEX answers at most 100 orders or trades a page and refuses a larger `limit`. */
const PAGE_ROWS = 100;
/** The order-history page cap a client-id lookup will walk. Each page costs 10 of the 500 request weight per 10 s. */
const HISTORY_PAGE_CAP = 20;
/** Order and stop history: the start and end of one request may be at most 90 days apart. */
const HISTORY_SPAN_MS = 89 * 86_400_000;
/** The most trade-list requests one closed-trades read makes (weight 5 each). */
const TRADE_READ_CAP = 80;
const ORDER_IDS = ["orderId", "id"];
/** Ids are 18-digit numbers on the wire, longer than a JavaScript number holds. */
const LONG_IDS = new Set([...ORDER_IDS, "algoId", "actualOrderId"]);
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

/**
 * WEEX's v3 answers are the bare object or list; some calls (margin mode) and
 * the older envelope carry `{ code, msg, data }`. Either way, the content.
 */
function payloadOf(body: unknown): unknown {
  return body && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "data")
    ? (body as Record<string, unknown>).data : body;
}

/** An order or stop WEEX did not take can still answer HTTP 200, with `success: false` and the reason. */
function assertAccepted(row: unknown): void {
  const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
  if (record.success !== false) return;
  const code = asText(record.errorCode);
  throw new VenueHttpError(`WEEX refused it: ${asText(record.errorMessage) || "no reason given"}${code ? ` (${code})` : ""}`, {
    status: 200, code: code || undefined, ambiguous: UNKNOWN_OUTCOME_CODES.has(code),
  });
}

/** The public-data instrument row WEEX trades from. */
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
  /** Optional: a fresh, eligible price. Entries are refused without one. */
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
  readonly protectionStyle = "order" as const;
  readonly stepStops: StepStops = {
    place: (request) => this.placeStepStop(request),
    read: (symbol, clientId) => this.readStepStop(symbol, clientId),
    // An unknown or already-triggered stop answers `success: false`; the next read decides.
    cancel: async (_symbol, orderId) => { await this.requestCancel("/capi/v3/algoOrder", orderId); },
  };
  readonly conditionals: VenueProtection = {
    place: (intent, beforeSend) => this.placeProtection(intent, beforeSend),
    read: (intent, expected) => this.readProtection(intent, expected),
    cancel: (intent, identity) => this.cancelProtection(intent, identity),
  };
  readonly setup: VenueSetup = {
    setLeverage: (symbol, leverage) => this.setLeverage(symbol, leverage),
    setMarginMode: (symbol, mode) => this.setMarginMode(symbol, mode),
    setPositionMode: (mode) => this.setPositionMode(mode),
    verifyCredentials: () => this.verifyCredentials(),
    openOrders: (symbol) => this.openOrders(symbol),
    cancelAll: (symbol) => this.cancelAll(symbol),
  };
  private hedgeConfirmed = false;

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly transport: Transport;
  private readonly marketData: WeexMarketData | null;
  private readonly disableEntries: boolean;

  private signedOffsetMs = 0;
  private signedAt = 0;
  private refreshingClock: Promise<void> | null = null;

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
   * Signing: `timestamp + METHOD + path + ?sortedQuery +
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
        "User-Agent": "trellis/0.1",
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
      if (CLOCK_CODES.has(code)) this.signedAt = 0; // compare clocks again before the next request
      throw new VenueHttpError(
        `weex ${path}: ${asText(envelope.msg) || answer.text || `HTTP ${answer.status}`} (${code || answer.status})`,
        {
          status: answer.status,
          code: code || undefined,
          bodyUnreadable: answer.bodyUnreadable === true,
          ...(UNKNOWN_OUTCOME_CODES.has(code) ? { ambiguous: true } : {}),
        },
      );
    }
    if (exactIds) {
      if (answer.bodyUnreadable || !answer.text || !answer.body || typeof answer.body !== "object") {
        throw new VenueOrderUnreadable("WEEX bot entry response could not be read");
      }
      return payloadOf(JSON.parse(answer.text, (key, value, context) => {
        if (ORDER_IDS.includes(key)) return preserveOrderId(value, context);
        if (exactDetail && RAW_EXECUTION_AMOUNTS.has(key) && typeof value === "number") return context?.source ?? null;
        return value;
      }));
    }
    if (exact === "position-sizes") {
      if (answer.bodyUnreadable || !answer.text) throw new Error("WEEX allPosition response could not be read");
      if (hasRepeatedJsonMembers(answer.text, RAW_POSITION_FIELDS)) {
        throw new WeexEntryDataInvalid("WEEX allPosition repeats a position field");
      }
      return payloadOf(JSON.parse(answer.text, (key, value, context) => {
        if (!POSITION_SIZES.some((name) => name === key) || typeof value !== "number") return value;
        if (!context?.source) throw new Error("WEEX allPosition has no exact position size");
        return context.source;
      }));
    }
    if (answer.bodyUnreadable) throw new Error(`weex ${path}: the answer could not be read`);
    if (!answer.text) return undefined;
    return payloadOf(JSON.parse(answer.text, (key, value, context) =>
      LONG_IDS.has(key) ? preserveOrderId(value, context) : value));
  }

  /* ------------------------------------------------------------- census */

  private async instrumentsList(): Promise<readonly WeexInstrument[]> {
    if (!this.marketData) {
      throw new VenueRefusal(
        "weex: instrument rules come from the public-data cache and none was injected; " +
          "refusing to size or pre-refuse an order without them",
      );
    }
    // The public-data cache keeps its own age; holding a copy here would keep old steps until a restart.
    return this.marketData.instruments();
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
      maxMarketQty: Math.min(row.maxOrderQty, row.marketOpenLimitQty),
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
      maxMarketQty: Math.min(row.maxOrderQty, row.marketOpenLimitQty),
    };
  }

  /** Upper-case, `^[A-Z0-9]{3,40}$`, else throw. */
  private symbolOf(symbol: string): string {
    const upper = String(symbol ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{3,40}$/.test(upper)) {
      throw new VenueRefusal(`Invalid WEEX symbol: ${JSON.stringify(symbol)}`);
    }
    return upper;
  }

  /**
   * A new entry needs a fresh eligible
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
    try {
      if (row.qtyStep) gridAssert(request.qty, plainDecimal(row.qtyStep), "quantity", symbol);
      if (row.priceStep && request.price !== undefined) gridAssert(request.price, plainDecimal(row.priceStep), "price", symbol);
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`WEEX entry refused: ${(error as Error).message}`, error);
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

  /** The canonical client id check. */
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
    try {
      await this.ensureHedgeMode();
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw VenueSubmitError.beforeOrderDispatch(`WEEX order refused before sending: ${(error as Error).message}`, error);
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
      assertAccepted(data);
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

  /* ------------------------------------------------------ account setup */
  //
  // Endpoints from WEEX's public contract API v3 documents (`/capi/v3/...`).

  private async accountConfig(): Promise<Record<string, unknown>> {
    const body = await this.call("GET", "/capi/v3/account/accountConfig", {});
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("WEEX accountConfig is unreadable");
    return body as Record<string, unknown>;
  }

  async accountPositionMode(): Promise<AccountPositionMode> {
    const flag = (await this.accountConfig()).dualSidePosition;
    return flag === true ? "hedge" : flag === false ? "one-way" : "unknown";
  }

  private async ensureHedgeMode(): Promise<void> {
    if (this.hedgeConfirmed) return;
    const mode = await this.accountPositionMode();
    if (mode !== "hedge") {
      throw new VenueSubmitError("rejected", mode === "one-way"
        ? "WEEX account is in one-way mode; switch it to hedge mode in the WEEX app. Nothing was submitted."
        : "WEEX account position mode is unreadable; nothing was submitted");
    }
    this.hedgeConfirmed = true;
  }

  /** WEEX has no API call to change position mode: confirm it, or say how to change it. */
  private async setPositionMode(mode: "hedge" | "one-way"): Promise<void> {
    const now = await this.accountPositionMode();
    if (now !== mode) {
      throw new VenueRefusal(`WEEX account is in ${now} mode. Switch it to ${mode} mode in the WEEX app (Futures, Settings, Position mode), then try again.`);
    }
  }

  private async symbolConfig(symbol: string): Promise<Record<string, unknown>> {
    const body = await this.call("GET", "/capi/v3/account/symbolConfig", { symbol });
    const row = Array.isArray(body) ? body.find((r) => asText((r as Record<string, unknown>)?.symbol) === symbol) : body;
    if (!row || typeof row !== "object") throw new Error(`WEEX symbolConfig for ${symbol} is unreadable`);
    return row as Record<string, unknown>;
  }

  private async setMarginMode(symbol: string, mode: MarginMode): Promise<void> {
    const wire = mode === "isolated" ? "ISOLATED" : "CROSSED";
    if (asText((await this.symbolConfig(symbol)).marginType) !== wire) {
      await this.call("POST", "/capi/v3/account/marginType", {}, { symbol, marginType: wire });
    }
    if (asText((await this.symbolConfig(symbol)).marginType) !== wire) {
      throw new VenueOrderUnreadable(`WEEX margin mode on ${symbol} did not change to ${mode}`);
    }
  }

  private async setLeverage(symbol: string, leverage: number): Promise<void> {
    if (!Number.isInteger(leverage) || leverage < 1) throw new VenueRefusal(`WEEX leverage must be a whole number of 1 or more, not ${leverage}`);
    const config = await this.symbolConfig(symbol);
    const isolated = asText(config.marginType) === "ISOLATED";
    const value = String(leverage);
    await this.call("POST", "/capi/v3/account/leverage", {}, isolated
      ? { symbol, marginType: "ISOLATED", isolatedLongLeverage: value, isolatedShortLeverage: value }
      : { symbol, marginType: "CROSSED", crossLeverage: value });
    const after = await this.symbolConfig(symbol);
    const confirmed = isolated
      ? Number(after.isolatedLongLeverage) === leverage && Number(after.isolatedShortLeverage) === leverage
      : Number(after.crossLeverage) === leverage;
    if (!confirmed) throw new VenueOrderUnreadable(`WEEX leverage on ${symbol} did not change to ${leverage}x`);
  }

  private async verifyCredentials(): Promise<CredentialCheck> {
    const config = await this.accountConfig();
    const flag = (value: unknown) => (typeof value === "boolean" ? value : null);
    return { canRead: true, canTrade: flag(config.canTrade), canWithdraw: flag(config.canWithdraw), notes: [] };
  }

  private static leg(value: unknown): PositionSide | null {
    const text = asText(value).toUpperCase();
    return text === "LONG" ? "long" : text === "SHORT" ? "short" : null;
  }

  private async algoRows(path: string, query: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    return (await this.algoPage(path, query)).rows;
  }

  private async algoPage(path: string, query: Record<string, unknown>): Promise<{ rows: Array<Record<string, unknown>>; more: boolean }> {
    const body = await this.call("GET", path, query);
    const rows = Array.isArray(body) ? body : (body as Record<string, unknown> | null)?.orders;
    if (!Array.isArray(rows)) throw new Error(`WEEX ${path} is unreadable`);
    return { rows: rows as Array<Record<string, unknown>>, more: (body as Record<string, unknown>).hasMore === true };
  }

  /** Every waiting stop: this list counts its pages from 1, the order lists from 0. */
  private async openAlgoRows(scope: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    const rows = new Map<string, Record<string, unknown>>();
    for (let page = 1; page <= 20; page += 1) {
      const list = await this.algoRows("/capi/v3/openAlgoOrders", { ...scope, limit: PAGE_ROWS, page });
      for (const row of list) {
        const id = asText(row.algoId);
        if (!id) throw new Error("WEEX openAlgoOrders returned a row without algoId");
        rows.set(id, row);
      }
      if (list.length < PAGE_ROWS) return [...rows.values()];
    }
    throw new Error("WEEX open-stop pagination exceeded the safety cap");
  }

  /**
   * The stop carrying this client id: the waiting ones first, then the history.
   * The history has no pages, only `hasMore`, so a window that did not fit is
   * halved until it does. A stop is only called absent when all of it was read.
   */
  private async stopRows(symbol: string, clientId: string): Promise<Array<Record<string, unknown>>> {
    const mine = (rows: Array<Record<string, unknown>>) => rows.filter((row) => asText(row.clientAlgoId) === clientId);
    const open = mine(await this.openAlgoRows({ symbol }));
    if (open.length) return open;
    const now = Date.now();
    const windows = [{ startTime: now - HISTORY_SPAN_MS, endTime: now }];
    for (let reads = 0; windows.length; reads += 1) {
      if (reads === 40) throw new VenueOrderUnreadable(`WEEX stop history is too long to say whether ${clientId} exists`);
      const span = windows.pop()!;
      const { rows, more } = await this.algoPage("/capi/v3/allAlgoOrders", { symbol, ...span, limit: 1000 });
      const found = mine(rows);
      if (found.length) return found;
      if (!more) continue;
      if (span.endTime <= span.startTime) throw new VenueOrderUnreadable("WEEX stop history could not be read to its end");
      const middle = Math.floor((span.startTime + span.endTime) / 2);
      windows.push({ startTime: span.startTime, endTime: middle }, { startTime: middle + 1, endTime: span.endTime });
    }
    return [];
  }

  private async openOrders(symbol?: string): Promise<OpenOrder[]> {
    const scope: { symbol?: string } = symbol ? { symbol: this.symbolOf(symbol) } : {};
    const plain = (await this.openOrderRows(scope.symbol)) as Array<Record<string, unknown>>;
    const algos = await this.openAlgoRows(scope);
    const out: OpenOrder[] = plain.map((row) => ({
      symbol: asText(row.symbol), orderId: firstOf(row, ORDER_IDS), clientId: firstOf(row, CLIENT_IDS),
      side: asText(row.side).toUpperCase() === "SELL" ? "sell" as const : "buy" as const, positionSide: WeexVenue.leg(row.positionSide),
      type: asText(row.type), qty: firstNumber(row, ["origQty", "quantity"], 0), price: asNumber(row.price) || null,
      triggerPrice: null, reduceOnly: row.reduceOnly === true, conditional: false,
    }));
    for (const row of algos) {
      out.push({
        symbol: asText(row.symbol), orderId: asText(row.algoId), clientId: asText(row.clientAlgoId),
        side: asText(row.side).toUpperCase() === "SELL" ? "sell" : "buy", positionSide: WeexVenue.leg(row.positionSide),
        type: asText(row.orderType), qty: firstNumber(row, ["quantity"], 0), price: asNumber(row.price) || null,
        triggerPrice: asNumber(row.triggerPrice) || asNumber(row.slTriggerPrice) || asNumber(row.tpTriggerPrice),
        reduceOnly: row.reduceOnly === true || row.closePosition === true, conditional: true,
      });
    }
    return out;
  }

  private async cancelAll(symbol: string): Promise<void> {
    const scope = { symbol: this.symbolOf(symbol) };
    await this.call("DELETE", "/capi/v3/allOpenOrders", scope);
    await this.call("DELETE", "/capi/v3/algoOpenOrders", scope);
    const left = await this.openOrders(symbol);
    if (left.length) throw new Error(`WEEX: ${left.length} order(s) on ${symbol} are still open after cancel-all`);
  }

  /* -------------------------------------------------------------- stops */

  private async placeProtection(intent: ProtectionIntent, beforeSend?: () => void): Promise<string> {
    let triggerPrice: string;
    try {
      await this.ensureHedgeMode();
      const symbol = this.symbolOf(intent.symbol);
      const row = weexEntryInstrument(await (this.marketData?.instruments() ?? this.instrumentsList()), symbol);
      triggerPrice = row?.priceStep ? gridAssert(intent.triggerPrice, plainDecimal(row.priceStep), "price", symbol) : plainDecimal(intent.triggerPrice);
      const live = (await this.positions()).find((p) => p.symbol === symbol && p.side === intent.positionSide);
      if (!live) throw new VenueRefusal(`no open ${intent.positionSide} position on ${symbol}`);
      if (Math.abs(live.size - intent.qty) > live.size * 1e-12) {
        throw new VenueRefusal(`confirmed quantity ${intent.qty} differs from the current leg size ${live.size}`);
      }
      if (!/^[.A-Z:/a-z0-9_-]{1,36}$/.test(intent.clientId)) throw new VenueRefusal("invalid stop client ID");
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`WEEX protection pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const body = await this.call("POST", "/capi/v3/placeTpSlOrder", {}, {
        symbol: intent.symbol, clientAlgoId: intent.clientId, planType: intent.kind === "stop-loss" ? "STOP_LOSS" : "TAKE_PROFIT",
        triggerPrice, executePrice: "0", quantity: "0", positionSide: intent.positionSide.toUpperCase(),
        triggerPriceType: "MARK_PRICE", reduceOnly: true,
      }, beforeSend);
      const row = (Array.isArray(body) ? body[0] : body) as Record<string, unknown> | null;
      assertAccepted(row);
      const id = asText(row?.orderId);
      if (!id) throw new VenueSubmitError("ambiguous", "WEEX stop acknowledgment omitted orderId");
      return id;
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw classifySubmit("weex", error);
    }
  }

  /*
   * Stops for part of a leg (the Hedge bot's steps): the same stop-loss as a
   * whole-leg stop, with a quantity instead of `0`. When the stop carries no
   * link to the market order it sent, it counts as its size filled at its trigger.
   */
  private async placeStepStop(request: StepStopRequest): Promise<string> {
    let quantity: string;
    let triggerPrice: string;
    try {
      await this.ensureHedgeMode();
      const symbol = this.symbolOf(request.symbol);
      const row = weexEntryInstrument(await (this.marketData?.instruments() ?? this.instrumentsList()), symbol);
      if (!row?.qtyStep || !row.priceStep) throw new VenueRefusal(`no trading rules for ${symbol}`);
      quantity = gridAssert(request.qty, plainDecimal(row.qtyStep), "stop quantity", symbol);
      triggerPrice = gridAssert(request.triggerPrice, plainDecimal(row.priceStep), "price", symbol);
      if (!/^[.A-Z:/a-z0-9_-]{1,36}$/.test(request.clientId)) throw new VenueRefusal("invalid stop client ID");
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`WEEX step stop pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const body = await this.call("POST", "/capi/v3/placeTpSlOrder", {}, {
        symbol: request.symbol, clientAlgoId: request.clientId, planType: "STOP_LOSS", triggerPrice, executePrice: "0", quantity,
        positionSide: request.positionSide.toUpperCase(), triggerPriceType: "MARK_PRICE", reduceOnly: true,
      });
      const row = (Array.isArray(body) ? body[0] : body) as Record<string, unknown> | null;
      assertAccepted(row);
      const id = asText(row?.orderId);
      if (!id) throw new VenueSubmitError("ambiguous", "WEEX step stop acknowledgment omitted orderId");
      return id;
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw classifySubmit("weex", error);
    }
  }

  private async readStepStop(symbol: string, clientId: string): Promise<ClientIdLookup | null> {
    const venueSymbol = this.symbolOf(symbol);
    const rows = await this.stopRows(venueSymbol, clientId);
    if (rows.length > 1) throw new VenueOrderUnreadable(`WEEX step stop ${clientId} appears twice`);
    const row = rows[0];
    if (!row) return null;
    const orderId = asText(row.algoId);
    const status = asText(row.algoStatus).toUpperCase();
    if (["NEW", "PENDING", "UNTRIGGERED"].includes(status)) return { orderId, state: { status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    if (status === "CANCELED") return { orderId, state: { status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    if (status !== "FILLED" && status !== "TRIGGERED") throw new VenueOrderUnreadable(`WEEX step stop status ${status || "<empty>"} is not settled`);
    const child = asText(row.actualOrderId);
    if (child && child !== "0") {
      const state = await this.getOrder(symbol, child);
      if (state) return { orderId, state };
    }
    if (status !== "FILLED") throw new VenueOrderUnreadable("WEEX step stop has triggered but names no order yet");
    const qty = firstNumber(row, ["quantity"], 0);
    const trigger = firstNumber(row, ["triggerPrice"], 0);
    if (!(qty > 0) || !(trigger > 0)) throw new VenueOrderUnreadable("WEEX triggered step stop has no readable size or price");
    return { orderId, state: { status: "filled", filledBase: qty, filledQuote: qty * trigger, avgPrice: trigger } };
  }

  private async readProtection(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null> {
    const symbol = this.symbolOf(intent.symbol);
    const rows = await this.stopRows(symbol, intent.clientId);
    if (rows.length > 1) throw new VenueOrderUnreadable(`WEEX stop ${intent.clientId} appears twice`);
    if (!rows.length) return null;
    const row = rows[0];
    const algoId = asText(row.algoId);
    if (!algoId || (expected && expected.algoId !== algoId) || WeexVenue.leg(row.positionSide) !== intent.positionSide) {
      throw new VenueOrderUnreadable("WEEX stop read contradicted the owned stop");
    }
    const status = asText(row.algoStatus).toUpperCase();
    // Triggered: the market order it sent says whether the leg was closed.
    const child = status === "TRIGGERED" ? asText(row.actualOrderId) : "";
    const sent = child && child !== "0" ? await this.getOrder(symbol, child) : null;
    const state: OrderState["status"] = sent?.status === "filled" || sent?.status === "gone" ? sent.status
      : ["NEW", "PENDING", "UNTRIGGERED"].includes(status) ? "resting"
      : status === "FILLED" ? "filled"
      : status === "CANCELED" ? "gone"
      : (() => { throw new VenueOrderUnreadable(`WEEX stop status ${status || "<empty>"} is not settled`); })();
    return { algoId, state: { status: state, filledBase: 0, filledQuote: 0, avgPrice: 0 }, cancellable: state === "resting" };
  }

  private async cancelProtection(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void> {
    await this.requestCancel("/capi/v3/algoOrder", identity.algoId);
    const after = await this.readProtection(intent, identity);
    if (after && after.state.status === "resting") throw new Error(`WEEX stop ${intent.clientId} is still live after cancel`);
  }

  /**
   * Ask for a cancel. "No such order" is not a failure: it filled, triggered or
   * was cancelled a moment ago, and the caller's next read says which. WEEX
   * says it with -3200, or with -1054 as its own FAQ explains.
   */
  private async requestCancel(path: string, orderId: string): Promise<void> {
    try {
      await this.call("DELETE", path, { orderId });
    } catch (error) {
      if (!(error instanceof VenueHttpError && !error.bodyUnreadable && error.status < 500 &&
        (error.code === ORDER_NOT_EXIST || error.code === "-1054"))) throw error;
    }
  }

  /**
   * Send the DELETE, then re-read the order and refuse to claim success while
   * it still reads as live: the DELETE answer alone does not prove the cancel.
   */
  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    if (!orderId) throw new VenueRefusal("WEEX cancel requires an order ID");
    await this.requestCancel("/capi/v3/order", orderId);
    const state = await this.getOrder(symbol, orderId);
    if (state && (state.status === "resting" || state.status === "partial")) {
      throw new Error(
        `weex: cancel ${orderId} was answered but the order still reads ${state.status}; ` +
          `a cancel that returns 200 and did nothing is not a cancel`,
      );
    }
  }

  /** The status vocabulary, including `NEW` with a fill. */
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
      // Absence needs a readable body and a code
      // that means "no such order", never a 500 with the same code.
      if (error instanceof VenueHttpError) {
        const code = error.code ?? "";
        const message = error.message;
        const absentCode = ["-2011", "-2013", "-3200", "-3613"].includes(code);
        if (
          !error.bodyUnreadable &&
          absentCode &&
          (code === ORDER_NOT_EXIST || /not (exist|found)|unknown order|does not exist/i.test(message)) &&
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
   * The order carrying this client id.
   *
   * WEEX has no "read this client id" endpoint in this path, so this asks
   * the two books it already keeps: the open orders first, then order history
   * from the id's own mint time (or the last 24 hours when the id is foreign),
   * page by page. Matching is on any of the three names WEEX uses for the same
   * field. Absence is only concluded when the history was read to its end; a walk
   * that hits the page cap without a match refuses to call the order gone,
   * because a truncated read is not evidence.
   */
  async getOrderByClientId(symbol: string, clientId: string, position?: PositionOrderRead, sentAfter?: number): Promise<ClientIdLookup | null> {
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
    // An id with no time in it (a grid's, a bot's) can belong to an order that
    // rested for days. The caller's own send time then says where to start;
    // the last 24 hours is only the fallback when nobody knows.
    const known = sentAfter !== undefined && sentAfter > 0 && sentAfter <= now ? sentAfter : null;
    const from = minted !== null ? minted - 10 * 60_000 : known !== null ? known - 10 * 60_000 : now - 24 * 3_600_000;
    // A search older than one request may span is cut short, and then proves nothing about what it did not read.
    const oldest = now - HISTORY_SPAN_MS;
    const { rows, truncated } = await this.orderHistoryRows(upper, Math.max(from, oldest), now + 60_000);
    for (const row of rows) if (carries(row)) return lookupOf(row);
    if (truncated) {
      throw new Error(
        `WEEX client-id lookup ${wanted} could not be resolved within ${HISTORY_PAGE_CAP} order-history pages ` +
          `(${HISTORY_PAGE_CAP * PAGE_ROWS} rows scanned); refusing to declare it absent`,
      );
    }
    if (from < oldest) {
      throw new Error(`WEEX client-id lookup ${wanted} goes back further than WEEX's 90 days of order history; refusing to declare it absent`);
    }
    return null;
  }

  private async findPositionOwnership(symbol: string, position: PositionOrderRead): Promise<WeexOrderOwnership | null> {
    const now = Date.now();
    const minted = mintedAtOf(position.clientId);
    const startTime = Math.max(0, Math.floor(minted === null ? now - 24 * 3_600_000 : minted - 10 * 60_000));
    const endTime = now + 60_000;
    const open = await this.positionList("/capi/v3/openOrders", { symbol }, 100, 20);
    const history = await this.positionList("/capi/v3/order/history", { symbol, startTime, endTime }, PAGE_ROWS, HISTORY_PAGE_CAP);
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
        // Every order sent from here has a client id. A row with an empty one is somebody else's
        // (the WEEX app's, a stop's own market order) and must not make the whole list unreadable.
        const nobody = Boolean(key) && CLIENT_IDS.every((alias) => !Object.hasOwn(record, alias) || record[alias] === "" || record[alias] === null);
        const clientId = nobody ? "" : key ? stringEcho(record[key]) : null;
        if (!orderId || clientId === null || (!nobody && !matchingOrderEcho(record, CLIENT_IDS, clientId, true, stringEcho)) ||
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

  /** Open orders, 100 a page, 20 pages of cap. */
  private async openOrderRows(symbol?: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const list = await this.call("GET", "/capi/v3/openOrders", { symbol, limit: 100, page });
      // Anything but a list says nothing about what is open; reading it as "none" could send an order twice.
      if (!Array.isArray(list)) throw new Error("WEEX openOrders is unreadable");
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
   * Order history: pages of 100 inside a window, de-duplicated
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
      const list = await this.call("GET", "/capi/v3/order/history", {
        symbol,
        startTime: Math.max(0, Math.floor(from)),
        endTime: Math.floor(to),
        limit: PAGE_ROWS,
        page,
      });
      if (!Array.isArray(list)) throw new Error("WEEX order history is unreadable");
      let fresh = 0;
      for (const row of list) {
        const id = firstOf(row, ["orderId", "id"]);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        rows.push(row);
        fresh += 1;
      }
      if (list.length < PAGE_ROWS) return { rows, truncated: false };
      if (fresh === 0) {
        throw new Error("WEEX order-history repeated a full page; refusing to declare the client id absent");
      }
    }
    return { rows, truncated: true };
  }

  /* ------------------------------------------------------------ account */

  /** Closes since `since`, from the trade list (realised result on each closing fill). */
  async closedTrades(since: number): Promise<ClosedTrade[]> {
    // One request covers at most seven days and 100 trades, with no pages: a full answer is read again in halves.
    const windows = weekWindows(since, Date.now());
    const trades = new Map<string, Record<string, unknown>>();
    for (let reads = 0; windows.length; reads += 1) {
      if (reads === TRADE_READ_CAP) throw new Error("WEEX has too many trades in this period to add up in one read");
      const span = windows.shift()!;
      const data = await this.call("GET", "/capi/v3/userTrades", { ...span, limit: PAGE_ROWS });
      if (!Array.isArray(data)) throw new Error("WEEX trade list is unreadable");
      if (data.length >= PAGE_ROWS && span.endTime > span.startTime) {
        const middle = Math.floor((span.startTime + span.endTime) / 2);
        windows.unshift({ startTime: middle + 1, endTime: span.endTime }, { startTime: span.startTime, endTime: middle });
        continue;
      }
      for (const row of data as Record<string, unknown>[]) trades.set(asText(row.id) || `row-${trades.size}`, row);
    }
    const fills = [...trades.values()].map((row) => ({
      symbol: String(row.symbol ?? "").toUpperCase(), orderId: String(row.orderId ?? ""), side: String(row.side ?? ""),
      positionSide: String(row.positionSide ?? "BOTH"), price: num(row.price), qty: num(row.qty),
      realizedPnl: num(row.realizedPnl), time: num(row.time),
    }));
    return newestSince(closesFromFills(fills), since);
  }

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
 * The mint time a canonical client id carries, in its third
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
