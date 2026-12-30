/**
 * Binance USD-M futures.
 *
 * The strictest adapter in the set and the easiest to get subtly wrong, so
 * every rule of the order path is spelled out:
 *
 *  - `postOnly` is `GTX`, not `POST_ONLY`, and a limit with no usable price is
 *    `rejected` before anything leaves the process.
 *  - Quantity and price go through the grid **assert**. It never silently
 *    re-sizes a real number; the only correction it applies is an ulp-level
 *    float artefact, which it applies silently.
 *  - `clientId` is checked against `^[.A-Z:/a-z0-9_-]{1,36}$` and a failure is
 *    `rejected`, not sanitised.
 *  - Hedge Mode is mandatory, and the close quantity is **recomputed** from
 *    `/fapi/v3/positionRisk`: `hedgeCloseQuantity` keeps only
 *    rows matching symbol + `marginAsset === "USDT"` + `positionSide` + non-zero,
 *    requires exactly one, clamps to the live amount, and refuses a remainder
 *    under the lot minimum or off the grid. Hedge Mode has no `reduceOnly`
 *    clamp, so an oversized close would flip the position.
 *  - Everything is signed in the **query string**, including POST bodies, and
 *    the clock subtracts a full second. A `-1021` triggers exactly one resync
 *    and one replay.
 */

import {
  binanceSignedQuery,
  clampRecvWindow,
  encodeQuery,
  firstNumber,
  firstOf,
  isSuccessStatus,
  type FetchLike,
  Transport,
  VenueClock,
  VenueHttpError,
  asNumber,
  asText,
} from "./wire.ts";
import { compareNonnegativeDecimals, gridAssert } from "./format.ts";
import { matchingOrderEcho, orderEcho, stringEcho, withPositionExecution } from "./position-order-read.ts";
import {
  type AccountPositionMode,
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
  type ProtectionIdentity,
  type ProtectionIntent,
  type ProtectionRead,
  type Side,
  type CredentialCheck,
  type MarginMode,
  type OpenOrder,
  type VenueSetup,
  VenueOrderUnreadable,
  VenueRefusal,
  VenueSubmitError,
  type VenueAdapter,
  type VenueProtection,
  type StepStopRequest,
  type StepStops,
  type ClientIdLookup,
} from "./types.ts";
import type { ClosedTrade } from "./types.ts";
import { closesFromFills, everyRow, newestSince, num, parseKeepingLongIds, weekWindows } from "./closed-history.ts";
import { RateHold } from "./rate-hold.ts";

/** The codes that mean "unknown", i.e. ambiguous on a mutation. */
const AMBIGUOUS_CODES = new Set(["-1000", "-1001", "-1006", "-1007"]);

/** Binance's client-id grammar. */
const CLIENT_ID = /^[.A-Z:/a-z0-9_-]{1,36}$/;

/** exchangeInfo is trusted for one minute. */
const EXCHANGE_INFO_TTL_MS = 60_000;
const ALGO_ORDER = "/fapi/v1/algoOrder";
const ACCOUNT_CONFIG = "/fapi/v1/accountConfig";

function algoType(intent: ProtectionIntent): string {
  return intent.kind === "stop-loss" ? "STOP_MARKET" : "TAKE_PROFIT_MARKET";
}

function closingSide(intent: ProtectionIntent): string {
  return intent.positionSide === "long" ? "SELL" : "BUY";
}

function binanceId(value: unknown): string {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return "";
  const id = asText(value);
  return /^[1-9][0-9]*$/.test(id) ? id : "";
}

function rowOf(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

const POSITION_MODE_FIELDS = new Set(["dualSidePosition"]);
const BOT_ORDER_FIELDS = new Set([
  "symbol", "orderId", "clientOrderId", "origClientOrderId", "side", "positionSide",
  "status", "origQty", "executedQty", "cumQuote", "avgPrice",
]);

/** Inspect the raw, already validated JSON before trusting selected top-level members. */
function hasRepeatedFields(text: string, fields: ReadonlySet<string>): boolean {
  let depth = 0;
  const seen = new Set<string>();
  for (const match of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]]/g)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      depth += 1;
    } else if (token === "}" || token === "]") {
      depth -= 1;
    } else if (depth === 1 && text.slice(match.index + token.length).trimStart().startsWith(":")) {
      const key = JSON.parse(token);
      if (fields.has(key)) {
        if (seen.has(key)) return true;
        seen.add(key);
      }
    }
  }
  return false;
}

function parseExactOrderFields(key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number" || !context?.source) return value;
  if (key === "origQty" || key === "executedQty" || key === "cumQuote") return context.source;
  if ((key === "algoId" || key === "actualOrderId" || key === "orderId") &&
      !Number.isSafeInteger(value) && /^[1-9][0-9]*$/.test(context.source)) {
    return context.source;
  }
  return value;
}

function parsePositionOrderFields(key: string, value: unknown, context?: { source?: string }): unknown {
  if (key === "avgPrice" && typeof value === "number" && context?.source) return context.source;
  return parseExactOrderFields(key, value, context);
}

interface ExchangeRule {
  readonly symbol: string;
  readonly qtyStep: string;
  readonly marketQtyStep: string;
  readonly priceStep: string;
  readonly minQty: string;
  readonly marketMinQty: string;
  readonly maxLimitQty: string | null;
  readonly maxMarketQty: string | null;
  readonly minNotional: string | null;
}

export interface BinanceOptions {
  baseUrl?: string;
  demo?: boolean;
  fetch?: FetchLike;
  now?: () => number;
  recvWindowMs?: number;
  timeoutMs?: number;
}

export class BinanceVenue implements VenueAdapter {
  readonly venue = "binance" as const;
  readonly label = "Binance";
  readonly conditionals: VenueProtection = {
    place: (intent, beforeSend) => this.placeProtection(intent, beforeSend),
    read: (intent, expected) => this.readProtection(intent, expected),
    cancel: (intent, identity) => this.cancelProtection(intent, identity),
  };
  readonly stepStops: StepStops = {
    place: (request) => this.placeStepStop(request),
    read: (symbol, clientId) => this.readStepStop(symbol, clientId),
    cancel: (symbol, algoId) => this.cancelStepStop(symbol, algoId),
  };
  readonly protectionStyle = "order" as const;
  readonly setup: VenueSetup = {
    setLeverage: (symbol, leverage) => this.setLeverage(symbol, leverage),
    setMarginMode: (symbol, mode) => this.setMarginMode(symbol, mode),
    setPositionMode: (mode) => this.setPositionMode(mode),
    verifyCredentials: () => this.verifyCredentials(),
    openOrders: (symbol) => this.openOrders(symbol),
    cancelAll: (symbol) => this.cancelAll(symbol),
  };
  readonly demo: boolean;

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly transport: Transport;
  private readonly clock: VenueClock;
  private readonly recvWindowMs: number;
  private readonly rules = new Map<string, ExchangeRule>();
  private readonly instrumentRows: Instrument[] = [];
  private infoAt = 0;
  private readonly hold = new RateHold();
  private readonly spotBaseUrl: string;
  private readonly fetchFn: FetchLike | undefined;
  private readonly timeoutMs: number | undefined;
  private loading: Promise<void> | null = null;

  constructor(apiKey: string, apiSecret: string, options: BinanceOptions = {}) {
    if (!apiKey || !apiSecret) throw new VenueRefusal("binance: apiKey and apiSecret are required");
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.demo = options.demo === true;
    this.spotBaseUrl = options.baseUrl ?? "https://api.binance.com";
    this.fetchFn = options.fetch;
    this.timeoutMs = options.timeoutMs;
    this.recvWindowMs = clampRecvWindow(options.recvWindowMs);
    this.clock = new VenueClock(options.now ?? Date.now);
    this.transport = new Transport({
      venue: "binance",
      baseUrl:
        options.baseUrl ??
        (options.demo ? "https://demo-fapi.binance.com" : "https://fapi.binance.com"),
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }

  /* ---------------------------------------------------------------- wire */

  /**
   * Public reads are unsigned; everything else is signed into the query
   * string, including POSTs — no Binance request carries a body.
   */
  private async call(
    method: string,
    path: string,
    params: Record<string, unknown> = {},
    signed = true,
    replay = false,
    beforeSend?: OrderRequest["beforeSend"],
    positionOrder = false,
  ): Promise<unknown> {
    const wait = this.hold.secondsLeft();
    if (wait) {
      const message = `binance: too many requests; Binance asked for a pause, ${wait} s left. Nothing was sent.`;
      if (method !== "GET") throw VenueSubmitError.beforeOrderDispatch(message);
      throw new VenueHttpError(message, { status: 429 });
    }
    const query = signed
      ? binanceSignedQuery({
          params,
          secret: this.apiSecret,
          timestamp: this.clock.signingNow(),
          recvWindowMs: this.recvWindowMs,
        })
      : encodeQuery(params);

    const answer = await this.transport.json({
      method,
      path,
      query,
      beforeSend,
      headers: signed ? { "X-MBX-APIKEY": this.apiKey } : {},
      // Signed account configuration belongs to the configured venue host.
      ...(path === ACCOUNT_CONFIG ? { redirect: "manual" as const } : {}),
    });

    if (isSuccessStatus(answer.status)) {
      if (path === ACCOUNT_CONFIG && !answer.bodyUnreadable && hasRepeatedFields(answer.text, POSITION_MODE_FIELDS)) {
        throw new VenueOrderUnreadable("binance: account position mode is unreadable because the response repeats it");
      }
      // Preserve wire digits for 64-bit identity and exact fill comparisons.
      const exactOrder = path === "/fapi/v1/order" && method === "GET" && params.orderId !== undefined;
      const clientOrder = path === "/fapi/v1/order" && method === "GET" && params.origClientOrderId !== undefined;
      if ((path === ALGO_ORDER || exactOrder || clientOrder) && answer.text && !answer.bodyUnreadable) {
        if (positionOrder && hasRepeatedFields(answer.text, BOT_ORDER_FIELDS)) {
          throw new VenueOrderUnreadable("binance: bot entry response repeats an identity, status, or execution field");
        }
        return JSON.parse(answer.text, path === ALGO_ORDER ? parseExactOrderFields : parsePositionOrderFields);
      }
      return answer.text && !answer.bodyUnreadable ? parseKeepingLongIds(answer.text) : answer.body;
    }

    const body = answer.body && typeof answer.body === "object" && !Array.isArray(answer.body)
      ? (answer.body as Record<string, unknown>)
      : {};
    const code = asText(body.code);
    const message = asText(body.msg) || `HTTP ${answer.status}`;
    const error = new VenueHttpError(`binance ${code || answer.status}: ${message}`, {
      status: answer.status,
      code,
      bodyUnreadable: answer.bodyUnreadable === true,
    });

    this.hold.observe(answer.status, code, answer.retryAfterMs);

    // -1021 is a clock skew: one resync, one replay, latched.
    if (signed && code === "-1021" && !replay) {
      await this.syncClock();
      return this.call(method, path, params, signed, true, beforeSend, positionOrder);
    }
    // -1008 on a 5xx is a server-side rejection: the one exception to the 5xx
    // ambiguity rule.
    if (method !== "GET") {
      if (AMBIGUOUS_CODES.has(code)) throw new VenueSubmitError("ambiguous", error.message, error);
      if (answer.status === 408 || answer.status >= 500) {
        throw new VenueSubmitError(code === "-1008" ? "rejected" : "ambiguous", error.message, error);
      }
      throw new VenueSubmitError("rejected", error.message, error);
    }
    throw error;
  }

  private async syncClock(): Promise<void> {
    const sentAt = this.clock.now();
    const answer = await this.transport.json({ method: "GET", path: "/fapi/v1/time" });
    const body =
      answer.body && typeof answer.body === "object" ? (answer.body as Record<string, unknown>) : {};
    const serverTime = asNumber(body.serverTime);
    const receivedAt = this.clock.now();
    if (!isSuccessStatus(answer.status) || serverTime === null) {
      throw new Error("binance: server-time sync failed");
    }
    this.clock.observe(serverTime, sentAt, receivedAt);
  }

  /* ------------------------------------------------------------- census */

  /**
   * `exchangeInfo`: USDT perpetuals only, and
   * a row with no usable `LOT_SIZE.stepSize`, `MARKET_LOT_SIZE.stepSize` or
   * `PRICE_FILTER.tickSize` is skipped rather than traded.
   */
  private async ensureRules(): Promise<void> {
    if (this.rules.size && Date.now() - this.infoAt < EXCHANGE_INFO_TTL_MS) return;
    if (this.loading) return this.loading;
    const load = (async () => {
      const answer = await this.transport.json({ method: "GET", path: "/fapi/v1/exchangeInfo" });
      // Binance answers 451 to countries it does not serve; that is not a broken answer.
      if (answer.status === 451) throw new Error("binance does not serve this computer's location (HTTP 451)");
      if (!isSuccessStatus(answer.status) || !answer.body || typeof answer.body !== "object") {
        throw new Error("binance: exchangeInfo returned an unreadable body");
      }
      const rows = (answer.body as Record<string, unknown>).symbols;
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error("binance: exchangeInfo returned no symbols; refusing to read it as an empty catalogue");
      }
      this.rules.clear();
      this.instrumentRows.length = 0;
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const record = row as Record<string, unknown>;
        if (
          firstOf(record, ["quoteAsset"]) !== "USDT" ||
          firstOf(record, ["marginAsset"]) !== "USDT" ||
          firstOf(record, ["contractType"]) !== "PERPETUAL"
        ) {
          continue;
        }
        const filters = Array.isArray(record.filters)
          ? (record.filters as Array<Record<string, unknown>>).filter(Boolean)
          : [];
        const filterOf = (type: string) =>
          filters.find((candidate) => asText(candidate.filterType) === type) ?? {};
        const lot = filterOf("LOT_SIZE");
        const marketLot = filterOf("MARKET_LOT_SIZE");
        const price = filterOf("PRICE_FILTER");
        const notional = filterOf("MIN_NOTIONAL");
        const qtyStep = asText(lot.stepSize);
        const marketQtyStep = asText(marketLot.stepSize) || qtyStep;
        const priceStep = asText(price.tickSize);
        if (!qtyStep || !marketQtyStep || !priceStep) continue;
        const qtyStepNumber = Number(qtyStep);
        const marketStepNumber = Number(marketQtyStep);
        const priceStepNumber = Number(priceStep);
        const minQty = asNumber(lot.minQty);
        const marketMinQty = asNumber(marketLot.minQty);
        if (
          !(qtyStepNumber > 0) ||
          !(marketStepNumber > 0) ||
          !(priceStepNumber > 0) ||
          minQty === null ||
          marketMinQty === null
        ) {
          continue;
        }
        const symbol = firstOf(record, ["symbol"]);
        if (!symbol) continue;
        this.rules.set(symbol, {
          symbol,
          qtyStep,
          marketQtyStep,
          priceStep,
          minQty: String(lot.minQty),
          marketMinQty: String(marketLot.minQty),
          maxLimitQty: asText(lot.maxQty) || null,
          maxMarketQty: asText(marketLot.maxQty) || null,
          minNotional: asText(notional.notional) || null,
        });
        this.instrumentRows.push({
          symbol,
          base: firstOf(record, ["baseAsset"]) || undefined,
          qtyStep: qtyStepNumber,
          priceStep: priceStepNumber,
          minQty,
          minNotional: asNumber(notional.notional),
          marketQtyStep: marketStepNumber,
          marketMinQty,
          maxQty: asNumber(lot.maxQty),
          maxMarketQty: asNumber(marketLot.maxQty),
          qtyStepText: qtyStep,
          qtyStepMarketText: marketQtyStep,
          priceStepText: priceStep,
          market: "futures",
        });
      }
      if (!this.instrumentRows.length) {
        throw new Error("binance: exchangeInfo contained no usable USDT perpetual instruments");
      }
      this.infoAt = Date.now();
    })();
    this.loading = load;
    try {
      await load;
    } finally {
      if (this.loading === load) this.loading = null;
    }
  }

  async instruments(): Promise<Instrument[]> {
    await this.ensureRules();
    return this.instrumentRows.map((row) => ({ ...row }));
  }

  async marketRules(symbol: string): Promise<MarketRules | null> {
    await this.ensureRules();
    const rule = this.rules.get(symbol);
    if (!rule) return null;
    return {
      symbol,
      qtyStep: Number(rule.qtyStep),
      priceStep: Number(rule.priceStep),
      minQty: Number(rule.minQty),
      minNotional: rule.minNotional === null ? null : Number(rule.minNotional),
      marketQtyStep: Number(rule.marketQtyStep),
      marketMinQty: Number(rule.marketMinQty),
      maxQty: asNumber(rule.maxLimitQty),
      maxMarketQty: asNumber(rule.maxMarketQty),
      qtyStepText: rule.qtyStep,
      qtyStepMarketText: rule.marketQtyStep,
      priceStepText: rule.priceStep,
    };
  }

  /** The grid assert, wrapped as a `rejected` outcome. */
  private qty(symbol: string, value: number, type: "market" | "limit"): string {
    const rule = this.rules.get(symbol);
    if (!rule) throw new VenueSubmitError("rejected", `binance: no exchangeInfo filters for ${symbol}`);
    try {
      return gridAssert(
        value,
        type === "market" ? rule.marketQtyStep : rule.qtyStep,
        `${type} quantity`,
        symbol,
      );
    } catch (error) {
      throw new VenueSubmitError("rejected", (error as Error).message, error);
    }
  }

  /** The same assert against `PRICE_FILTER.tickSize`. */
  private price(symbol: string, value: number): string {
    const rule = this.rules.get(symbol);
    if (!rule) throw new VenueSubmitError("rejected", `binance: no exchangeInfo filters for ${symbol}`);
    try {
      return gridAssert(value, rule.priceStep, "price", symbol);
    } catch (error) {
      throw new VenueSubmitError("rejected", (error as Error).message, error);
    }
  }

  /* ------------------------------------------------------- hedge mode */

  private async accountConfig(): Promise<Record<string, unknown>> {
    const body = await this.call("GET", ACCOUNT_CONFIG);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("binance: accountConfig response is unreadable");
    }
    return body as Record<string, unknown>;
  }

  async accountPositionMode(): Promise<AccountPositionMode> {
    const config = await this.accountConfig();
    if (Object.hasOwn(config, "code")) return "unknown";
    if (config.dualSidePosition === true) return "hedge";
    if (config.dualSidePosition === false) return "one-way";
    return "unknown";
  }

  async ensureHedgeMode(): Promise<AccountPositionMode> {
    const mode = await this.accountPositionMode();
    if (mode === "hedge") return mode;
    throw new VenueSubmitError(
      "rejected",
      mode === "one-way"
        ? "binance: account is in One-Way Mode; Hedge Mode is required before any order is sent. " +
          "Nothing was submitted."
        : "binance: account position mode is unreadable; no mode change or order was sent",
    );
  }

  /* ------------------------------------------------------------- orders */

  /**
   * Returns the quantity that will
   * actually be sent, and refuses in the venue's own words when the remainder is
   * dust or off-grid, because Hedge Mode has no `reduceOnly` clamp.
   */
  private async liveHedgeQuantity(request: Pick<OrderRequest, "symbol" | "positionSide">): Promise<number> {
    const rows = await this.call(
      "GET",
      "/fapi/v3/positionRisk",
      { symbol: request.symbol },
      true,
    );
    if (!Array.isArray(rows)) {
      throw new VenueSubmitError("rejected", "binance: positionRisk response is unreadable");
    }
    const side = request.positionSide.toUpperCase();
    const matching = rows.filter((row) => {
      const record = row as Record<string, unknown>;
      return (
        firstOf(record, ["symbol"]) === request.symbol &&
        firstOf(record, ["marginAsset"]) === "USDT" &&
        firstOf(record, ["positionSide"]).toUpperCase() === side &&
        Math.abs(firstNumber(record, ["positionAmt"], 0)) > 0
      );
    });
    if (matching.length !== 1) {
      throw new VenueSubmitError(
        "rejected",
        `binance: ${request.symbol} ${request.positionSide} close requires one exact live Hedge Mode leg; observed ${matching.length}`,
      );
    }
    return Math.abs(firstNumber(matching[0], ["positionAmt"], 0));
  }

  private async hedgeCloseQuantity(request: OrderRequest): Promise<number> {
    const live = await this.liveHedgeQuantity(request);
    const remainder = Math.min(request.qty, live);
    const rule = this.rules.get(request.symbol);
    if (!rule) {
      throw new VenueSubmitError("rejected", `binance: no exchangeInfo filters for ${request.symbol}`);
    }
    const step = request.type === "market" ? rule.marketQtyStep : rule.qtyStep;
    const filterName = request.type === "market" ? "MARKET_LOT_SIZE" : "LOT_SIZE";
    const minimum = Number(request.type === "market" ? rule.marketMinQty : rule.minQty);
    if (!(remainder >= minimum)) {
      throw new VenueSubmitError(
        "rejected",
        `binance: ${request.symbol} ${request.positionSide} remainder ${remainder} is below ${filterName} min ${minimum}; ` +
          `no oversized close was sent because Hedge Mode has no reduceOnly clamp — close this dust on Binance`,
      );
    }
    try {
      gridAssert(remainder, step, `closing ${request.type} quantity`, request.symbol);
    } catch (error) {
      throw new VenueSubmitError(
        "rejected",
        `binance: ${request.symbol} ${request.positionSide} remainder ${remainder} is off the ${filterName} grid ${step}; ` +
          `no oversized close was sent — close this dust on Binance`,
        error,
      );
    }
    return remainder;
  }

  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    // The pre-flight is where a bad credential and a One-Way account are caught,
    // and both are `rejected` — nothing was sent.
    try {
      await this.ensureRules();
      await this.ensureHedgeMode();
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw VenueSubmitError.beforeOrderDispatch(
        `binance: pre-submit refused — ${(error as Error)?.message ?? String(error)}`,
        error,
      );
    }

    let quantity = request.qty;
    if (request.closing === true || request.reduceOnly === true) {
      try {
        quantity = await this.hedgeCloseQuantity(request);
      } catch (error) {
        if (error instanceof VenueSubmitError) throw error;
        // Only the position read failed: the close itself was never sent.
        throw VenueSubmitError.beforeOrderDispatch(
          `binance: the position could not be read, so no close was sent — ${(error as Error)?.message ?? String(error)}`,
          error,
        );
      }
    }

    const params: Record<string, unknown> = {
      symbol: request.symbol,
      side: request.side.toUpperCase(),
      positionSide: request.positionSide.toUpperCase(),
      type: request.type.toUpperCase(),
      quantity: this.qty(request.symbol, quantity, request.type),
    };

    if (request.type === "limit") {
      if (!(request.price && request.price > 0)) {
        throw new VenueSubmitError(
          "rejected",
          `binance: LIMIT order for ${request.symbol} has no usable price`,
        );
      }
      params.price = this.price(request.symbol, request.price);
      params.timeInForce = request.postOnly ? "GTX" : "GTC";
    }

    if (request.clientId) {
      if (!CLIENT_ID.test(request.clientId)) {
        throw new VenueSubmitError(
          "rejected",
          `binance: client order id must match ${CLIENT_ID.source} (received ${request.clientId.length} characters)`,
        );
      }
      params.newClientOrderId = request.clientId;
    }

    try {
      const body = await this.call("POST", "/fapi/v1/order", params, true, false, request.beforeSend);
      const orderId =
        body && typeof body === "object" && !Array.isArray(body)
          ? asText((body as Record<string, unknown>).orderId)
          : "";
      if (!orderId) {
        throw new VenueSubmitError(
          "ambiguous",
          "binance: successful order response omitted orderId",
        );
      }
      return { orderId };
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw new VenueSubmitError("ambiguous", "binance: order submit outcome is unknown", error);
    }
  }

  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    const body = await this.call("DELETE", "/fapi/v1/order", { symbol, orderId }, true);
    const echoed =
      body && typeof body === "object" && !Array.isArray(body)
        ? asText((body as Record<string, unknown>).orderId)
        : "";
    // Compare the echo, because a cancel that returns
    // 200 and did nothing is otherwise indistinguishable from one that worked.
    if (echoed && echoed !== orderId) {
      throw new Error(`binance: cancel ${orderId} was acknowledged for ${echoed}`);
    }
  }

  private async placeProtection(intent: ProtectionIntent, beforeSend?: () => void): Promise<string> {
    let triggerPrice: string;
    try {
      await this.ensureRules();
      await this.ensureHedgeMode();
      const live = await this.liveHedgeQuantity(intent);
      if (Math.abs(live - intent.qty) > live * 1e-12) {
        throw new VenueRefusal(`confirmed quantity ${intent.qty} differs from the current leg size ${live}`);
      }
      if (!CLIENT_ID.test(intent.clientId)) throw new VenueRefusal("invalid conditional client ID");
      triggerPrice = this.price(intent.symbol, intent.triggerPrice);
    } catch (error) {
      throw new VenueSubmitError("rejected", `binance: protection pre-submit refused — ${(error as Error).message}`, error);
    }

    // Binance supports a whole-leg market close in Hedge Mode. Quantity and
    // reduceOnly are forbidden with closePosition.
    try {
      const row = rowOf(await this.call("POST", ALGO_ORDER, {
        algoType: "CONDITIONAL",
        symbol: intent.symbol,
        side: closingSide(intent),
        positionSide: intent.positionSide.toUpperCase(),
        type: algoType(intent),
        triggerPrice,
        workingType: "MARK_PRICE",
        closePosition: "true",
        clientAlgoId: intent.clientId,
      }, true, false, beforeSend));
      const algoId = binanceId(row.algoId);
      if (!algoId || row.clientAlgoId !== intent.clientId) {
        throw new VenueOrderUnreadable("binance: conditional acknowledgment omitted or contradicted the order identity");
      }
      return algoId;
    } catch (error) {
      if (error instanceof VenueSubmitError) {
        const cause = error.cause;
        if (cause instanceof VenueHttpError && cause.code === "-4116") {
          throw new VenueSubmitError("rejected", error.message, cause);
        }
        if (error.outcome === "ambiguous" || !(cause instanceof VenueHttpError) || !cause.bodyUnreadable) throw error;
      }
      throw new VenueSubmitError("ambiguous", `binance: conditional submit outcome is unknown — ${(error as Error).message}`, error);
    }
  }

  private async readProtection(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null> {
    let row: Record<string, unknown>;
    try {
      row = rowOf(await this.call("GET", ALGO_ORDER, { clientAlgoId: intent.clientId }));
    } catch (error) {
      if (!(error instanceof VenueHttpError && error.code === "-2013" && error.status === 400)) throw error;
      // The parent may age out before its child. Only a saved, verified link
      // permits an independent lookup of the child.
      const childOrderId = expected?.childOrderId;
      if (!expected || !childOrderId) return null;
      if (!binanceId(expected.algoId) || binanceId(childOrderId) !== childOrderId) {
        throw new VenueOrderUnreadable("binance: saved protection identity is unreadable");
      }
      return this.readProtectionChild(intent, expected.algoId, childOrderId);
    }
    const algoId = binanceId(row.algoId);
    if (!algoId || (expected && algoId !== expected.algoId) || row.clientAlgoId !== intent.clientId ||
        row.symbol !== intent.symbol || row.positionSide !== intent.positionSide.toUpperCase() ||
        row.side !== closingSide(intent) || row.algoType !== "CONDITIONAL" || row.orderType !== algoType(intent) ||
        row.closePosition !== true || !["MARK_PRICE", "CONTRACT_PRICE"].includes(asText(row.workingType)) ||
        firstNumber(row, ["triggerPrice"], -1) !== intent.triggerPrice) {
      throw new VenueOrderUnreadable("binance: conditional read omitted or contradicted the owned order");
    }

    const status = asText(row.algoStatus);
    const live = status === "NEW";
    const terminal = ["CANCELED", "EXPIRED", "REJECTED"].includes(status);
    const triggered = ["TRIGGERING", "TRIGGERED", "FINISHED"].includes(status);
    const childOrderId = binanceId(row.actualOrderId);
    const noChild = row.actualOrderId === "" || row.actualOrderId === "0" || row.actualOrderId === 0;
    if (childOrderId && (triggered || terminal)) {
      return this.readProtectionChild(intent, algoId, childOrderId);
    }
    if (noChild && (live || terminal)) {
      return { algoId, state: { status: live ? "resting" : "gone", filledBase: 0, filledQuote: 0, avgPrice: 0,
        filledBaseStated: true }, cancellable: false };
    }
    throw new VenueOrderUnreadable("binance: conditional status or execution order is unreadable");
  }

  private async readProtectionChild(intent: ProtectionIntent, algoId: string, childOrderId: string): Promise<ProtectionRead> {
    const child = await this.exactOrder(intent.symbol, childOrderId);
    if (child.positionSide !== intent.positionSide.toUpperCase() || child.side !== closingSide(intent)) {
      throw new VenueOrderUnreadable("binance: conditional child contradicted the owned leg");
    }
    const state = this.parseOrder(child);
    const childAmounts = {
      originalBase: asText(child.origQty).trim(),
      executedBase: asText(child.executedQty).trim(),
      executedQuote: asText(child.cumQuote).trim(),
    };
    const executedVsOriginal = compareNonnegativeDecimals(childAmounts.executedBase, childAmounts.originalBase);
    if (state.orderQty === undefined || executedVsOriginal === null || executedVsOriginal > 0 ||
        (state.status === "filled" && executedVsOriginal !== 0)) {
      throw new VenueOrderUnreadable("binance: conditional child order quantity, cumulative fill or status is inconsistent");
    }
    const quoteVsZero = compareNonnegativeDecimals(childAmounts.executedQuote, "0");
    const baseVsZero = compareNonnegativeDecimals(childAmounts.executedBase, "0");
    if (asNumber(child.cumQuote) === null || quoteVsZero === null || (baseVsZero === 0) !== (quoteVsZero === 0)) {
      throw new VenueOrderUnreadable("binance: conditional child reports missing or inconsistent cumulative fills");
    }
    return { algoId, childOrderId, childAmounts, state: { ...state, filledBaseStated: true }, cancellable: false };
  }

  /** Unknown statuses are unreadable, never `gone`. */
  private parseOrder(row: unknown): OrderState {
    const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const status = asText(record.status).toUpperCase();
    const live = ["NEW", "PARTIALLY_FILLED", "PENDING_CANCEL"].includes(status);
    const terminal = ["FILLED", "CANCELED", "REJECTED", "EXPIRED", "EXPIRED_IN_MATCH"].includes(status);
    const optional = (value: unknown): number | null => {
      if (typeof value !== "number" && typeof value !== "string") return null;
      if (String(value).trim() === "") return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    };
    const filledBase = optional(record.executedQty);
    if (
      (!live && !terminal) ||
      filledBase === null ||
      ((status === "FILLED" || status === "PARTIALLY_FILLED") && !(filledBase > 0))
    ) {
      throw new VenueOrderUnreadable("binance: exact order status/executed quantity is unreadable");
    }
    const filledQuote = optional(record.cumQuote) ?? 0;
    const avgPrice = optional(record.avgPrice) || (filledBase > 0 ? filledQuote / filledBase : 0);
    if (filledBase > 0 && !(avgPrice > 0)) {
      throw new VenueOrderUnreadable("binance: exact order execution price is unreadable");
    }
    const orderQty = optional(record.origQty);
    const orderPrice = optional(record.price);
    return {
      status: status === "FILLED" ? "filled" : live && filledBase > 0 ? "partial" : live ? "resting" : "gone",
      filledBase,
      filledQuote,
      avgPrice,
      ...(orderQty !== null && orderQty > 0 ? { orderQty } : {}),
      ...(orderPrice !== null && orderPrice > 0 ? { orderPrice } : {}),
    };
  }

  private async exactOrder(symbol: string, orderId: string, positionOrder = false): Promise<Record<string, unknown>> {
    const record = rowOf(await this.call("GET", "/fapi/v1/order", { symbol, orderId }, true, false, undefined, positionOrder));
    const echoed = asText(record.orderId);
    if (!echoed.trim() || firstOf(record, ["symbol"]) !== symbol || echoed !== orderId) {
      throw new VenueOrderUnreadable("binance: exact order response omits or contradicts requested identity");
    }
    return record;
  }

  private parsePositionOrder(
    record: Record<string, unknown>, symbol: string, orderId: string, position: PositionOrderRead,
  ): OrderState {
    if (record.symbol !== symbol || orderEcho(record.orderId) !== orderId ||
        !matchingOrderEcho(record, ["clientOrderId", "origClientOrderId"], position.clientId, true, stringEcho) ||
        !matchingOrderEcho(record, ["side"], position.side.toUpperCase(), false, stringEcho) ||
        !matchingOrderEcho(record, ["positionSide"], position.leg.toUpperCase(), position.requireLeg === true, stringEcho)) {
      throw new VenueOrderUnreadable("binance: order response omits or contradicts the original bot entry identity");
    }
    return withPositionExecution(this.parseOrder(record), record, "binance", {
      base: ["executedQty"], quote: ["cumQuote"], average: ["avgPrice"], size: ["origQty"],
    });
  }

  async getOrder(symbol: string, orderId: string, position?: PositionOrderRead): Promise<OrderState | null> {
    try {
      const record = await this.exactOrder(symbol, orderId, Boolean(position));
      return position ? this.parsePositionOrder(record, symbol, orderId, position) : this.parseOrder(record);
    } catch (error) {
      // -2013 is absence, not an error.
      if (error instanceof VenueHttpError && error.code === "-2013") return null;
      throw error;
    }
  }

  /**
   * The order carrying this client id (`GET /fapi/v1/order?origClientOrderId=`).
   *
   * This is the read a lost submit depends on: the order id was
   * in the answer that never arrived, so the client id is the only handle left.
   * The row must echo the id we asked for and the symbol we asked about, or the
   * answer is a contradiction rather than a result. That is not a matter of
   * taste: absence read from a contradicting row would license a
   * duplicate order.
   */
  async getOrderByClientId(symbol: string, clientId: string, position?: PositionOrderRead): Promise<ClientIdLookup | null> {
    try {
      const body = await this.call(
        "GET",
        "/fapi/v1/order",
        { symbol, origClientOrderId: clientId },
        true,
        false,
        undefined,
        Boolean(position),
      );
      const record = body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
      if (position) {
        const orderId = orderEcho(record.orderId);
        if (!orderId) throw new VenueOrderUnreadable("binance: bot entry lookup has no exact order ID");
        return { orderId, state: this.parsePositionOrder(record, symbol, orderId, position) };
      }
      const orderId = asText(record.orderId).trim();
      const echoed = firstOf(record, ["clientOrderId", "origClientOrderId"]);
      if (!orderId || firstOf(record, ["symbol"]) !== symbol || echoed !== clientId) {
        throw new VenueOrderUnreadable(
          `binance: client-id lookup for ${clientId} returned a row that omits or contradicts the request`,
        );
      }
      return { orderId, state: this.parseOrder(record) };
    } catch (error) {
      if (error instanceof VenueHttpError && error.code === "-2013") return null;
      throw error;
    }
  }

  /* ------------------------------------------------------ account setup */

  /** Non-GET errors arrive as VenueSubmitError; this reads the exchange code from either shape. */
  private static codeOf(error: unknown): string {
    const cause = error instanceof VenueSubmitError ? error.cause : error;
    return cause instanceof VenueHttpError ? String(cause.code ?? "") : "";
  }

  private async setLeverage(symbol: string, leverage: number): Promise<void> {
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) {
      throw new VenueRefusal(`binance: leverage must be a whole number from 1 to 125, not ${leverage}`);
    }
    const row = rowOf(await this.call("POST", "/fapi/v1/leverage", { symbol, leverage }));
    if (asNumber(row.leverage) !== leverage || (row.symbol !== undefined && row.symbol !== symbol)) {
      throw new VenueOrderUnreadable(`binance: leverage answer did not confirm ${leverage}x on ${symbol}`);
    }
  }

  private async setMarginMode(symbol: string, mode: MarginMode): Promise<void> {
    try {
      await this.call("POST", "/fapi/v1/marginType", { symbol, marginType: mode === "isolated" ? "ISOLATED" : "CROSSED" });
    } catch (error) {
      // -4046: "No need to change margin type." The account already has it.
      if (BinanceVenue.codeOf(error) !== "-4046") throw error;
    }
  }

  private async setPositionMode(mode: "hedge" | "one-way"): Promise<void> {
    try {
      await this.call("POST", "/fapi/v1/positionSide/dual", { dualSidePosition: mode === "hedge" ? "true" : "false" });
    } catch (error) {
      // -4059: "No need to change position side."
      if (BinanceVenue.codeOf(error) !== "-4059") throw error;
    }
    const now = await this.accountPositionMode();
    if (now !== mode) throw new VenueOrderUnreadable(`binance: position mode reads ${now} after asking for ${mode}`);
  }

  /**
   * Key permissions live on the spot host (`/sapi/v1/account/apiRestrictions`).
   * Binance's futures demo has no such read, and a demo key cannot move real
   * money, so demo answers "cannot withdraw" with a note saying why.
   */
  private async verifyCredentials(): Promise<CredentialCheck> {
    await this.balances();
    if (this.demo) {
      return { canRead: true, canTrade: true, canWithdraw: false, notes: ["Practice key: it cannot move real money"] };
    }
    const transport = new Transport({ venue: "binance", baseUrl: this.spotBaseUrl, fetch: this.fetchFn, timeoutMs: this.timeoutMs });
    const query = binanceSignedQuery({
      params: {}, secret: this.apiSecret, timestamp: this.clock.signingNow(), recvWindowMs: this.recvWindowMs,
    });
    const answer = await transport.json({
      method: "GET", path: "/sapi/v1/account/apiRestrictions", query, headers: { "X-MBX-APIKEY": this.apiKey },
    });
    const row = rowOf(answer.body);
    if (!isSuccessStatus(answer.status) || typeof row.enableWithdrawals !== "boolean") {
      return { canRead: true, canTrade: null, canWithdraw: null, notes: ["Binance did not say what this key may do"] };
    }
    const notes: string[] = [];
    if (row.ipRestrict === true) notes.push("Limited to listed IP addresses");
    return {
      canRead: row.enableReading !== false,
      canTrade: row.enableFutures === true,
      canWithdraw: row.enableWithdrawals === true,
      notes,
    };
  }

  private async openOrders(symbol?: string): Promise<OpenOrder[]> {
    const params = symbol ? { symbol } : {};
    const [plain, algo] = await Promise.all([
      this.call("GET", "/fapi/v1/openOrders", params),
      this.call("GET", "/fapi/v1/openAlgoOrders", params),
    ]);
    if (!Array.isArray(plain) || !Array.isArray(algo)) throw new Error("binance: open orders response is unreadable");
    const leg = (value: unknown): PositionSide | null =>
      value === "LONG" ? "long" : value === "SHORT" ? "short" : null;
    const orders: OpenOrder[] = [];
    for (const raw of plain) {
      const row = rowOf(raw);
      orders.push({
        symbol: asText(row.symbol), orderId: asText(row.orderId), clientId: asText(row.clientOrderId),
        side: row.side === "SELL" ? "sell" : "buy", positionSide: leg(row.positionSide), type: asText(row.type),
        qty: firstNumber(row, ["origQty"], 0), price: asNumber(row.price) || null,
        triggerPrice: asNumber(row.stopPrice) || null, reduceOnly: row.reduceOnly === true || row.closePosition === true,
        conditional: false,
      });
    }
    for (const raw of algo) {
      const row = rowOf(raw);
      orders.push({
        symbol: asText(row.symbol), orderId: asText(row.algoId), clientId: asText(row.clientAlgoId),
        side: row.side === "SELL" ? "sell" : "buy", positionSide: leg(row.positionSide), type: asText(row.orderType),
        qty: firstNumber(row, ["quantity"], 0), price: asNumber(row.price) || null,
        triggerPrice: asNumber(row.triggerPrice) || null,
        reduceOnly: row.reduceOnly === true || row.closePosition === true, conditional: true,
      });
    }
    return orders;
  }

  private async cancelAll(symbol: string): Promise<void> {
    await this.call("DELETE", "/fapi/v1/allOpenOrders", { symbol });
    await this.call("DELETE", "/fapi/v1/algoOpenOrders", { symbol });
    const left = await this.openOrders(symbol);
    if (left.length) throw new Error(`binance: ${left.length} order(s) on ${symbol} are still open after cancel-all`);
  }

  private async cancelProtection(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void> {
    if (!binanceId(identity.algoId)) throw new VenueRefusal("binance: protection identity is unreadable");
    try {
      await this.call("DELETE", ALGO_ORDER, { algoId: identity.algoId });
    } catch (error) {
      // -2011 "Unknown order": already gone. The read below decides.
      if (BinanceVenue.codeOf(error) !== "-2011") throw error;
    }
    const after = await this.readProtection(intent, identity);
    if (after && (after.state.status === "resting" || after.state.status === "partial")) {
      throw new Error(`binance: stop ${intent.clientId} is still live after cancel`);
    }
  }

  /*
   * Stops for part of a leg (the Hedge bot's steps): a conditional STOP_MARKET
   * through the algo service with an exact quantity. In hedge mode the
   * position side alone makes it reduce the leg; Binance refuses `reduceOnly`
   * there, so it is not sent.
   */
  private async placeStepStop(request: StepStopRequest): Promise<string> {
    let params: Record<string, unknown>;
    try {
      await this.ensureRules();
      await this.ensureHedgeMode();
      if (!CLIENT_ID.test(request.clientId)) throw new VenueRefusal("invalid conditional client ID");
      params = {
        algoType: "CONDITIONAL", symbol: request.symbol, side: request.positionSide === "long" ? "SELL" : "BUY",
        positionSide: request.positionSide.toUpperCase(), type: "STOP_MARKET",
        quantity: this.qty(request.symbol, request.qty, "market"), triggerPrice: this.price(request.symbol, request.triggerPrice),
        workingType: "MARK_PRICE", clientAlgoId: request.clientId,
      };
    } catch (error) {
      throw new VenueSubmitError("rejected", `binance: step stop pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const row = rowOf(await this.call("POST", ALGO_ORDER, params, true));
      const algoId = binanceId(row.algoId);
      if (!algoId || row.clientAlgoId !== request.clientId) {
        throw new VenueSubmitError("ambiguous", "binance: step stop acknowledgment omitted or contradicted the order identity");
      }
      return algoId;
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw new VenueSubmitError("ambiguous", `binance: step stop submit outcome is unknown — ${(error as Error).message}`, error);
    }
  }

  private async readStepStop(symbol: string, clientId: string): Promise<ClientIdLookup | null> {
    let row: Record<string, unknown>;
    try {
      row = rowOf(await this.call("GET", ALGO_ORDER, { clientAlgoId: clientId }));
    } catch (error) {
      if (error instanceof VenueHttpError && error.code === "-2013" && error.status === 400) return null;
      throw error;
    }
    const algoId = binanceId(row.algoId);
    if (!algoId || row.clientAlgoId !== clientId || row.symbol !== symbol) {
      throw new VenueOrderUnreadable("binance: step stop read omitted or contradicted the owned order");
    }
    const status = asText(row.algoStatus);
    const childOrderId = binanceId(row.actualOrderId);
    if (childOrderId) return { orderId: algoId, state: this.parseOrder(await this.exactOrder(symbol, childOrderId)) };
    if (status === "NEW" || status === "TRIGGERING" || status === "TRIGGERED") return { orderId: algoId, state: { status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    if (["CANCELED", "EXPIRED", "REJECTED", "FINISHED"].includes(status)) {
      return { orderId: algoId, state: { status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    }
    throw new VenueOrderUnreadable(`binance: step stop status ${status || "(none)"} is unreadable`);
  }

  private async cancelStepStop(symbol: string, algoId: string): Promise<void> {
    if (!binanceId(algoId)) throw new VenueRefusal("binance: step stop id is unreadable");
    try {
      await this.call("DELETE", ALGO_ORDER, { symbol, algoId });
    } catch (error) {
      // -2011 "Unknown order": already triggered or cancelled.
      if (BinanceVenue.codeOf(error) !== "-2011") throw error;
    }
  }

  /* ---------------------------------------------------------- account */

  /**
   * Closes since `since`, from the trade list. The income list names the
   * pairs that had a realised result, because the trade list is read per pair.
   */
  async closedTrades(since: number): Promise<ClosedTrade[]> {
    const now = Math.floor(this.clock.now());
    const start = Math.max(0, Math.floor(since));
    const income = await everyRow({ startTime: start, endTime: now }, async (query) => {
      const rows = await this.call("GET", "/fapi/v1/income", { incomeType: "REALIZED_PNL", ...query });
      if (!Array.isArray(rows)) throw new Error("binance: income history is unreadable");
      return rows as Record<string, unknown>[];
    }, (row) => `${row.symbol}|${row.tradeId}|${row.time}`);
    const symbols = [...new Set(income.map((row) => String(row?.symbol ?? "")).filter(Boolean))];
    const fills = [];
    for (const symbol of symbols) {
      // Seven days per request at most, each with both ends stated.
      for (const window of weekWindows(start, now)) {
        const rows = await everyRow(window, async (query) => {
          const page = await this.call("GET", "/fapi/v1/userTrades", { symbol, ...query });
          if (!Array.isArray(page)) throw new Error(`binance: trade list for ${symbol} is unreadable`);
          return page as Record<string, unknown>[];
        }, (row) => String(row.id));
        for (const row of rows) {
          fills.push({
            symbol: String(row.symbol ?? symbol), orderId: String(row.orderId ?? ""), side: String(row.side ?? ""),
            positionSide: String(row.positionSide ?? "BOTH"), price: num(row.price), qty: num(row.qty),
            realizedPnl: num(row.realizedPnl), time: num(row.time),
          });
        }
      }
    }
    return newestSince(closesFromFills(fills), since);
  }

  async positions(): Promise<Position[]> {
    const rows = await this.call("GET", "/fapi/v3/positionRisk", {}, true);
    if (!Array.isArray(rows)) {
      throw new Error("binance: positionRisk response is unreadable");
    }
    const positions: Position[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") {
        throw new Error("binance: positionRisk returned an unreadable position row");
      }
      const record = row as Record<string, unknown>;
      const symbol = firstOf(record, ["symbol"]);
      const amount = firstNumber(record, ["positionAmt"], 0);
      if (!symbol || amount === 0) continue;
      const declared = firstOf(record, ["positionSide"]).toUpperCase();
      const side: PositionSide =
        declared === "LONG" ? "long" : declared === "SHORT" ? "short" : amount < 0 ? "short" : "long";
      positions.push({
        symbol,
        side,
        size: Math.abs(amount),
        avgEntry: firstNumber(record, ["entryPrice"], 0),
        leverage: firstNumber(record, ["leverage"], Number.NaN) || null,
      });
    }
    return positions;
  }

  async balances(): Promise<AccountUsage> {
    const body = await this.call("GET", "/fapi/v3/account", {}, true);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("binance: account response is unreadable");
    }
    const record = body as Record<string, unknown>;
    const equity = firstNumber(record, ["totalMarginBalance"]);
    const wallet = firstNumber(record, ["totalWalletBalance"]);
    const marginUsed = firstNumber(record, ["totalInitialMargin"]);
    if (!Number.isFinite(equity) || !Number.isFinite(wallet)) {
      return { equityUsd: null, walletBalanceUsd: null, marginUsedUsd: null, marginUsedPct: null };
    }
    return {
      equityUsd: equity,
      walletBalanceUsd: wallet,
      marginUsedUsd: Number.isFinite(marginUsed) ? marginUsed : null,
      marginUsedPct: Number.isFinite(marginUsed) && equity > 0 ? (marginUsed / equity) * 100 : null,
    };
  }
}

/** Exported for callers that want the side mapping without a client. */
export function binanceSide(side: Side): string {
  return side.toUpperCase();
}
