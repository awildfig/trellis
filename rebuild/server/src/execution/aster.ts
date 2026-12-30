/**
 * Aster USDT-M futures: Binance grammar on `/fapi/v3`, with Aster's own
 * quantity and price renderer.
 *
 * The order path is Binance's with four differences:
 *  - quantity goes through `fmtQty` (`PRECISION_RENDER`), price through
 *    `fmtPx`, so an off-grid number is **refused** rather than snapped;
 *  - a post-only rejection that says "reprice" returns `null` instead of
 *    throwing — "no order, and that is fine, try again at a new price";
 *  - the failure note is a sentence built from the cohort table;
 *  - the credential is an API wallet: three slots where `apiKey` is the signing
 *    wallet, `apiSecret` its private key and `passphrase` the owning account.
 *    The signature is secp256k1 over an EIP-712 typed structure.
 *
 * That last point is why the signer is a seam rather than code in here. EIP-712
 * needs keccak256 and an EC implementation, both of which belong with a wallet
 * and neither of which belongs in an HTTP adapter, so `AsterVenue` asks the
 * caller for `&signature=` over the exact parameter string the venue expects.
 * Without a signer it refuses to place an order and says why. Reads, cancels and
 * the census need no signature at all and work as they are.
 *
 * The signer this build ships is `createAsterSigner` in `aster-signer.ts`: pure
 * TypeScript keccak256 and secp256k1. `node:crypto` has secp256k1 ECDSA but no
 * keccak256 digest this build can rely on across platform builds, and this
 * server carries no dependencies, so signing must not depend on which Node the
 * operator happens to run. That module also builds the parameter string: see
 * `AsterSigner.params` below.
 */

import {
  asNumber,
  asText,
  encodeQuery,
  firstNumber,
  firstOf,
  isSuccessStatus,
  type FetchLike,
  Transport,
  VenueHttpError,
} from "./wire.ts";
import { classifySubmit } from "./classify.ts";
import { gridAssert, plainDecimal, precisionRender } from "./format.ts";
import {
  type AccountUsage,
  type Instrument,
  type MarketRules,
  type OrderRequest,
  type OrderState,
  type PlacedOrder,
  type Position,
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
} from "./types.ts";
import type { ClosedTrade } from "./types.ts";
import { closesFromFills, everyRow, newestSince, num, parseKeepingLongIds, weekWindows } from "./closed-history.ts";
import { RateHold } from "./rate-hold.ts";

/** Every Aster route is `/fapi/v3/...`, not `/fapi/v1/...`. */
const ROUTES = {
  time: "/fapi/v3/time",
  exchangeInfo: "/fapi/v3/exchangeInfo",
  account: "/fapi/v3/accountWithJoinMargin",
  positionRisk: "/fapi/v3/positionRisk",
  positionSideDual: "/fapi/v3/positionSide/dual",
  order: "/fapi/v3/order",
} as const;

/**
 * Codes that say the outcome is unknown whatever the HTTP status. -1000 is one
 * too, except that Aster also sends it for "Signature check failed", a refusal.
 */
const AMBIGUOUS_CODES = new Set(["-1000", "-1001", "-1006", "-1007"]);

/** The client-id grammar: `^[.A-Za-z0-9_:/-]{1,36}$`. */
const CLIENT_ID = /^[.A-Za-z0-9_:/-]{1,36}$/;

/** The 5 s nonce trip-wire, in milliseconds of clock. */
const NONCE_AHEAD_MS = 5_000;

/**
 * The EIP-712 signer, injected. `paramString` is exactly what goes on the wire
 * before `&signature=`; the typed-data structure and the private key stay with
 * the caller, who owns the wallet.
 */
export interface AsterSigner {
  /** The API wallet address (the `apiKey` slot). */
  readonly signer: string;
  /**
   * The parameter string this venue signs, built by the signer.
   *
   * Optional, and worth the one awkward line in `call()` below, because the
   * signing module builds the string and appends two fields the caller cannot know: `nonce`, and
   * `signer`, the API wallet address. A signature over a string without
   * `signer=` is a signature over a request Aster never receives, so a signer
   * that knows how to build it is asked to. One that does not still works: the
   * adapter falls back to `encodeQuery({ ...params, nonce })`.
   */
  params?(params: Record<string, unknown>, nonce: string): string;
  sign(input: { paramString: string; nonce: string; timestamp: number }): Promise<string> | string;
}

export interface AsterOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  signer?: AsterSigner;
}

interface AsterFilter {
  readonly symbol: string;
  readonly qtyStep: number;
  readonly priceStep: number;
  readonly minQty: number;
  readonly minNotional: number | null;
  readonly maxQty: number | null;
  readonly maxMarketQty: number | null;
  readonly qtyDp: number;
  readonly pxDp: number;
  readonly verified: boolean;
  readonly drift: readonly string[];
}

export class AsterVenue implements VenueAdapter {
  readonly venue = "aster" as const;
  readonly label = "Aster";
  readonly protectionStyle = "order" as const;
  readonly stepStops: StepStops = {
    place: (request) => this.placeStepStop(request),
    read: (symbol, clientId) => this.getOrderByClientId(symbol, clientId),
    cancel: async (symbol, orderId) => {
      try {
        await this.cancelOrder(symbol, orderId);
      } catch (error) {
        if (AsterVenue.codeOf(error) !== "-2011") throw error; // already triggered or cancelled
      }
    },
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

  private readonly transport: Transport;
  private readonly signer: AsterSigner | null;
  private readonly filters = new Map<string, AsterFilter>();
  private readonly instrumentRows: Instrument[] = [];
  /**
   * The next request nonce, in microseconds.
   *
   * One counter is kept per signer (keyed by the API wallet), taking
   * `max(now, last + 1)`, which is what makes two orders placed in the same
   * millisecond distinct. The 5 s trip-wire is the venue
   * window showing through: a nonce more than 5 s past the clock means the clock
   * went backwards, and the venue would answer with a clock error rather than
   * the caller with a sentence they can act on.
   */
  private nextNonce(now: number): string {
    const signer = this.signer?.signer ?? "";
    const base = Math.trunc(now) * 1_000;
    const last = this.nonceAt.get(signer) ?? 0;
    const stamp = base > last ? base : last + 1;
    if (stamp - base > NONCE_AHEAD_MS * 1_000) {
      throw new VenueRefusal(
        "aster v3: the request nonce has run more than 5s ahead of the machine clock - " +
          "the clock has moved backwards, and Aster refuses a nonce outside its +/-10s window. " +
          "Fix the clock (NTP); no request is being sent with a nonce the venue would reject.",
      );
    }
    this.nonceAt.set(signer, stamp);
    return String(stamp);
  }
  /** The per-signer nonce counter (kwt), in microseconds. */
  private readonly nonceAt = new Map<string, number>();
  private loading: Promise<void> | null = null;
  private readonly hold = new RateHold();

  constructor(options: AsterOptions = {}) {
    this.signer = options.signer ?? null;
    this.transport = new Transport({
      venue: "aster",
      baseUrl: options.baseUrl ?? "https://fapi.asterdex.com",
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }

  /* ---------------------------------------------------------------- wire */

  private async call(
    method: string,
    path: string,
    params: Record<string, unknown> = {},
    signed = true,
    beforeSend?: OrderRequest["beforeSend"],
  ): Promise<unknown> {
    const wait = this.hold.secondsLeft();
    if (wait) {
      const message = `aster: too many requests; Aster asked for a pause, ${wait} s left. Nothing was sent.`;
      if (method !== "GET") throw VenueSubmitError.beforeOrderDispatch(message);
      throw new VenueHttpError(message, { status: 429 });
    }
    let query = encodeQuery(params);
    if (signed) {
      if (!this.signer) {
        throw new VenueRefusal(
          "aster: placing or cancelling an order needs an EIP-712 API-wallet signer and none was supplied; " +
            "the account has no complete API wallet credential",
        );
      }
      const timestamp = Date.now();
      // The nonce is the local clock in MICROseconds, advanced by one per reuse
      // and remembered per signer, so two requests in the same millisecond never
      // collide. The 5 s ceiling: a stored value
      // further than that ahead of the clock means the clock moved backwards, and the
      // venue would reject the nonce anyway, so refuse here instead of sending it.
      const stamp = this.nextNonce(timestamp);
      // The signer builds the string when it can, because it has to append
      // `signer=` to what it signs. The fallback is the same shape the adapter always used.
      const paramString =
        typeof this.signer.params === "function"
          ? this.signer.params(params, stamp)
          : encodeQuery({ ...params, nonce: stamp });
      const signature = await this.signer.sign({ paramString, nonce: stamp, timestamp });
      query = `${paramString}&signature=${signature}`;
    }

    const answer = await this.transport.json({ method, path, query, beforeSend });
    const envelope =
      answer.body && typeof answer.body === "object" && !Array.isArray(answer.body)
        ? (answer.body as Record<string, unknown>)
        : {};
    if (!isSuccessStatus(answer.status)) {
      const code = asText(envelope.code);
      const message = asText(envelope.msg) || answer.text || `HTTP ${answer.status}`;
      const error = new VenueHttpError(`aster ${code || answer.status}: ${message}`, {
        status: answer.status,
        code,
        bodyUnreadable: answer.bodyUnreadable === true,
      });
      this.hold.observe(answer.status, code, answer.retryAfterMs);
      // -2013 is absence on a read; on a mutation it is a rejection.
      if (method === "GET" && code === "-2013") throw error;
      if (method !== "GET") {
        const unknown = AMBIGUOUS_CODES.has(code) && !/signature/i.test(message);
        throw new VenueSubmitError(
          unknown || answer.status === 408 || answer.status >= 500 ? "ambiguous" : "rejected",
          error.message,
          error,
        );
      }
      throw error;
    }
    return answer.text && !answer.bodyUnreadable ? parseKeepingLongIds(answer.text) : answer.body;
  }

  /* ------------------------------------------------------------- census */

  /**
   * Aster's census: `quantityPrecision` and `pricePrecision` from exchangeInfo,
   * checked against `stepSize` and `tickSize`, with the drift codes kept rather
   * than swallowed. A symbol with no usable step is **skipped** (`unreadable`),
   * not traded.
   */
  private async ensurePrecision(): Promise<void> {
    if (this.filters.size) return;
    if (this.loading) return this.loading;
    const load = (async () => {
      const data = await this.call("GET", ROUTES.exchangeInfo, {}, false);
      const rows = (data && typeof data === "object" ? (data as Record<string, unknown>).symbols : null) as
        | unknown[]
        | null;
      if (!Array.isArray(rows) || !rows.length) {
        throw new Error("aster: exchangeInfo returned no symbols; refusing to read it as an empty catalogue");
      }
      for (const row of rows) {
        const record = (row ?? {}) as Record<string, unknown>;
        if (firstOf(record, ["contractType"]) && firstOf(record, ["contractType"]) !== "PERPETUAL") continue;
        // Aster also lists pairs settled in USD1, USDC and U; every size and balance here is in USDT.
        if ((firstOf(record, ["marginAsset"]) || "USDT") !== "USDT") continue;
        const filters = Array.isArray(record.filters)
          ? (record.filters as Array<Record<string, unknown>>).filter(Boolean)
          : [];
        const filterOf = (type: string) =>
          filters.find((candidate) => asText(candidate.filterType) === type) ?? {};
        const lot = filterOf("LOT_SIZE");
        const marketLot = filterOf("MARKET_LOT_SIZE");
        const price = filterOf("PRICE_FILTER");
        const notional = filterOf("MIN_NOTIONAL");
        const qtyStep = asNumber(lot.stepSize);
        const priceStep = asNumber(price.tickSize);
        if (!(qtyStep && qtyStep > 0) || !(priceStep && priceStep > 0)) continue;
        const symbol = firstOf(record, ["symbol"]);
        if (!symbol) continue;
        const qtyDp = asNumber(record.quantityPrecision);
        const pxDp = asNumber(record.pricePrecision);
        if (qtyDp === null || pxDp === null) continue;

        const drift: string[] = [];
        const stepDecimals = decimalsOf(qtyStep);
        const tickDecimals = decimalsOf(priceStep);
        if (qtyDp < stepDecimals) drift.push("qty-precision-lossy");
        if (qtyDp > stepDecimals) drift.push("qty-precision-loose");
        if (pxDp < tickDecimals) drift.push("price-precision-lossy");
        if (pxDp > tickDecimals) drift.push("price-precision-loose");
        const minQty = asNumber(lot.minQty) ?? qtyStep;
        if (Math.abs(minQty / qtyStep - Math.round(minQty / qtyStep)) > 1e-9) drift.push("min-qty-off-step");
        const marketStep = asNumber(marketLot.stepSize);
        if (marketStep !== null && Math.abs(marketStep - qtyStep) > 0) drift.push("market-step-differs");
        const minNotional = asNumber(notional.notional);
        if (minNotional === null) drift.push("no-min-notional");
        const maxQty = asNumber(lot.maxQty);
        const maxMarketQty = asNumber(marketLot.maxQty);

        this.filters.set(symbol, {
          symbol,
          qtyStep,
          priceStep,
          minQty,
          minNotional,
          maxQty,
          maxMarketQty,
          qtyDp,
          pxDp,
          verified: !drift.some((code) => code.endsWith("lossy") || code === "unreadable"),
          drift,
        });
        this.instrumentRows.push({
          symbol,
          base: firstOf(record, ["baseAsset"]) || undefined,
          qtyStep,
          priceStep,
          minQty,
          minNotional,
          marketQtyStep: marketStep ?? qtyStep,
          marketMinQty: asNumber(marketLot.minQty) ?? minQty,
          maxQty,
          maxMarketQty,
          market: "futures",
        });
      }
      if (!this.instrumentRows.length) {
        throw new Error("aster: exchangeInfo contained no usable USDT perpetual instruments");
      }
    })();
    this.loading = load;
    try {
      await load;
    } finally {
      if (this.loading === load) this.loading = null;
    }
  }

  /** The drift codes for a symbol, so a caller can warn without a second read. */
  censusDrift(symbol: string): readonly string[] {
    return this.filters.get(symbol)?.drift ?? [];
  }

  async instruments(): Promise<Instrument[]> {
    await this.ensurePrecision();
    return this.instrumentRows.map((row) => ({ ...row }));
  }

  async marketRules(symbol: string): Promise<MarketRules | null> {
    await this.ensurePrecision();
    const filter = this.filters.get(symbol);
    if (!filter) return null;
    return {
      symbol,
      qtyStep: filter.qtyStep,
      priceStep: filter.priceStep,
      minQty: filter.minQty,
      minNotional: filter.minNotional,
      marketQtyStep: filter.qtyStep,
      marketMinQty: filter.minQty,
      maxQty: filter.maxQty,
      maxMarketQty: filter.maxMarketQty,
    };
  }

  /** `fmtQty`: a refusal, not a snap. */
  private fmtQty(symbol: string, value: number): string {
    const filter = this.filters.get(symbol);
    const rendered = precisionRender(value, filter?.qtyDp ?? null, {
      step: filter?.qtyStep ?? null,
      what: "quantity",
      symbol,
    });
    if (!rendered.ok) throw new VenueSubmitError("rejected", rendered.note ?? "aster: quantity refused");
    return this.onStep(symbol, value, rendered.text, filter?.qtyStep, "quantity");
  }

  private fmtPx(symbol: string, value: number): string {
    const filter = this.filters.get(symbol);
    const rendered = precisionRender(value, filter?.pxDp ?? null, {
      step: filter?.priceStep ?? null,
      what: "price",
      symbol,
    });
    if (!rendered.ok) throw new VenueSubmitError("rejected", rendered.note ?? "aster: price refused");
    return this.onStep(symbol, value, rendered.text, filter?.priceStep, "price");
  }

  /**
   * The render may only restate a number that is already on the step. A
   * number between steps is refused, never moved to a neighbouring notch: the
   * order ticket rounds and shows it first.
   */
  private onStep(symbol: string, value: number, text: string, step: number | undefined, what: string): string {
    if (!step) return text;
    try {
      gridAssert(value, plainDecimal(step), what, symbol);
    } catch {
      throw VenueSubmitError.beforeOrderDispatch(`aster: ${what} ${value} is off the ${plainDecimal(step)} step for ${symbol}; nothing was submitted`);
    }
    return text;
  }

  /* -------------------------------------------------------------- orders */

  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    try {
      await this.ensurePrecision();
      await this.ensureHedgeMode();
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw VenueSubmitError.beforeOrderDispatch(`aster: pre-submit refused — ${(error as Error).message}`, error);
    }
    const body: Record<string, unknown> = {
      symbol: request.symbol,
      side: request.side === "buy" ? "BUY" : "SELL",
      positionSide: request.positionSide === "long" ? "LONG" : "SHORT",
      type: request.type === "market" ? "MARKET" : "LIMIT",
      quantity: this.fmtQty(request.symbol, request.qty),
    };
    if (request.type === "limit") {
      if (!Number.isFinite(request.price) || !((request.price as number) > 0)) {
        throw new VenueSubmitError(
          "rejected",
          `aster: a LIMIT order for ${request.symbol} arrived with no usable price (${String(request.price)}). ` +
            "Nothing was submitted — a price of zero is a missing number, not a price, and the venue would refuse it " +
            "as an undifferentiated filter failure.",
        );
      }
      body.price = this.fmtPx(request.symbol, request.price as number);
      body.timeInForce = request.postOnly ? "GTX" : "GTC";
    }
    if (request.clientId) {
      if (!CLIENT_ID.test(request.clientId)) {
        throw new VenueSubmitError(
          "rejected",
          `aster: client order id must match ${CLIENT_ID.source} (received ${request.clientId.length} characters)`,
        );
      }
      body.newClientOrderId = request.clientId;
    }

    try {
      const data = await this.call("POST", ROUTES.order, body, true, request.beforeSend);
      const orderId =
        firstOf(data, ["orderId"]) ||
        (Number.isFinite(asNumber((data as Record<string, unknown> | null)?.orderId))
          ? String((data as Record<string, unknown>).orderId)
          : "");
      if (!orderId) {
        throw new VenueSubmitError("ambiguous", "aster: successful order response omitted orderId");
      }
      return { orderId };
    } catch (error) {
      const classified = classifySubmit("aster", error);
      if (request.postOnly && classified.outcome === "rejected") {
        const message = classified.message;
        if (/reprice|price/i.test(message)) {
          // "No order, and that is fine, try again at a new price".
          throw new VenueSubmitError("rejected", `aster: post-only reprice — ${message}`, error);
        }
      }
      throw classified;
    }
  }

  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    const data = await this.call("DELETE", ROUTES.order, { symbol, orderId });
    const echoed = firstOf(data, ["orderId"]) || asText((data as Record<string, unknown> | null)?.orderId);
    if (echoed !== String(orderId)) {
      throw new Error(
        `aster: cancel ${orderId} was not confirmed (venue returned ${echoed || "<nothing>"})`,
      );
    }
  }

  private parseOrder(row: unknown): OrderState {
    const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
    const status = asText(record.status).toUpperCase();
    // A status or fill this build cannot read is unknown, never "gone".
    const live = ["NEW", "PARTIALLY_FILLED", "PENDING_CANCEL", "NEW_INSURANCE", "NEW_ADL"].includes(status);
    const ended = ["FILLED", "CANCELED", "CANCELLED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"].includes(status);
    const filledBase = firstNumber(record, ["executedQty"]);
    if (!(live || ended) || !(filledBase >= 0)) {
      throw new VenueOrderUnreadable(
        `aster: order status ${status || "<missing>"} / executedQty ${String(record.executedQty)} is unreadable`,
      );
    }
    const filledQuote = firstNumber(record, ["cumQuote"], 0);
    const avgPrice = firstNumber(record, ["avgPrice"], 0) || (filledBase > 0 ? filledQuote / filledBase : 0);
    const orderQty = firstNumber(record, ["origQty"]);
    const orderPrice = firstNumber(record, ["price"]);
    const body: OrderState = {
      status: "gone",
      filledBase,
      filledQuote,
      avgPrice,
      ...(Number.isFinite(orderQty) && orderQty > 0 ? { orderQty } : {}),
      ...(Number.isFinite(orderPrice) && orderPrice > 0 ? { orderPrice } : {}),
    };
    if (status === "FILLED") return { ...body, status: "filled" };
    if (live) return { ...body, status: status === "PARTIALLY_FILLED" || filledBase > 0 ? "partial" : "resting" };
    return body;
  }

  async getOrder(symbol: string, orderId: string): Promise<OrderState | null> {
    try {
      const data = await this.call("GET", ROUTES.order, { symbol, orderId });
      const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
      if (firstOf(record, ["orderId"]) !== String(orderId)) {
        throw new VenueOrderUnreadable(
          `aster: exact order response omits or contradicts requested identity`,
        );
      }
      return this.parseOrder(record);
    } catch (error) {
      if (error instanceof VenueHttpError && error.code === "-2013") return null;
      throw error;
    }
  }

  /**
   * The order carrying this client id.
   *
   * This follows Aster's own read rather than the Binance shape: the
   * 36-character refusal, the echo check, the known
   * status vocabulary, the executed-quantity check and the two pending statuses
   * that read as resting or partial are all Aster rules. A `-2013` here is
   * absence, the same as `getOrder` reads it; a response that names a
   * different id is unreadable rather than absent, because treating a
   * contradiction as absence is how a live order gets duplicated.
   */
  async getOrderByClientId(symbol: string, clientId: string): Promise<{ orderId: string; state: OrderState } | null> {
    if (clientId.length > 36) {
      throw new VenueOrderUnreadable(
        "aster: legacy client order ID exceeds 36 characters; exact lookup cannot prove its identity",
      );
    }
    try {
      const data = await this.call("GET", ROUTES.order, { symbol, origClientOrderId: clientId });
      const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
      const echoed = firstOf(record, ["clientOrderId"]);
      if (echoed && echoed !== clientId) {
        throw new VenueOrderUnreadable(
          `aster: clientOrderId lookup returned ${echoed} instead of ${clientId}`,
        );
      }
      const orderId = firstOf(record, ["orderId"]);
      if (!orderId) throw new VenueOrderUnreadable(`aster: clientOrderId ${clientId} lookup omitted orderId`);

      const status = String(record.status ?? "").trim().toUpperCase();
      const executedQty = record.executedQty;
      const pending = ["PENDING_CANCEL", "NEW_INSURANCE", "NEW_ADL"].includes(status);
      const known = [
        "NEW",
        "PARTIALLY_FILLED",
        "FILLED",
        "CANCELED",
        "CANCELLED",
        "EXPIRED",
        "EXPIRED_IN_MATCH",
        "REJECTED",
      ].includes(status);
      const qtyReadable =
        (typeof executedQty === "string" && /^\d+(?:\.\d+)?$/.test(executedQty.trim())) ||
        (typeof executedQty === "number" && Number.isFinite(executedQty) && executedQty >= 0);
      if (!(pending || known) || !qtyReadable) {
        throw new VenueOrderUnreadable(
          `aster: clientOrderId ${clientId} reads status ${status || "<missing>"} / executedQty ` +
            `${String(executedQty)}; its outcome is unknown`,
        );
      }

      const state = this.parseOrder(record);
      return {
        orderId,
        state: pending ? { ...state, status: state.filledBase > 0 ? "partial" : "resting" } : state,
      };
    } catch (error) {
      if (error instanceof VenueHttpError && error.code === "-2013") return null;
      throw error;
    }
  }
  /* ------------------------------------------------------ account setup */
  //
  // Aster speaks Binance's grammar on `/fapi/v3`: -4046 and -4059 mean
  // "no need to change", and stops are ordinary STOP_MARKET orders that close
  // the whole leg (`closePosition`), listed with the other open orders.

  private static codeOf(error: unknown): string {
    const cause = error instanceof VenueSubmitError ? error.cause : error;
    return cause instanceof VenueHttpError ? String(cause.code ?? "") : "";
  }

  async accountPositionMode(): Promise<AccountPositionMode> {
    const row = (await this.call("GET", ROUTES.positionSideDual)) as Record<string, unknown> | null;
    return row?.dualSidePosition === true ? "hedge" : row?.dualSidePosition === false ? "one-way" : "unknown";
  }

  private async ensureHedgeMode(): Promise<void> {
    if (this.hedgeConfirmed) return;
    const mode = await this.accountPositionMode();
    if (mode !== "hedge") {
      throw new VenueSubmitError("rejected", mode === "one-way"
        ? "aster: account is in one-way mode; hedge mode is required before any order is sent. Nothing was submitted."
        : "aster: account position mode is unreadable; nothing was submitted");
    }
    this.hedgeConfirmed = true;
  }

  private async setPositionMode(mode: "hedge" | "one-way"): Promise<void> {
    try {
      await this.call("POST", ROUTES.positionSideDual, { dualSidePosition: mode === "hedge" ? "true" : "false" });
    } catch (error) {
      if (AsterVenue.codeOf(error) !== "-4059") throw error;
    }
    this.hedgeConfirmed = false;
    const now = await this.accountPositionMode();
    if (now !== mode) throw new VenueOrderUnreadable(`aster: position mode reads ${now} after asking for ${mode}`);
  }

  private async setLeverage(symbol: string, leverage: number): Promise<void> {
    if (!Number.isInteger(leverage) || leverage < 1) throw new VenueRefusal(`aster: leverage must be a whole number of 1 or more, not ${leverage}`);
    const row = (await this.call("POST", "/fapi/v3/leverage", { symbol, leverage })) as Record<string, unknown> | null;
    if (asNumber(row?.leverage) !== leverage) throw new VenueOrderUnreadable(`aster: leverage answer did not confirm ${leverage}x on ${symbol}`);
  }

  private async setMarginMode(symbol: string, mode: MarginMode): Promise<void> {
    try {
      await this.call("POST", "/fapi/v3/marginType", { symbol, marginType: mode === "isolated" ? "ISOLATED" : "CROSSED" });
    } catch (error) {
      if (AsterVenue.codeOf(error) !== "-4046") throw error;
    }
  }

  /**
   * An Aster API wallet signs trades for the account; Aster does not report a
   * separate withdrawal permission for it, so that stays unknown (`null`).
   */
  private async verifyCredentials(): Promise<CredentialCheck> {
    await this.balances();
    return { canRead: true, canTrade: true, canWithdraw: null, notes: ["Aster API wallets do not report a withdrawal permission"] };
  }

  private static leg(value: unknown): PositionSide | null {
    return value === "LONG" ? "long" : value === "SHORT" ? "short" : null;
  }

  private async openOrders(symbol?: string): Promise<OpenOrder[]> {
    const rows = await this.call("GET", "/fapi/v3/openOrders", symbol ? { symbol } : {});
    if (!Array.isArray(rows)) throw new Error("aster: open orders response is unreadable");
    return (rows as Array<Record<string, unknown>>).map((row) => {
      const type = asText(row.type);
      return {
        symbol: asText(row.symbol), orderId: asText(row.orderId), clientId: asText(row.clientOrderId),
        side: row.side === "SELL" ? "sell" as const : "buy" as const, positionSide: AsterVenue.leg(row.positionSide), type,
        qty: firstNumber(row, ["origQty"], 0), price: asNumber(row.price) || null, triggerPrice: asNumber(row.stopPrice) || null,
        reduceOnly: row.reduceOnly === true || row.closePosition === true, conditional: /STOP|TAKE_PROFIT/.test(type),
      };
    });
  }

  private async cancelAll(symbol: string): Promise<void> {
    await this.call("DELETE", "/fapi/v3/allOpenOrders", { symbol });
    const left = await this.openOrders(symbol);
    if (left.length) throw new Error(`aster: ${left.length} order(s) on ${symbol} are still open after cancel-all`);
  }

  /* -------------------------------------------------------------- stops */

  private static stopType(intent: ProtectionIntent): string {
    return intent.kind === "stop-loss" ? "STOP_MARKET" : "TAKE_PROFIT_MARKET";
  }

  private async placeProtection(intent: ProtectionIntent, beforeSend?: () => void): Promise<string> {
    let stopPrice: string;
    try {
      await this.ensurePrecision();
      await this.ensureHedgeMode();
      if (!CLIENT_ID.test(intent.clientId)) throw new VenueRefusal("invalid stop client ID");
      stopPrice = this.fmtPx(intent.symbol, intent.triggerPrice);
      const live = (await this.positions()).find((p) => p.symbol === intent.symbol && p.side === intent.positionSide);
      if (!live) throw new VenueRefusal(`no open ${intent.positionSide} position on ${intent.symbol}`);
      if (Math.abs(live.size - intent.qty) > live.size * 1e-12) {
        throw new VenueRefusal(`confirmed quantity ${intent.qty} differs from the current leg size ${live.size}`);
      }
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`aster: protection pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const row = (await this.call("POST", ROUTES.order, {
        symbol: intent.symbol, side: intent.positionSide === "long" ? "SELL" : "BUY",
        positionSide: intent.positionSide.toUpperCase(), type: AsterVenue.stopType(intent), stopPrice,
        closePosition: "true", workingType: "MARK_PRICE", newClientOrderId: intent.clientId,
      }, true, beforeSend)) as Record<string, unknown> | null;
      const id = asText(row?.orderId);
      if (!id) throw new VenueSubmitError("ambiguous", "aster: stop acknowledgment omitted orderId");
      return id;
    } catch (error) {
      throw classifySubmit("aster", error);
    }
  }

  /** A stop for part of a leg: an ordinary STOP_MARKET with a quantity, which fills itself when triggered. */
  private async placeStepStop(request: StepStopRequest): Promise<string> {
    let params: Record<string, unknown>;
    try {
      await this.ensurePrecision();
      await this.ensureHedgeMode();
      if (!CLIENT_ID.test(request.clientId)) throw new VenueRefusal("invalid stop client ID");
      params = {
        symbol: request.symbol, side: request.positionSide === "long" ? "SELL" : "BUY", positionSide: request.positionSide.toUpperCase(),
        type: "STOP_MARKET", quantity: this.fmtQty(request.symbol, request.qty), stopPrice: this.fmtPx(request.symbol, request.triggerPrice),
        workingType: "MARK_PRICE", newClientOrderId: request.clientId,
      };
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`aster: step stop pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const row = (await this.call("POST", ROUTES.order, params, true)) as Record<string, unknown> | null;
      const id = asText(row?.orderId);
      if (!id) throw new VenueSubmitError("ambiguous", "aster: step stop acknowledgment omitted orderId");
      return id;
    } catch (error) {
      throw classifySubmit("aster", error);
    }
  }

  private async readProtection(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null> {
    let row: Record<string, unknown>;
    try {
      row = (await this.call("GET", ROUTES.order, { symbol: intent.symbol, origClientOrderId: intent.clientId })) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof VenueHttpError && error.code === "-2013") return null;
      throw error;
    }
    const algoId = asText(row?.orderId);
    if (!algoId || (expected && expected.algoId !== algoId) || row.clientOrderId !== intent.clientId ||
        // Once a stop fires, `type` turns into MARKET and only `origType` still names the stop.
        (asText(row.origType) || row.type) !== AsterVenue.stopType(intent) || AsterVenue.leg(row.positionSide) !== intent.positionSide) {
      throw new VenueOrderUnreadable("aster: stop read contradicted the owned stop");
    }
    const state = this.parseOrder(row);
    return { algoId, state, cancellable: state.status === "resting" };
  }

  private async cancelProtection(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void> {
    try {
      await this.call("DELETE", ROUTES.order, { symbol: intent.symbol, orderId: identity.algoId });
    } catch (error) {
      if (AsterVenue.codeOf(error) !== "-2011") throw error;
    }
    const after = await this.readProtection(intent, identity);
    if (after && after.state.status === "resting") throw new Error(`aster: stop ${intent.clientId} is still live after cancel`);
  }

  /* ------------------------------------------------------------ account */

  /**
   * Closes since `since`, from the trade list. The income list names the
   * pairs that had a realised result, because the trade list is read per pair.
   */
  async closedTrades(since: number): Promise<ClosedTrade[]> {
    const now = Date.now();
    const start = Math.max(0, Math.floor(since));
    const income = await everyRow({ startTime: start, endTime: now }, async (query) => {
      const rows = await this.call("GET", "/fapi/v3/income", { incomeType: "REALIZED_PNL", ...query });
      if (!Array.isArray(rows)) throw new Error("aster: income history is unreadable");
      return rows as Record<string, unknown>[];
    }, (row) => `${row.symbol}|${row.tradeId}|${row.time}`);
    const symbols = [...new Set(income.map((row) => String(row?.symbol ?? "")).filter(Boolean))];
    const fills = [];
    for (const symbol of symbols) {
      // Seven days per request at most, each with both ends stated.
      for (const window of weekWindows(start, now)) {
        const rows = await everyRow(window, async (query) => {
          const page = await this.call("GET", "/fapi/v3/userTrades", { symbol, ...query });
          if (!Array.isArray(page)) throw new Error(`aster: trade list for ${symbol} is unreadable`);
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
    const data = await this.call("GET", ROUTES.positionRisk);
    if (!Array.isArray(data)) {
      throw new Error("aster: positionRisk response is unreadable; refusing to read it as flat");
    }
    const positions: Position[] = [];
    for (const row of data) {
      const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
      const symbol = firstOf(record, ["symbol"]);
      if (!symbol) continue;
      const amount = firstNumber(record, ["positionAmt"], 0);
      if (amount === 0) continue;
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

  /** `totalMarginBalance` is the only equity this adapter trusts. */
  async balances(): Promise<AccountUsage> {
    const data = await this.call("GET", ROUTES.account);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("aster: account did not return an account object; refusing to read it as an empty account");
    }
    const record = data as Record<string, unknown>;
    const equity = firstNumber(record, ["totalMarginBalance"]);
    const wallet = firstNumber(record, ["totalWalletBalance"]);
    const initial = firstNumber(record, ["totalInitialMargin"]);
    if (!Number.isFinite(equity)) {
      throw new Error(
        "aster: account answered without `totalMarginBalance` — that is not the account model this build reads, " +
          "so the credential's account could not be verified. This is a route/version mismatch, NOT an empty account.",
      );
    }
    return {
      equityUsd: equity,
      walletBalanceUsd: Number.isFinite(wallet) ? wallet : null,
      marginUsedUsd: Number.isFinite(initial) ? initial : null,
      marginUsedPct: Number.isFinite(initial) && equity > 0 ? (initial / equity) * 100 : null,
    };
  }
}

function decimalsOf(step: number): number {
  const text = String(step).toLowerCase();
  const [mantissa, exponentText] = text.split("e");
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const fraction = mantissa.split(".")[1]?.length ?? 0;
  return Math.max(0, fraction - exponent);
}

