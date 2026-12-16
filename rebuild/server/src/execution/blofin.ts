/**
 * BloFin USDT-M futures (and coin-M for reads).
 *
 * BloFin is the venue that converts base quantity to contracts, and the only
 * one whose sizing policy rounds silently (spec 7.4):
 *
 *   `size = As(toContracts(sym, contracts ?? qty))`
 *
 * `toContracts` (198428-198437) is `NEAREST_LOT`: `Math.round` (half **up**),
 * `Math.max(lot, ...)` so dust becomes a whole contract, `a + 2` decimals, and
 * `contractValue` defaulting to `1` when a linear instrument omits `ctVal`. All
 * four are reproduced; none is tidied.
 *
 * Two other details are load-bearing:
 *  - the client id is **not** the ledger id: `ymt` (193673-193681) strips
 *    hyphens from a canonical id, so a direct comparison never reconciles;
 *  - a place-order answer is an *event* array whose `code` must be `"0"`; a
 *    duplicate-id message is `ambiguous`, not `rejected` (198660-198663).
 *
 * `live: false` in the registry does not make the adapter a stub — the adapter is
 * real and the offerability is not (spec 5.9). Nothing here gates on it.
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
import { classifySubmit } from "./classify.ts";
import { nearestLot, plainDecimal } from "./format.ts";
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
  VenueOrderUnreadable,
  VenueRefusal,
  VenueSubmitError,
  type VenueAdapter,
} from "./types.ts";

export interface BlofinOptions {
  baseUrl?: string;
  demo?: boolean;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

export class BlofinVenue implements VenueAdapter {
  readonly venue = "blofin" as const;
  readonly label = "BloFin";

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly transport: Transport;

  private readonly marketOfSymbol = new Map<string, "futures" | "usdc" | "inverse">();
  private readonly contractValueOf = new Map<string, number>();
  private readonly lotSizeOf = new Map<string, number>();
  private readonly instrumentRows: Instrument[] = [];
  private loading: Promise<void> | null = null;

  constructor(apiKey: string, apiSecret: string, passphrase: string, options: BlofinOptions = {}) {
    if (!apiKey || !apiSecret) throw new VenueRefusal("blofin: apiKey and apiSecret are required");
    if (!passphrase) throw new VenueRefusal("blofin: an API passphrase is required");
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.passphrase = passphrase;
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
   * `call` (198351-198386): `pathWithQuery + METHOD + timestamp + nonce + body`,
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
      throw new VenueHttpError(
        `blofin ${path}: ${asText(envelope.msg) || answer.text || `HTTP ${answer.status}`} (${code || answer.status})`,
        {
          status: answer.status,
          code: code || undefined,
          bodyUnreadable: answer.bodyUnreadable === true,
        },
      );
    }
    return envelope.data;
  }

  /* ------------------------------------------------------- symbol & census */

  /** `toInst` (198329-198332): `BTCUSDT` -> `BTC-USDT`. */
  static toInst(symbol: string): string {
    if (symbol.endsWith("USDT")) return `${symbol.slice(0, -4)}-USDT`;
    if (symbol.endsWith("USDC")) return `${symbol.slice(0, -4)}-USDC`;
    if (symbol.endsWith("USD")) return `${symbol.slice(0, -3)}-USD`;
    return symbol;
  }

  /** `fromInst` (198333-198335): `BTC-USDT-SWAP` -> `BTCUSDT`. */
  static fromInst(instId: string): string {
    return instId.replace(/-(USDT|USDC|USD)(-SWAP)?$/, "$1").replace(/-/g, "");
  }

  /** `marketOfInst` (198336-198339). */
  static marketOfInst(instId: string): "futures" | "usdc" | "inverse" | null {
    if (/-USDT(-SWAP)?$/.test(instId)) return "futures";
    if (/-USDC(-SWAP)?$/.test(instId)) return "usdc";
    if (/-USD(-SWAP)?$/.test(instId)) return "inverse";
    return null;
  }

  /** `instruments` (198447-198482). */
  private async ensureInstruments(): Promise<void> {
    if (this.instrumentRows.length) return;
    if (this.loading) return this.loading;
    const load = (async () => {
      const data = await this.call("GET", "/api/v1/market/instruments", { instType: "SWAP" });
      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        const record = (row ?? {}) as Record<string, unknown>;
        const instId = firstOf(record, ["instId"]);
        const market = BlofinVenue.marketOfInst(instId);
        if (!market) continue;
        const state = firstOf(record, ["state", "status"]).toLowerCase();
        if (state && state !== "live" && state !== "normal") continue;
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
        this.instrumentRows.push({
          symbol,
          base: firstOf(record, ["baseCurrency", "baseCoin", "base"]) || undefined,
          qtyStep: lotSize * contractValue,
          priceStep: firstNumber(record, ["tickSize", "tickSz"], 1e-4),
          minQty: minSize * contractValue,
          minNotional: firstNumber(record, ["minNotional", "minTradeUSDT"], 0) || 0,
          maxQty: (firstNumber(record, ["maxLimitSize"], 0) || 0) * contractValue || null,
          market,
        });
      }
      if (!this.instrumentRows.length) throw new Error("blofin: instruments returned no SWAP rows");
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

  /** `contractValue` (198422-198426): `x || 1`, so a missing `ctVal` is silently one unit. */
  private contractValue(symbol: string): number {
    const value = this.contractValueOf.get(symbol);
    const market = this.marketOfSymbol.get(symbol);
    if (market === "inverse" && !(Number.isFinite(value) && (value as number) > 0)) {
      throw new Error(`blofin ${symbol}: inverse contractValue is missing or invalid`);
    }
    return value || 1;
  }

  /** `toContracts` (198428-198437) — the NEAREST_LOT policy, `As`-formatted by the caller. */
  toContracts(symbol: string, baseQty: number): number {
    const lot = this.lotSizeOf.get(symbol) || 1;
    return nearestLot(baseQty, this.contractValue(symbol), lot);
  }

  /** `baseOf` (198438-198446): contracts back to base quantity. */
  private baseOf(symbol: string, contracts: number): number {
    return contracts * this.contractValue(symbol);
  }

  /* -------------------------------------------------------------- orders */

  /**
   * `ymt` (193673-193681): a canonical id loses its hyphens, and an id that
   * cannot be represented uniquely in 32 alphanumeric characters is `rejected`
   * before submit.
   */
  private clientIdOf(clientId: string): string {
    const canonical = /^LQ\d+-(?:en|dca|cl|tp|mo|grid|hg|hgcl|sl|hgsl)-[0-9a-z]{8}-[0-9a-z]{10}$/.test(clientId);
    const legacy = /^LQ\d+-(?:en|dca|hf|ep)-[0-9a-z]{19}$/.test(clientId);
    const plain = /^[A-Za-z0-9]+$/.test(clientId) && !/^LQ\d/i.test(clientId);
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
    const body: Record<string, unknown> = {
      instId: BlofinVenue.toInst(request.symbol),
      marginMode: "cross",
      side: request.side,
      positionSide: request.positionSide,
      orderType: request.postOnly ? "post_only" : request.type,
      size: plainDecimal(size),
    };
    if (request.price !== undefined) body.price = plainDecimal(request.price);
    if (request.closing === true || request.reduceOnly === true) body.reduceOnly = "true";
    if (request.clientId) body.clientOrderId = this.clientIdOf(request.clientId);

    try {
      const data = await this.call("POST", "/api/v1/trade/order", {}, body, request.beforeSend);
      const event = Array.isArray(data) ? data[0] : data;
      const record = (event && typeof event === "object" ? event : {}) as Record<string, unknown>;
      const code = record.code === undefined || record.code === null ? "" : String(record.code);
      if (!code) {
        throw new VenueSubmitError("ambiguous", "blofin: place-order event omitted its result code");
      }
      if (code !== "0") {
        const message = firstOf(record, ["msg", "message"]) || `event code ${code}`;
        throw new VenueSubmitError(
          /duplicate|client(?:order)?id.*(?:exist|used)|already\s+(?:exists?|used)/i.test(message)
            ? "ambiguous"
            : "rejected",
          `blofin: place-order event rejected: ${message} (${code})`,
        );
      }
      const orderId = firstOf(record, ["orderId", "ordId"]);
      if (!orderId) {
        throw new VenueSubmitError("ambiguous", "blofin: successful order response omitted orderId");
      }
      return { orderId };
    } catch (error) {
      throw classifySubmit("blofin", error);
    }
  }

  /** `cancelOrder` (198674-198685): the echo must match and `code` must be `"0"`. */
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

  /** `parseOrder` (198810-198848). */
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
    return body;
  }

  /** `getOrder` (198849-198892): detail, then pending, then history; absence needs all three. */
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
      const data = await this.call("GET", "/api/v1/trade/orders-pending", { instId, limit: "100" });
      const rows = Array.isArray(data) ? data : [];
      const match = rows.find((row) => firstOf(row, ["orderId", "ordId"]) === orderId);
      if (match) return this.parseOrder(symbol, match);
      pendingProved = true;
    } catch (error) {
      lastError = error;
    }

    let historyProved = false;
    try {
      const data = await this.call("GET", "/api/v1/trade/orders-history", { instId, limit: "100" });
      const rows = Array.isArray(data) ? data : [];
      const match = rows.find((row) => firstOf(row, ["orderId", "ordId"]) === orderId);
      if (match) return this.parseOrder(symbol, match);
      historyProved = true;
    } catch (error) {
      lastError = error;
    }

    if (pendingProved && historyProved && !identityContradiction) return null;
    throw new Error(`blofin: order ${orderId} is unreadable (${(lastError as Error)?.message ?? "lookup failed"})`);
  }

  /**
   * The order carrying this client id (`getOrderByClientId`, 198898-198921).
   *
   * BloFin's wire id is the canonical id with every non-alphanumeric character
   * stripped (`ymt`), so the lookup is made with that mangled form and the echo
   * is compared to it, not to the caller's id. An id that mangles to more than
   * 32 characters cannot be looked up without truncation, and the reference
   * refuses rather than guess (spec 8.4).
   */
  async getOrderByClientId(symbol: string, clientId: string): Promise<ClientIdLookup | null> {
    await this.ensureInstruments();
    const lookupId = clientId.replace(/[^a-zA-Z0-9]/g, "");
    if (!lookupId || lookupId.length > 32) {
      throw new VenueOrderUnreadable(
        "blofin: legacy client order ID cannot be looked up without truncation; exact identity is unprovable",
      );
    }
    const data = await this.call("GET", "/api/v1/trade/order-detail", {
      instId: BlofinVenue.toInst(symbol),
      clientOrderId: lookupId,
    });
    const row = Array.isArray(data) ? data[0] : data;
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

  /* ------------------------------------------------------------ account */
  /** `positions` (198932-198963). */
  async positions(): Promise<Position[]> {
    await this.ensureInstruments();
    const data = await this.call("GET", "/api/v1/account/positions");
    if (!Array.isArray(data)) {
      throw new Error(
        "blofin: positions response data is unreadable; refusing to read it as flat",
      );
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

  /** `equityUsd` (198581-198598). */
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

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }
  return Buffer.from(bytes).toString("hex");
}
