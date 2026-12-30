/**
 * Bitget, both account models.
 *
 * Bitget has two account models, Classic and Unified (UTA), so a "Bitget
 * adapter" is two adapters sharing one transport. `mode: "auto"` probes
 * `GET /api/v3/account/settings` once and refuses to run the Classic grammar
 * against a Unified account:
 *
 *   `this is a unified account, and Trellis only trades classic Bitget accounts
 *    for now; nothing was sent`
 *
 * Classic v2 sends `size` as a plain decimal with **no contract conversion**,
 * `marginMode: "crossed"` hardcoded, and `side` derived from the leg rather than
 * from the order side. UTA sends `qty` with `category` per product and verifies
 * the echoed `clientOid`.
 *
 * One field is not confirmed and is marked as such: the `tradeSide` value for an
 * opening order. `close` is confirmed by the order parser; `open` is an open
 * item, and `BITGET_TRADE_SIDE` below is the one literal this adapter had to
 * choose. It is isolated on purpose.
 */

import {
  asNumber,
  asText,
  bitgetSignature,
  encodeQuery,
  firstNumber,
  firstOf,
  isSuccessStatus,
  type FetchLike,
  Transport,
  VenueHttpError,
} from "./wire.ts";
import { classifySubmit, venueCode } from "./classify.ts";
import { withBitgetBroker } from "../exchange-brokers.ts";
import { gridAssert, plainDecimal, stepFromDecimals } from "./format.ts";
import {
  hasRepeatedJsonMembers, lowerEcho, matchingOrderEcho, orderEcho, preserveOrderId, stringEcho, withPositionExecution,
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
  type VenueSetup,
  type StepStopRequest,
  type StepStops,
  VenueOrderUnreadable,
  VenueRefusal,
  VenueSubmitError,
  type VenueAdapter,
} from "./types.ts";
import type { ClosedTrade } from "./types.ts";
import { newestSince, num } from "./closed-history.ts";

/**
 * The one uncertain literal in this file. `close` is confirmed; `open` is not.
 * Change it here only.
 */
export const BITGET_TRADE_SIDE = { open: "open", close: "close" } as const;

/** The product-type names Bitget uses for the three markets. */
const PRODUCT_TYPE = {
  futures: "USDT-FUTURES",
  usdc: "USDC-FUTURES",
  inverse: "COIN-FUTURES",
} as const;

/** Reverse map: product type back to the internal market id. */
const MARKET_OF_PRODUCT: Record<string, "futures" | "usdc" | "inverse"> = {
  "USDT-FUTURES": "futures",
  "USDC-FUTURES": "usdc",
  "COIN-FUTURES": "inverse",
};

const UTA_CATEGORY: Record<string, string> = {
  futures: "USDT-FUTURES",
  usdc: "USDC-FUTURES",
  inverse: "COIN-FUTURES",
};

const ORDER_IDS = ["orderId", "orderID"];
const CLIENT_IDS = ["clientOid", "clientOrderId"];
const CLASSIC_EXECUTION = {
  base: ["baseVolume", "fillSize", "filledQty", "accBaseVolume"],
  quote: ["quoteVolume", "fillTotalAmount"],
  average: ["priceAvg", "fillPrice", "avgPrice"],
  size: ["size"],
};
const UTA_EXECUTION = {
  base: ["cumExecQty"], quote: ["cumExecValue"], average: ["avgPrice"], size: ["qty"],
};
const RAW_EXECUTION_FIELDS = new Set([...Object.values(CLASSIC_EXECUTION).flat(), ...Object.values(UTA_EXECUTION).flat()]);
const BOT_READ_FIELDS = new Set([
  ...ORDER_IDS, ...CLIENT_IDS, ...RAW_EXECUTION_FIELDS, "symbol", "productType", "category", "side",
  "posSide", "holdSide", "positionSide", "tradeSide", "state", "status", "orderStatus", "code", "data", "entrustedList",
]);

function exactBitgetOrderId(row: unknown): string | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const record = row as Record<string, unknown>;
  const orderId = orderEcho(record.orderId ?? record.orderID);
  return orderId && matchingOrderEcho(record, ORDER_IDS, orderId, true) ? orderId : null;
}

/** Codes that mean "the submit may have landed". */
const AMBIGUOUS_CODES = new Set(["40010", "40725", "45001"]);

/** Codes for "Bitget has no such order record yet". */
const ORDER_ABSENT_CODES = new Set(["40109", "40768"]);

/** "No order to cancel" and "Plan order does not exist": nothing left to take off. */
const NOTHING_TO_CANCEL_CODES = new Set(["22001", "43025"]);

/**
 * Bitget answers history for the last 90 days only and refuses a request that
 * reaches back further (40704, 40705). A day is left spare for clock
 * differences and the time a request takes.
 */
const HISTORY_MS = 89 * 86_400_000;

const PAGE = 100;
const MAX_PAGES = 20;

/** The permission codes `spot/account/info` lists, read-only and read-write. */
const AUTHORITY_CODES = new Set([
  "coor", "coow", "cpor", "cpow", "stor", "stow", "smor", "smow", "ttor", "ttow", "wtor", "wtow",
  "wwow", "taxr", "taxw", "chor", "chow", "p2pr", "p2p", "pllr", "pllw",
]);

export interface BitgetOptions {
  baseUrl?: string;
  demo?: boolean;
  mode?: "auto" | "classic" | "uta";
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

interface BitgetMarket {
  readonly symbol: string;
  readonly market: "futures" | "usdc" | "inverse";
  readonly base: string;
  readonly qtyStep: number;
  readonly priceStep: number;
  readonly minQty: number;
  readonly minNotional: number;
  readonly maxMarketQty: number;
  readonly maxLimitQty: number;
  readonly openable: boolean;
  readonly maxLeverage: number | null;
}

export class BitgetVenue implements VenueAdapter {
  readonly venue = "bitget" as const;
  readonly label = "Bitget";
  /** Bitget's position stop (`pos_loss` / `pos_profit`) closes the whole leg. */
  readonly protectionStyle = "position" as const;
  readonly stepStops: StepStops = {
    place: (request) => this.placeStepStop(request),
    read: (symbol, clientId, sentAfter) => this.readStepStop(symbol, clientId, sentAfter),
    cancel: (symbol, orderId) => this.cancelStepStop(symbol, orderId),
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
  /** Margin mode per symbol as last confirmed by the exchange. */
  private readonly marginModes = new Map<string, "isolated" | "crossed">();
  private hedgeConfirmed = false;

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly demo: boolean;
  private readonly transport: Transport;
  private readonly requestedMode: "auto" | "classic" | "uta";
  private resolvedMode: "classic" | "uta" | null = null;

  private readonly markets = new Map<string, BitgetMarket>();
  private marketLoad: Promise<void> | null = null;
  private readonly openRestricted = new Set<string>();

  // The signed clock: refreshed from GET /api/v2/public/time on signed calls
  // only, and only when it accepts `code === "00000"`.
  private signedOffsetMs = 0;
  private signedAt = 0;
  private refreshingClock: Promise<void> | null = null;

  constructor(apiKey: string, apiSecret: string, passphrase: string, options: BitgetOptions = {}) {
    if (!apiKey || !apiSecret) throw new VenueRefusal("bitget: apiKey and apiSecret are required");
    if (!passphrase) throw new VenueRefusal("bitget: an API passphrase is required");
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.passphrase = passphrase;
    this.demo = options.demo === true;
    this.requestedMode = options.mode ?? "auto";
    this.transport = new Transport({
      venue: "bitget",
      baseUrl: options.baseUrl ?? "https://api.bitget.com",
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }

  /* ---------------------------------------------------------------- wire */

  /**
   * Signing: `timestamp + METHOD + pathWithQuery + body`, HMAC-
   * SHA256, base64, plus `ACCESS-PASSPHRASE`, `locale: en-US` and — on demo —
   * `paptrading: 1` for non-market paths.
   *
   * Market-data paths are unsigned and send only `Content-Type` + `locale`;
   * this adapter only calls them for the contract census.
   */
  private async call(
    method: string,
    path: string,
    query: Record<string, unknown> = {},
    body?: unknown,
    signed = true,
    beforeSend?: OrderRequest["beforeSend"],
    exactOrder = false,
  ): Promise<unknown> {
    const queryString = encodeQuery(query);
    const pathWithQuery = queryString ? `${path}?${queryString}` : path;
    const bodyString = body === undefined ? "" : JSON.stringify(body);

    let timestamp = "";
    let signature = "";
    if (signed) {
      timestamp = await this.signingTimestamp();
      signature = bitgetSignature({
        secret: this.apiSecret,
        timestamp,
        method,
        pathWithQuery,
        body: bodyString,
      });
    }

    const headers: Record<string, string> = signed
      ? {
          "ACCESS-KEY": this.apiKey,
          "ACCESS-SIGN": signature,
          "ACCESS-TIMESTAMP": timestamp,
          "ACCESS-PASSPHRASE": this.passphrase,
          "Content-Type": "application/json",
          locale: "en-US",
          ...(this.demo ? { paptrading: "1" } : {}),
        }
      : { "Content-Type": "application/json", locale: "en-US" };

    const answer = await this.transport.json({
      method,
      path,
      query: queryString,
      body: bodyString || undefined,
      beforeSend,
      headers: signed ? withBitgetBroker(headers) : headers,
    });

    if (exactOrder && method === "GET" && !answer.bodyUnreadable && answer.text &&
        hasRepeatedJsonMembers(answer.text, BOT_READ_FIELDS)) {
      throw new VenueOrderUnreadable("bitget: bot entry reply repeats an identity, status, or execution field");
    }
    const envelope =
      answer.body && typeof answer.body === "object" && !Array.isArray(answer.body)
        ? (answer.body as Record<string, unknown>)
        : {};
    const code = asText(envelope.code);

    if (!isSuccessStatus(answer.status) || (signed && code !== "00000") || (!signed && answer.bodyUnreadable)) {
      throw new VenueHttpError(
        `bitget ${path}: ${asText(envelope.msg) || answer.text || `HTTP ${answer.status}`} (${code || answer.status})`,
        {
          status: answer.status,
          code: code || undefined,
          bodyUnreadable: answer.bodyUnreadable === true,
          // A success status without Bitget's own code says nothing about the outcome.
          ...(isSuccessStatus(answer.status) && !code ? { ambiguous: true } : {}),
        },
      );
    }
    if (exactOrder && answer.text && !answer.bodyUnreadable) {
      return JSON.parse(answer.text, (key, value, context) => {
        if (ORDER_IDS.includes(key)) return preserveOrderId(value, context);
        return RAW_EXECUTION_FIELDS.has(key) && typeof value === "number" && context?.source ? context.source : value;
      }).data;
    }
    return envelope.data;
  }

  /** The signed clock, refreshed from the public time endpoint. */
  private async signingTimestamp(): Promise<string> {
    if (!this.signedAt || Date.now() - this.signedAt >= 30 * 60_000) {
      if (!this.refreshingClock) {
        this.refreshingClock = (async () => {
          const sentAt = Date.now();
          const answer = await this.transport.json({ method: "GET", path: "/api/v2/public/time" });
          const envelope =
            answer.body && typeof answer.body === "object"
              ? (answer.body as Record<string, unknown>)
              : {};
          const data =
            envelope.data && typeof envelope.data === "object"
              ? (envelope.data as Record<string, unknown>)
              : {};
          const serverTime = asNumber(data.serverTime);
          if (asText(envelope.code) !== "00000" || serverTime === null) {
            throw new Error("bitget: signed clock could not be read from /api/v2/public/time");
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
    return String(this.exchangeNow());
  }

  /** This computer's clock corrected to Bitget's, as last read. */
  private exchangeNow(): number {
    return Date.now() + this.signedOffsetMs;
  }

  /* ----------------------------------------------------------- account model */

  /** Which grammar to speak: Classic or UTA. The settings read is private, so it is signed. */
  async mode(): Promise<"classic" | "uta"> {
    if (this.requestedMode !== "auto") return this.requestedMode;
    if (this.resolvedMode) return this.resolvedMode;
    let accountMode = "";
    try {
      const data = await this.call("GET", "/api/v3/account/settings", {});
      accountMode = String((data as Record<string, unknown> | null)?.accountMode ?? "").toLowerCase();
    } catch (error) {
      // Bitget refuses this read on a Classic account. A lost or overloaded
      // answer decides nothing: the Classic call refuses on its own if the
      // account is Unified, and the next call asks again.
      if (error instanceof VenueHttpError && error.code && !error.ambiguous && error.status !== 429) this.resolvedMode = "classic";
      return "classic";
    }
    if (["unified", "hybrid", "upgrading", "switching"].includes(accountMode)) {
      this.resolvedMode = "uta";
      return "uta";
    }
    this.resolvedMode = "classic";
    return "classic";
  }

  private async requireClassic(): Promise<void> {
    if ((await this.mode()) !== "classic") {
      throw new VenueRefusal(
        "this is a unified account, and Trellis only trades classic Bitget accounts for now; nothing was sent",
      );
    }
  }

  /* ------------------------------------------------------------- census */

  /**
   * The contract census. `qtyStep` is
   * `max(sizeMultiplier, 10^-volumePlace)`; `priceStep` is
   * `10^-pricePlace * priceEndStep`. `limit_open` is close-only and refuses new
   * exposure rather than being silently traded.
   */
  private async ensureMarkets(): Promise<void> {
    if (this.markets.size) return;
    if (this.marketLoad) return this.marketLoad;
    const load = (async () => {
      for (const market of ["futures", "usdc", "inverse"] as const) {
        let data: unknown;
        try {
          data = await this.call(
            "GET",
            "/api/v2/mix/market/contracts",
            { productType: PRODUCT_TYPE[market] },
            undefined,
            false,
          );
        } catch {
          // The registry only ever offers USDT products; a missing USDC or
          // COIN catalogue must not take the USDT one down with it.
          if (market === "futures") throw new Error("bitget: USDT-FUTURES contracts response is unreadable");
          continue;
        }
        if (!Array.isArray(data)) {
          if (market === "futures") throw new Error("bitget: USDT-FUTURES contracts response is unreadable");
          continue;
        }
        for (const row of data) {
          if (!row || typeof row !== "object") continue;
          const record = row as Record<string, unknown>;
          const status = firstOf(record, ["symbolStatus", "status"]).toLowerCase();
          const type = firstOf(record, ["symbolType", "contractType"]).toLowerCase();
          if (status && status !== "normal" && status !== "listed" && status !== "limit_open") continue;
          if (type && type !== "perpetual" && type !== "swap") continue;
          const symbol = firstOf(record, ["symbol"]);
          const base = firstOf(record, ["baseCoin"]);
          if (!symbol) continue;

          const sizeMultiplier = firstNumber(record, ["sizeMultiplier", "sizeMultiple"], 0);
          const volumeStep = stepFromDecimals(firstNumber(record, ["volumePlace"]));
          const qtyStep =
            sizeMultiplier > 0
              ? Math.max(sizeMultiplier, Number.isFinite(volumeStep) ? volumeStep : 0)
              : volumeStep;

          const pricePlace = firstNumber(record, ["pricePlace"]);
          const tick = stepFromDecimals(pricePlace);
          const priceEndStep = firstNumber(record, ["priceEndStep"], 1) || 1;
          const priceStep = !Number.isFinite(tick)
            ? 1e-4
            : Number.isInteger(priceEndStep)
              ? Number((tick * priceEndStep).toFixed(Math.round(pricePlace)))
              : tick * priceEndStep;

          const openable = status !== "limit_open";
          if (!openable) this.openRestricted.add(symbol);
          else this.openRestricted.delete(symbol);

          this.markets.set(symbol, {
            symbol,
            market,
            base,
            qtyStep: Number.isFinite(qtyStep) && qtyStep > 0 ? qtyStep : 0.001,
            priceStep: Number.isFinite(priceStep) && priceStep > 0 ? priceStep : 1e-4,
            minQty: firstNumber(record, ["minTradeNum"], Number.isFinite(qtyStep) ? qtyStep : 0.001),
            minNotional: firstNumber(record, ["minTradeUSDT", "minNotional"], 0) || 0,
            maxMarketQty: firstNumber(record, ["maxMarketOrderQty"], 0) || 0,
            maxLimitQty: firstNumber(record, ["maxOrderQty"], 0) || 0,
            openable,
            maxLeverage: firstNumber(record, ["maxLever"], Number.NaN) || null,
          });
        }
      }
      if (!this.markets.size) throw new Error("bitget: product discovery returned no futures instruments");
    })();
    this.marketLoad = load;
    try {
      await load;
    } finally {
      if (this.marketLoad === load) this.marketLoad = null;
    }
  }

  private marketOf(symbol: string): BitgetMarket {
    const market = this.markets.get(symbol);
    if (!market) {
      throw new VenueRefusal(
        `bitget: unknown futures instrument ${symbol}; complete product discovery did not return it`,
      );
    }
    return market;
  }

  private ptFor(symbol: string): string {
    return PRODUCT_TYPE[this.marketOf(symbol).market];
  }

  async instruments(): Promise<Instrument[]> {
    await this.ensureMarkets();
    return [...this.markets.values()].map((market) => ({
      symbol: market.symbol,
      base: market.base || undefined,
      qtyStep: market.qtyStep,
      priceStep: market.priceStep,
      minQty: market.minQty,
      minNotional: market.minNotional,
      maxQty: market.maxLimitQty || null,
      maxMarketQty: market.maxMarketQty || null,
      market: market.market,
    }));
  }

  async marketRules(symbol: string): Promise<MarketRules | null> {
    await this.ensureMarkets();
    const market = this.markets.get(symbol);
    if (!market) return null;
    return {
      symbol,
      qtyStep: market.qtyStep,
      priceStep: market.priceStep,
      minQty: market.minQty,
      minNotional: market.minNotional,
      maxQty: market.maxLimitQty || null,
      maxMarketQty: market.maxMarketQty || null,
    };
  }

  /* ------------------------------------------------------------- orders */

  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    const closing = request.closing === true || request.reduceOnly === true;
    await this.ensureMarkets();
    if (this.requestedMode === "uta") return this.placeUta(request, closing);
    if (this.requestedMode === "classic") return this.placeClassic(request, closing);
    return (await this.mode()) === "uta" ? this.placeUta(request, closing) : this.placeClassic(request, closing);
  }

  /** Classic v2 `POST /api/v2/mix/order/place-order`. */
  private async placeClassic(request: OrderRequest, closing: boolean): Promise<PlacedOrder> {
    const market = this.marketOf(request.symbol);
    const productType = PRODUCT_TYPE[market.market];
    if (!closing && this.openRestricted.has(request.symbol)) {
      throw new VenueSubmitError(
        "rejected",
        `bitget: ${request.symbol} is limit_open (close-only); new exposure was not submitted`,
      );
    }
    const marginCoin = market.market === "usdc" ? "USDC" : market.market === "inverse" ? market.base : "USDT";
    let size: string;
    let marginMode: "isolated" | "crossed";
    try {
      size = gridAssert(request.qty, plainDecimal(market.qtyStep), `${request.type} quantity`, request.symbol);
      if (request.price !== undefined) gridAssert(request.price, plainDecimal(market.priceStep), "price", request.symbol);
      await this.ensureHedgeMode();
      marginMode = await this.marginModeOf(request.symbol);
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw VenueSubmitError.beforeOrderDispatch(`bitget: pre-submit refused — ${(error as Error).message}`, error);
    }
    const body: Record<string, unknown> = {
      symbol: request.symbol,
      productType,
      marginMode,
      marginCoin,
      size,
      side: request.positionSide === "long" ? "buy" : "sell",
      tradeSide: closing ? BITGET_TRADE_SIDE.close : BITGET_TRADE_SIDE.open,
      orderType: request.type,
      force: request.postOnly ? "post_only" : "gtc",
    };
    if (request.price !== undefined) body.price = plainDecimal(request.price);
    if (request.clientId) body.clientOid = request.clientId;

    try {
      const data = await this.call("POST", "/api/v2/mix/order/place-order", {}, body, true, request.beforeSend, request.exactOrderId);
      const orderId = request.exactOrderId ? exactBitgetOrderId(data) : firstOf(data, ORDER_IDS);
      if (!orderId) {
        throw new VenueSubmitError("ambiguous", "bitget: successful place-order response omitted orderId");
      }
      return { orderId };
    } catch (error) {
      throw this.submitError(error);
    }
  }

  /** UTA `POST /api/v3/trade/place-order`. */
  private async placeUta(request: OrderRequest, closing: boolean): Promise<PlacedOrder> {
    await this.ensureMarkets();
    const market = this.marketOf(request.symbol);
    const category = UTA_CATEGORY[market.market];
    if (!closing && this.openRestricted.has(request.symbol)) {
      throw new VenueSubmitError(
        "rejected",
        `bitget UTA: ${request.symbol} is limit_open (close-only); new exposure was not submitted`,
      );
    }
    const body: Record<string, unknown> = {
      category,
      symbol: request.symbol,
      qty: plainDecimal(request.qty),
      side: request.side,
      posSide: request.positionSide,
      orderType: request.type,
    };
    if (request.type === "limit") {
      body.price = plainDecimal(request.price ?? Number.NaN);
      body.timeInForce = request.postOnly ? "post_only" : "gtc";
    }
    if (request.clientId) body.clientOid = request.clientId;

    try {
      const data = await this.call("POST", "/api/v3/trade/place-order", {}, body, true, request.beforeSend, request.exactOrderId);
      const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
      const orderId = request.exactOrderId ? exactBitgetOrderId(record) : asText(record.orderId);
      if (!orderId) {
        throw new VenueSubmitError("ambiguous", "bitget UTA place-order response omitted orderId");
      }
      if (request.clientId && (request.exactOrderId
        ? !matchingOrderEcho(record, CLIENT_IDS, request.clientId, true, bitgetClientEcho)
        : asText(record.clientOid) !== request.clientId)) {
        throw new VenueSubmitError("ambiguous", "bitget UTA place-order client identity mismatch");
      }
      return { orderId };
    } catch (error) {
      throw this.submitError(error);
    }
  }

  /** Three codes are ambiguous by name, ahead of the generic classifier. */
  private submitError(error: unknown): VenueSubmitError {
    if (error instanceof VenueSubmitError) return error;
    const code = venueCode(error);
    if (AMBIGUOUS_CODES.has(code)) {
      const message = (error as Error)?.message ?? String(error);
      return new VenueSubmitError("ambiguous", `bitget: order submit ambiguous — ${message}`, error);
    }
    return classifySubmit("bitget", error);
  }

  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    await this.ensureMarkets();
    if ((await this.mode()) === "uta") return this.cancelUta(symbol, orderId);
    await this.requireClassic();
    const data = await this.call("POST", "/api/v2/mix/order/cancel-order", {}, {
      symbol,
      productType: this.ptFor(symbol),
      orderId,
    });
    if (firstOf(data, ["orderId", "orderID"]) !== orderId) {
      throw new Error(`bitget: cancel ${orderId} was not acknowledged for that order`);
    }
  }

  private async cancelUta(symbol: string, orderId: string): Promise<void> {
    const category = UTA_CATEGORY[this.marketOf(symbol).market];
    const data = await this.call("POST", "/api/v3/trade/cancel-order", {}, { category, orderId });
    const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    if (asText(record.orderId) !== orderId) {
      throw new Error("bitget UTA cancel-order identity mismatch");
    }
    if (record.clientOid !== undefined && typeof record.clientOid !== "string") {
      throw new Error("bitget UTA cancel-order clientOid is unreadable");
    }
  }

  /** Classic order parser. An unrecognised state is never `gone`. */
  private parseClassicOrder(symbol: string, orderId: string, row: unknown): OrderState {
    const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
    const state = String(record.state ?? record.status ?? "").toLowerCase();
    const filledBase = firstNumber(record, ["baseVolume", "fillSize", "filledQty", "accBaseVolume"], 0);
    const avgPrice =
      firstNumber(record, ["priceAvg", "fillPrice", "avgPrice"], 0) || firstNumber(record, ["price"], 0);
    const filledQuote =
      firstNumber(record, ["quoteVolume", "fillTotalAmount"], 0) || filledBase * avgPrice;
    const orderQty = firstNumber(record, ["size"]);
    const orderPrice = firstNumber(record, ["price"]);
    const body: OrderState = {
      status: "gone",
      filledBase,
      filledQuote,
      avgPrice,
      ...(Number.isFinite(orderQty) && orderQty > 0 ? { orderQty } : {}),
      ...(Number.isFinite(orderPrice) && orderPrice > 0 ? { orderPrice } : {}),
    };
    if (state === "filled") return { ...body, status: "filled" };
    if (state === "partially_filled" || state === "partial_fill") return { ...body, status: "partial" };
    if (state === "live" || state === "new" || state === "init") return { ...body, status: "resting" };
    if (["cancelled", "canceled", "expired", "rejected", "failed"].includes(state)) {
      return { ...body, status: "gone" };
    }
    throw new Error(
      `bitget: order ${orderId} (${symbol}) returned an unrecognised state ${JSON.stringify(state || "<empty>")} — ` +
        `refusing to read it as gone. It stays tracked and unverified rather than being re-placed.`,
    );
  }

  private verifyPositionOrder(
    row: unknown, symbol: string, orderId: string, market: string, position: PositionOrderRead, uta: boolean,
  ): Record<string, unknown> {
    const record = row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : {};
    const leg = ["posSide", "holdSide", "positionSide"];
    const classicOpen = !uta && lowerEcho(record.tradeSide) === BITGET_TRADE_SIDE.open;
    if (exactBitgetOrderId(record) !== orderId ||
        !matchingOrderEcho(record, ["symbol"], symbol, true, stringEcho) ||
        // Classic order rows carry no product type; the request named it. Unified rows do.
        !matchingOrderEcho(record, ["category", "productType"], market.toLowerCase(), uta, lowerEcho) ||
        !matchingOrderEcho(record, CLIENT_IDS, position.clientId, true, bitgetClientEcho) ||
        !matchingOrderEcho(record, ["side"], position.side, true, lowerEcho) ||
        !matchingOrderEcho(record, leg, position.leg, !classicOpen, lowerEcho) ||
        !matchingOrderEcho(record, ["tradeSide"], BITGET_TRADE_SIDE.open, false, lowerEcho)) {
      throw new VenueOrderUnreadable("bitget: order response omits or contradicts the original bot entry identity");
    }
    return record;
  }

  private readClassicPositionOrder(
    symbol: string, orderId: string, row: unknown, position?: PositionOrderRead,
  ): OrderState {
    if (!position) return this.parseClassicOrder(symbol, orderId, row);
    const record = this.verifyPositionOrder(row, symbol, orderId, this.ptFor(symbol), position, false);
    return withPositionExecution(this.parseClassicOrder(symbol, orderId, record), record, "bitget", CLASSIC_EXECUTION);
  }

  async getOrder(symbol: string, orderId: string, position?: PositionOrderRead): Promise<OrderState | null> {
    await this.ensureMarkets();
    if ((await this.mode()) === "uta") return this.getOrderUta(symbol, orderId, position);
    await this.requireClassic();
    try {
      const data = await this.call("GET", "/api/v2/mix/order/detail", {
        symbol,
        productType: this.ptFor(symbol),
        orderId,
      }, undefined, true, undefined, Boolean(position));
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new VenueOrderUnreadable(
          `bitget: order ${orderId} (${symbol}) detail returned a malformed success body; refusing to read it as gone`,
        );
      }
      const echoed = firstOf(data, ["orderId", "orderID"]);
      if (echoed !== orderId) {
        throw new VenueOrderUnreadable(
          `bitget: order detail returned ${echoed || "<missing>"} instead of ${orderId}`,
        );
      }
      return this.readClassicPositionOrder(symbol, orderId, data, position);
    } catch (error) {
      const code = venueCode(error);
      if (error instanceof VenueHttpError && !error.ambiguous && ORDER_ABSENT_CODES.has(code)) {
        return this.exactHistoricalOrder(symbol, orderId, position);
      }
      throw error;
    }
  }

  /** Absence is only concluded from a readable history. */
  private async exactHistoricalOrder(symbol: string, orderId: string, position?: PositionOrderRead): Promise<OrderState | null> {
    const now = this.exchangeNow();
    const data = await this.call("GET", "/api/v2/mix/order/orders-history", {
      symbol,
      productType: this.ptFor(symbol),
      orderId,
      startTime: String(now - HISTORY_MS),
      endTime: String(now),
      limit: "100",
    }, undefined, true, undefined, Boolean(position));
    const envelope = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const rows = Array.isArray(envelope.entrustedList) ? envelope.entrustedList : data && envelope.entrustedList === null ? [] : null;
    if (!rows) throw new Error(`bitget: orders-history for ${orderId} is unreadable`);
    const matches = rows.filter((row) => position
      ? row && typeof row === "object" && ORDER_IDS.some((key) => orderEcho(Reflect.get(row, key)) === orderId)
      : firstOf(row, ORDER_IDS) === orderId);
    if (matches.length > 1) throw new Error(`bitget: order history repeated exact order ${orderId}`);
    if (!matches.length) return null;
    return this.readClassicPositionOrder(symbol, orderId, matches[0], position);
  }

  /** UTA `order-info`. */
  private async getOrderUta(symbol: string, orderId: string, position?: PositionOrderRead): Promise<OrderState | null> {
    const category = UTA_CATEGORY[this.marketOf(symbol).market];
    const data = await this.call("GET", "/api/v3/trade/order-info", { orderId }, undefined, true, undefined, Boolean(position));
    const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    if (firstOf(record, ["symbol"]) !== symbol) {
      throw new VenueOrderUnreadable("bitget UTA order-info symbol mismatch");
    }
    if (asText(record.category) !== category) {
      throw new VenueOrderUnreadable("bitget UTA order-info category mismatch");
    }
    if (asText(record.orderId) !== orderId) {
      throw new VenueOrderUnreadable("bitget UTA order-info orderId mismatch");
    }
    if (position) this.verifyPositionOrder(record, symbol, orderId, category, position, true);
    const state = asText(record.orderStatus).toLowerCase();
    const status: OrderState["status"] =
      state === "live" || state === "new"
        ? "resting"
        : state === "partially_filled"
          ? "partial"
          : state === "filled"
            ? "filled"
            : state === "cancelled" || state === "canceled"
              ? "gone"
              : (() => {
                  throw new VenueOrderUnreadable(`bitget UTA order-info status ${state} is unsupported`);
                })();
    const orderQty = asNumber(record.qty);
    const orderPrice = asNumber(record.price);
    const evidence: OrderState = {
      status,
      filledBase: asNumber(record.cumExecQty) ?? 0,
      filledQuote: asNumber(record.cumExecValue) ?? 0,
      avgPrice: asNumber(record.avgPrice) ?? 0,
      ...(orderQty !== null ? { orderQty } : {}),
      ...(orderPrice !== null ? { orderPrice } : {}),
    };
    return position ? withPositionExecution(evidence, record, "bitget UTA", UTA_EXECUTION) : evidence;
  }

  /**
   * The order carrying this client id.
   *
   * This is the read a lost submit depends on: the order id was in the
   * answer that never arrived, so the client id is the only handle left. Bitget
   * answers it from the same detail endpoint, asked with `clientOid` instead of
   * `orderId`, and the row must echo the id we asked with — compared through
   * `unwrapClientOid`, because a broker-prefixed `BITGET#` is the same order.
   *
   * 40109, 40768 and a null body mean "Bitget has no such order record"; the
   * order history is then asked too before it counts as absent. Anything else
   * is raised, because a contradiction must never license a fresh order.
   *
   * UTA mode does not have its own version of this read: both account models
   * ask the same Classic endpoint, since a different read in UTA mode would be
   * an unverified rule.
   */
  async getOrderByClientId(symbol: string, clientId: string, position?: PositionOrderRead): Promise<ClientIdLookup | null> {
    await this.ensureMarkets();
    try {
      const data = await this.call("GET", "/api/v2/mix/order/detail", {
        symbol,
        productType: this.ptFor(symbol),
        clientOid: clientId,
      }, undefined, true, undefined, Boolean(position));
      if (!data) return this.historicalOrderByClientId(symbol, clientId, position);
      if (typeof data !== "object" || Array.isArray(data)) {
        throw new VenueOrderUnreadable(
          `bitget: clientOid ${clientId} lookup returned a malformed success body; refusing to read it as gone`,
        );
      }
      const record = data as Record<string, unknown>;
      if (position) {
        const orderId = exactBitgetOrderId(record);
        if (!orderId) throw new VenueOrderUnreadable("bitget: bot client lookup has no exact order ID");
        return { orderId, state: this.readClassicPositionOrder(symbol, orderId, record, position) };
      }
      const echoed = unwrapClientOid(firstOf(record, ["clientOid", "clientOrderId"]));
      if (echoed !== unwrapClientOid(clientId)) {
        throw new VenueOrderUnreadable(
          `bitget: clientOid lookup returned ${echoed || "<missing>"} instead of ${clientId}`,
        );
      }
      const orderId = firstOf(record, ["orderId", "orderID"]);
      if (!orderId) {
        throw new VenueOrderUnreadable(`bitget: clientOid ${clientId} lookup omitted orderId`);
      }
      return { orderId, state: this.parseClassicOrder(symbol, orderId, record) };
    } catch (error) {
      if (error instanceof VenueHttpError && !error.ambiguous && ORDER_ABSENT_CODES.has(venueCode(error))) {
        return this.historicalOrderByClientId(symbol, clientId, position);
      }
      throw error;
    }
  }

  /** As with an order id, absence is only concluded from a readable history. */
  private async historicalOrderByClientId(symbol: string, clientId: string, position?: PositionOrderRead): Promise<ClientIdLookup | null> {
    const now = this.exchangeNow();
    const data = await this.call("GET", "/api/v2/mix/order/orders-history", {
      symbol, productType: this.ptFor(symbol), clientOid: clientId,
      startTime: String(now - HISTORY_MS), endTime: String(now), limit: String(PAGE),
    }, undefined, true, undefined, Boolean(position)) as Record<string, unknown> | null;
    const rows = data?.entrustedList ?? [];
    if (!data || !Array.isArray(rows)) throw new VenueOrderUnreadable(`bitget: orders-history for ${clientId} is unreadable`);
    const matches = rows.filter((row) => unwrapClientOid(firstOf(row, CLIENT_IDS)) === unwrapClientOid(clientId));
    if (matches.length > 1) throw new VenueOrderUnreadable(`bitget: order history repeated ${clientId}`);
    if (!matches.length) return null;
    const orderId = position ? exactBitgetOrderId(matches[0]) : firstOf(matches[0], ORDER_IDS);
    if (!orderId) throw new VenueOrderUnreadable(`bitget: clientOid ${clientId} history row omitted orderId`);
    return { orderId, state: this.readClassicPositionOrder(symbol, orderId, matches[0], position) };
  }

  /* ------------------------------------------------------ account setup */
  //
  // Classic v2 only. A Unified (UTA) account is refused at connect time with a
  // plain message until its own conformance run passes.

  private accountQuery(symbol?: string): Record<string, string> {
    return { ...(symbol ? { symbol } : {}), productType: PRODUCT_TYPE.futures, marginCoin: "USDT" };
  }

  async accountPositionMode(): Promise<AccountPositionMode> {
    await this.requireClassic();
    // Only the single-account read says the position mode (the account list does
    // not). It wants a pair, and the mode is one setting for every USDT pair.
    const data = await this.call("GET", "/api/v2/mix/account/account", this.accountQuery("BTCUSDT"));
    const mode = asText((data as Record<string, unknown> | null)?.posMode);
    return mode === "hedge_mode" ? "hedge" : mode === "one_way_mode" ? "one-way" : "unknown";
  }

  /**
   * The Classic order body speaks the hedge grammar (`side` from the leg plus
   * `tradeSide`). In one-way mode the same body would open the opposite side
   * instead of closing, so any other mode is refused before sending.
   */
  private async ensureHedgeMode(): Promise<void> {
    if (this.hedgeConfirmed) return;
    const mode = await this.accountPositionMode();
    if (mode !== "hedge") {
      throw new VenueSubmitError("rejected", mode === "one-way"
        ? "bitget: account is in one-way mode; hedge mode is required before any order is sent. Nothing was submitted."
        : "bitget: account position mode is unreadable; nothing was submitted");
    }
    this.hedgeConfirmed = true;
  }

  private async marginModeOf(symbol: string): Promise<"isolated" | "crossed"> {
    const known = this.marginModes.get(symbol);
    if (known) return known;
    const data = await this.call("GET", "/api/v2/mix/account/account", this.accountQuery(symbol));
    const mode = asText((data as Record<string, unknown> | null)?.marginMode);
    if (mode !== "isolated" && mode !== "crossed") throw new Error(`bitget: margin mode for ${symbol} is unreadable`);
    this.marginModes.set(symbol, mode);
    return mode;
  }

  private async setPositionMode(mode: "hedge" | "one-way"): Promise<void> {
    await this.requireClassic();
    // Bitget refuses this call while anything is open, even when nothing would change.
    if ((await this.accountPositionMode()) === mode) return;
    const data = await this.call("POST", "/api/v2/mix/account/set-position-mode", {}, {
      productType: PRODUCT_TYPE.futures, posMode: mode === "hedge" ? "hedge_mode" : "one_way_mode",
    });
    const echoed = asText((data as Record<string, unknown> | null)?.posMode);
    if (echoed && echoed !== (mode === "hedge" ? "hedge_mode" : "one_way_mode")) {
      throw new VenueOrderUnreadable(`bitget: position mode answer was ${echoed}`);
    }
    this.hedgeConfirmed = false;
    const now = await this.accountPositionMode();
    if (now !== mode) throw new VenueOrderUnreadable(`bitget: position mode reads ${now} after asking for ${mode}`);
  }

  private async setMarginMode(symbol: string, mode: MarginMode): Promise<void> {
    await this.requireClassic();
    const wire = mode === "isolated" ? "isolated" : "crossed";
    // Bitget refuses this call while anything is open on the pair, even when nothing would change.
    this.marginModes.delete(symbol);
    if ((await this.marginModeOf(symbol)) === wire) return;
    await this.call("POST", "/api/v2/mix/account/set-margin-mode", {}, { ...this.accountQuery(symbol), marginMode: wire });
    this.marginModes.delete(symbol);
    if ((await this.marginModeOf(symbol)) !== wire) {
      throw new VenueOrderUnreadable(`bitget: margin mode on ${symbol} did not change to ${wire}`);
    }
  }

  /** Isolated hedge accounts keep a leverage per leg, so both legs are set. */
  private async setLeverage(symbol: string, leverage: number): Promise<void> {
    await this.requireClassic();
    await this.ensureMarkets();
    const max = this.marketOf(symbol).maxLeverage;
    if (!Number.isInteger(leverage) || leverage < 1 || (max !== null && leverage > max)) {
      throw new VenueRefusal(`bitget: leverage ${leverage} is outside 1 to ${max ?? "the pair's maximum"} on ${symbol}`);
    }
    this.marginModes.delete(symbol); // it may have been changed on Bitget since it was last read
    const isolated = (await this.marginModeOf(symbol)) === "isolated";
    for (const holdSide of isolated ? ["long", "short"] : [undefined]) {
      const data = await this.call("POST", "/api/v2/mix/account/set-leverage", {}, {
        ...this.accountQuery(symbol), leverage: String(leverage), ...(holdSide ? { holdSide } : {}),
      }) as Record<string, unknown> | null;
      const echoed = isolated
        ? firstNumber(data, holdSide === "long" ? ["longLeverage"] : ["shortLeverage", "shortLeveage"] /* spelled so in Bitget's documents */, Number.NaN)
        : firstNumber(data, ["crossMarginLeverage"], Number.NaN);
      if (echoed !== leverage) throw new VenueOrderUnreadable(`bitget: leverage answer did not confirm ${leverage}x on ${symbol}`);
    }
  }

  /**
   * `GET /api/v2/spot/account/info` lists the key's permissions in
   * `authorities` as short codes: `coow` places futures orders (`coor` only
   * reads them) and `wwow` withdraws. A list with no known code says nothing.
   */
  private async verifyCredentials(): Promise<CredentialCheck> {
    await this.requireClassic();
    await this.balances();
    const data = (await this.call("GET", "/api/v2/spot/account/info")) as Record<string, unknown> | null;
    const authorities = Array.isArray(data?.authorities) ? (data.authorities as unknown[]).map((a) => asText(a).toLowerCase()) : null;
    const notes: string[] = [];
    if (this.demo) notes.push("Practice key: it cannot move real money");
    if (asText(data?.ips)) notes.push("Limited to listed IP addresses");
    if (!authorities?.some((a) => AUTHORITY_CODES.has(a))) return { canRead: true, canTrade: null, canWithdraw: this.demo ? false : null, notes: [...notes, "Bitget did not say what this key may do"] };
    return {
      canRead: true,
      canTrade: authorities.includes("coow"),
      canWithdraw: this.demo ? false : authorities.includes("wwow"),
      notes,
    };
  }

  private static leg(value: unknown): PositionSide | null {
    const text = asText(value).toLowerCase();
    return text === "long" ? "long" : text === "short" ? "short" : null;
  }

  /**
   * Every row of an order list, page by page (100 at most each, newest first).
   * `until` ends the walk early, once the page holding the wanted row is read.
   * A list too long to finish is an error, never a short answer.
   */
  private async listed(
    path: string, query: Record<string, unknown>, until?: (row: Record<string, unknown>) => boolean,
  ): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = (await this.call("GET", path, { ...query, limit: String(PAGE), ...(cursor ? { idLessThan: cursor } : {}) })) as Record<string, unknown> | null;
      const rows = data?.entrustedList ?? [];
      if (!Array.isArray(rows)) throw new VenueOrderUnreadable("bitget: order list is unreadable");
      out.push(...(rows as Array<Record<string, unknown>>));
      const next = asText(data?.endId);
      if (rows.length < PAGE || !next || next === cursor || (until && rows.some((row) => until(row)))) return out;
      cursor = next;
    }
    throw new VenueOrderUnreadable("bitget: the order list is too long to read to its end");
  }

  /**
   * Two-sided rows name the position, not the trade: Bitget says "buy" for
   * everything on the long side, closing it included.
   */
  private static tradeSide(row: Record<string, unknown>, leg: PositionSide | null, closing: boolean): "buy" | "sell" {
    if (!leg) return asText(row.side).toLowerCase() === "sell" ? "sell" : "buy";
    return (leg === "long") !== closing ? "buy" : "sell";
  }

  private async openOrders(symbol?: string): Promise<OpenOrder[]> {
    await this.requireClassic();
    const query = { productType: PRODUCT_TYPE.futures, ...(symbol ? { symbol } : {}) };
    // Without a status Bitget lists only the orders nothing has filled yet.
    const plain = [
      ...await this.listed("/api/v2/mix/order/orders-pending", { ...query, status: "partially_filled" }),
      ...await this.listed("/api/v2/mix/order/orders-pending", { ...query, status: "live" }),
    ];
    // Stops and targets, then trigger orders set by hand on Bitget, which would open a trade later.
    const plans = [
      ...await this.listed("/api/v2/mix/order/orders-plan-pending", { ...query, planType: "profit_loss" }),
      ...await this.listed("/api/v2/mix/order/orders-plan-pending", { ...query, planType: "normal_plan" }),
    ];
    const out = new Map<string, OpenOrder>();
    for (const row of plain) {
      const leg = BitgetVenue.leg(row.posSide);
      const reduceOnly = asText(row.tradeSide) === "close" || asText(row.reduceOnly).toUpperCase() === "YES";
      out.set(asText(row.orderId), {
        symbol: asText(row.symbol), orderId: asText(row.orderId), clientId: unwrapClientOid(asText(row.clientOid)),
        side: BitgetVenue.tradeSide(row, leg, reduceOnly), positionSide: leg, type: asText(row.orderType),
        qty: firstNumber(row, ["size"], 0), price: asNumber(row.price) || null, triggerPrice: null,
        reduceOnly, conditional: false,
      });
    }
    for (const row of plans) {
      const leg = BitgetVenue.leg(row.posSide ?? row.holdSide);
      const reduceOnly = asText(row.planType) !== "normal_plan" || asText(row.tradeSide) === "close" || asText(row.reduceOnly).toUpperCase() === "YES";
      out.set(`plan:${asText(row.orderId)}`, {
        symbol: asText(row.symbol), orderId: asText(row.orderId), clientId: unwrapClientOid(asText(row.clientOid)),
        side: BitgetVenue.tradeSide(row, leg, reduceOnly), positionSide: leg,
        type: asText(row.planType), qty: firstNumber(row, ["size"], 0), price: null,
        triggerPrice: asNumber(row.triggerPrice), reduceOnly, conditional: true,
      });
    }
    return [...out.values()];
  }

  /**
   * Cancels stops by id. Each id goes with its own plan type: the cancel call
   * does not take the `profit_loss` group name the list calls use. It answers
   * success even when an id is in its failure list, so callers read back.
   */
  private async cancelPlans(symbol: string, planType: string, ids: Array<{ orderId: string; clientOid?: string }>): Promise<void> {
    for (let at = 0; at < ids.length; at += 50) {
      try {
        await this.call("POST", "/api/v2/mix/order/cancel-plan-order", {}, { ...this.accountQuery(symbol), planType, orderIdList: ids.slice(at, at + 50) });
      } catch (error) {
        if (!NOTHING_TO_CANCEL_CODES.has(venueCode(error))) throw error;
      }
    }
  }

  private async cancelAll(symbol: string): Promise<void> {
    await this.requireClassic();
    // 22001: "No order to cancel". Nothing open counts as done.
    await this.call("POST", "/api/v2/mix/order/batch-cancel-orders", {}, this.accountQuery(symbol))
      .catch((error) => { if (!NOTHING_TO_CANCEL_CODES.has(venueCode(error))) throw error; });
    const plans = (await this.openOrders(symbol)).filter((order) => order.conditional);
    for (const planType of new Set(plans.map((order) => order.type))) {
      await this.cancelPlans(symbol, planType, plans.filter((order) => order.type === planType).map(({ orderId }) => ({ orderId })));
    }
    const left = await this.openOrders(symbol);
    if (left.length) throw new Error(`bitget: ${left.length} order(s) on ${symbol} are still open after cancel-all`);
  }

  /* -------------------------------------------------------------- stops */

  private static planType(intent: ProtectionIntent): string {
    return intent.kind === "stop-loss" ? "pos_loss" : "pos_profit";
  }

  private async placeProtection(intent: ProtectionIntent, beforeSend?: () => void): Promise<string> {
    let triggerPrice: string;
    try {
      await this.requireClassic();
      await this.ensureMarkets();
      await this.ensureHedgeMode();
      const market = this.marketOf(intent.symbol);
      triggerPrice = gridAssert(intent.triggerPrice, plainDecimal(market.priceStep), "price", intent.symbol);
      const live = (await this.positions()).find((p) => p.symbol === intent.symbol && p.side === intent.positionSide);
      if (!live) throw new VenueRefusal(`no open ${intent.positionSide} position on ${intent.symbol}`);
      if (Math.abs(live.size - intent.qty) > live.size * 1e-12) {
        throw new VenueRefusal(`confirmed quantity ${intent.qty} differs from the current leg size ${live.size}`);
      }
    } catch (error) {
      throw new VenueSubmitError("rejected", `bitget: protection pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const data = (await this.call("POST", "/api/v2/mix/order/place-tpsl-order", {}, {
        ...this.accountQuery(intent.symbol),
        planType: BitgetVenue.planType(intent),
        triggerPrice,
        triggerType: "mark_price",
        holdSide: intent.positionSide,
        clientOid: intent.clientId,
      }, true, beforeSend)) as Record<string, unknown> | null;
      const orderId = asText(data?.orderId);
      if (!orderId) throw new VenueSubmitError("ambiguous", "bitget: stop acknowledgment omitted orderId");
      return orderId;
    } catch (error) {
      throw this.submitError(error);
    }
  }

  /** The stop carrying this client id: waiting, or in the history back to `since`. */
  private async findPlan(symbol: string, clientId: string, since = 0): Promise<Record<string, unknown> | null> {
    const query = { productType: PRODUCT_TYPE.futures, symbol, planType: "profit_loss" };
    const mine = (row: Record<string, unknown>) => unwrapClientOid(asText(row.clientOid)) === clientId;
    const pick = (rows: Array<Record<string, unknown>>) => {
      const matches = rows.filter(mine);
      if (matches.length > 1) throw new VenueOrderUnreadable(`bitget: stop ${clientId} appears twice`);
      return matches[0] ?? null;
    };
    const waiting = pick(await this.listed("/api/v2/mix/order/orders-plan-pending", query, mine));
    if (waiting) return waiting;
    const now = this.exchangeNow();
    return pick(await this.listed("/api/v2/mix/order/orders-plan-history", {
      ...query, startTime: String(Math.floor(Math.max(since, now - HISTORY_MS))), endTime: String(now),
    }, mine));
  }

  private async readProtection(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null> {
    await this.requireClassic();
    const row = await this.findPlan(intent.symbol, intent.clientId);
    if (!row) return null;
    const algoId = asText(row.orderId);
    if (!algoId || (expected && expected.algoId !== algoId) || asText(row.planType) !== BitgetVenue.planType(intent) ||
        firstNumber(row, ["triggerPrice"], -1) !== intent.triggerPrice) {
      throw new VenueOrderUnreadable("bitget: stop read omitted or contradicted the owned order");
    }
    const state = asText(row.planStatus).toLowerCase();
    const status: OrderState["status"] = state === "live" || state === "not_trigger" ? "resting"
      : state === "executed" || state === "triggered" ? "filled"
      : state === "cancelled" || state === "canceled" || state === "fail_execute" || state === "fail_trigger" || state === "expired" ? "gone"
      : (() => { throw new VenueOrderUnreadable(`bitget: stop status ${state || "<empty>"} is unreadable`); })();
    return { algoId, state: { status, filledBase: 0, filledQuote: 0, avgPrice: 0 }, cancellable: status === "resting" };
  }

  private async cancelProtection(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void> {
    await this.requireClassic();
    await this.cancelPlans(intent.symbol, BitgetVenue.planType(intent), [{ orderId: identity.algoId, clientOid: intent.clientId }]);
    const after = await this.readProtection(intent, identity);
    if (after && after.state.status === "resting") throw new Error(`bitget: stop ${intent.clientId} is still live after cancel`);
  }

  /*
   * Stops for part of a leg (the Hedge bot's steps): a `loss_plan` with a
   * size, which closes that much of the leg at the market when the mark
   * reaches it. It is listed with the position stops (`profit_loss`).
   */
  private async placeStepStop(request: StepStopRequest): Promise<string> {
    let size: string;
    let triggerPrice: string;
    try {
      await this.requireClassic();
      await this.ensureMarkets();
      await this.ensureHedgeMode();
      const market = this.marketOf(request.symbol);
      size = gridAssert(request.qty, plainDecimal(market.qtyStep), "stop quantity", request.symbol);
      triggerPrice = gridAssert(request.triggerPrice, plainDecimal(market.priceStep), "price", request.symbol);
    } catch (error) {
      throw new VenueSubmitError("rejected", `bitget: step stop pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const data = (await this.call("POST", "/api/v2/mix/order/place-tpsl-order", {}, {
        ...this.accountQuery(request.symbol), planType: "loss_plan", triggerPrice, triggerType: "mark_price",
        executePrice: "0", holdSide: request.positionSide, size, clientOid: request.clientId,
      }, true)) as Record<string, unknown> | null;
      const orderId = asText(data?.orderId);
      if (!orderId) throw new VenueSubmitError("ambiguous", "bitget: step stop acknowledgment omitted orderId");
      return orderId;
    } catch (error) {
      throw this.submitError(error);
    }
  }

  /**
   * A triggered stop is the market order it sent: its fill comes from the
   * history row, or from that order (`executeOrderId`). Only when Bitget gives
   * neither does it count as its size filled at its trigger price.
   */
  private async readStepStop(symbol: string, clientId: string, sentAfter?: number): Promise<ClientIdLookup | null> {
    await this.requireClassic();
    // An hour spare, for a computer whose clock runs ahead of Bitget's.
    const row = await this.findPlan(symbol, clientId, sentAfter ? sentAfter - 3_600_000 : 0);
    if (!row) return null;
    const orderId = asText(row.orderId);
    if (!orderId || asText(row.planType) !== "loss_plan") throw new VenueOrderUnreadable("bitget: step stop read contradicted the owned order");
    const state = asText(row.planStatus).toLowerCase();
    const size = firstNumber(row, ["size"], 0);
    const trigger = firstNumber(row, ["triggerPrice"], 0);
    if (state === "live" || state === "not_trigger") return { orderId, state: { status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    if (state === "executed" || state === "triggered") {
      const filled = firstNumber(row, ["baseVolume"], 0);
      const average = firstNumber(row, ["priceAvg"], 0);
      if (filled > 0 && average > 0) return { orderId, state: { status: "filled", filledBase: filled, filledQuote: filled * average, avgPrice: average } };
      const sent = asText(row.executeOrderId);
      const child = sent ? await this.getOrder(symbol, sent) : null;
      if (child) return { orderId, state: child };
      if (!(size > 0) || !(trigger > 0)) throw new VenueOrderUnreadable("bitget: triggered step stop has no readable size or price");
      return { orderId, state: { status: "filled", filledBase: size, filledQuote: size * trigger, avgPrice: trigger } };
    }
    if (["cancelled", "canceled", "fail_execute", "fail_trigger", "expired"].includes(state)) return { orderId, state: { status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    throw new VenueOrderUnreadable(`bitget: step stop status ${state || "<empty>"} is unreadable`);
  }

  private async cancelStepStop(symbol: string, orderId: string): Promise<void> {
    await this.requireClassic();
    await this.cancelPlans(symbol, "loss_plan", [{ orderId }]); // one that already triggered or was cancelled is fine
    const mine = (row: Record<string, unknown>) => asText(row.orderId) === orderId;
    const waiting = await this.listed("/api/v2/mix/order/orders-plan-pending", { productType: PRODUCT_TYPE.futures, symbol, planType: "profit_loss" }, mine);
    if (waiting.some(mine)) throw new Error(`bitget: stop ${orderId} is still live after cancel`);
  }

  /* ----------------------------------------------------------- account */

  /** Classic positions, USDT-FUTURES (the only offered product). */
  /** Closes since `since`, from the position history (net of fees where Bitget gives it). */
  async closedTrades(since: number): Promise<ClosedTrade[]> {
    await this.ensureMarkets();
    if ((await this.mode()) === "uta") throw new VenueRefusal("bitget: closed trades are not read on a unified account yet");
    await this.requireClassic();
    const out: ClosedTrade[] = [];
    const now = this.exchangeNow();
    const startTime = Math.floor(Math.max(since, now - HISTORY_MS));
    let cursor = "";
    for (let page = 0; page < 20; page += 1) {
      const data = (await this.call("GET", "/api/v2/mix/position/history-position", {
        productType: PRODUCT_TYPE.futures, startTime, endTime: now, limit: 100, ...(cursor ? { idLessThan: cursor } : {}),
      })) as Record<string, unknown> | null;
      const rows = Array.isArray(data?.list) ? (data.list as Record<string, unknown>[]) : null;
      if (!rows) throw new Error("bitget: position history is unreadable");
      for (const row of rows) {
        const side = String(row.holdSide ?? "").toLowerCase();
        if (side !== "long" && side !== "short") continue;
        const net = row.netProfit === undefined || row.netProfit === "" ? num(row.pnl) : num(row.netProfit);
        out.push({
          symbol: String(row.symbol ?? "").toUpperCase(), side, qty: num(row.closeTotalPos),
          entry: num(row.openAvgPrice) || null, exit: num(row.closeAvgPrice) || null, pnl: net,
          leverage: num(row.leverage) || null, orderId: String(row.positionId ?? ""), closedAt: num(row.utime) || num(row.ctime) || null,
        });
      }
      cursor = String(data?.endId ?? "");
      if (rows.length < 100 || !cursor) break;
    }
    return newestSince(out, since);
  }

  async positions(): Promise<Position[]> {
    await this.ensureMarkets();
    if ((await this.mode()) === "uta") return this.positionsUta();
    await this.requireClassic();
    const data = await this.call("GET", "/api/v2/mix/position/all-position", {
      productType: PRODUCT_TYPE.futures,
      marginCoin: "USDT",
    });
    if (!Array.isArray(data)) throw new Error("bitget USDT-FUTURES positions response is unreadable");
    const positions: Position[] = [];
    for (const row of data) {
      const symbol = firstOf(row, ["symbol"]);
      const holdSide = String((row as Record<string, unknown>)?.holdSide ?? "").toLowerCase();
      if (holdSide !== "long" && holdSide !== "short") {
        throw new Error(
          `bitget USDT-FUTURES: position row ${symbol || "<no symbol>"} has no readable holdSide — refusing to guess a leg`,
        );
      }
      const size = Math.abs(firstNumber(row, ["total", "size"], 0));
      if (!symbol || !(size > 0)) continue;
      positions.push({
        symbol,
        side: holdSide as PositionSide,
        size,
        avgEntry: firstNumber(row, ["openPriceAvg", "averageOpenPrice", "avgPrice"], 0),
        leverage: firstNumber(row, ["leverage"], Number.NaN) || null,
      });
    }
    return positions;
  }

  private async positionsUta(): Promise<Position[]> {
    const category = UTA_CATEGORY.futures;
    const data = await this.call("GET", "/api/v3/position/current-position", { category });
    const envelope = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const rows = Array.isArray(envelope.list) ? envelope.list : null;
    if (!rows) throw new Error("bitget UTA current positions are unreadable");
    const positions: Position[] = [];
    for (const row of rows) {
      const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
      if (asText(record.category) !== category) {
        throw new Error("bitget UTA position category contradicts its query");
      }
      const side = asText(record.posSide).toLowerCase();
      if (side !== "long" && side !== "short") {
        throw new Error(`bitget UTA position side ${side} is unsupported`);
      }
      const total = asNumber(record.total) ?? 0;
      if (total === 0) continue;
      const symbol = firstOf(record, ["symbol"]);
      if (!symbol) continue;
      positions.push({
        symbol,
        side: side as PositionSide,
        size: total,
        avgEntry: asNumber(record.avgPrice) ?? 0,
        leverage: asNumber(record.leverage),
      });
    }
    return positions;
  }

  /** Classic account usage: summed `usdtEquity` across product rows. */
  async balances(): Promise<AccountUsage> {
    await this.ensureMarkets();
    if ((await this.mode()) === "uta") return this.balancesUta();
    await this.requireClassic();
    const data = await this.call("GET", "/api/v2/mix/account/accounts", {
      productType: PRODUCT_TYPE.futures,
    });
    if (!Array.isArray(data)) throw new Error("bitget USDT-FUTURES accounts response is unreadable");
    let equity = 0;
    let sawEquity = false;
    let marginUsed = 0;
    let sawMargin = false;
    for (const row of data) {
      const rowEquity = asNumber((row as Record<string, unknown>)?.usdtEquity);
      if (rowEquity === null) continue;
      equity += rowEquity;
      sawEquity = true;
      const accountEquity = firstNumber(row, ["accountEquity"]);
      const available = firstNumber(row, ["available"]);
      if (!Number.isFinite(accountEquity) || !Number.isFinite(available) || !(accountEquity > 0)) continue;
      marginUsed += Math.max(0, accountEquity - available) * (rowEquity / accountEquity);
      sawMargin = true;
    }
    const equityUsd = sawEquity ? equity : null;
    const marginUsedUsd = sawMargin ? marginUsed : null;
    return {
      equityUsd,
      walletBalanceUsd: null,
      marginUsedUsd,
      marginUsedPct:
        marginUsedUsd !== null && equityUsd !== null && equityUsd > 0
          ? (marginUsedUsd / equityUsd) * 100
          : null,
    };
  }

  /** UTA `GET /api/v3/account/assets`. */
  private async balancesUta(): Promise<AccountUsage> {
    const data = await this.call("GET", "/api/v3/account/assets");
    const rows = Array.isArray(data) ? data : [];
    const usdt = rows.find(
      (row) => String((row as Record<string, unknown>)?.coin ?? "").toUpperCase() === "USDT",
    ) as Record<string, unknown> | undefined;
    if (!usdt) {
      return { equityUsd: null, walletBalanceUsd: null, marginUsedUsd: null, marginUsedPct: null };
    }
    const equity = asNumber(usdt.equity);
    const available = asNumber(usdt.available);
    return {
      equityUsd: equity,
      walletBalanceUsd: asNumber(usdt.balance),
      marginUsedUsd:
        equity !== null && available !== null ? Math.max(0, equity - available) : null,
      marginUsedPct:
        equity !== null && available !== null && equity > 0
          ? ((equity - available) / equity) * 100
          : null,
    };
  }
}


/**
 * `unwrapClientOid`: Bitget may prefix a client
 * order id with `BITGET#` on the wire, so the echo is compared with the prefix
 * stripped rather than byte for byte.
 */
function unwrapClientOid(value: string): string {
  return value.startsWith("BITGET#") ? value.slice("BITGET#".length) : value;
}

function bitgetClientEcho(value: unknown): string | null {
  const text = stringEcho(value);
  return text ? unwrapClientOid(text) : null;
}
