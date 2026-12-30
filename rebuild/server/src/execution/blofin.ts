/**
 * BloFin USDT-M futures (and coin-M for reads).
 *
 * BloFin is the venue that converts base quantity to contracts, and the only
 * one whose sizing policy rounds silently:
 *
 *   `size = plainDecimal(toContracts(sym, contracts ?? qty))`
 *
 * `toContracts` is `NEAREST_LOT`: `Math.round` (half **up**),
 * `Math.max(lot, ...)` so dust becomes a whole contract, `a + 2` decimals, and
 * `contractValue` defaulting to `1` when a linear instrument omits `ctVal`. All
 * four are reproduced; none is tidied.
 *
 * Two other details are load-bearing:
 *  - the client id is **not** the ledger id: the wire id strips
 *    hyphens from a canonical id, so a direct comparison never reconciles;
 *  - a place-order answer is an *event* array whose `code` must be `"0"`; a
 *    duplicate-id message is `ambiguous`, not `rejected`.
 *
 * `live: false` in the registry does not make the adapter a stub — the adapter is
 * real and the offerability is not. Nothing here gates on it.
 */

import {
  asNumber,
  asText,
  blofinSignature,
  encodeQuery,
  firstNumber,
  firstOf,
  isSuccessStatus,
  type FetchLike,
  Transport,
  VenueHttpError,
} from "./wire.ts";
import { classifySubmit, looksAmbiguous, looksDuplicate } from "./classify.ts";
import { withBlofinBroker } from "../exchange-brokers.ts";
import { gridAssert, nearestLot, plainDecimal } from "./format.ts";
import {
  type AccountUsage,
  type ClientIdLookup,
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
import { newestSince, num } from "./closed-history.ts";

export interface BlofinOptions {
  baseUrl?: string;
  demo?: boolean;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

export interface BlofinManualPosition {
  symbol: string;
  id: string;
  side: PositionSide;
  size: number;
  avgPrice: number;
  markPrice: number;
  liqPrice: number | null;
  pnl: number | null;
  marginMode: MarginMode;
  openedAt: number;
}

/** The most rows one list request answers (it answers 20 unless asked for more). */
const PAGE = 100;
/** The most orders one batch cancel takes. */
const BATCH = 20;

export class BlofinVenue implements VenueAdapter {
  readonly venue = "blofin" as const;
  readonly label = "BloFin";
  readonly protectionStyle = "order" as const;
  readonly stepStops: StepStops = {
    place: (request) => this.placeStepStop(request),
    read: (symbol, clientId, sentAfter) => this.readStepStop(symbol, clientId, sentAfter),
    cancel: async (symbol, tpslId) => {
      let refusal: unknown = null;
      try {
        const row = BlofinVenue.first(await this.call("POST", "/api/v1/trade/cancel-tpsl", {}, [{ instId: BlofinVenue.toInst(symbol), tpslId }]));
        if (row.code === undefined || String(row.code) === "0") return;
        refusal = asText(row.msg) || `code ${asText(row.code)}`;
      } catch (error) {
        refusal = (error as Error).message;
      }
      // Refused: fine when the stop has already triggered or been cancelled, so look at the waiting list.
      if ((await this.pendingStops(symbol)).some((row) => asText(row.tpslId) === tpslId)) {
        throw new Error(`blofin: stop ${tpslId} was not cancelled: ${refusal}`);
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
  private readonly demo: boolean;
  private hedgeConfirmed = false;
  /** BloFin's margin mode is one setting for the whole account. */
  private accountMarginMode: "cross" | "isolated" | null = null;

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly transport: Transport;

  private readonly marketOfSymbol = new Map<string, "futures" | "usdc" | "inverse">();
  private readonly contractValueOf = new Map<string, number>();
  private readonly lotSizeOf = new Map<string, number>();
  private instrumentRows: Instrument[] = [];
  /** Pairs the exchange listed after the last full load, asked about once each. */
  private readonly askedAgain = new Set<string>();
  private loading: Promise<void> | null = null;

  constructor(apiKey: string, apiSecret: string, passphrase: string, options: BlofinOptions = {}) {
    if (!apiKey || !apiSecret) throw new VenueRefusal("blofin: apiKey and apiSecret are required");
    if (!passphrase) throw new VenueRefusal("blofin: an API passphrase is required");
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.passphrase = passphrase;
    this.demo = options.demo === true;
    this.transport = new Transport({
      venue: "blofin",
      baseUrl:
        options.baseUrl ??
        (options.demo ? "https://demo-trading-openapi.blofin.com" : "https://openapi.blofin.com"),
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }

  /* ---------------------------------------------------------------- wire */

  /**
   * `call`: `pathWithQuery + METHOD + timestamp + nonce + body`,
   * HMAC-SHA256 to hex, then base64 **of that hex text**.
   */
  private async call(
    method: string,
    path: string,
    query: Record<string, unknown> = {},
    body?: unknown,
    beforeSend?: OrderRequest["beforeSend"],
  ): Promise<unknown> {
    const queryString = encodeQuery(query);
    const pathWithQuery = queryString ? `${path}?${queryString}` : path;
    const bodyString = body === undefined ? "" : JSON.stringify(body);
    const timestamp = String(Date.now());
    const stamp = randomNonce();
    const signature = blofinSignature({
      secret: this.apiSecret,
      timestamp,
      nonce: stamp,
      method,
      pathWithQuery,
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
        "ACCESS-NONCE": stamp,
        "ACCESS-PASSPHRASE": this.passphrase,
        "Content-Type": "application/json",
      },
    });

    const envelope =
      answer.body && typeof answer.body === "object" ? (answer.body as Record<string, unknown>) : {};
    const code = String(envelope.code ?? "");
    if (!isSuccessStatus(answer.status) || code !== "0") {
      // A refused order can answer with a general code outside ("All operations
      // failed") and the real reason on its row, so the row's words are used.
      const rows = (Array.isArray(envelope.data) ? envelope.data : [envelope.data]) as Array<Record<string, unknown> | null | undefined>;
      const failed = rows.find((row) => row && typeof row === "object" && asText(row.code) && asText(row.code) !== "0" && asText(row.msg));
      const shown = failed ? asText(failed.code) : code;
      throw new VenueHttpError(
        `blofin ${path}: ${(failed ? asText(failed.msg) : asText(envelope.msg)) || answer.text || `HTTP ${answer.status}`} (${shown || answer.status})`,
        {
          status: answer.status,
          code: shown || undefined,
          // A success status with no result code says nothing about what happened.
          ...(isSuccessStatus(answer.status) && !code ? { ambiguous: true } : {}),
          bodyUnreadable: answer.bodyUnreadable === true,
        },
      );
    }
    return envelope.data;
  }

  /**
   * A list read page by page, newest first; `after` is the last id seen.
   * It stops early once `until` says so. `complete` is false when the page
   * limit was reached first, so a missing row is not proof of absence.
   */
  private async pages(
    path: string, query: Record<string, unknown>, idKey: string, most: number,
    until?: (page: Array<Record<string, unknown>>) => boolean,
  ): Promise<{ rows: Array<Record<string, unknown>>; complete: boolean }> {
    const rows: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    let after = "";
    for (let count = 0; count < most; count += 1) {
      const data = await this.call("GET", path, { ...query, limit: String(PAGE), ...(after ? { after } : {}) });
      if (data != null && !Array.isArray(data)) throw new Error(`blofin: the list from ${path} is unreadable`);
      const page = (data ?? []) as Array<Record<string, unknown>>;
      const fresh = page.filter((row) => !seen.has(asText(row[idKey])));
      for (const row of fresh) seen.add(asText(row[idKey]));
      rows.push(...fresh);
      if (page.length < PAGE || until?.(fresh)) return { rows, complete: true };
      after = asText(page.at(-1)?.[idKey]);
      if (!after || !fresh.length) break;
    }
    return { rows, complete: false };
  }

  /** Every row of a list of waiting orders; a list that cannot be read to its end is refused. */
  private async waiting(path: string, query: Record<string, unknown>, idKey: string): Promise<Array<Record<string, unknown>>> {
    const { rows, complete } = await this.pages(path, query, idKey, 20);
    if (!complete) throw new Error(`blofin: the list from ${path} could not be read to its end`);
    return rows;
  }

  /** One row of a history list, back to just before `sentAfter` when that is known. */
  private async findInHistory(
    path: string, symbol: string, idKey: string, wanted: (row: Record<string, unknown>) => boolean, sentAfter?: number,
  ): Promise<{ rows: Array<Record<string, unknown>>; complete: boolean }> {
    const from = sentAfter && sentAfter > 0 ? sentAfter - 60_000 : 0;
    const read = await this.pages(path, { instId: BlofinVenue.toInst(symbol) }, idKey, 10, (page) =>
      page.some(wanted) || (from > 0 && page.some((row) => num(row.createTime) > 0 && num(row.createTime) < from)));
    return { rows: read.rows.filter(wanted), complete: read.complete };
  }

  /* ------------------------------------------------------- symbol & census */

  /** `toInst`: `BTCUSDT` -> `BTC-USDT`. */
  static toInst(symbol: string): string {
    if (symbol.endsWith("USDT")) return `${symbol.slice(0, -4)}-USDT`;
    if (symbol.endsWith("USDC")) return `${symbol.slice(0, -4)}-USDC`;
    if (symbol.endsWith("USD")) return `${symbol.slice(0, -3)}-USD`;
    return symbol;
  }

  /** `fromInst`: `BTC-USDT-SWAP` -> `BTCUSDT`. */
  static fromInst(instId: string): string {
    return instId.replace(/-(USDT|USDC|USD)(-SWAP)?$/, "$1").replace(/-/g, "");
  }

  /** `marketOfInst`. */
  static marketOfInst(instId: string): "futures" | "usdc" | "inverse" | null {
    if (/-USDT(-SWAP)?$/.test(instId)) return "futures";
    if (/-USDC(-SWAP)?$/.test(instId)) return "usdc";
    if (/-USD(-SWAP)?$/.test(instId)) return "inverse";
    return null;
  }

  /** `instruments`. */
  private async ensureInstruments(again = false): Promise<void> {
    if (this.instrumentRows.length && !again) return;
    if (this.loading) return this.loading;
    const load = (async () => {
      const data = await this.call("GET", "/api/v1/market/instruments", { instType: "SWAP" });
      const rows = Array.isArray(data) ? data : [];
      const live: Instrument[] = [];
      for (const row of rows) {
        const record = (row ?? {}) as Record<string, unknown>;
        const instId = firstOf(record, ["instId"]);
        const market = BlofinVenue.marketOfInst(instId);
        if (!market) continue;
        const symbol = BlofinVenue.fromInst(instId);
        this.marketOfSymbol.set(symbol, market);
        const contractValue = firstNumber(
          record,
          ["contractValue", "ctVal"],
          market === "inverse" ? Number.NaN : 1,
        );
        if (market === "inverse" && !(Number.isFinite(contractValue) && contractValue > 0)) {
          throw new Error(`blofin ${symbol}: inverse instrument omitted a positive contractValue`);
        }
        this.contractValueOf.set(symbol, contractValue);
        const lotSize = firstNumber(record, ["lotSize", "lotSz"], 1);
        this.lotSizeOf.set(symbol, lotSize > 0 ? lotSize : 1);
        const minSize = firstNumber(record, ["minSize", "minSz"], lotSize);
        // A paused pair is not offered, but a position already held on it still
        // needs its contract size above, or it would read many times too large.
        const state = firstOf(record, ["state", "status"]).toLowerCase();
        if (state && state !== "live" && state !== "normal") continue;
        live.push({
          symbol,
          base: firstOf(record, ["baseCurrency", "baseCoin", "base"]) || undefined,
          qtyStep: undust(lotSize * contractValue),
          priceStep: firstNumber(record, ["tickSize", "tickSz"], 1e-4),
          minQty: undust(minSize * contractValue),
          minNotional: firstNumber(record, ["minNotional", "minTradeUSDT"], 0) || 0,
          maxQty: undust((firstNumber(record, ["maxLimitSize"], 0) || 0) * contractValue) || null,
          market,
        });
      }
      if (!live.length) throw new Error("blofin: instruments returned no SWAP rows");
      this.instrumentRows = live;
    })();
    this.loading = load;
    try {
      await load;
    } finally {
      if (this.loading === load) this.loading = null;
    }
  }

  async instruments(): Promise<Instrument[]> {
    await this.ensureInstruments();
    return this.instrumentRows.map((row) => ({ ...row }));
  }

  async marketRules(symbol: string): Promise<MarketRules | null> {
    await this.ensureInstruments();
    const row = this.instrumentRows.find((candidate) => candidate.symbol === symbol);
    return row ? { ...row } : null;
  }

  /** `contractValue`: `x || 1`, so a missing `ctVal` is silently one unit. */
  private contractValue(symbol: string): number {
    const value = this.contractValueOf.get(symbol);
    const market = this.marketOfSymbol.get(symbol);
    if (market === "inverse" && !(Number.isFinite(value) && (value as number) > 0)) {
      throw new Error(`blofin ${symbol}: inverse contractValue is missing or invalid`);
    }
    return value || 1;
  }

  /** The NEAREST_LOT policy, formatted as a plain decimal by the caller. */
  toContracts(symbol: string, baseQty: number): number {
    const lot = this.lotSizeOf.get(symbol) || 1;
    return nearestLot(baseQty, this.contractValue(symbol), lot);
  }

  /** `baseOf`: contracts back to base quantity. */
  private baseOf(symbol: string, contracts: number): number {
    return undust(contracts * this.contractValue(symbol));
  }

  /* -------------------------------------------------------------- orders */

  /**
   * The wire id: a canonical id loses its hyphens, and an id that
   * cannot be represented uniquely in 32 alphanumeric characters is `rejected`
   * before submit.
   */
  private clientIdOf(clientId: string): string {
    const canonical = /^TR\d+-(?:en|dca|cl|tp|mo|grid|hg|hgcl|sl|hgsl)-[0-9a-z]{8}-[0-9a-z]{10}$/.test(clientId);
    const legacy = /^TR\d+-(?:en|dca|hf|ep)-[0-9a-z]{19}$/.test(clientId);
    const plain = /^[A-Za-z0-9]+$/.test(clientId) && !/^TR\d/i.test(clientId);
    const wire = canonical || legacy ? clientId.replace(/-/g, "") : clientId;
    if ((!canonical && !legacy && !plain) || wire.length > 32) {
      throw new VenueSubmitError(
        "rejected",
        "blofin: client order ID cannot be represented uniquely in 32 alphanumeric wire characters; no order was submitted",
      );
    }
    return wire;
  }

  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    await this.ensureInstruments();
    const market = this.marketOfSymbol.get(request.symbol);
    if (market === "inverse" && request.contracts === undefined) {
      throw new VenueRefusal(`blofin ${request.symbol}: coin-M orders must be contract-sized`);
    }
    const size = this.toContracts(request.symbol, request.contracts ?? request.qty);
    let marginMode: "cross" | "isolated";
    try {
      // The order ticket rounds to whole lots and shows it; a size that still
      // is not whole lots here is refused rather than silently changed.
      if (request.contracts === undefined && market !== "inverse") {
        const exact = request.qty / this.contractValue(request.symbol);
        if (Math.abs(exact - size) > Math.max(1e-9, size * 1e-9)) {
          throw new VenueRefusal(`quantity ${request.qty} is not a whole number of ${request.symbol} lots; the nearest is ${plainDecimal(this.baseOf(request.symbol, size))}`);
        }
      }
      await this.ensureHedgeMode();
      marginMode = await this.marginMode();
    } catch (error) {
      if (error instanceof VenueSubmitError) throw error;
      throw VenueSubmitError.beforeOrderDispatch(`blofin: pre-submit refused — ${(error as Error).message}`, error);
    }
    const body: Record<string, unknown> = {
      instId: BlofinVenue.toInst(request.symbol),
      marginMode,
      side: request.side,
      positionSide: request.positionSide,
      orderType: request.postOnly ? "post_only" : request.type,
      size: plainDecimal(size),
    };
    if (request.price !== undefined) body.price = plainDecimal(request.price);
    if (request.closing === true || request.reduceOnly === true) body.reduceOnly = "true";
    if (request.clientId) body.clientOrderId = this.clientIdOf(request.clientId);

    try {
      const data = await this.call("POST", "/api/v1/trade/order", {}, withBlofinBroker(body), request.beforeSend);
      const event = Array.isArray(data) ? data[0] : data;
      const record = (event && typeof event === "object" ? event : {}) as Record<string, unknown>;
      const code = record.code === undefined || record.code === null ? "" : String(record.code);
      if (!code) {
        throw new VenueSubmitError("ambiguous", "blofin: place-order event omitted its result code");
      }
      if (code !== "0") {
        const message = firstOf(record, ["msg", "message"]) || `event code ${code}`;
        throw refusedRow(`blofin: place-order event rejected: ${message} (${code})`);
      }
      const orderId = firstOf(record, ["orderId", "ordId"]);
      if (!orderId) {
        throw new VenueSubmitError("ambiguous", "blofin: successful order response omitted orderId");
      }
      return { orderId };
    } catch (error) {
      throw this.submitFailure(error);
    }
  }

  /**
   * A refused order may mean the account's modes were changed on BloFin itself,
   * so the remembered ones are dropped and the next order reads them again.
   */
  private submitFailure(error: unknown): VenueSubmitError {
    this.hedgeConfirmed = false;
    this.accountMarginMode = null;
    const failure = classifySubmit("blofin", error);
    return failure.notAttempted || error instanceof VenueSubmitError || !ID_USED.test(failure.message)
      ? failure : new VenueSubmitError("ambiguous", failure.message, error);
  }

  /** `cancelOrder`: the echo must match and `code` must be `"0"`. */
  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    const data = await this.call("POST", "/api/v1/trade/cancel-order", {}, {
      instId: BlofinVenue.toInst(symbol),
      orderId,
    });
    const rows = Array.isArray(data) ? data : [data];
    const match = rows.find((row) => firstOf(row, ["orderId", "ordId"]) === orderId);
    const record = (match && typeof match === "object" ? match : null) as Record<string, unknown> | null;
    if (!match || !record || firstOf(record, ["orderId", "ordId"]) !== orderId || String(record.code) !== "0") {
      const message =
        (match ? firstOf(match, ["msg"]) : "") ||
        (record && record.code !== undefined ? `event code ${record.code}` : "the venue did not confirm the cancellation");
      throw new Error(`blofin: cancel ${orderId} failed: ${message}`);
    }
  }

  /** `parseOrder`. */
  private parseOrder(symbol: string, row: unknown): OrderState {
    const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
    const state = String(record.state ?? record.status ?? "").toLowerCase();
    const filledBase = this.baseOf(symbol, firstNumber(record, ["filledSize", "accFillSz", "fillSz"], 0));
    const avgPrice =
      firstNumber(record, ["averagePrice", "avgPx", "avgPrice"], 0) ||
      firstNumber(record, ["price", "px"], 0);
    const orderQtyContracts = firstNumber(record, ["size"]);
    const orderPrice = firstNumber(record, ["price", "px"]);
    const body: OrderState = {
      status: "gone",
      filledBase,
      filledQuote: filledBase * avgPrice,
      avgPrice,
      ...(Number.isFinite(orderQtyContracts) && orderQtyContracts > 0
        ? { orderQty: this.baseOf(symbol, orderQtyContracts) }
        : {}),
      ...(Number.isFinite(orderPrice) && orderPrice > 0 ? { orderPrice } : {}),
    };
    if (state === "filled") return { ...body, status: "filled" };
    if (state === "partially_filled") return { ...body, status: "partial" };
    if (state === "live" || state === "new") return { ...body, status: "resting" };
    if (!["canceled", "cancelled", "partially_canceled", "partially_cancelled", "failed", "order_failed", "rejected", "expired"].includes(state)) {
      throw new VenueOrderUnreadable(`blofin: order state ${state || "<empty>"} is unreadable`);
    }
    return body;
  }

  /** `getOrder`: detail, then pending, then history; absence needs all three. */
  async getOrder(symbol: string, orderId: string): Promise<OrderState | null> {
    await this.ensureInstruments();
    const instId = BlofinVenue.toInst(symbol);
    let lastError: unknown = null;
    let identityContradiction = false;
    try {
      const data = await this.call("GET", "/api/v1/trade/order-detail", { instId, orderId });
      const row = Array.isArray(data) ? data[0] : data;
      if (row) {
        const echoed = firstOf(row, ["orderId", "ordId"]);
        if (echoed !== orderId) {
          identityContradiction = true;
          throw new VenueOrderUnreadable(`order-detail returned ${echoed || "<missing>"} instead of ${orderId}`);
        }
        return this.parseOrder(symbol, row);
      }
    } catch (error) {
      if (error instanceof VenueOrderUnreadable) throw error;
      lastError = error;
    }

    let pendingProved = false;
    try {
      const rows = await this.waiting("/api/v1/trade/orders-pending", { instId }, "orderId");
      const match = rows.find((row) => firstOf(row, ["orderId", "ordId"]) === orderId);
      if (match) return this.parseOrder(symbol, match);
      pendingProved = true;
    } catch (error) {
      lastError = error;
    }

    let historyProved = false;
    try {
      const { rows, complete } = await this.findInHistory("/api/v1/trade/orders-history", symbol, "orderId", (row) => firstOf(row, ["orderId", "ordId"]) === orderId);
      if (rows[0]) return this.parseOrder(symbol, rows[0]);
      if (!complete) throw new Error("not in the last 1000 orders");
      historyProved = true;
    } catch (error) {
      lastError = error;
    }

    if (pendingProved && historyProved && !identityContradiction) return null;
    throw new Error(`blofin: order ${orderId} is unreadable (${(lastError as Error)?.message ?? "lookup failed"})`);
  }

  /**
   * The order carrying this client id.
   *
   * BloFin's wire id is the canonical id with every non-alphanumeric character
   * stripped, so the lookup is made with that mangled form and the echo
   * is compared to it, not to the caller's id. An id that mangles to more than
   * 32 characters cannot be looked up without truncation, so this refuses
   * rather than guess.
   */
  async getOrderByClientId(symbol: string, clientId: string, _position?: unknown, sentAfter?: number): Promise<ClientIdLookup | null> {
    await this.ensureInstruments();
    const lookupId = clientId.replace(/[^a-zA-Z0-9]/g, "");
    if (!lookupId || lookupId.length > 32) {
      throw new VenueOrderUnreadable(
        "blofin: legacy client order ID cannot be looked up without truncation; exact identity is unprovable",
      );
    }
    let row: unknown;
    try {
      const data = await this.call("GET", "/api/v1/trade/order-detail", {
        instId: BlofinVenue.toInst(symbol),
        clientOrderId: lookupId,
      });
      row = Array.isArray(data) ? data[0] : data;
    } catch (error) {
      // An answer with a refusal code can simply mean "no such order". The
      // order lists settle it; a read that got no answer settles nothing.
      if (!(error instanceof VenueHttpError) || !error.code || error.ambiguous) throw error;
      const wanted = (candidate: Record<string, unknown>) => firstOf(candidate, ["clientOrderId", "clOrdId"]) === lookupId;
      row = (await this.waiting("/api/v1/trade/orders-pending", { instId: BlofinVenue.toInst(symbol) }, "orderId")).find(wanted);
      if (!row) {
        const past = await this.findInHistory("/api/v1/trade/orders-history", symbol, "orderId", wanted, sentAfter);
        if (!past.rows.length && !past.complete) throw error;
        row = past.rows[0];
      }
    }
    if (!row) return null;
    const echoed = firstOf(row, ["clientOrderId", "clOrdId"]);
    if (echoed !== lookupId) {
      throw new VenueOrderUnreadable(
        `blofin: clientOrderId lookup returned ${echoed || "<missing>"} instead of ${lookupId}`,
      );
    }
    const orderId = firstOf(row, ["orderId", "ordId"]);
    if (!orderId) throw new VenueOrderUnreadable(`blofin: clientOrderId ${lookupId} lookup omitted orderId`);
    return { orderId, state: this.parseOrder(symbol, row) };
  }

  /* ------------------------------------------------------ account setup */

  private static first(data: unknown): Record<string, unknown> {
    const row = Array.isArray(data) ? data[0] : data;
    return (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
  }

  async accountPositionMode(): Promise<AccountPositionMode> {
    const mode = asText(BlofinVenue.first(await this.call("GET", "/api/v1/account/position-mode")).positionMode);
    return mode === "long_short_mode" ? "hedge" : mode === "net_mode" ? "one-way" : "unknown";
  }

  private async ensureHedgeMode(): Promise<void> {
    if (this.hedgeConfirmed) return;
    const mode = await this.accountPositionMode();
    if (mode !== "hedge") {
      throw new VenueSubmitError("rejected", mode === "one-way"
        ? "blofin: account is in one-way mode; hedge mode is required before any order is sent. Nothing was submitted."
        : "blofin: account position mode is unreadable; nothing was submitted");
    }
    this.hedgeConfirmed = true;
  }

  private async setPositionMode(mode: "hedge" | "one-way"): Promise<void> {
    if ((await this.accountPositionMode()) !== mode) {
      await this.call("POST", "/api/v1/account/set-position-mode", {}, { positionMode: mode === "hedge" ? "long_short_mode" : "net_mode" });
    }
    this.hedgeConfirmed = false;
    const now = await this.accountPositionMode();
    if (now !== mode) throw new VenueOrderUnreadable(`blofin: position mode reads ${now} after asking for ${mode}`);
  }

  private async marginMode(): Promise<"cross" | "isolated"> {
    if (this.accountMarginMode) return this.accountMarginMode;
    const mode = asText(BlofinVenue.first(await this.call("GET", "/api/v1/account/margin-mode")).marginMode);
    if (mode !== "cross" && mode !== "isolated") throw new Error("blofin: account margin mode is unreadable");
    this.accountMarginMode = mode;
    return mode;
  }

  /** BloFin sets margin mode for the whole account, not per pair. */
  private async setMarginMode(_symbol: string, mode: MarginMode): Promise<void> {
    this.accountMarginMode = null;
    if ((await this.marginMode()) !== mode) {
      await this.call("POST", "/api/v1/account/set-margin-mode", {}, { marginMode: mode });
      this.accountMarginMode = null;
    }
    if ((await this.marginMode()) !== mode) throw new VenueOrderUnreadable(`blofin: margin mode did not change to ${mode}`);
  }

  /** Hedge-mode leverage is per leg, so both legs are set and read back. */
  private async setLeverage(symbol: string, leverage: number): Promise<void> {
    if (!Number.isInteger(leverage) || leverage < 1) throw new VenueRefusal(`blofin: leverage must be a whole number of 1 or more, not ${leverage}`);
    const instId = BlofinVenue.toInst(symbol);
    const marginMode = await this.marginMode();
    const legs = (await this.accountPositionMode()) === "hedge" ? ["long", "short"] : ["net"];
    for (const positionSide of legs) {
      await this.call("POST", "/api/v1/account/set-leverage", {}, { instId, leverage: String(leverage), marginMode, positionSide });
    }
    const rows = await this.call("GET", "/api/v1/account/batch-leverage-info", { instId, marginMode });
    const list = Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [];
    // A cross account can answer one row for the pair ("net", or no side) instead of one per leg.
    const shared = list.find((row) => ["", "net"].includes(asText(row.positionSide)));
    if (!legs.every((leg) => Number((list.find((row) => asText(row.positionSide) === leg) ?? shared)?.leverage) === leverage)) {
      throw new VenueOrderUnreadable(`blofin: leverage on ${symbol} did not change to ${leverage}x`);
    }
  }

  /**
   * `GET /api/v1/user/query-apikey` says whether the key is read-only. It does
   * not report a withdrawal permission, so that stays unknown (`null`).
   */
  private async verifyCredentials(): Promise<CredentialCheck> {
    await this.balances();
    const row = BlofinVenue.first(await this.call("GET", "/api/v1/user/query-apikey"));
    const readOnly = row.readOnly === undefined ? null : Number(row.readOnly) === 1;
    const notes: string[] = [];
    if (this.demo) notes.push("Practice key: it cannot move real money");
    if (Array.isArray(row.ips) && row.ips.length) notes.push("Limited to listed IP addresses");
    return { canRead: true, canTrade: readOnly === null ? null : !readOnly, canWithdraw: this.demo ? false : null, notes };
  }

  private static leg(value: unknown): PositionSide | null {
    const text = asText(value).toLowerCase();
    return text === "long" ? "long" : text === "short" ? "short" : null;
  }

  private async pendingStops(symbol?: string): Promise<Array<Record<string, unknown>>> {
    return this.waiting("/api/v1/trade/orders-tpsl-pending", symbol ? { instId: BlofinVenue.toInst(symbol) } : {}, "tpslId");
  }

  private async openOrders(symbol?: string): Promise<OpenOrder[]> {
    await this.ensureInstruments();
    const data = await this.waiting("/api/v1/trade/orders-pending", symbol ? { instId: BlofinVenue.toInst(symbol) } : {}, "orderId");
    const out: OpenOrder[] = data.map((row) => {
      const sym = BlofinVenue.fromInst(asText(row.instId));
      return {
        symbol: sym, orderId: asText(row.orderId), clientId: asText(row.clientOrderId),
        side: asText(row.side) === "sell" ? "sell" as const : "buy" as const, positionSide: BlofinVenue.leg(row.positionSide),
        type: asText(row.orderType), qty: this.baseOf(sym, firstNumber(row, ["size"], 0)), price: asNumber(row.price) || null,
        triggerPrice: null, reduceOnly: asText(row.reduceOnly) === "true", conditional: false,
      };
    });
    for (const row of await this.pendingStops(symbol)) {
      out.push({
        symbol: BlofinVenue.fromInst(asText(row.instId)), orderId: asText(row.tpslId), clientId: asText(row.clientOrderId),
        side: asText(row.side) === "sell" ? "sell" : "buy", positionSide: BlofinVenue.leg(row.positionSide), type: "tpsl",
        // `-1` is a whole-leg stop; a positive size is a stop for part of the leg.
        qty: firstNumber(row, ["size"], 0) > 0 ? this.baseOf(BlofinVenue.fromInst(asText(row.instId)), firstNumber(row, ["size"], 0)) : 0,
        price: null, triggerPrice: asNumber(row.slTriggerPrice) || asNumber(row.tpTriggerPrice), reduceOnly: true, conditional: true,
      });
    }
    return out;
  }

  private async cancelAll(symbol: string): Promise<void> {
    const instId = BlofinVenue.toInst(symbol);
    const open = await this.openOrders(symbol);
    const plain = open.filter((row) => !row.conditional);
    const stops = open.filter((row) => row.conditional);
    // One order that filled meanwhile must not stop the rest from being cancelled;
    // what is still open afterwards decides whether this worked.
    let refusal = "";
    const send = async (path: string, rows: Array<Record<string, string>>) => {
      for (let at = 0; at < rows.length; at += BATCH) {
        try {
          await this.call("POST", path, {}, rows.slice(at, at + BATCH));
        } catch (error) {
          refusal ||= ` (${(error as Error).message})`;
        }
      }
    };
    await send("/api/v1/trade/cancel-batch-orders", plain.map((row) => ({ instId, orderId: row.orderId })));
    await send("/api/v1/trade/cancel-tpsl", stops.map((row) => ({ instId, tpslId: row.orderId })));
    const left = await this.openOrders(symbol);
    if (left.length) throw new Error(`blofin: ${left.length} order(s) on ${symbol} are still open after cancel-all${refusal}`);
  }

  /* -------------------------------------------------------------- stops */

  async requireManualMode(): Promise<void> {
    if (!this.demo) throw new Error("The Manual bot is available on BloFin Demo only.");
    const data = BlofinVenue.first(await this.call("GET", "/api/v1/account/position-mode"));
    if (data.positionMode !== "long_short_mode" || data.multiPosition !== false) {
      throw new Error("Choose standard hedge mode on BloFin Demo and switch off Multi-Position before starting the Manual bot.");
    }
  }

  async manualPositions(symbol?: string): Promise<BlofinManualPosition[]> {
    await this.requireManualMode();
    await this.ensureInstruments();
    const data = await this.call("GET", "/api/v1/account/positions", symbol ? { instId: BlofinVenue.toInst(symbol) } : {});
    if (!Array.isArray(data)) throw new VenueOrderUnreadable("BloFin position list is unreadable.");
    const positions: BlofinManualPosition[] = [];
    for (const row of data) {
      if (!row || typeof row !== "object" || typeof row.instId !== "string") throw new VenueOrderUnreadable("BloFin position identity is missing.");
      if (!/^[A-Z0-9]+-USDT$/.test(row.instId)) continue;
      const pair = BlofinVenue.fromInst(row.instId);
      const side = BlofinVenue.leg(row.positionSide);
      const id = typeof row.positionId === "string" ? row.positionId.trim() : "";
      const contracts = firstNumber(row, ["positions"]);
      const avgPrice = firstNumber(row, ["averagePrice"]);
      const markPrice = firstNumber(row, ["markPrice"]);
      const openedAt = firstNumber(row, ["createTime"]);
      const marginMode = row.marginMode;
      if (contracts === 0) continue;
      if (!id || !side || (symbol && pair !== symbol) || !(contracts > 0) || !(avgPrice > 0) || !(markPrice > 0) ||
        !Number.isSafeInteger(openedAt) || !(openedAt > 0) || (marginMode !== "cross" && marginMode !== "isolated") ||
        !this.contractValueOf.has(pair) || positions.some((pos) => pos.symbol === pair && pos.side === side)) {
        throw new VenueOrderUnreadable(`BloFin position ${pair} has unreadable or conflicting identity, size or price.`);
      }
      positions.push({
        symbol: pair, id, side, size: this.baseOf(pair, contracts), avgPrice, markPrice, marginMode, openedAt,
        liqPrice: firstNumber(row, ["liquidationPrice"], 0) || null,
        pnl: firstNumber(row, ["unrealizedPnl"], NaN),
      });
    }
    return positions.map((position) => ({ ...position, pnl: Number.isFinite(position.pnl) ? position.pnl : null }));
  }

  manualTpsl(symbol?: string): Promise<Array<Record<string, unknown>>> {
    return this.pendingStops(symbol);
  }

  async manualClosedResult(symbol: string, side: PositionSide, positionId: string): Promise<{ pnl: number; closedAt: number }[]> {
    await this.requireManualMode();
    const instId = BlofinVenue.toInst(symbol);
    // Ask for the full close only: the public API does not establish how
    // partial rows and the final position result overlap.
    const data = await this.call("GET", "/api/v1/account/positions-history", { positionId, instId, state: "closed", limit: 2 });
    if (!Array.isArray(data) || data.length > 1) throw new VenueOrderUnreadable("BloFin did not return one confirmed final position result.");
    const [row] = data;
    if (!row) return [];
    const pnl = firstNumber(row, ["realizedPnl"]);
    const closedAt = firstNumber(row, ["updateTime"]);
    if (row.positionId !== positionId || row.instId !== instId || row.positionSide !== side || !Number.isFinite(pnl) || !Number.isSafeInteger(closedAt) || closedAt <= 0) {
      throw new VenueOrderUnreadable("BloFin returned an unverified final position result.");
    }
    return [{ pnl, closedAt }];
  }

  async manualLimitExit(position: BlofinManualPosition): Promise<boolean> {
    const instId = BlofinVenue.toInst(position.symbol);
    const orders = await this.waiting("/api/v1/trade/orders-pending", { instId }, "orderId");
    const exitSide = position.side === "long" ? "sell" : "buy";
    return orders.some((row) => {
      if (row.instId !== instId || !BlofinVenue.leg(row.positionSide) || (row.side !== "buy" && row.side !== "sell")) {
        throw new VenueOrderUnreadable("BloFin returned a pending order whose instrument or leg could not be verified.");
      }
      return row.positionSide === position.side && row.side === exitSide;
    });
  }

  async manualTpslHistory(position: BlofinManualPosition, clientId: string): Promise<Record<string, unknown> | null> {
    const match = (row: Record<string, unknown>) => row.clientOrderId === clientId;
    const { rows, complete } = await this.findInHistory("/api/v1/trade/orders-tpsl-history", position.symbol, "tpslId", match, position.openedAt);
    if (rows.length > 1 || (!rows.length && !complete)) throw new VenueOrderUnreadable("BloFin could not verify the Manual bot's earlier order.");
    return rows[0] ?? null;
  }

  async placeManualProtection(position: BlofinManualPosition, kind: "stop" | "target", price: number, clientId: string): Promise<string> {
    const current = (await this.manualPositions(position.symbol)).find((row) => row.side === position.side);
    if (!current || current.id !== position.id || current.openedAt !== position.openedAt || current.size !== position.size || current.avgPrice !== position.avgPrice) {
      throw new VenueRefusal("BloFin position changed while its exits were being checked.");
    }
    const rising = (kind === "target") === (current.side === "long");
    if (rising ? price <= current.markPrice : price >= current.markPrice) throw new VenueRefusal("The mark has already passed this exit level.");
    const rules = this.instrumentRows.find((row) => row.symbol === position.symbol)!;
    const trigger = gridAssert(price, plainDecimal(rules.priceStep), "price", position.symbol);
    const body = {
      instId: BlofinVenue.toInst(position.symbol), marginMode: current.marginMode, positionSide: position.side,
      side: position.side === "long" ? "sell" : "buy", size: "-1", reduceOnly: "true", clientOrderId: clientId,
      ...(kind === "stop"
        ? { slTriggerPrice: trigger, slOrderPrice: "-1", slTriggerPriceType: "mark" }
        : { tpTriggerPrice: trigger, tpOrderPrice: "-1", tpTriggerPriceType: "mark" }),
    };
    try {
      const row = BlofinVenue.first(await this.call("POST", "/api/v1/trade/order-tpsl", {}, withBlofinBroker(body)));
      if (String(row.code) !== "0") throw refusedRow(`blofin: exit refused: ${asText(row.msg)} (${asText(row.code)})`);
      const orderId = asText(row.tpslId);
      if (!orderId || asText(row.clientOrderId) !== clientId) throw new VenueSubmitError("ambiguous", "BloFin did not confirm the exit order identity.");
      return orderId;
    } catch (error) {
      throw this.submitFailure(error);
    }
  }

  private async placeProtection(intent: ProtectionIntent, beforeSend?: () => void): Promise<string> {
    let trigger: string;
    let marginMode: string;
    const clientOrderId = intent.clientId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
    try {
      await this.ensureInstruments();
      await this.ensureHedgeMode();
      marginMode = await this.marginMode();
      const rules = this.instrumentRows.find((row) => row.symbol === intent.symbol);
      if (!rules) throw new VenueRefusal(`no trading rules for ${intent.symbol}`);
      trigger = gridAssert(intent.triggerPrice, plainDecimal(rules.priceStep), "price", intent.symbol);
      const live = (await this.positions()).find((p) => p.symbol === intent.symbol && p.side === intent.positionSide);
      if (!live) throw new VenueRefusal(`no open ${intent.positionSide} position on ${intent.symbol}`);
      if (Math.abs(live.size - intent.qty) > live.size * 1e-9) {
        throw new VenueRefusal(`confirmed quantity ${intent.qty} differs from the current leg size ${live.size}`);
      }
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`blofin: protection pre-submit refused — ${(error as Error).message}`, error);
    }
    const body: Record<string, unknown> = {
      instId: BlofinVenue.toInst(intent.symbol), marginMode, positionSide: intent.positionSide,
      side: intent.positionSide === "long" ? "sell" : "buy", size: "-1", reduceOnly: "true", clientOrderId,
      ...(intent.kind === "stop-loss" ? { slTriggerPrice: trigger, slOrderPrice: "-1" } : { tpTriggerPrice: trigger, tpOrderPrice: "-1" }),
    };
    try {
      const row = BlofinVenue.first(await this.call("POST", "/api/v1/trade/order-tpsl", {}, withBlofinBroker(body), beforeSend));
      if (row.code !== undefined && String(row.code) !== "0") {
        throw refusedRow(`blofin: stop refused: ${asText(row.msg)} (${asText(row.code)})`);
      }
      const id = asText(row.tpslId);
      if (!id) throw new VenueSubmitError("ambiguous", "blofin: stop acknowledgment omitted tpslId");
      return id;
    } catch (error) {
      throw this.submitFailure(error);
    }
  }

  /*
   * Stops for part of a leg (the Hedge bot's steps): a stop with a size in
   * contracts instead of `-1`, closed at the market. The stop lists do not
   * carry the fill, so a triggered stop counts as its size filled at its trigger.
   */
  private async placeStepStop(request: StepStopRequest): Promise<string> {
    let body: Record<string, unknown>;
    try {
      await this.ensureInstruments();
      await this.ensureHedgeMode();
      const rules = this.instrumentRows.find((row) => row.symbol === request.symbol);
      if (!rules) throw new VenueRefusal(`no trading rules for ${request.symbol}`);
      if (!/^[a-zA-Z0-9]{1,32}$/.test(request.clientId)) throw new VenueRefusal("invalid stop client ID");
      const contracts = this.toContracts(request.symbol, request.qty);
      if (!(contracts > 0)) throw new VenueRefusal(`${request.qty} is less than one contract`);
      body = {
        instId: BlofinVenue.toInst(request.symbol), marginMode: await this.marginMode(), positionSide: request.positionSide,
        side: request.positionSide === "long" ? "sell" : "buy", size: plainDecimal(contracts), reduceOnly: "true",
        clientOrderId: request.clientId, slTriggerPrice: gridAssert(request.triggerPrice, plainDecimal(rules.priceStep), "price", request.symbol),
        slOrderPrice: "-1",
      };
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`blofin: step stop pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const row = BlofinVenue.first(await this.call("POST", "/api/v1/trade/order-tpsl", {}, withBlofinBroker(body)));
      if (row.code !== undefined && String(row.code) !== "0") {
        throw refusedRow(`blofin: step stop refused: ${asText(row.msg)} (${asText(row.code)})`);
      }
      const id = asText(row.tpslId);
      if (!id) throw new VenueSubmitError("ambiguous", "blofin: step stop acknowledgment omitted tpslId");
      return id;
    } catch (error) {
      throw this.submitFailure(error);
    }
  }

  private async readStepStop(symbol: string, clientId: string, sentAfter?: number): Promise<ClientIdLookup | null> {
    const mine = (row: Record<string, unknown>) => asText(row.clientOrderId) === clientId;
    let rows = (await this.pendingStops(symbol)).filter(mine);
    const live = rows.length > 0;
    if (!live) {
      const past = await this.findInHistory("/api/v1/trade/orders-tpsl-history", symbol, "tpslId", mine, sentAfter);
      if (!past.rows.length && !past.complete) throw new VenueOrderUnreadable(`blofin: step stop ${clientId} is not in the last 1000 stops`);
      rows = past.rows;
    }
    if (rows.length > 1) throw new VenueOrderUnreadable(`blofin: step stop ${clientId} appears twice`);
    const row = rows[0];
    if (!row) return null;
    const orderId = asText(row.tpslId);
    const state = asText(row.state).toLowerCase();
    const qty = this.baseOf(symbol, firstNumber(row, ["size"], 0));
    const trigger = firstNumber(row, ["slTriggerPrice"], 0);
    if (live || state === "live") return { orderId, state: { status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    if (["effective", "filled", "triggered"].includes(state)) {
      if (!(qty > 0) || !(trigger > 0)) throw new VenueOrderUnreadable("blofin: triggered step stop has no readable size or price");
      return { orderId, state: { status: "filled", filledBase: qty, filledQuote: qty * trigger, avgPrice: trigger } };
    }
    if (["canceled", "cancelled", "failed", "order_failed"].includes(state)) return { orderId, state: { status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    throw new VenueOrderUnreadable(`blofin: step stop state ${state || "<empty>"} is unreadable`);
  }

  private async readProtection(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null> {
    const clientOrderId = intent.clientId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
    const mine = (rows: Array<Record<string, unknown>>) => rows.filter((row) => asText(row.clientOrderId) === clientOrderId);
    let rows = mine(await this.pendingStops(intent.symbol));
    let live = true;
    if (!rows.length) {
      const data = await this.call("GET", "/api/v1/trade/orders-tpsl-history", { instId: BlofinVenue.toInst(intent.symbol), limit: "100" });
      rows = mine(Array.isArray(data) ? data as Array<Record<string, unknown>> : []);
      live = false;
    }
    if (rows.length > 1) throw new VenueOrderUnreadable(`blofin: stop ${intent.clientId} appears twice`);
    if (!rows.length) return null;
    const row = rows[0];
    const algoId = asText(row.tpslId);
    if (!algoId || (expected && expected.algoId !== algoId) || BlofinVenue.leg(row.positionSide) !== intent.positionSide) {
      throw new VenueOrderUnreadable("blofin: stop read contradicted the owned stop");
    }
    const state = asText(row.state).toLowerCase();
    const status: OrderState["status"] = live || state === "live" ? "resting"
      : state === "effective" || state === "filled" || state === "triggered" ? "filled"
      : ["canceled", "cancelled", "failed", "order_failed"].includes(state) ? "gone"
      : (() => { throw new VenueOrderUnreadable(`blofin: stop state ${state || "<empty>"} is unreadable`); })();
    return { algoId, state: { status, filledBase: 0, filledQuote: 0, avgPrice: 0 }, cancellable: status === "resting" };
  }

  private async cancelProtection(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void> {
    // Refused is fine when the stop already fired or was removed by hand: the read decides.
    let refusal = "";
    try {
      await this.call("POST", "/api/v1/trade/cancel-tpsl", {}, [{ instId: BlofinVenue.toInst(intent.symbol), tpslId: identity.algoId }]);
    } catch (error) {
      refusal = ` (${(error as Error).message})`;
    }
    const after = await this.readProtection(intent, identity);
    if (after && after.state.status === "resting") throw new Error(`blofin: stop ${intent.clientId} is still live after cancel${refusal}`);
  }

  /* ------------------------------------------------------------ account */
  /** `positions`. */
  /** Closes since `since`, from the position history; sizes come back in coins. */
  async closedTrades(since: number): Promise<ClosedTrade[]> {
    await this.ensureInstruments();
    const out: ClosedTrade[] = [];
    const seen = new Set<string>();
    let after = "";
    for (let page = 0; page < 20; page += 1) {
      const data = await this.call("GET", "/api/v1/account/positions-history", { limit: 100, ...(after ? { after } : {}) });
      if (!Array.isArray(data)) throw new Error("blofin: position history is unreadable");
      let older = false;
      let added = false;
      for (const row of data as Record<string, unknown>[]) {
        // One position id can carry several closes, and a page can repeat rows: count each close once.
        const key = [row.historyId, row.positionId, row.instId, row.positionSide, row.updateTime, row.closePositions, row.realizedPnl].map(asText).join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        added = true;
        const symbol = BlofinVenue.fromInst(String(row.instId ?? ""));
        const closedAt = num(row.updateTime) || num(row.createTime);
        if (closedAt && closedAt < since) { older = true; continue; }
        const declared = String(row.positionSide ?? "net").toLowerCase();
        const contracts = num(row.closePositions) || num(row.openMaxPositions);
        const side: PositionSide = declared === "short" || (declared === "net" && contracts < 0) ? "short" : "long";
        out.push({
          symbol, side, qty: Math.abs(this.baseOf(symbol, Math.abs(contracts))), entry: num(row.openAveragePrice) || null,
          exit: num(row.closeAveragePrice) || null, pnl: num(row.realizedPnl), leverage: num(row.leverage) || null,
          orderId: asText(row.historyId) || asText(row.positionId), closedAt: closedAt || null,
        });
      }
      const last = data.at(-1) as Record<string, unknown> | undefined;
      after = asText(last?.historyId) || asText(last?.positionId);
      if (older || !added || data.length < 100 || !after) break;
    }
    return newestSince(out, since);
  }

  async positions(): Promise<Position[]> {
    await this.ensureInstruments();
    const data = await this.call("GET", "/api/v1/account/positions");
    if (!Array.isArray(data)) {
      throw new Error(
        "blofin: positions response data is unreadable; refusing to read it as flat",
      );
    }
    // A pair listed since the pairs were loaded has no contract size yet: load them again, once per pair.
    const unknown = data.map((row) => BlofinVenue.fromInst(firstOf(row, ["instId"])))
      .filter((symbol) => symbol && !this.contractValueOf.has(symbol) && !this.askedAgain.has(symbol));
    if (unknown.length) {
      await this.ensureInstruments(true);
      for (const symbol of unknown) this.askedAgain.add(symbol);
    }
    const positions: Position[] = [];
    for (const row of data) {
      const record = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
      const symbol = BlofinVenue.fromInst(firstOf(record, ["instId"]));
      const contracts = firstNumber(record, ["positions", "pos", "size"], 0);
      const declared = String(record.positionSide ?? "net").toLowerCase();
      const side: PositionSide =
        declared === "short" || (declared === "net" && contracts < 0) ? "short" : "long";
      const market = this.marketOfSymbol.get(symbol) ?? "futures";
      const avgEntry = firstNumber(record, ["averagePrice", "avgPx", "avgPrice"], 0);
      if (market === "inverse" && Math.abs(contracts) > 0 && !(avgEntry > 0)) {
        throw new Error(`blofin: ${symbol} inverse position has no usable average price`);
      }
      const size =
        market === "inverse"
          ? (Math.abs(contracts) * this.contractValue(symbol)) / avgEntry
          : Math.abs(this.baseOf(symbol, contracts));
      if (!symbol || !(size > 0)) continue;
      positions.push({
        symbol,
        side,
        size,
        avgEntry,
        leverage: firstNumber(record, ["leverage"], Number.NaN) || null,
      });
    }
    return positions;
  }

  /** `equityUsd`. */
  async balances(): Promise<AccountUsage> {
    const data = await this.call("GET", "/api/v1/account/balance", { productType: "USDT-FUTURES" });
    const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const total = firstNumber(record, ["totalEquity"], Number.NaN);
    if (Number.isFinite(total)) {
      return {
        equityUsd: total,
        walletBalanceUsd: null,
        marginUsedUsd: null,
        marginUsedPct: null,
      };
    }
    const details = Array.isArray(record.details) ? record.details : Array.isArray(data) ? data : [];
    let equity = 0;
    let saw = false;
    for (const row of details) {
      const value = asNumber((row as Record<string, unknown>)?.equityUsd);
      if (value === null) continue;
      equity += value;
      saw = true;
    }
    return {
      equityUsd: saw ? equity : null,
      walletBalanceUsd: null,
      marginUsedUsd: null,
      marginUsedPct: null,
    };
  }
}

/** Contracts times contract size, without float dust (0.1 x 0.1 is 0.01, not 0.010000000000000002). */
function undust(value: number): number {
  return Number.isFinite(value) ? Number(value.toPrecision(14)) : value;
}

/** BloFin's words for an order id it has already seen. */
const ID_USED = /client(?:order)?id.*(?:exist|used)/i;

/** A refusal on an order's own row. A repeated id or an internal error may still have left an order there. */
function refusedRow(message: string): VenueSubmitError {
  return new VenueSubmitError(looksDuplicate(message) || ID_USED.test(message) || looksAmbiguous(message) ? "ambiguous" : "rejected", message);
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }
  return Buffer.from(bytes).toString("hex");
}
