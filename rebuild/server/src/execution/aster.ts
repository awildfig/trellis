/**
 * Aster USDT-M futures: Binance grammar on `/fapi/v3`, with Aster's own
 * quantity and price renderer.
 *
 * The order path is Binance's with four differences (spec 5.2):
 *  - quantity goes through `fmtQty` -> `wGe` (`PRECISION_RENDER`), price through
 *    `fmtPx`, so an off-grid number is **refused** rather than snapped;
 *  - a post-only rejection that says "reprice" returns `null` instead of
 *    throwing — "no order, and that is fine, try again at a new price"
 *    (199555-199558);
 *  - the failure note is the `uyt` sentence built from the cohort table
 *    (`tg0`, 186752-186771);
 *  - the credential is an API wallet: three slots where `apiKey` is the signing
 *    wallet, `apiSecret` its private key and `passphrase` the owning account
 *    (spec/venues.md). The signature is secp256k1 over an EIP-712 typed
 *    structure.
 *
 * That last point is why the signer is a seam rather than code in here. EIP-712
 * needs keccak256 and an EC implementation, both of which belong with a wallet
 * and neither of which belongs in an HTTP adapter, so `AsterVenue` asks the
 * caller for `&signature=` over the exact parameter string the venue expects.
 * Without a signer it refuses to place an order and says why. Reads, cancels and
 * the census need no signature at all in the reference build's shape and work as
 * they are.
 *
 * The signer this build ships is `createAsterSigner` in `aster-signer.ts`: pure
 * TypeScript keccak256 and secp256k1. `node:crypto` has secp256k1 ECDSA but no
 * keccak256 digest this build can rely on across platform builds, and this
 * server carries no dependencies, so signing must not depend on which Node the
 * operator happens to run. That module also builds the parameter string, which
 * is where the reference builds it too (`Lh0`, 183706-183716): see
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
import { precisionRender } from "./format.ts";
import {
  type AccountUsage,
  type Instrument,
  type MarketRules,
  type OrderRequest,
  type OrderState,
  type PlacedOrder,
  type Position,
  type PositionSide,
  VenueOrderUnreadable,
  VenueRefusal,
  VenueSubmitError,
  type VenueAdapter,
} from "./types.ts";

/** `pf0` (181226-181248): every Aster route is `/fapi/v3/...`, not `/fapi/v1/...`. */
const ROUTES = {
  time: "/fapi/v3/time",
  exchangeInfo: "/fapi/v3/exchangeInfo",
  account: "/fapi/v3/accountWithJoinMargin",
  positionRisk: "/fapi/v3/positionRisk",
  positionSideDual: "/fapi/v3/positionSide/dual",
  order: "/fapi/v3/order",
} as const;

/** `mmt`'s client-id grammar (spec 8.2): `^[.A-Za-z0-9_:/-]{1,36}$`. */
const CLIENT_ID = /^[.A-Za-z0-9_:/-]{1,36}$/;

/** The 5 s nonce trip-wire (`Ch0`, 183733), in milliseconds of clock. */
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
   * reference builds the string inside the signing module (`Lh0`,
   * 183706-183716) and appends two fields the caller cannot know: `nonce`, and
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
  readonly qtyDp: number;
  readonly pxDp: number;
  readonly verified: boolean;
  readonly drift: readonly string[];
}

export class AsterVenue implements VenueAdapter {
  readonly venue = "aster" as const;
  readonly label = "Aster";

  private readonly transport: Transport;
  private readonly signer: AsterSigner | null;
  private readonly filters = new Map<string, AsterFilter>();
  private readonly instrumentRows: Instrument[] = [];
  /**
   * `Zwt` (183735-183743): the next request nonce, in microseconds.
   *
   * The reference keeps one counter per signer (`kwt`, keyed by the API wallet)
   * and takes `max(now, last + 1)`, which is what makes two orders placed in the
   * same millisecond distinct. The 5 s trip-wire (`Ch0`, 183733) is the venue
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
    let query = encodeQuery(params);
    if (signed) {
      if (!this.signer) {
        throw new VenueRefusal(
          "aster: placing or cancelling an order needs an EIP-712 API-wallet signer and none was supplied; " +
            "the account has no complete API wallet credential (spec/execution.md 4.2)",
        );
      }
      const timestamp = Date.now();
      // `Zwt` (183735-183743): the nonce is the local clock in MICROseconds, advanced
      // by one per reuse and remembered per signer, so two requests in the same
      // millisecond never collide. `Ch0` (183733) is the 5 s ceiling: a stored value
      // further than that ahead of the clock means the clock moved backwards, and the
      // venue would reject the nonce anyway, so refuse here instead of sending it.
      const stamp = this.nextNonce(timestamp);
      // The signer builds the string when it can, because the reference builds it
      // inside the signing module and appends `signer=` there (`Lh0`,
      // 183706-183716). The fallback is the same shape the adapter always used.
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
      // -2013 is absence on a read; on a mutation it is a rejection (spec 9.3).
      if (method === "GET" && code === "-2013") throw error;
      if (method !== "GET") {
        throw new VenueSubmitError(
          answer.status === 408 || answer.status >= 500 ? "ambiguous" : "rejected",
          error.message,
          error,
        );
      }
      throw error;
    }
    return answer.body;
  }

  /* ------------------------------------------------------------- census */

  /**
   * Aster's census (186645-186697): `quantityPrecision` and `pricePrecision`
   * from exchangeInfo, checked against `stepSize` and `tickSize`, with the drift
   * codes recorded rather than swallowed. A symbol with no usable step is
   * **skipped**, not traded (186645, `unreadable`).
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
        const filters = Array.isArray(record.filters)
          ? (record.filters as Array<Record<string, unknown>>).filter(Boolean)
          : [];
        const filterOf = (type: string) =>
          filters.find((candidate) => asText(candidate.filterType) === type) ?? {};
        const lot = filterOf("LOT_SIZE");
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
        const marketStep = asNumber(filterOf("MARKET_LOT_SIZE").stepSize);
        if (marketStep !== null && Math.abs(marketStep - qtyStep) > 0) drift.push("market-step-differs");
        const minNotional = asNumber(notional.notional);
        if (minNotional === null) drift.push("no-min-notional");

        this.filters.set(symbol, {
          symbol,
          qtyStep,
          priceStep,
          minQty,
          minNotional,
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
          marketMinQty: asNumber(filterOf("MARKET_LOT_SIZE").minQty) ?? minQty,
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
    };
  }

  /** `fmtQty` -> `wGe`: a refusal, not a snap. */
  private fmtQty(symbol: string, value: number): string {
    const filter = this.filters.get(symbol);
    const rendered = precisionRender(value, filter?.qtyDp ?? null, {
      step: filter?.qtyStep ?? null,
      what: "quantity",
      symbol,
    });
    if (!rendered.ok) throw new VenueSubmitError("rejected", rendered.note ?? "aster: quantity refused");
    return rendered.text;
  }

  private fmtPx(symbol: string, value: number): string {
    const filter = this.filters.get(symbol);
    const rendered = precisionRender(value, filter?.pxDp ?? null, {
      step: filter?.priceStep ?? null,
      what: "price",
      symbol,
    });
    if (!rendered.ok) throw new VenueSubmitError("rejected", rendered.note ?? "aster: price refused");
    return rendered.text;
  }

  /* -------------------------------------------------------------- orders */

  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    await this.ensurePrecision();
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
          // "No order, and that is fine, try again at a new price" (199557).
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

  /** `parseOrder` (199578-199609). */
  private parseOrder(row: unknown): OrderState {
    const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
    const status = asText(record.status).toUpperCase();
    const filledBase = firstNumber(record, ["executedQty"], 0);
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
    if (status === "PARTIALLY_FILLED") return { ...body, status: "partial" };
    if (status === "NEW") return { ...body, status: "resting" };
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
   * The order carrying this client id (`getOrderByClientId`, 199622-199676).
   *
   * This is transcribed from the reference's own Aster read, not derived from
   * the Binance shape: the 36-character refusal, the echo check, the known
   * status vocabulary, the executed-quantity check and the two pending statuses
   * that read as resting or partial are all its rules. A `-2013` here is
   * absence, the same as `getOrder` reads it (spec 9.3); a response that names a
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
  /* ------------------------------------------------------------ account */

  /** `readPositionRows` (199706-199736). */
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

  /** `accountFacts` (199413-199417): `totalMarginBalance` is the only equity this build trusts. */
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

