/**
 * Bybit V5, USDT perpetuals (`category=linear`).
 *
 * Written from Bybit's public V5 API documents (bybit-exchange.github.io/docs/v5),
 * checked 17 December 2026. Demo Trading uses `api-demo.bybit.com` with a key
 * made inside the Demo Trading account; the two must never be mixed.
 *
 * Rules this adapter keeps:
 *
 *  - Every request goes through `Transport`, which adds the Bybit broker header
 *    (`bybit-broker.ts`) to every Bybit call.
 *  - Signing: `HMAC_SHA256(secret, timestamp + apiKey + recvWindow + payload)`
 *    in hex, where `payload` is the query string for GET and the exact JSON body
 *    for POST. One clock resync and one replay on a timestamp refusal (10002),
 *    with the same `orderLinkId`, so a replay can never become a second order.
 *  - A refusal Bybit states (`retCode` other than 0) is `rejected`. A lost answer,
 *    a 5xx, or an internal-error code is `ambiguous`: the order may exist, so the
 *    caller looks it up by `orderLinkId` instead of sending it again.
 *  - Position mode is read from the exchange, never assumed: one-way rows carry
 *    `positionIdx` 0, hedge rows carry 1 (long) and 2 (short).
 */

import {
  asNumber,
  asText,
  encodeQuery,
  hmacSha256,
  isSuccessStatus,
  type FetchLike,
  Transport,
  VenueHttpError,
} from "./wire.ts";
import {
  type AccountPositionMode,
  type AccountUsage,
  type ClientIdLookup,
  type CredentialCheck,
  type Instrument,
  type MarginMode,
  type OpenOrder,
  type MarketRules,
  type OrderRequest,
  type OrderState,
  type PlacedOrder,
  type Position,
  type PositionSide,
  type ProtectionIdentity,
  type ProtectionIntent,
  type ProtectionRead,
  VenueOrderUnreadable,
  VenueRefusal,
  VenueSubmitError,
  type VenueAdapter,
  type VenueProtection,
  type VenueSetup,
} from "./types.ts";

export const BYBIT_MAINNET = "https://api.bybit.com";
export const BYBIT_DEMO = "https://api-demo.bybit.com";

/** Bybit's `orderLinkId` grammar: up to 36 letters, digits, `-` and `_`. */
const LINK_ID = /^[A-Za-z0-9_-]{1,36}$/;
const SEVEN_DAYS_MS = 7 * 86_400_000;

function fundingUnits(value: unknown): bigint | null {
  const match = typeof value === "string" ? /^(-?)(\d{1,18})(?:\.(\d{1,18}))?$/.exec(value) : null;
  if (!match) return null;
  const amount = BigInt(match[2] + (match[3] ?? "").padEnd(18, "0"));
  return match[1] ? -amount : amount;
}

/** Codes that mean "the exchange may or may not have done it". */
const AMBIGUOUS_CODES = new Set([10000, 10016, 10019, 170007]);

/** "Nothing changed" answers that are success for an idempotent setting. */
const UNCHANGED_CODES = new Set([110043, 34040, 110025]);

const INSTRUMENTS_TTL_MS = 10 * 60_000;
const RECV_WINDOW = 10_000;
/** Bybit serves closed trades seven days at a time; two years of them are kept. */
const CLOSED_PNL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CLOSED_PNL_MAX_WINDOWS = 105;

/** A Bybit refusal with its own code, so the page can say it in plain words. */
export class BybitError extends Error {
  readonly retCode: number;
  readonly path: string;

  constructor(path: string, retCode: number, message: string) {
    super(`bybit ${retCode}: ${message}`);
    this.name = "BybitError";
    this.retCode = retCode;
    this.path = path;
  }
}

/** One position row, from a read or from the private feed (which calls the average `entryPrice`). */
export function readPosition(raw: unknown): BybitPosition | null {
  const row = rowOf(raw);
  const idx = asNumber(row.positionIdx);
  if (idx !== 0 && idx !== 1 && idx !== 2) return null;
  const side: PositionSide = idx === 1 ? "long" : idx === 2 ? "short" : asText(row.side) === "Sell" ? "short" : "long";
  const sequence = exchangeSequence(row.seq);
  return {
    symbol: asText(row.symbol),
    side,
    positionIdx: idx,
    size: asNumber(row.size) ?? 0,
    sizeText: asText(row.size) || "0",
    avgPrice: asNumber(row.avgPrice) ?? asNumber(row.entryPrice) ?? 0,
    markPrice: positive(row.markPrice),
    liqPrice: positive(row.liqPrice),
    leverage: positive(row.leverage),
    positionValue: asNumber(row.positionValue),
    unrealisedPnl: asNumber(row.unrealisedPnl),
    takeProfit: positive(row.takeProfit),
    stopLoss: positive(row.stopLoss),
    initialMargin: asNumber(row.positionIM),
    createdTime: asNumber(row.createdTime),
    openTime: asNumber(row.openTime),
    ...(sequence ? { sequence } : {}),
    updatedTime: asNumber(row.updatedTime),
  };
}

/** Where an account's private feed is, from where its REST calls go. */
function privateFeedUrl(base: string): string {
  if (base === BYBIT_MAINNET) return "wss://stream.bybit.com/v5/private";
  if (base === BYBIT_DEMO) return "wss://stream-demo.bybit.com/v5/private";
  return `${base.replace(/^http/, "ws").replace(/\/$/, "")}/v5/private`; // the practice exchange
}

/** What `/v5/user/query-api` says about a key. Real accounts only. */
export interface BybitKeyInfo {
  readonly readOnly: boolean;
  readonly canTrade: boolean;
  readonly canWithdraw: boolean;
  readonly ipBound: boolean;
  readonly unified: boolean;
  readonly expiresAt: string | null;
  readonly permissions: Record<string, string[]>;
}

export interface BybitWallet {
  readonly equity: number | null;
  readonly walletBalance: number | null;
  readonly available: number | null;
  readonly initialMargin: number | null;
  readonly maintenanceMargin: number | null;
  readonly unrealisedPnl: number | null;
  readonly accountType: string;
  readonly usdt: {
    equity: number | null; walletBalance: number | null;
    /** Margin held by positions and resting orders, and balance locked by spot orders. */
    positionIM?: number | null; orderIM?: number | null; locked?: number | null;
  } | null;
}

export interface BybitPosition {
  readonly symbol: string;
  readonly side: PositionSide;
  readonly positionIdx: 0 | 1 | 2;
  readonly size: number;
  readonly sizeText: string;
  readonly avgPrice: number;
  readonly markPrice: number | null;
  readonly liqPrice: number | null;
  readonly leverage: number | null;
  readonly positionValue: number | null;
  readonly unrealisedPnl: number | null;
  readonly takeProfit: number | null;
  readonly stopLoss: number | null;
  readonly initialMargin: number | null;
  /** First time this pair was ever traded; not when this trade opened. */
  readonly createdTime: number | null;
  readonly sequence?: string;
  /** When this trade opened; null or 0 when Bybit does not say. */
  readonly openTime?: number | null;
  readonly updatedTime: number | null;
}

export interface BybitOpenOrder {
  readonly orderId: string;
  readonly orderLinkId: string;
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly orderType: string;
  readonly price: number | null;
  readonly qty: number;
  readonly filled: number;
  readonly reduceOnly: boolean;
  readonly triggerPrice: number | null;
  readonly stopOrderType: string;
  readonly status: string;
  readonly positionIdx: number;
  readonly createdTime: number | null;
}

export interface BybitClosedTrade {
  readonly symbol: string;
  readonly side: PositionSide;
  readonly qty: number;
  readonly entry: number | null;
  readonly exit: number | null;
  readonly pnl: number | null;
  readonly leverage: number | null;
  readonly orderId: string;
  readonly closedAt: number | null;
}

export interface BybitRules extends MarketRules {
  readonly minLeverage: number;
  readonly maxLeverage: number;
  readonly leverageStep: number;
  readonly maxMarketQty: number | null;
  readonly minNotionalValue: number | null;
}

export interface BybitOrderRequest {
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly type: "market" | "limit";
  readonly qty: string;
  readonly price?: string;
  readonly positionIdx: 0 | 1 | 2;
  readonly orderLinkId: string;
  readonly reduceOnly?: boolean;
  readonly postOnly?: boolean;
  readonly immediateOrCancel?: boolean;
  readonly takeProfit?: string;
  readonly stopLoss?: string;
  /**
   * A conditional order: it rests unseen until the mark price rises to
   * (`rise`) or falls to (`fall`) the trigger, then goes in as `type`.
   */
  readonly trigger?: { readonly price: string; readonly direction: "rise" | "fall" };
}

export interface BybitOptions {
  readonly baseUrl?: string;
  readonly demo?: boolean;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

function rowOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function listOf(result: unknown): Record<string, unknown>[] {
  const list = rowOf(result).list;
  return Array.isArray(list) ? list.map(rowOf) : [];
}

function exchangeSequence(value: unknown): string | null {
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return value;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

function positive(value: unknown): number | null {
  const n = asNumber(value);
  return n !== null && n > 0 ? n : null;
}

function stepDecimals(step: string): number {
  const text = step.includes("e-") ? Number(step).toFixed(20).replace(/0+$/, "") : step;
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

/**
 * Round a number down (or to nearest) onto a step and write it the way Bybit
 * wants it: plain decimal text, no exponent, no float dust.
 */
export function onStep(value: number, stepText: string, mode: "down" | "nearest" = "down"): string {
  const step = Number(stepText);
  if (!(step > 0) || !Number.isFinite(value)) return "";
  const decimals = stepDecimals(stepText);
  const scale = 10 ** decimals;
  const units = Math.round(step * scale);
  const raw = value * scale / units;
  const count = mode === "down" ? Math.floor(raw + 1e-9) : Math.round(raw);
  return ((count * units) / scale).toFixed(decimals);
}

export class BybitVenue implements VenueAdapter {
  readonly venue = "bybit" as const;
  readonly label = "Bybit";
  readonly demo: boolean;
  /** Bybit keeps the stop and target on the position (`/v5/position/trading-stop`). */
  readonly protectionStyle = "position" as const;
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
    openOrders: async (symbol) => (await this.openOrders(symbol)).map(BybitVenue.asOpenOrder),
    cancelAll: (symbol) => this.cancelAll(symbol),
  };

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly transport: Transport;
  private readonly nowFn: () => number;
  private offsetMs = 0;
  private synced = false;
  private rules = new Map<string, BybitRules>();
  private rulesAt = 0;
  private rulesLoading: Promise<void> | null = null;

  constructor(apiKey: string, apiSecret: string, options: BybitOptions = {}) {
    if (!apiKey || !apiSecret) throw new VenueRefusal("bybit: apiKey and apiSecret are required");
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.demo = options.demo === true;
    this.nowFn = options.now ?? Date.now;
    this.privateFeed = {
      url: privateFeedUrl(options.baseUrl ?? (this.demo ? BYBIT_DEMO : BYBIT_MAINNET)),
      signIn: async () => {
        if (!this.synced) await this.syncClock().catch(() => undefined);
        const expires = Math.floor(this.now()) + 10_000;
        return { key: this.apiKey, expires, signature: hmacSha256(this.apiSecret, `GET/realtime${expires}`, "hex") };
      },
    };
    this.transport = new Transport({
      venue: "bybit",
      baseUrl: options.baseUrl ?? (this.demo ? BYBIT_DEMO : BYBIT_MAINNET),
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }

  /* ---------------------------------------------------------------- wire */

  private now(): number {
    return this.nowFn() + this.offsetMs;
  }

  /** Read Bybit's clock once, so a computer whose clock drifts can still sign. */
  async syncClock(): Promise<void> {
    const sentAt = this.nowFn();
    const answer = await this.transport.json({ method: "GET", path: "/v5/market/time" });
    const receivedAt = this.nowFn();
    const body = rowOf(answer.body);
    const nano = asText(rowOf(body.result).timeNano);
    const serverMs = nano ? Number(nano.slice(0, -6)) : asNumber(body.time);
    if (!isSuccessStatus(answer.status) || serverMs === null || !Number.isFinite(serverMs)) {
      throw new Error("bybit: could not read the exchange clock");
    }
    this.offsetMs = Math.round(serverMs - (sentAt + receivedAt) / 2);
    this.synced = true;
  }

  /** This account's private feed: its address, and a sign-in good for the next ten seconds. */
  readonly privateFeed: { url: string; signIn: () => Promise<{ key: string; expires: number; signature: string }> };

  sign(timestamp: string, payload: string): string {
    return hmacSha256(this.apiSecret, `${timestamp}${this.apiKey}${RECV_WINDOW}${payload}`, "hex");
  }

  /**
   * One signed call. GET reads answer with the result or throw a `BybitError`
   * (or a transport error). POST mutations throw `VenueSubmitError` so the
   * caller knows whether the order can exist.
   */
  private async call(
    method: "GET" | "POST",
    path: string,
    params: Record<string, unknown> = {},
    options: { beforeSend?: () => void; replay?: boolean; mutation?: boolean } = {},
  ): Promise<unknown> {
    if (!this.synced) await this.syncClock().catch(() => undefined);
    const timestamp = String(Math.floor(this.now()));
    const query = method === "GET" ? encodeQuery(params) : "";
    const body = method === "POST" ? JSON.stringify(params) : "";
    const signature = this.sign(timestamp, method === "GET" ? query : body);
    const mutation = options.mutation ?? method === "POST";
    let answer;
    try {
      answer = await this.transport.json({
        method,
        path,
        query,
        body: body || undefined,
        beforeSend: options.beforeSend,
        headers: {
          "X-BAPI-API-KEY": this.apiKey,
          "X-BAPI-TIMESTAMP": timestamp,
          "X-BAPI-RECV-WINDOW": String(RECV_WINDOW),
          "X-BAPI-SIGN": signature,
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
      });
    } catch (error) {
      if (mutation) throw new VenueSubmitError("ambiguous", (error as Error)?.message ?? String(error), error);
      throw error;
    }

    const envelope = rowOf(answer.body);
    const retCode = asNumber(envelope.retCode);
    if (!isSuccessStatus(answer.status) || answer.bodyUnreadable || retCode === null) {
      const error = new VenueHttpError(`bybit ${path}: HTTP ${answer.status}`, {
        status: answer.status,
        bodyUnreadable: answer.bodyUnreadable === true || retCode === null,
      });
      if (mutation) {
        // A 4xx with no Bybit envelope never reached the matching engine; a 5xx or
        // an unreadable body might have.
        const ambiguous = error.ambiguous || answer.status === 0 || retCode === null;
        throw new VenueSubmitError(ambiguous ? "ambiguous" : "rejected", error.message, error);
      }
      throw error;
    }
    if (retCode === 0) return envelope.result;

    const message = asText(envelope.retMsg) || "refused";
    if (retCode === 10002 && !options.replay) {
      await this.syncClock();
      return this.call(method, path, params, { ...options, replay: true });
    }
    const error = new BybitError(path, retCode, message);
    if (mutation) {
      if (UNCHANGED_CODES.has(retCode)) return null;
      throw new VenueSubmitError(AMBIGUOUS_CODES.has(retCode) ? "ambiguous" : "rejected", error.message, error);
    }
    throw error;
  }

  /* ------------------------------------------------------- key and account */

  /**
   * What the key is allowed to do. Bybit Demo Trading does not serve this read,
   * so a demo account answers `null` and the caller checks it by reading the
   * wallet instead (demo money cannot be withdrawn anyway).
   */
  async keyInfo(): Promise<BybitKeyInfo | null> {
    let result: unknown;
    try {
      result = await this.call("GET", "/v5/user/query-api");
    } catch (error) {
      if (this.demo) return null;
      throw error;
    }
    const row = rowOf(result);
    const permissions: Record<string, string[]> = {};
    for (const [group, list] of Object.entries(rowOf(row.permissions))) {
      permissions[group] = Array.isArray(list) ? list.map((item) => asText(item)).filter(Boolean) : [];
    }
    const contract = [...(permissions.ContractTrade ?? []), ...(permissions.Derivatives ?? [])];
    const withdraw = Object.values(permissions).some((list) => list.some((item) => /withdraw/i.test(item)));
    const ips = Array.isArray(row.ips) ? row.ips.map((ip) => asText(ip)) : [];
    return {
      readOnly: asNumber(row.readOnly) === 1,
      canTrade: asNumber(row.readOnly) !== 1 && contract.some((item) => /order|position|derivatives/i.test(item)),
      canWithdraw: withdraw,
      ipBound: ips.length > 0 && !ips.includes("*"),
      unified: asNumber(row.uta) === 1 || asNumber(row.unified) === 1,
      expiresAt: asText(row.expiredAt) || null,
      permissions,
    };
  }

  /** The unified trading account's wallet, in USD terms. */
  async wallet(): Promise<BybitWallet> {
    const result = await this.call("GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" });
    const row = listOf(result)[0];
    if (!row) throw new VenueOrderUnreadable("bybit: the wallet answer had no account in it");
    const coins = Array.isArray(row.coin) ? row.coin.map(rowOf) : [];
    const usdt = coins.find((coin) => asText(coin.coin) === "USDT");
    return {
      equity: asNumber(row.totalEquity),
      walletBalance: asNumber(row.totalWalletBalance),
      available: asNumber(row.totalAvailableBalance),
      initialMargin: asNumber(row.totalInitialMargin),
      maintenanceMargin: asNumber(row.totalMaintenanceMargin),
      unrealisedPnl: asNumber(row.totalPerpUPL),
      accountType: asText(row.accountType) || "UNIFIED",
      usdt: usdt ? {
        equity: asNumber(usdt.equity), walletBalance: asNumber(usdt.walletBalance),
        positionIM: asNumber(usdt.totalPositionIM), orderIM: asNumber(usdt.totalOrderIM), locked: asNumber(usdt.locked),
      } : null,
    };
  }

  /** Account-wide margin mode: `REGULAR_MARGIN` (cross), `ISOLATED_MARGIN` or `PORTFOLIO_MARGIN`. */
  async marginMode(): Promise<string | null> {
    try {
      const result = rowOf(await this.call("GET", "/v5/account/info"));
      return asText(result.marginMode) || null;
    } catch {
      return null;
    }
  }

  async balances(): Promise<AccountUsage> {
    const wallet = await this.wallet();
    const used = wallet.initialMargin;
    return {
      equityUsd: wallet.equity,
      walletBalanceUsd: wallet.walletBalance,
      marginUsedUsd: used,
      marginUsedPct: used !== null && wallet.equity ? (used / wallet.equity) * 100 : null,
    };
  }

  /* ----------------------------------------------------------- positions */

  /** Every open USDT perpetual position, or every row for one symbol (empty rows included). */
  async openPositions(symbol?: string): Promise<BybitPosition[]> {
    const out: BybitPosition[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page += 1) {
      const result = await this.call("GET", "/v5/position/list", {
        category: "linear",
        ...(symbol ? { symbol } : { settleCoin: "USDT" }),
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      for (const row of listOf(result)) {
        const position = readPosition(row);
        if (!position || (!symbol && !(position.size > 0))) continue;
        out.push(position);
      }
      cursor = asText(rowOf(result).nextPageCursor);
      if (!cursor || symbol) break;
    }
    return out;
  }

  async positions(): Promise<Position[]> {
    return (await this.openPositions()).map((row) => ({
      symbol: row.symbol,
      side: row.side,
      size: row.size,
      avgEntry: row.avgPrice,
      leverage: row.leverage,
    }));
  }

  /** One-way or hedge, for one symbol, read from the exchange's own rows. */
  async symbolPositionMode(symbol: string): Promise<"one-way" | "hedge"> {
    const rows = await this.openPositions(symbol);
    if (rows.some((row) => row.positionIdx === 1 || row.positionIdx === 2)) return "hedge";
    if (rows.some((row) => row.positionIdx === 0)) return "one-way";
    throw new VenueOrderUnreadable(`bybit: ${symbol} came back with no position rows, so its position mode is unknown`);
  }

  async accountPositionMode(): Promise<AccountPositionMode> {
    try {
      return await this.symbolPositionMode("BTCUSDT");
    } catch {
      return "unknown";
    }
  }

  /**
   * Switch one pair to hedge mode (both sides at once) or one-way. Bybit only
   * allows it while the pair has no position and no open orders. "Already in
   * that mode" counts as done.
   */
  async setSymbolPositionMode(symbol: string, mode: "hedge" | "one-way"): Promise<void> {
    await this.call("POST", "/v5/position/switch-mode", { category: "linear", symbol, mode: mode === "hedge" ? 3 : 0 });
  }

  /** Bybit's index for a leg, given the symbol's mode. */
  static positionIdx(mode: "one-way" | "hedge", side: PositionSide): 0 | 1 | 2 {
    if (mode === "one-way") return 0;
    return side === "long" ? 1 : 2;
  }

  /* -------------------------------------------------------------- rules */

  private async loadRules(): Promise<void> {
    if (this.rules.size && this.nowFn() - this.rulesAt < INSTRUMENTS_TTL_MS) return;
    if (this.rulesLoading) return this.rulesLoading;
    this.rulesLoading = (async () => {
      const next = new Map<string, BybitRules>();
      let cursor = "";
      for (let page = 0; page < 10; page += 1) {
        const query = encodeQuery({ category: "linear", limit: 1000, ...(cursor ? { cursor } : {}) });
        const answer = await this.transport.json({ method: "GET", path: "/v5/market/instruments-info", query });
        const envelope = rowOf(answer.body);
        if (!isSuccessStatus(answer.status) || asNumber(envelope.retCode) !== 0) {
          throw new Error("bybit: the list of pairs did not load");
        }
        for (const row of listOf(envelope.result)) {
          const rules = parseRules(row);
          if (rules) next.set(rules.symbol, rules);
        }
        cursor = asText(rowOf(envelope.result).nextPageCursor);
        if (!cursor) break;
      }
      if (!next.size) throw new Error("bybit: the list of pairs came back empty");
      this.rules = next;
      this.rulesAt = this.nowFn();
    })().finally(() => {
      this.rulesLoading = null;
    });
    return this.rulesLoading;
  }

  async marketRules(symbol: string): Promise<BybitRules | null> {
    await this.loadRules();
    return this.rules.get(symbol.toUpperCase()) ?? null;
  }

  async instruments(): Promise<Instrument[]> {
    await this.loadRules();
    return [...this.rules.values()].map((rules) => ({ ...rules, market: "futures" as const }));
  }

  /* -------------------------------------------------------------- orders */

  /** Set both legs' leverage. "Already set" counts as done. */
  async setLeverage(symbol: string, leverage: number): Promise<void> {
    const text = String(leverage);
    await this.call("POST", "/v5/position/set-leverage", {
      category: "linear",
      symbol,
      buyLeverage: text,
      sellLeverage: text,
    });
  }

  /** Place an order, optionally with a stop and target attached to the position. */
  async createOrder(request: BybitOrderRequest, beforeSend?: () => void): Promise<PlacedOrder> {
    if (!LINK_ID.test(request.orderLinkId)) {
      throw VenueSubmitError.beforeOrderDispatch(`bybit: order id ${request.orderLinkId} is not one Bybit accepts`);
    }
    if (request.type === "limit" && !request.price) {
      throw VenueSubmitError.beforeOrderDispatch("bybit: a limit order needs a price");
    }
    const attach = !request.reduceOnly && (request.takeProfit || request.stopLoss);
    const params: Record<string, unknown> = {
      category: "linear",
      symbol: request.symbol,
      side: request.side === "buy" ? "Buy" : "Sell",
      orderType: request.type === "market" ? "Market" : "Limit",
      qty: request.qty,
      ...(request.type === "limit" ? { price: request.price } : {}),
      timeInForce: request.type === "market" || request.immediateOrCancel ? "IOC" : request.postOnly ? "PostOnly" : "GTC",
      positionIdx: request.positionIdx,
      orderLinkId: request.orderLinkId,
      ...(request.reduceOnly ? { reduceOnly: true } : {}),
      ...(request.trigger ? {
        triggerPrice: request.trigger.price,
        triggerDirection: request.trigger.direction === "rise" ? 1 : 2,
        triggerBy: "MarkPrice",
      } : {}),
      ...(attach ? {
        tpslMode: "Full",
        ...(request.takeProfit ? { takeProfit: request.takeProfit, tpTriggerBy: "MarkPrice" } : {}),
        ...(request.stopLoss ? { stopLoss: request.stopLoss, slTriggerBy: "MarkPrice" } : {}),
      } : {}),
    };
    const result = rowOf(await this.call("POST", "/v5/order/create", params, { beforeSend }));
    const orderId = asText(result.orderId);
    if (!orderId) {
      throw new VenueSubmitError("ambiguous", "bybit: the order was accepted with no order id");
    }
    return { orderId };
  }

  /**
   * The `VenueAdapter` entry point, for the bot path. Hedge legs only, and the
   * caller rounds first: an off-grid size or price is refused, never re-rounded,
   * so what the bot planned is exactly what Bybit is sent.
   */
  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    let rules: BybitRules | null;
    let mode: "one-way" | "hedge";
    try {
      rules = await this.marketRules(request.symbol);
      if (!rules) throw new VenueRefusal(`bybit: ${request.symbol} is not a Bybit USDT perpetual`);
      mode = await this.symbolPositionMode(request.symbol);
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch((error as Error).message, error);
    }
    if (mode !== "hedge") {
      throw VenueSubmitError.beforeOrderDispatch(`bybit: ${request.symbol} is in one-way mode; bots trade Bybit in hedge mode`);
    }
    const qtyStep = rules.qtyStepText ?? String(rules.qtyStep);
    const qty = onStep(request.qty, qtyStep, "nearest");
    if (!qty || Number(qty) <= 0 || Math.abs(Number(qty) - request.qty) > rules.qtyStep * 1e-6) {
      throw VenueSubmitError.beforeOrderDispatch(`bybit: size ${request.qty} is not on the ${qtyStep} step for ${request.symbol}`);
    }
    let price: string | undefined;
    if (request.type === "limit" && request.price) {
      const priceStep = rules.priceStepText ?? String(rules.priceStep);
      price = onStep(request.price, priceStep, "nearest");
      if (Math.abs(Number(price) - request.price) > rules.priceStep * 1e-6) {
        throw VenueSubmitError.beforeOrderDispatch(`bybit: price ${request.price} is not on the ${priceStep} tick for ${request.symbol}`);
      }
    }
    return this.createOrder({
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      qty,
      ...(price ? { price } : {}),
      positionIdx: BybitVenue.positionIdx(mode, request.positionSide),
      orderLinkId: request.clientId ?? `cd-${Date.now().toString(36)}`,
      reduceOnly: request.closing === true || request.reduceOnly === true,
      postOnly: request.postOnly === true,
    }, request.beforeSend);
  }

  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    await this.call("POST", "/v5/order/cancel", { category: "linear", symbol, orderId });
  }

  /** Change or remove the stop and target on a position. "0" removes one. */
  async setTradingStop(input: {
    symbol: string;
    positionIdx: 0 | 1 | 2;
    stopLoss?: string;
    takeProfit?: string;
  }, beforeSend?: () => void): Promise<void> {
    await this.call("POST", "/v5/position/trading-stop", {
      category: "linear",
      symbol: input.symbol,
      tpslMode: "Full",
      positionIdx: input.positionIdx,
      ...(input.takeProfit !== undefined ? { takeProfit: input.takeProfit, tpTriggerBy: "MarkPrice" } : {}),
      ...(input.stopLoss !== undefined ? { stopLoss: input.stopLoss, slTriggerBy: "MarkPrice" } : {}),
    }, { beforeSend });
  }

  /** Cancel every open USDT perpetual order, or every order on one pair. */
  async cancelAll(symbol?: string): Promise<void> {
    const result = await this.call("POST", "/v5/order/cancel-all", {
      category: "linear",
      ...(symbol ? { symbol } : { settleCoin: "USDT" }),
    });
    // Bybit can answer retCode 0 and still say the cancel failed.
    if (asText(rowOf(result).success) === "0") {
      throw new BybitError("/v5/order/cancel-all", -1, "Bybit took the request but did not cancel the orders");
    }
  }

  /** The position and one of this entry order's fills share an exchange sequence. */
  async confirmsPositionEntry(symbol: string, side: PositionSide, orderLinkId: string, orderId: string, sequence: string): Promise<boolean> {
    const result = await this.call("GET", "/v5/execution/list", { category: "linear", symbol, orderLinkId, execType: "Trade", limit: 50 });
    return listOf(result).some((row) => row.symbol === symbol && row.orderLinkId === orderLinkId && row.orderId === orderId
      && row.side === (side === "long" ? "Buy" : "Sell") && row.execType === "Trade"
      && exchangeSequence(row.seq) === sequence && positive(row.execQty) !== null);
  }

  /**
   * Closed trades, newest first. Follows Bybit's page cursor until `max` rows
   * are read (default 2000), so totals over a period are not cut at one page.
   *
   * Bybit answers at most seven days per request, and a request that gives only
   * a start time gets the seven days AFTER it, not everything up to now. So a
   * longer period is read as seven-day windows, newest first, each with both
   * ends stated; otherwise a trade open for more than a week would never find
   * its own close.
   */
  async closedPnl(options: { symbol?: string; startTime?: number; limit?: number; max?: number } = {}): Promise<BybitClosedTrade[]> {
    const max = Math.max(1, options.max ?? 2000);
    const rows: Record<string, unknown>[] = [];
    const now = Math.floor(this.now());
    const windows: ({ startTime: number; endTime: number } | null)[] = [];
    if (options.startTime && options.startTime > 0 && options.startTime < now) {
      for (let end = now; end > options.startTime && windows.length < CLOSED_PNL_MAX_WINDOWS; end -= CLOSED_PNL_WINDOW_MS) {
        windows.push({ startTime: Math.max(Math.floor(options.startTime), end - CLOSED_PNL_WINDOW_MS + 1), endTime: end });
      }
    } else {
      windows.push(null); // no start given: Bybit's own default, the last seven days
    }
    for (const window of windows) {
      let cursor = "";
      while (rows.length < max) {
        const result = await this.call("GET", "/v5/position/closed-pnl", {
          category: "linear",
          ...(options.symbol ? { symbol: options.symbol } : {}),
          ...(window ?? {}),
          limit: Math.max(1, Math.min(100, options.limit ?? 100)),
          ...(cursor ? { cursor } : {}),
        });
        rows.push(...listOf(result));
        cursor = asText(rowOf(result).nextPageCursor);
        if (!cursor) break;
      }
      if (rows.length >= max) break;
    }
    return rows.slice(0, max).map((row) => ({
      symbol: asText(row.symbol),
      // Bybit names the closing order's side: a Sell closed a long.
      side: (asText(row.side) === "Sell" ? "long" : "short") as PositionSide,
      qty: asNumber(row.closedSize) ?? asNumber(row.qty) ?? 0,
      entry: asNumber(row.avgEntryPrice),
      exit: asNumber(row.avgExitPrice),
      pnl: asNumber(row.closedPnl),
      leverage: positive(row.leverage),
      orderId: asText(row.orderId),
      closedAt: asNumber(row.updatedTime) ?? asNumber(row.createdTime),
    }));
  }

  async openOrders(symbol?: string): Promise<BybitOpenOrder[]> {
    // Bybit pages at 50; follow the cursor so no open order is left off.
    const rows: Record<string, unknown>[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page += 1) {
      const result = await this.call("GET", "/v5/order/realtime", {
        category: "linear",
        ...(symbol ? { symbol } : { settleCoin: "USDT" }),
        openOnly: 0,
        limit: 50,
        ...(cursor ? { cursor } : {}),
      });
      rows.push(...listOf(result));
      cursor = asText(rowOf(result).nextPageCursor);
      if (!cursor) break;
    }
    return rows
      .filter((row) => ["New", "PartiallyFilled", "Untriggered"].includes(asText(row.orderStatus)))
      .map((row) => ({
        orderId: asText(row.orderId),
        orderLinkId: asText(row.orderLinkId),
        symbol: asText(row.symbol),
        side: asText(row.side) === "Sell" ? "sell" : "buy",
        orderType: asText(row.orderType),
        price: positive(row.price),
        qty: asNumber(row.qty) ?? 0,
        filled: asNumber(row.cumExecQty) ?? 0,
        reduceOnly: row.reduceOnly === true,
        triggerPrice: positive(row.triggerPrice),
        stopOrderType: asText(row.stopOrderType),
        status: asText(row.orderStatus),
        positionIdx: asNumber(row.positionIdx) ?? 0,
        createdTime: asNumber(row.createdTime),
      }));
  }

  private orderState(row: Record<string, unknown>): OrderState {
    const status = asText(row.orderStatus);
    const filledBase = asNumber(row.cumExecQty) ?? 0;
    const filledQuote = asNumber(row.cumExecValue) ?? 0;
    const avgPrice = asNumber(row.avgPrice) ?? (filledBase > 0 ? filledQuote / filledBase : 0);
    const mapped = status === "Filled"
      ? "filled"
      : status === "PartiallyFilled"
        ? "partial"
        : status === "New" || status === "Untriggered" || status === "Created" || status === "Triggered"
          ? "resting"
          : "gone";
    return {
      status: mapped,
      filledBase,
      filledQuote,
      avgPrice,
      orderQty: asNumber(row.qty) ?? undefined,
      orderPrice: positive(row.price) ?? undefined,
      filledBaseStated: true,
    };
  }

  /** Find an order by one of its ids: open and recent orders first, then history. */
  private async findOrder(symbol: string, key: { orderId?: string; orderLinkId?: string }, exact = false): Promise<Record<string, unknown> | null> {
    const params = { category: "linear", symbol, ...key };
    const read = async (path: string) => {
      const result = await this.call("GET", path, params);
      if (exact && !Array.isArray(rowOf(result).list)) throw new VenueOrderUnreadable("Bybit did not return a readable split take profit order list.");
      const list = listOf(result);
      if (exact && list.length > 1) throw new VenueOrderUnreadable("Bybit returned more than one split take profit for its client ID.");
      return list;
    };
    const live = await read("/v5/order/realtime");
    if (live[0]) return live[0];
    const past = await read("/v5/order/history");
    return past[0] ?? null;
  }

  async getOrder(symbol: string, orderId: string): Promise<OrderState | null> {
    const row = await this.findOrder(symbol, { orderId });
    return row ? this.orderState(row) : null;
  }

  /** The order carrying our own id, so a lost answer is settled without resending. */
  async getOrderByClientId(symbol: string, clientId: string): Promise<ClientIdLookup | null> {
    const row = await this.findOrder(symbol, { orderLinkId: clientId });
    if (!row) return null;
    return { orderId: asText(row.orderId), state: this.orderState(row) };
  }

  /** Prove the split limit belongs to this position before using its size or cancelling it. */
  async getSplitOrder(symbol: string, clientId: string, positionIdx: 0 | 1 | 2, side: "buy" | "sell"): Promise<ClientIdLookup | null> {
    const row = await this.findOrder(symbol, { orderLinkId: clientId }, true);
    if (!row) return null;
    const filled = asNumber(row.cumExecQty);
    const qty = asNumber(row.qty);
    const price = positive(row.price);
    const orderId = asText(row.orderId);
    const status = asText(row.orderStatus);
    if (row.symbol !== symbol || row.orderLinkId !== clientId || row.orderType !== "Limit" || row.reduceOnly !== true ||
        (row.positionIdx !== positionIdx && row.positionIdx !== String(positionIdx)) || row.side !== (side === "buy" ? "Buy" : "Sell") || !orderId ||
        !(qty !== null && qty > 0 && price !== null && filled !== null && filled >= 0 && filled <= qty) ||
        (status === "Filled" && filled !== qty) || (status === "PartiallyFilled" && (filled <= 0 || filled >= qty)) ||
        !["Created", "New", "PartiallyFilled", "Filled", "Cancelled", "PartiallyFilledCanceled", "Rejected"].includes(status)) {
      throw new VenueOrderUnreadable("Bybit did not confirm the split take profit was this deal's reduce-only limit order.");
    }
    return { orderId, state: this.orderState(row) };
  }

  /** Signed transaction-log funding for one confirmed USDT position, after it opened. */
  async settledFunding(symbol: string, side: PositionSide, openedAt: number, now: number): Promise<number | null> {
    if (!Number.isSafeInteger(openedAt) || !Number.isSafeInteger(now) || openedAt <= 0 || now < openedAt || now - openedAt > 4 * SEVEN_DAYS_MS) return null;
    let total = 0n;
    const seen = new Set<string>();
    for (let startTime = openedAt + 1; startTime <= now;) {
      const endTime = Math.min(now, startTime + SEVEN_DAYS_MS - 1);
      const cursors = new Set<string>();
      let cursor = "";
      for (let page = 0; page < 6; page++) {
        const result = rowOf(await this.call("GET", "/v5/account/transaction-log", {
          accountType: "UNIFIED", category: "linear", currency: "USDT", type: "SETTLEMENT", startTime, endTime, limit: 50,
          ...(cursor ? { cursor } : {}),
        }));
        if (!Array.isArray(result.list) || result.list.length > 50 || typeof result.nextPageCursor !== "string") return null;
        for (const item of result.list) {
          const row = rowOf(item);
          const id = typeof row.id === "string" ? row.id.trim() : "";
          const time = typeof row.transactionTime === "string" && /^\d+$/.test(row.transactionTime) ? Number(row.transactionTime) : NaN;
          if (!id || seen.has(id) || !Number.isSafeInteger(time) || time < startTime || time > endTime ||
              row.type !== "SETTLEMENT" || row.category !== "linear" || row.currency !== "USDT" || typeof row.symbol !== "string" || !row.symbol) return null;
          seen.add(id);
          if (row.symbol !== symbol) continue;
          if (row.side !== "Buy" && row.side !== "Sell") return null;
          if (row.side !== (side === "long" ? "Buy" : "Sell")) continue;
          const amount = fundingUnits(row.funding);
          if (amount === null) return null;
          total += amount;
        }
        cursor = result.nextPageCursor;
        if (!cursor) break;
        if (cursors.has(cursor)) return null;
        cursors.add(cursor);
      }
      if (cursor) return null;
      startTime = endTime + 1;
    }
    return Number(total) / 1e18;
  }

  /* ------------------------------------------------------- account setup */

  /**
   * Bybit's unified account sets margin mode for the whole account, not per
   * pair, so this switches the account. "Already set" counts as done.
   */
  async setMarginMode(_symbol: string, mode: MarginMode): Promise<void> {
    await this.call("POST", "/v5/account/set-margin-mode", {
      setMarginMode: mode === "isolated" ? "ISOLATED_MARGIN" : "REGULAR_MARGIN",
    });
    const now = await this.marginMode();
    const want = mode === "isolated" ? "ISOLATED_MARGIN" : "REGULAR_MARGIN";
    if (now !== null && now !== want) throw new Error(`bybit: margin mode is still ${now} after asking for ${want}`);
  }

  /** Hedge (both sides) or one-way, for every USDT perpetual. Then read back. */
  async setPositionMode(mode: "hedge" | "one-way"): Promise<void> {
    await this.call("POST", "/v5/position/switch-mode", { category: "linear", coin: "USDT", mode: mode === "hedge" ? 3 : 0 });
    const now = await this.accountPositionMode();
    if (now !== "unknown" && now !== mode) throw new Error(`bybit: the account is still in ${now} mode`);
  }

  /** What the key may do. Bybit Demo does not show permissions, so a wallet read proves it works. */
  async verifyCredentials(): Promise<CredentialCheck> {
    const info = await this.keyInfo();
    if (!info) {
      await this.wallet();
      return { canRead: true, canTrade: null, canWithdraw: false, notes: ["Demo key: Bybit Demo does not list key permissions"] };
    }
    const notes: string[] = [];
    if (info.ipBound) notes.push("IP restricted");
    if (!info.unified) notes.push("Not a unified trading account");
    if (info.expiresAt) notes.push(`Expires ${info.expiresAt}`);
    return { canRead: true, canTrade: info.canTrade, canWithdraw: info.canWithdraw, notes };
  }

  static asOpenOrder(row: BybitOpenOrder): OpenOrder {
    return {
      symbol: row.symbol,
      orderId: row.orderId,
      clientId: row.orderLinkId,
      side: row.side,
      positionSide: row.positionIdx === 1 ? "long" : row.positionIdx === 2 ? "short" : null,
      type: row.orderType,
      qty: row.qty,
      price: row.price,
      triggerPrice: row.triggerPrice,
      reduceOnly: row.reduceOnly,
      conditional: row.status === "Untriggered" || Boolean(row.stopOrderType),
    };
  }

  /* ------------------------------------------------- stops on the position */

  private static protectionId(symbol: string, positionIdx: number, kind: ProtectionIntent["kind"]): string {
    return `${symbol}:${positionIdx}:${kind}`;
  }

  private async protectionLeg(intent: ProtectionIntent): Promise<{ row: BybitPosition | null; positionIdx: 0 | 1 | 2 }> {
    const mode = await this.symbolPositionMode(intent.symbol);
    const positionIdx = BybitVenue.positionIdx(mode, intent.positionSide);
    const row = (await this.openPositions(intent.symbol)).find((item) => item.positionIdx === positionIdx && item.side === intent.positionSide && item.size > 0) ?? null;
    return { row, positionIdx };
  }

  private async placeProtection(intent: ProtectionIntent, beforeSend?: () => void): Promise<string> {
    let trigger: string;
    let positionIdx: 0 | 1 | 2;
    try {
      const rules = await this.marketRules(intent.symbol);
      if (!rules) throw new VenueRefusal(`no trading rules for ${intent.symbol}`);
      const tick = rules.priceStepText ?? String(rules.priceStep);
      trigger = onStep(intent.triggerPrice, tick, "nearest");
      if (Math.abs(Number(trigger) - intent.triggerPrice) > rules.priceStep * 1e-6) {
        throw new VenueRefusal(`trigger ${intent.triggerPrice} is not on the ${tick} tick`);
      }
      const leg = await this.protectionLeg(intent);
      if (!leg.row) throw new VenueRefusal(`no open ${intent.positionSide} position on ${intent.symbol}`);
      // The stop covers the whole position, so it must be the size that was confirmed.
      if (Math.abs(leg.row.size - intent.qty) > leg.row.size * 1e-9) {
        throw new VenueRefusal(`confirmed quantity ${intent.qty} differs from the current position size ${leg.row.size}`);
      }
      positionIdx = leg.positionIdx;
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`bybit: stop refused before sending — ${(error as Error).message}`, error);
    }
    await this.setTradingStop({
      symbol: intent.symbol,
      positionIdx,
      ...(intent.kind === "stop-loss" ? { stopLoss: trigger } : { takeProfit: trigger }),
    }, beforeSend);
    return BybitVenue.protectionId(intent.symbol, positionIdx, intent.kind);
  }

  /**
   * The stop or target as the position holds it. Resting when the position
   * carries this exact trigger; with a known identity, anything else reads as
   * gone (removed, replaced, or the position closed).
   */
  private async readProtection(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null> {
    const [rules, leg] = await Promise.all([this.marketRules(intent.symbol), this.protectionLeg(intent)]);
    const tolerance = (rules?.priceStep ?? 0) / 2 || Math.abs(intent.triggerPrice) * 1e-9;
    const held = leg.row ? (intent.kind === "stop-loss" ? leg.row.stopLoss : leg.row.takeProfit) : null;
    const algoId = expected?.algoId ?? BybitVenue.protectionId(intent.symbol, leg.positionIdx, intent.kind);
    if (held !== null && Math.abs(held - intent.triggerPrice) <= tolerance) {
      return { algoId, state: { status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 }, cancellable: true };
    }
    if (!expected) return null;
    return { algoId, state: { status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 }, cancellable: false };
  }

  private async cancelProtection(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void> {
    const leg = await this.protectionLeg(intent);
    if (!leg.row) return;
    await this.setTradingStop({
      symbol: intent.symbol,
      positionIdx: leg.positionIdx,
      ...(intent.kind === "stop-loss" ? { stopLoss: "0" } : { takeProfit: "0" }),
    });
    const after = await this.readProtection(intent, identity);
    if (after && after.state.status === "resting") throw new Error(`bybit: the ${intent.kind} on ${intent.symbol} is still set after removing it`);
  }
}

/** One instruments-info row as trading rules, or null for anything not a live USDT perpetual. */
export function parseRules(row: Record<string, unknown>): BybitRules | null {
  if (asText(row.contractType) !== "LinearPerpetual" || asText(row.quoteCoin) !== "USDT") return null;
  if (asText(row.status) && asText(row.status) !== "Trading") return null;
  const lot = rowOf(row.lotSizeFilter);
  const price = rowOf(row.priceFilter);
  const leverage = rowOf(row.leverageFilter);
  const qtyStepText = asText(lot.qtyStep);
  const priceStepText = asText(price.tickSize);
  const qtyStep = Number(qtyStepText);
  const priceStep = Number(priceStepText);
  if (!(qtyStep > 0) || !(priceStep > 0)) return null;
  return {
    symbol: asText(row.symbol),
    qtyStep,
    priceStep,
    qtyStepText,
    priceStepText,
    qtyStepMarketText: qtyStepText,
    minQty: asNumber(lot.minOrderQty) ?? qtyStep,
    minNotional: asNumber(lot.minNotionalValue),
    minNotionalValue: asNumber(lot.minNotionalValue),
    maxQty: asNumber(lot.maxOrderQty),
    maxMarketQty: asNumber(lot.maxMktOrderQty),
    minLeverage: asNumber(leverage.minLeverage) ?? 1,
    maxLeverage: asNumber(leverage.maxLeverage) ?? 1,
    leverageStep: asNumber(leverage.leverageStep) ?? 0.01,
  };
}
