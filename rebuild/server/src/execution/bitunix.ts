/**
 * Bitunix USDT-M futures.
 *
 * Four things here are not like the other venues, and each one costs money if
 * it is "tidied":
 *
 *  - **The signature is a double hash over an unseparated parameter block**:
 *    `sha256(sha256(nonce+timestamp+apiKey+Σkey+value+body).hex
 *    + secret).hex`. The inner digest is hashed as its own **hex text**.
 *  - **A close is addressed by `positionId`, not by symbol**, so
 *    a close cannot be sent without a venue read. `positionIdFor` retries three
 *    times with 250 ms × attempt and separates `absent` from `unreadable`:
 *    a failed read is never "no position".
 *  - **`qty` must sit on the pair's step**: an off-grid size is refused
 *    before anything is sent, never silently re-sized (the order ticket shows
 *    the rounded size first).
 *  - **Order lookup is a ladder**, not a GET: detail, pending,
 *    history in both `queryCanceled` values, then the **unfiltered** pending book
 *    — because a venue that silently ignores the id filter would otherwise look
 *    like absence.
 *
 * An order row states how much filled but not reliably at what price (`price` is
 * the price that was asked for, and a market order has none), so the average
 * comes from the order's own trades (`get_history_trades`); see `fillPrice`.
 *
 * The lists of open orders and of stops answer 10 rows unless asked for more,
 * and at most 100 a page, so every one of them goes through `everyRow`.
 */

import {
  asText,
  bitunixSignature,
  encodeQuery,
  firstNumber,
  firstOf,
  isSuccessStatus,
  type FetchLike,
  Transport,
  VenueHttpError,
} from "./wire.ts";
import { classifySubmit } from "./classify.ts";
import { gridAssert, plainDecimal } from "./format.ts";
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
  type KnownStepStop,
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

/** `10005` / `10006` are "slow down". */
const RATE_LIMIT_CODES = new Set([10005, 10006]);

/** `166` bytes of nonce, hex-encoded. */
function nonce(): string {
  const bytes = new Uint8Array(16);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }
  return Buffer.from(bytes).toString("hex");
}

export interface BitunixOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  /** `positionIdFor` retry count; 3 by default. */
  positionReadAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface BitunixInstrument {
  readonly symbol: string;
  readonly base: string;
  readonly qtyStep: number;
  readonly minQty: number;
  readonly minNotional: number;
  readonly maxLimitQty: number;
  readonly maxMarketQty: number;
  readonly priceStep: number;
  readonly maxLeverage: number | null;
}

type PositionLookup =
  | { kind: "id"; id: string }
  | { kind: "absent" }
  | { kind: "too-large"; rows: number; largest: number }
  | { kind: "unreadable"; why: string };

export class BitunixVenue implements VenueAdapter {
  readonly venue = "bitunix" as const;
  readonly label = "Bitunix";
  /** Bitunix attaches stops to the position (`tpsl/position/place_order`). */
  readonly protectionStyle = "position" as const;
  readonly stepStops: StepStops = {
    noClientIds: true,
    place: (request) => this.placeStepStop(request),
    read: (symbol, _clientId, sentAfter, known) => this.readStepStop(symbol, known, sentAfter),
    cancel: (symbol, orderId) => this.cancelStop(symbol, orderId),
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

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly transport: Transport;
  private readonly attempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  private readonly instrumentsBySymbol = new Map<string, BitunixInstrument>();
  private loading: Promise<void> | null = null;
  private hedgeConfirmed = false;

  constructor(apiKey: string, apiSecret: string, options: BitunixOptions = {}) {
    if (!apiKey || !apiSecret) throw new VenueRefusal("bitunix: apiKey and apiSecret are required");
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.attempts = Math.max(1, options.positionReadAttempts ?? 3);
    this.sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.transport = new Transport({
      venue: "bitunix",
      baseUrl: options.baseUrl ?? "https://fapi.bitunix.com",
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }

  /* ---------------------------------------------------------------- wire */

  /**
   * `call`. Market GETs with no body are unsigned and send only
   * `Content-Type`; everything else carries
   * `api-key`, `nonce`, `timestamp`, `sign`.
   */
  private async call(
    method: string,
    path: string,
    query: Record<string, unknown> = {},
    body?: unknown,
    beforeSend?: OrderRequest["beforeSend"],
  ): Promise<unknown> {
    const publicRead =
      method === "GET" &&
      body === undefined &&
      (path.startsWith("/api/v1/futures/market/") || path.startsWith("/api/spot/v1/market/"));

    const queryString = encodeQuery(query);
    const bodyString = body === undefined ? "" : JSON.stringify(body);
    let headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!publicRead) {
      const stamp = nonce();
      const timestamp = String(Date.now());
      headers = {
        "api-key": this.apiKey,
        nonce: stamp,
        timestamp,
        sign: bitunixSignature({
          apiKey: this.apiKey,
          apiSecret: this.apiSecret,
          nonce: stamp,
          timestamp,
          params: query,
          body: bodyString,
        }),
        "Content-Type": "application/json",
      };
    }

    const answer = await this.transport.json({
      method,
      path,
      query: queryString,
      body: bodyString || undefined,
      beforeSend,
      headers,
    });

    const envelope =
      answer.body && typeof answer.body === "object" && !Array.isArray(answer.body)
        ? (answer.body as Record<string, unknown>)
        : {};
    const code = Number(envelope.code);
    if (!isSuccessStatus(answer.status) || (answer.body !== null && Number.isFinite(code) && code !== 0)) {
      throw new VenueHttpError(
        `bitunix ${path}: ${asText(envelope.msg) || answer.text || `HTTP ${answer.status}`} (${
          envelope.code ?? answer.status
        })`,
        {
          status: answer.status,
          code: envelope.code === undefined ? undefined : String(envelope.code),
          bodyUnreadable: answer.bodyUnreadable === true,
          ...(RATE_LIMIT_CODES.has(code) ? { ambiguous: false } : {}),
        },
      );
    }
    if (answer.bodyUnreadable) {
      throw new VenueHttpError(`bitunix ${path}: unreadable body`, {
        status: answer.status,
        bodyUnreadable: true,
      });
    }
    return envelope.data;
  }

  /* ------------------------------------------------------------- census */

  /**
   * `instruments`: 500-row pages, deduped by symbol, a repeated
   * full page refuses the whole table, and the three hardcoded fallbacks are
   * `0.001` minQty, `1e-4` priceStep and `0.001` qtyStep.
   */
  private async ensureInstruments(): Promise<void> {
    if (this.instrumentsBySymbol.size) return;
    if (this.loading) return this.loading;
    const load = (async () => {
      const rows: unknown[] = [];
      const seen = new Set<string>();
      let truncated = false;
      for (let page = 0; page < 40; page += 1) {
        const data = await this.call("GET", "/api/v1/futures/market/trading_pairs", {
          skip: String(rows.length),
          limit: "500",
        });
        const pageRows = Array.isArray(data)
          ? data
          : Array.isArray((data as Record<string, unknown> | null)?.list)
            ? ((data as Record<string, unknown>).list as unknown[])
            : [];
        let added = 0;
        for (const row of pageRows) {
          const symbol = firstOf(row, ["symbol"]);
          if (!symbol || seen.has(symbol)) continue;
          seen.add(symbol);
          rows.push(row);
          added += 1;
        }
        if (pageRows.length > 500) break;
        if (added === 0) {
          if (pageRows.length === 500) truncated = true;
          break;
        }
        if (pageRows.length < 500) break;
      }
      if (truncated) {
        throw new Error(
          `bitunix trading_pairs is TRUNCATED at ${rows.length} pairs: a full 500-row page repeats itself when paged past, ` +
            `so the venue is serving one fixed slice of its catalogue. Refusing to publish a partial instrument table.`,
        );
      }
      for (const row of rows) {
        const record = (row ?? {}) as Record<string, unknown>;
        if (record.isApiSupported === false || String(record.isApiSupported ?? "").toLowerCase() === "false") {
          continue;
        }
        const status = firstOf(record, ["symbolStatus", "status"]).toUpperCase();
        if (status && status !== "OPEN") continue;
        const symbol = firstOf(record, ["symbol"]);
        if (!symbol) continue;
        // The same list carries USDC and coin-margined pairs (BTCUSD); this adapter trades and reads USDT margin only.
        const quote = firstOf(record, ["quote"]).toUpperCase();
        if (quote && quote !== "USDT") continue;

        const declaredQtyStep = firstNumber(record, ["quantityStep", "volumeStep", "tradeStep"]);
        const qtyDecimals = firstNumber(record, ["basePrecision", "quantityPrecision", "volumePrecision"]);
        const qtyStep =
          Number.isFinite(declaredQtyStep) && declaredQtyStep > 0
            ? declaredQtyStep
            : Number.isFinite(qtyDecimals)
              ? Number(`1e-${Math.round(qtyDecimals)}`)
              : firstNumber(record, ["minTradeVolume", "minVolume"], 0.001) || 0.001;

        const declaredPriceStep = firstNumber(record, ["priceStep", "tickSize"]);
        const priceDecimals = firstPricedDecimals(record);
        const priceStep =
          Number.isFinite(declaredPriceStep) && declaredPriceStep > 0
            ? declaredPriceStep
            : Number.isFinite(priceDecimals)
              ? Number(`1e-${Math.round(priceDecimals)}`)
              : 1e-4;

        this.instrumentsBySymbol.set(symbol, {
          symbol,
          base: firstOf(record, ["base", "baseCoin", "baseCurrency"]).toUpperCase(),
          qtyStep,
          minQty: firstNumber(record, ["minTradeVolume", "minVolume", "minQty"], qtyStep) || qtyStep,
          minNotional: firstNumber(record, ["minTradeUSDT", "minTradeAmount", "minNotional"], 0) || 0,
          maxLimitQty: firstNumber(record, ["maxLimitOrderVolume", "maxLimitVolume", "maxOrderVolume"], 0) || 0,
          maxMarketQty: firstNumber(record, ["maxMarketOrderVolume", "maxMarketVolume"], 0) || 0,
          priceStep,
          maxLeverage: firstNumber(record, ["maxLeverage"], Number.NaN) || null,
        });
      }
      if (!this.instrumentsBySymbol.size) throw new Error("bitunix: trading_pairs returned no instruments");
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
    return [...this.instrumentsBySymbol.values()].map((instrument) => ({
      symbol: instrument.symbol,
      base: instrument.base || undefined,
      qtyStep: instrument.qtyStep,
      priceStep: instrument.priceStep,
      minQty: instrument.minQty,
      minNotional: instrument.minNotional,
      maxQty: instrument.maxLimitQty || null,
      maxMarketQty: instrument.maxMarketQty || null,
      market: "futures",
    }));
  }

  async marketRules(symbol: string): Promise<MarketRules | null> {
    await this.ensureInstruments();
    const instrument = this.instrumentsBySymbol.get(symbol);
    if (!instrument) return null;
    return {
      symbol,
      qtyStep: instrument.qtyStep,
      priceStep: instrument.priceStep,
      minQty: instrument.minQty,
      minNotional: instrument.minNotional,
      marketQtyStep: instrument.qtyStep,
      marketMinQty: instrument.minQty,
      maxQty: instrument.maxLimitQty || null,
      maxMarketQty: instrument.maxMarketQty || null,
    };
  }

  /* -------------------------------------------------------- hedge mode */

  /**
   * Hedge mode check. The `why` fragments are three fixed strings; the outer
   * sentence wraps them.
   */
  async ensureHedgeMode(): Promise<void> {
    if (this.hedgeConfirmed) return;
    let why = "the venue did not name HEDGE for this account";
    try {
      const account = await this.call("GET", "/api/v1/futures/account", { marginCoin: "USDT" });
      const mode = positionModeOf(account);
      if (mode === "hedge") {
        this.hedgeConfirmed = true;
        return;
      }
      why =
        mode === "one-way"
          ? "the account is in ONE_WAY position mode — an opposite-side leg would NET against the main instead of hedging it, and it applies to every USDT-M pair on the account"
          : "the account row carried no recognisable positionMode";
    } catch (error) {
      why = (error as Error)?.message ?? String(error);
    }
    try {
      const rows = await this.pendingPositionRows();
      if (rows.length > 0 && rows.every((row) => firstOf(row, ["positionMode"]).toUpperCase() === "HEDGE")) {
        this.hedgeConfirmed = true;
        return;
      }
    } catch {
      // A failed positions read is not proof of anything; fall through to refuse.
    }
    throw new VenueRefusal(`bitunix: Hedge Mode was not established — ${why}`);
  }

  /* ------------------------------------------------------ account setup */

  async accountPositionMode(): Promise<AccountPositionMode> {
    return positionModeOf(await this.call("GET", "/api/v1/futures/account", { marginCoin: "USDT" }));
  }

  private async setPositionMode(mode: "hedge" | "one-way"): Promise<void> {
    if ((await this.accountPositionMode()) !== mode) {
      await this.call("POST", "/api/v1/futures/account/change_position_mode", {}, { positionMode: mode === "hedge" ? "HEDGE" : "ONE_WAY" });
    }
    this.hedgeConfirmed = false;
    const now = await this.accountPositionMode();
    if (now !== mode) throw new VenueOrderUnreadable(`bitunix: position mode reads ${now} after asking for ${mode}`);
  }

  private async leverageAndMargin(symbol: string): Promise<{ leverage: number; marginMode: string }> {
    const data = await this.call("GET", "/api/v1/futures/account/get_leverage_margin_mode", { symbol, marginCoin: "USDT" });
    const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
    return { leverage: firstNumber(row, ["leverage"], Number.NaN), marginMode: asText(row?.marginMode).toUpperCase() };
  }

  private async setMarginMode(symbol: string, mode: MarginMode): Promise<void> {
    const wire = mode === "isolated" ? "ISOLATION" : "CROSS";
    if ((await this.leverageAndMargin(symbol)).marginMode !== wire) {
      await this.call("POST", "/api/v1/futures/account/change_margin_mode", {}, { symbol, marginMode: wire, marginCoin: "USDT" });
    }
    if ((await this.leverageAndMargin(symbol)).marginMode !== wire) {
      throw new VenueOrderUnreadable(`bitunix: margin mode on ${symbol} did not change to ${mode}`);
    }
  }

  private async setLeverage(symbol: string, leverage: number): Promise<void> {
    await this.ensureInstruments();
    const max = this.instrumentsBySymbol.get(symbol)?.maxLeverage ?? null;
    if (!Number.isInteger(leverage) || leverage < 1 || (max !== null && leverage > max)) {
      throw new VenueRefusal(`bitunix: leverage ${leverage} is outside 1 to ${max ?? "the pair's maximum"} on ${symbol}`);
    }
    // Asked for only when it differs, so an account that already has it is never refused over open orders.
    if ((await this.leverageAndMargin(symbol)).leverage === leverage) return;
    await this.call("POST", "/api/v1/futures/account/change_leverage", {}, { symbol, leverage, marginCoin: "USDT" });
    if ((await this.leverageAndMargin(symbol)).leverage !== leverage) {
      throw new VenueOrderUnreadable(`bitunix: leverage on ${symbol} did not change to ${leverage}x`);
    }
  }

  /**
   * Bitunix has no read for what a key may do, so withdrawal permission is
   * unknown (`null`) and the account screen asks the person to confirm it is off.
   */
  private async verifyCredentials(): Promise<CredentialCheck> {
    await this.balances();
    return { canRead: true, canTrade: null, canWithdraw: null, notes: ["Bitunix does not report key permissions"] };
  }

  private static listOf(data: unknown, names: readonly string[]): Array<Record<string, unknown>> {
    if (data === null || data === undefined) return [];
    if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
    for (const name of names) {
      const value = (data as Record<string, unknown>)[name];
      if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
      if (value === null) return [];
    }
    throw new Error("bitunix: list response is unreadable");
  }

  private static leg(value: unknown): PositionSide | null {
    const text = asText(value).toUpperCase();
    return text.includes("LONG") || text === "BUY" ? "long" : text.includes("SHORT") || text === "SELL" ? "short" : null;
  }

  /**
   * Every row of a paged list. Without a `limit` Bitunix answers 10 rows, and
   * never more than 100, so a short list read as the whole one would make a
   * resting order or a stop look gone. A page that only repeats itself, or a
   * list that does not end, is refused rather than read as complete.
   */
  private async everyRow(path: string, query: Record<string, unknown>, names: readonly string[], idNames: readonly string[]): Promise<Array<Record<string, unknown>>> {
    const rows: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    let received = 0;
    for (let page = 0; page < 20; page += 1) {
      const data = await this.call("GET", path, { ...query, skip: String(received), limit: "100" });
      const list = BitunixVenue.listOf(data, names);
      if (!list.length) return rows;
      let added = 0;
      for (const row of list) {
        const id = firstOf(row, idNames);
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        rows.push(row);
        added += 1;
      }
      if (!added) throw new VenueOrderUnreadable(`bitunix: ${path} repeated a page, so the list cannot be read to its end`);
      received += list.length;
      const total = firstNumber(data, ["total"], 0);
      if (list.length < 100 && !(total > received)) return rows;
    }
    throw new VenueOrderUnreadable(`bitunix: ${path} has more than ${received} rows, so the list cannot be read to its end`);
  }

  private pendingStops(symbol?: string): Promise<Array<Record<string, unknown>>> {
    return this.everyRow("/api/v1/futures/tpsl/get_pending_orders", symbol ? { symbol } : {}, ["orderList", "list"], ["id", "orderId"]);
  }

  /**
   * Finished stops that match, from the last 500 on the pair. History only
   * grows, so unlike the open lists it is searched up to a point, not to its end.
   */
  private async pastStops(symbol: string, match: (row: Record<string, unknown>) => boolean): Promise<Array<Record<string, unknown>>> {
    for (let page = 0; page < 5; page += 1) {
      const list = BitunixVenue.listOf(await this.call("GET", "/api/v1/futures/tpsl/get_history_orders", {
        symbol, skip: String(page * 100), limit: "100",
      }), ["orderList", "list"]);
      const found = list.filter(match);
      if (found.length) return found;
      if (list.length < 100) break;
    }
    return [];
  }

  /**
   * Take one stop off. Whatever words a refusal uses, the waiting list says
   * whether the stop is still there: a stop that already fired or was already
   * removed is done, and one still waiting is a real failure.
   */
  private async cancelStop(symbol: string, orderId: string): Promise<void> {
    try {
      await this.call("POST", "/api/v1/futures/tpsl/cancel_order", {}, { symbol, orderId });
    } catch (error) {
      const waiting = await this.pendingStops(symbol).catch(() => null);
      if (!waiting || waiting.some((row) => firstOf(row, ["id", "orderId"]) === orderId)) throw error;
    }
  }

  /** Bitunix accepts a cancel before it takes effect, so the read after one is given a few tries. */
  private async settled(done: () => Promise<boolean>): Promise<boolean> {
    for (let attempt = 1; ; attempt += 1) {
      if (await done()) return true;
      if (attempt > 3) return false;
      await this.sleep(250 * attempt);
    }
  }

  /** The leg each open position id belongs to. Rows of stops name the position, not always the side. */
  private async legsByPosition(): Promise<Map<string, PositionSide>> {
    const out = new Map<string, PositionSide>();
    for (const row of await this.pendingPositionRows()) {
      const id = firstOf(row, ["positionId", "id"]);
      const leg = BitunixVenue.leg((row as Record<string, unknown> | null)?.side);
      if (id && leg) out.set(id, leg);
    }
    return out;
  }

  private async openOrders(symbol?: string): Promise<OpenOrder[]> {
    const plain = await this.everyRow("/api/v1/futures/trade/get_pending_orders", symbol ? { symbol } : {}, ["orderList", "list"], ["orderId", "id"]);
    const out: OpenOrder[] = plain.map((row) => ({
      symbol: asText(row.symbol), orderId: firstOf(row, ["orderId", "id"]), clientId: firstOf(row, ["clientId"]),
      side: asText(row.side).toUpperCase() === "SELL" ? "sell" as const : "buy" as const, positionSide: null,
      type: asText(row.orderType), qty: firstNumber(row, ["qty"], 0), price: firstNumber(row, ["price"], 0) || null,
      triggerPrice: null, reduceOnly: row.reduceOnly === true || asText(row.tradeSide).toUpperCase() === "CLOSE", conditional: false,
    }));
    const stops = await this.pendingStops(symbol);
    const legs = stops.length ? await this.legsByPosition().catch(() => new Map<string, PositionSide>()) : new Map<string, PositionSide>();
    for (const row of stops) {
      const leg = legs.get(firstOf(row, ["positionId"])) ?? null;
      out.push({
        symbol: asText(row.symbol), orderId: firstOf(row, ["id", "orderId"]), clientId: "",
        side: leg ? (leg === "long" ? "sell" : "buy") : asText(row.side).toUpperCase() === "SELL" ? "sell" : "buy",
        positionSide: leg ?? BitunixVenue.leg(row.side),
        type: "tpsl", qty: firstNumber(row, ["slQty", "tpQty"], 0), price: null,
        triggerPrice: firstNumber(row, ["slPrice", "tpPrice"], 0) || null, reduceOnly: true, conditional: true,
      });
    }
    return out;
  }

  private async cancelAll(symbol: string): Promise<void> {
    const open = await this.openOrders(symbol);
    if (open.some((row) => !row.conditional)) {
      await this.call("POST", "/api/v1/futures/trade/cancel_all_orders", {}, { symbol });
    }
    for (const row of open.filter((r) => r.conditional)) {
      await this.cancelStop(symbol, row.orderId);
    }
    let left: OpenOrder[] = [];
    if (!(await this.settled(async () => (left = await this.openOrders(symbol)).length === 0))) throw new Error(`bitunix: ${left.length} order(s) on ${symbol} are still open after cancel-all`);
  }

  /* -------------------------------------------------------------- stops */
  //
  // Bitunix stops carry no client id. A stop is ours when it sits on our
  // position with our trigger price; that is how a lost answer is resolved.
  //
  // A position holds one position-wide TP/SL order at most, so the stop-loss
  // takes that place (it covers the whole leg, whatever its size becomes) and
  // the target is an order of its own for the leg's size.

  private stopMatches(intent: ProtectionIntent, row: Record<string, unknown>, positionId: string | null): boolean {
    const field = intent.kind === "stop-loss" ? "slPrice" : "tpPrice";
    return asText(row.symbol) === intent.symbol && firstNumber(row, [field], -1) === intent.triggerPrice &&
      (positionId === null || firstOf(row, ["positionId"]) === positionId);
  }

  private async placeProtection(intent: ProtectionIntent, beforeSend?: () => void): Promise<string> {
    let trigger: string;
    let size: string;
    let positionId: string;
    try {
      await this.ensureInstruments();
      await this.ensureHedgeMode();
      const rules = this.instrumentsBySymbol.get(intent.symbol);
      if (!rules) throw new VenueRefusal(`no trading rules for ${intent.symbol}`);
      trigger = gridAssert(intent.triggerPrice, plainDecimal(rules.priceStep), "price", intent.symbol);
      const live = (await this.positions()).find((p) => p.symbol === intent.symbol && p.side === intent.positionSide);
      if (!live) throw new VenueRefusal(`no open ${intent.positionSide} position on ${intent.symbol}`);
      if (Math.abs(live.size - intent.qty) > live.size * 1e-12) {
        throw new VenueRefusal(`confirmed quantity ${intent.qty} differs from the current leg size ${live.size}`);
      }
      size = gridAssert(intent.qty, plainDecimal(rules.qtyStep), "size", intent.symbol);
      positionId = await this.positionIdFor(intent.symbol, intent.positionSide, intent.qty);
      // The answer to an earlier try may have been lost: this very stop, already waiting, is not sent twice.
      const sized = intent.kind === "stop-loss" ? "slQty" : "tpQty";
      const waiting = (await this.pendingStops(intent.symbol)).find((row) => this.stopMatches(intent, row, positionId) &&
        [0, intent.qty].includes(firstNumber(row, [sized], 0)));
      const id = firstOf(waiting, ["id", "orderId"]);
      if (id) return id;
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`bitunix: protection pre-submit refused — ${(error as Error).message}`, error);
    }
    const stop = intent.kind === "stop-loss";
    const body: Record<string, unknown> = stop
      ? { symbol: intent.symbol, positionId, slPrice: trigger, slStopType: "MARK_PRICE" }
      : { symbol: intent.symbol, positionId, tpPrice: trigger, tpQty: size, tpStopType: "MARK_PRICE", tpOrderType: "MARKET" };
    try {
      const data = await this.call("POST", stop ? "/api/v1/futures/tpsl/position/place_order" : "/api/v1/futures/tpsl/place_order", {}, body, beforeSend);
      const id = firstOf(data, ["orderId", "id"]);
      if (!id) throw new VenueSubmitError("ambiguous", "bitunix: stop acknowledgment omitted its id");
      return id;
    } catch (error) {
      throw classifySubmit("bitunix", error);
    }
  }

  /*
   * Stops for part of a leg (the Hedge bot's steps): a stop-loss with a
   * quantity on the position, sent as a market close when the mark reaches
   * it. They carry no client id, so the caller remembers each one it sent.
   */
  private async placeStepStop(request: StepStopRequest): Promise<string> {
    let body: Record<string, unknown>;
    try {
      await this.ensureInstruments();
      await this.ensureHedgeMode();
      const rules = this.instrumentsBySymbol.get(request.symbol);
      if (!rules) throw new VenueRefusal(`no trading rules for ${request.symbol}`);
      const positionId = await this.positionIdFor(request.symbol, request.positionSide, request.qty);
      body = {
        symbol: request.symbol, positionId,
        slPrice: gridAssert(request.triggerPrice, plainDecimal(rules.priceStep), "price", request.symbol),
        slQty: gridAssert(request.qty, plainDecimal(rules.qtyStep), "stop quantity", request.symbol),
        slStopType: "MARK_PRICE", slOrderType: "MARKET",
      };
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch(`bitunix: step stop pre-submit refused — ${(error as Error).message}`, error);
    }
    try {
      const data = await this.call("POST", "/api/v1/futures/tpsl/place_order", {}, body);
      const id = firstOf(data, ["orderId", "id"]);
      if (!id) throw new VenueSubmitError("ambiguous", "bitunix: step stop acknowledgment omitted its id");
      return id;
    } catch (error) {
      throw classifySubmit("bitunix", error);
    }
  }

  /**
   * A step stop is found by its id, or (when the answer to its placement was
   * lost) by its side, size and trigger price. The stop lists do not carry
   * the fill, so a triggered stop counts as its size filled at its trigger.
   */
  private async readStepStop(symbol: string, known?: KnownStepStop, sentAfter = 0): Promise<ClientIdLookup | null> {
    if (!known) return null;
    const legs = known.orderId ? null : await this.legsByPosition();
    // The rows name the position. A side is used only when the position is no longer open to ask.
    const onOurLeg = (row: Record<string, unknown>) =>
      (legs?.get(firstOf(row, ["positionId"])) ?? BitunixVenue.leg(row.side) ?? known.positionSide) === known.positionSide;
    // An older stop at the same price and size is not this one (a minute is allowed for the two clocks).
    const recent = (row: Record<string, unknown>) => !(sentAfter > 0) || firstNumber(row, ["ctime"], sentAfter) >= sentAfter - 60_000;
    const ours = (row: Record<string, unknown>) => known.orderId
      ? firstOf(row, ["id", "orderId"]) === known.orderId
      : asText(row.symbol) === symbol && onOurLeg(row) && recent(row) &&
        firstNumber(row, ["slPrice"], -1) === known.triggerPrice && firstNumber(row, ["slQty"], -1) === known.qty;
    const pick = (rows: Array<Record<string, unknown>>) => {
      const found = rows.filter(ours);
      if (found.length > 1) throw new VenueOrderUnreadable(`bitunix: more than one stop on ${symbol} matches a step stop`);
      return found[0] ?? null;
    };
    const pending = pick(await this.pendingStops(symbol));
    if (pending) return { orderId: firstOf(pending, ["id", "orderId"]), state: { status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
    const row = pick(await this.pastStops(symbol, ours));
    if (!row) return null;
    const fired = /TRIGGER|FILLED|EXECUTED|SUCCESS/.test(asText(row.status).toUpperCase());
    const orderId = firstOf(row, ["id", "orderId"]);
    return fired
      ? { orderId, state: { status: "filled", filledBase: known.qty, filledQuote: known.qty * known.triggerPrice, avgPrice: known.triggerPrice } }
      : { orderId, state: { status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 } };
  }

  private async readProtection(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null> {
    const pending = (await this.pendingStops(intent.symbol)).filter((row) =>
      expected ? firstOf(row, ["id", "orderId"]) === expected.algoId : this.stopMatches(intent, row, null));
    if (pending.length > 1) throw new VenueOrderUnreadable(`bitunix: more than one stop matches ${intent.clientId}`);
    if (pending.length === 1) {
      if (!this.stopMatches(intent, pending[0], null)) throw new VenueOrderUnreadable("bitunix: stop read contradicted the owned stop");
      return { algoId: firstOf(pending[0], ["id", "orderId"]), state: { status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 }, cancellable: true };
    }
    if (!expected) return null;
    const [row] = await this.pastStops(intent.symbol, (r) => firstOf(r, ["id", "orderId"]) === expected.algoId);
    if (!row) return null;
    const status = asText(row.status).toUpperCase();
    const fired = /TRIGGER|FILLED|EXECUTED|SUCCESS/.test(status);
    return { algoId: expected.algoId, state: { status: fired ? "filled" : "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 }, cancellable: false };
  }

  private async cancelProtection(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void> {
    await this.call("POST", "/api/v1/futures/tpsl/cancel_order", {}, { symbol: intent.symbol, orderId: identity.algoId });
    if (!(await this.settled(async () => (await this.readProtection(intent, identity))?.state.status !== "resting"))) throw new Error(`bitunix: stop on ${intent.symbol} is still live after cancel`);
  }

  /* ----------------------------------------------------------- positions */

  private async pendingPositionRows(): Promise<unknown[]> {
    const data = await this.call("GET", "/api/v1/futures/position/get_pending_positions", {
      includeSubAccounts: "false",
    });
    const rows = Array.isArray(data)
      ? data
      : Array.isArray((data as Record<string, unknown> | null)?.positionList)
        ? ((data as Record<string, unknown>).positionList as unknown[])
        : Array.isArray((data as Record<string, unknown> | null)?.list)
          ? ((data as Record<string, unknown>).list as unknown[])
          : null;
    if (!rows) {
      throw new Error(
        "bitunix: get_pending_positions returned an unreadable shape — refusing to read it as \"no open positions\". " +
          "A position this account holds must never be dropped because its envelope was not recognised.",
      );
    }
    return rows;
  }

  /**
   * `positionIdLookup` and `positionIdFor`.
   * Duplicate `positionId` across rows is `unreadable`, never one position.
   */
  private async positionIdLookup(symbol: string, side: PositionSide, qty: number): Promise<PositionLookup> {
    let data: unknown;
    try {
      data = await this.call("GET", "/api/v1/futures/position/get_pending_positions", {
        symbol,
        includeSubAccounts: "false",
      });
    } catch (error) {
      return { kind: "unreadable", why: (error as Error)?.message ?? String(error) };
    }
    const rows = Array.isArray(data)
      ? data
      : Array.isArray((data as Record<string, unknown> | null)?.positionList)
        ? ((data as Record<string, unknown>).positionList as unknown[])
        : Array.isArray((data as Record<string, unknown> | null)?.list)
          ? ((data as Record<string, unknown>).list as unknown[])
          : null;
    if (!rows) {
      return {
        kind: "unreadable",
        why: `get_pending_positions(${symbol}) returned an unreadable shape — refusing to conclude the symbol has no position id`,
      };
    }
    const found: Array<{ id: string; size: number }> = [];
    for (const row of rows) {
      const record = (row ?? {}) as Record<string, unknown>;
      if (firstOf(record, ["symbol"]) !== symbol) continue;
      const declared = String(record.side ?? record.positionSide ?? record.holdSide ?? "").toUpperCase();
      const leg: PositionSide | null =
        declared.includes("SHORT") || declared === "SELL"
          ? "short"
          : declared.includes("LONG") || declared === "BUY"
            ? "long"
            : null;
      if (!leg) {
        return { kind: "unreadable", why: `${symbol} position row has no readable side; refusing to choose a close target` };
      }
      if (leg !== side) continue;
      const id = firstOf(record, ["positionId", "id"]);
      if (!id) return { kind: "unreadable", why: `${symbol} ${side} position row has no positionId` };
      const size = Math.abs(firstNumber(record, ["qty", "positionAmt", "size", "volume"], 0));
      if (size > 0) found.push({ id, size });
    }
    if (!found.length) return { kind: "absent" };
    if (new Set(found.map((row) => row.id)).size !== found.length) {
      return { kind: "unreadable", why: `${symbol} ${side} position rows repeated a positionId` };
    }
    if (found.length === 1) {
      return qty <= found[0].size
        ? { kind: "id", id: found[0].id }
        : { kind: "too-large", rows: 1, largest: found[0].size };
    }
    const covering = found.filter((row) => row.size >= qty).sort((a, b) => b.size - a.size);
    return covering.length
      ? { kind: "id", id: covering[0].id }
      : { kind: "too-large", rows: found.length, largest: Math.max(...found.map((row) => row.size)) };
  }

  private async positionIdFor(symbol: string, side: PositionSide, qty: number): Promise<string> {
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new VenueSubmitError("rejected", `bitunix: ${symbol} ${side} close quantity is unreadable`);
    }
    let why = "";
    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      const result = await this.positionIdLookup(symbol, side, qty);
      if (result.kind === "id") return result.id;
      if (result.kind === "absent") {
        throw new VenueSubmitError(
          "rejected",
          `bitunix: close ${symbol} ${side} refused — bitunix: ${symbol} has no open ${side} leg — the venue's position list names none, ` +
            `so there is no positionId to close against; no order was submitted`,
        );
      }
      if (result.kind === "too-large") {
        const detail =
          result.rows > 1
            ? `is split across ${result.rows} venue positions; quantity ${qty} exceeds the largest exact row (${result.largest}). ` +
              `One order or TP/SL can target only one positionId. Close the split rows on Bitunix and disable Multi-Trade for this pair`
            : `has one venue position of size ${result.largest}; quantity ${qty} exceeds that exact row. Refresh the position before retrying`;
        throw new VenueSubmitError(
          "rejected",
          `bitunix: close ${symbol} ${side} refused — bitunix: ${symbol} ${side} ${detail}; no oversized order was submitted`,
        );
      }
      why = result.why;
      if (attempt < this.attempts) await this.sleep(250 * attempt);
    }
    throw new VenueSubmitError(
      "rejected",
      `bitunix: close ${symbol} ${side} refused — bitunix: the ${symbol} ${side} positionId could not be READ after ${this.attempts} attempts ` +
        `(${why}) — this is a failed read, not a statement that the leg is absent; no order was submitted`,
    );
  }

  /* -------------------------------------------------------------- orders */

  async placeOrder(request: OrderRequest): Promise<PlacedOrder> {
    await this.ensureInstruments();
    if (request.contracts !== undefined) {
      // Bitunix never reads `contracts`; sending it would be inventing a field.
      throw new VenueRefusal("bitunix: linear orders use base quantity; contracts are unsupported");
    }
    await this.ensureHedgeMode();
    const closing = request.closing === true || request.reduceOnly === true;
    const rules = this.instrumentsBySymbol.get(request.symbol);
    if (!rules) throw new VenueSubmitError("rejected", `bitunix: no trading rules for ${request.symbol}; nothing was sent`);
    let qty: string;
    try {
      qty = gridAssert(request.qty, plainDecimal(rules.qtyStep), `${request.type} quantity`, request.symbol);
      if (request.price !== undefined) gridAssert(request.price, plainDecimal(rules.priceStep), "price", request.symbol);
    } catch (error) {
      throw VenueSubmitError.beforeOrderDispatch((error as Error).message, error);
    }

    const body: Record<string, unknown> = {
      symbol: request.symbol,
      side: closing
        ? request.positionSide === "long"
          ? "BUY"
          : "SELL"
        : request.side.toUpperCase(),
      orderType: request.type.toUpperCase(),
      qty,
      tradeSide: closing ? "CLOSE" : "OPEN",
    };
    if (closing) {
      body.positionId = await this.positionIdFor(request.symbol, request.positionSide, request.qty);
      body.reduceOnly = true;
    }
    if (request.price !== undefined) body.price = plainDecimal(request.price);
    if (request.type === "limit") body.effect = request.postOnly ? "POST_ONLY" : "GTC";
    if (request.clientId) body.clientId = request.clientId;

    try {
      const data = await this.call("POST", "/api/v1/futures/trade/place_order", {}, body, request.beforeSend);
      const orderId = firstOf(data, ["orderId", "order_id", "id"]);
      if (!orderId) {
        throw new VenueSubmitError("ambiguous", "bitunix: successful place_order response omitted orderId");
      }
      return { orderId };
    } catch (error) {
      throw classifySubmit("bitunix", error);
    }
  }

  /** `cancelOrder`: `successList` must name the id; `failureList` throws. */
  async cancelOrder(symbol: string, orderId: string): Promise<void> {
    const data = await this.call("POST", "/api/v1/futures/trade/cancel_orders", {}, {
      symbol,
      orderList: [{ orderId }],
    });
    const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const failures = Array.isArray(record.failureList) ? record.failureList : [];
    const failure = failures.find((row) => firstOf(row, ["orderId", "id"]) === orderId);
    if (failure) {
      const message = firstOf(failure, ["errorMsg", "msg"]) || "venue rejected it";
      const code = (failure as Record<string, unknown>).errorCode;
      throw new Error(
        `bitunix: cancel ${orderId} failed: ${message}${code !== undefined ? ` (${code})` : ""}`,
      );
    }
    const successes = Array.isArray(record.successList) ? record.successList : [];
    if (!successes.some((row) => firstOf(row, ["orderId", "id"]) === orderId)) {
      throw new Error(`bitunix: cancel ${orderId} was not confirmed by the venue`);
    }
  }

  /** Orders that filled with no price to be found yet, and when that was first seen. */
  private readonly unpriced = new Map<string, number>();

  /**
   * The average price an order traded at: what the row states as its average,
   * else the order's own trades, else the limit price it was placed at. A
   * market order has no price of its own; until its trades are listed it reads
   * as unreadable (asked again next round) rather than as filled at zero. After
   * a minute the fill is passed on without a price, so that a position is not
   * left waiting for its stop.
   */
  private async fillPrice(symbol: string, orderId: string, row: Record<string, unknown>, filledBase: number): Promise<number> {
    let price = firstNumber(row, ["avgPrice", "dealAvgPrice", "averagePrice"], 0);
    if (!(price > 0)) {
      try {
        const trades = (await this.everyRow("/api/v1/futures/trade/get_history_trades", { symbol, orderId }, ["tradeList", "list"], ["tradeId", "id"]))
          .filter((trade) => firstOf(trade, ["orderId"]) === orderId);
        const qty = trades.reduce((sum, trade) => sum + num(trade.qty), 0);
        const quote = trades.reduce((sum, trade) => sum + num(trade.qty) * num(trade.price), 0);
        if (qty > 0 && Math.abs(qty - filledBase) <= filledBase * 1e-9) price = quote / qty;
      } catch {
        // The price the row names is used below, when it names one.
      }
    }
    if (!(price > 0)) price = firstNumber(row, ["price"], 0);
    if (price > 0) {
      this.unpriced.delete(orderId);
      return price;
    }
    const since = this.unpriced.get(orderId) ?? Date.now();
    this.unpriced.set(orderId, since);
    if (Date.now() - since < 60_000) throw new VenueOrderUnreadable(`bitunix: order ${orderId} filled, but its price is not listed yet`);
    return 0;
  }

  /** `parseFuturesOrder`: the size filled is the row's own total, the price comes from `fillPrice`. */
  private async parseOrder(symbol: string, orderId: string, row: unknown): Promise<OrderState> {
    const record = (row ?? {}) as Record<string, unknown>;
    if (record.symbol !== undefined && record.symbol !== symbol) {
      throw new VenueOrderUnreadable("bitunix: exact order row contradicts its requested symbol");
    }
    const state = String(record.status ?? record.orderStatus ?? "").toUpperCase();
    const live = new Set(["NEW", "NEW_", "INIT", "PENDING", "UNFILLED", "LIVE", "OPEN", "SUBMITTED"]);
    const terminal = new Set([
      "CANCELED",
      "CANCELLED",
      "PART_FILLED_CANCELED",
      "EXPIRED",
      "REJECTED",
      "FAILED",
      "CLOSED",
      "DELETED",
    ]);
    const status: OrderState["status"] =
      state === "FILLED" || state === "FILL_COMPLETED"
        ? "filled"
        : state === "PART_FILLED" || state === "PARTIALLY_FILLED"
          ? "partial"
          : live.has(state)
            ? "resting"
            : terminal.has(state)
              ? "gone"
              : (() => {
                  throw new VenueOrderUnreadable(
                    `bitunix: order ${orderId} (${symbol}) returned an unrecognised status ${JSON.stringify(state || "<empty>")} — ` +
                      `refusing to read it as gone. It stays tracked and unverified rather than being re-placed.`,
                  );
                })();
    const filledBase = firstNumber(
      record,
      ["tradeQty", "dealVolume", "cumQty", "filledQty", "executedQty"],
      0,
    );
    const orderQty = firstNumber(record, ["qty"]);
    const orderPrice = firstNumber(record, ["price"]);
    const filledBaseStated = ["tradeQty", "dealVolume", "cumQty", "filledQty", "executedQty"].some((name) => {
      const value = record[name];
      return (
        (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
        Number.isFinite(Number(value))
      );
    });
    if ((status === "filled" || status === "partial") && !(filledBase > 0)) {
      throw new VenueOrderUnreadable(
        `bitunix: ${status} order ${orderId} has no indexed fills yet`,
      );
    }
    const avgPrice = filledBase > 0 ? await this.fillPrice(symbol, orderId, record, filledBase) : firstNumber(record, ["price"], 0);
    return {
      status,
      filledBase,
      filledQuote: filledBase * avgPrice,
      avgPrice,
      ...(Number.isFinite(orderQty) && orderQty > 0 ? { orderQty } : {}),
      ...(Number.isFinite(orderPrice) && orderPrice > 0 ? { orderPrice } : {}),
      ...(filledBaseStated ? { filledBaseStated: true } : {}),
    };
  }

  /**
   * `getOrder`: four stages in order, and absence is only
   * concluded when the id-filtered reads succeeded and none matched.
   */
  async getOrder(symbol: string, orderId: string): Promise<OrderState | null> {
    let lastError: unknown = null;
    let contradiction = false;

    try {
      const data = await this.call("GET", "/api/v1/futures/trade/get_order_detail", { orderId });
      const row = Array.isArray(data)
        ? data[0]
        : (data as Record<string, unknown> | null)?.order ?? data;
      if (row) {
        const echoed = firstOf(row, ["orderId", "order_id", "id"]);
        if (echoed !== orderId) {
          throw new VenueOrderUnreadable(`detail returned order ${echoed || "<missing>"} instead of ${orderId}`);
        }
        return await this.parseOrder(symbol, orderId, row);
      }
    } catch (error) {
      if (error instanceof VenueOrderUnreadable) throw error;
      lastError = error;
    }

    let pendingReadSucceeded = false;
    try {
      const data = await this.call("GET", "/api/v1/futures/trade/get_pending_orders", {
        symbol,
        orderId,
      });
      const rows = Array.isArray(data)
        ? data
        : ((data as Record<string, unknown> | null)?.orderList as unknown[]) ??
          ((data as Record<string, unknown> | null)?.list as unknown[]) ??
          [];
      const match = rows.find((row) => firstOf(row, ["orderId", "order_id", "id"]) === orderId);
      if (match) return await this.parseOrder(symbol, orderId, match);
      if (rows.length) {
        throw new VenueOrderUnreadable(`pending query returned other orders instead of ${orderId}`);
      }
      pendingReadSucceeded = true;
    } catch (error) {
      if (error instanceof VenueOrderUnreadable) throw error;
      lastError = error;
    }

    let historyStages = 0;
    for (const queryCanceled of ["false", "true"]) {
      try {
        const data = await this.call("GET", "/api/v1/futures/trade/get_history_orders", {
          symbol,
          orderId,
          queryCanceled,
        });
        const rows = Array.isArray(data)
          ? data
          : ((data as Record<string, unknown> | null)?.orderList as unknown[]) ??
            ((data as Record<string, unknown> | null)?.list as unknown[]) ??
            [];
        const match = rows.find((row) => firstOf(row, ["orderId", "order_id", "id"]) === orderId);
        if (match) return await this.parseOrder(symbol, orderId, match);
        if (rows.length) {
          throw new VenueOrderUnreadable(`history query returned other orders instead of ${orderId}`);
        }
        historyStages += 1;
      } catch (error) {
        if (error instanceof VenueOrderUnreadable) {
          contradiction = true;
          lastError = error;
          continue;
        }
        lastError = error;
      }
    }

    if (pendingReadSucceeded && historyStages === 2 && !contradiction) {
      // One last look at the UNFILTERED book: a venue that silently ignores the
      // filter would otherwise look like absence.
      const rows = await this.call("GET", "/api/v1/futures/trade/get_pending_orders", {
        skip: "0",
        limit: "100",
      });
      const list = Array.isArray(rows)
        ? rows
        : ((rows as Record<string, unknown> | null)?.orderList as unknown[]) ??
          ((rows as Record<string, unknown> | null)?.list as unknown[]) ??
          [];
      const match = list.find((row) => firstOf(row, ["orderId", "order_id", "id"]) === orderId);
      if (match) return await this.parseOrder(symbol, orderId, match);
      return null;
    }
    throw new Error(
      `bitunix: clientId-style lookup for ${orderId} is unreadable (${
        (lastError as Error)?.message ?? "lookup failed"
      })`,
    );
  }

  /**
   * The order carrying this client id.
   *
   * Three id-filtered books, in this order — open, filled history, cancelled
   * history — and absence only when all three were read and none matched. Each
   * read is asked to filter by `clientId`; a page that comes back carrying *other*
   * orders is a contradiction, not a miss, because a venue that silently ignores
   * the filter would otherwise look exactly like an order that was never placed.
   *
   * The unfiltered book is the last check: an order the filtered reads
   * could not see but the open book still holds is live, and a caller that read
   * the empty pages as absence would duplicate it.
   *
   * Not implemented: a paged
   * cancelled-history walk a *close* order needs because duplicating one flips a
   * position. It requires the order's durable mint time, which the adapter
   * interface does not pass, so a contradiction here is raised rather than
   * proved absent, which is the safe answer when the read cannot conclude.
   */
  async getOrderByClientId(symbol: string, clientId: string): Promise<ClientIdLookup | null> {
    const stages = [
      { path: "/api/v1/futures/trade/get_pending_orders", query: {}, label: "the open-order read" },
      {
        path: "/api/v1/futures/trade/get_history_orders",
        query: { queryCanceled: "false" },
        label: "the order history read",
      },
      {
        path: "/api/v1/futures/trade/get_history_orders",
        query: { queryCanceled: "true" },
        label: "the cancelled-order history read",
      },
    ] as const;

    let cleared = 0;
    let contradiction: string | null = null;
    let lastError: unknown = null;

    const rowsOf = (data: unknown): unknown[] =>
      Array.isArray(data)
        ? data
        : ((data as Record<string, unknown> | null)?.orderList as unknown[]) ??
          ((data as Record<string, unknown> | null)?.list as unknown[]) ??
          [];

    for (const stage of stages) {
      try {
        const data = await this.call("GET", stage.path, {
          symbol,
          clientId,
          ...stage.query,
        });
        const rows = rowsOf(data);
        const match = rows.find((row) => firstOf(row, ["clientId", "clientOid", "client_id"]) === clientId);
        if (!match) {
          if (rows.length) {
            contradiction = `${stage.label} did not filter by the order's own id (it returned other orders)`;
            throw new Error(`${stage.path} returned other orders instead of clientId ${clientId}`);
          }
          cleared += 1;
          continue;
        }
        const orderId = firstOf(match, ["orderId", "order_id", "id"]);
        if (!orderId) throw new VenueOrderUnreadable("matching row omitted orderId");
        return { orderId, state: await this.parseOrder(symbol, orderId, match) };
      } catch (error) {
        if (error instanceof VenueOrderUnreadable) throw error;
        lastError = error;
      }
    }

    if (contradiction) {
      throw new Error(
        `bitunix: clientId ${clientId} is unreadable (its identity is contradictory: ${contradiction})`,
      );
    }
    if (cleared === stages.length) {
      const data = await this.call("GET", "/api/v1/futures/trade/get_pending_orders", {
        skip: "0",
        limit: "100",
      });
      const match = rowsOf(data).find(
        (row) => firstOf(row, ["clientId", "clientOid", "client_id"]) === clientId,
      );
      if (match) {
        const orderId = firstOf(match, ["orderId", "order_id", "id"]);
        if (!orderId) throw new VenueOrderUnreadable("matching unfiltered pending row omitted orderId");
        return { orderId, state: await this.parseOrder(symbol, orderId, match) };
      }
      return null;
    }
    throw new Error(
      `bitunix: clientId ${clientId} is unreadable (${
        (lastError as Error)?.message ?? "lookup failed"
      })`,
    );
  }

  /* ------------------------------------------------------------ account */

  /** Closes since `since`, from the position history. */
  async closedTrades(since: number): Promise<ClosedTrade[]> {
    const out: ClosedTrade[] = [];
    for (let page = 0; page < 20; page += 1) {
      const data = (await this.call("GET", "/api/v1/futures/position/get_history_positions", {
        startTime: since, endTime: Date.now(), skip: page * 100, limit: 100,
      })) as Record<string, unknown> | null;
      const rows = Array.isArray(data?.positionList) ? (data.positionList as Record<string, unknown>[]) : null;
      if (!rows) throw new Error("bitunix: position history is unreadable");
      for (const row of rows) {
        const declared = String(row.side ?? "").toUpperCase();
        out.push({
          symbol: String(row.symbol ?? "").toUpperCase(), side: declared.includes("SHORT") || declared === "SELL" ? "short" : "long",
          qty: num(row.closeQty) || num(row.maxQty), entry: num(row.entryPrice) || null, exit: num(row.closePrice) || null,
          pnl: num(row.realizedPNL), leverage: num(row.leverage) || null, orderId: String(row.positionId ?? ""),
          closedAt: num(row.mtime) || num(row.ctime) || null,
        });
      }
      if (rows.length < 100) break;
    }
    return newestSince(out, since);
  }

  async positions(): Promise<Position[]> {
    const rows = await this.pendingPositionRows();
    const positions: Position[] = [];
    for (const row of rows) {
      const record = (row ?? {}) as Record<string, unknown>;
      const symbol = firstOf(record, ["symbol"]);
      if (!symbol) continue;
      const size = firstNumber(record, ["qty", "positionAmt", "size", "volume"], 0);
      if (size === 0) continue;
      const declared = String(record.side ?? record.positionSide ?? record.holdSide ?? "").toUpperCase();
      const side: PositionSide =
        declared.includes("SHORT") || declared === "SELL" || size < 0 ? "short" : "long";
      positions.push({
        symbol,
        side,
        size: Math.abs(size),
        avgEntry: firstNumber(record, ["avgOpenPrice", "openPrice", "avgPrice", "entryPrice"], 0),
        leverage: firstNumber(record, ["leverage"], Number.NaN) || null,
      });
    }
    return positions;
  }

  /** `accountUsage`. */
  async balances(): Promise<AccountUsage> {
    const data = await this.call("GET", "/api/v1/futures/account", { marginCoin: "USDT" });
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== "object") {
      return { equityUsd: null, walletBalanceUsd: null, marginUsedUsd: null, marginUsedPct: null };
    }
    const record = row as Record<string, unknown>;
    const available = firstNumber(record, ["available"]);
    const frozen = firstNumber(record, ["frozen"]);
    const margin = firstNumber(record, ["margin"]);
    const crossPnl = firstNumber(record, ["crossUnrealizedPNL"]);
    const isolatedPnl = firstNumber(record, ["isolationUnrealizedPNL"]);
    const wallet =
      Number.isFinite(available) && Number.isFinite(frozen) && Number.isFinite(margin)
        ? available + frozen + margin
        : null;
    const declaredEquity = firstNumber(record, ["equity", "accountEquity", "totalEquity"]);
    const derived =
      wallet !== null && Number.isFinite(crossPnl) && Number.isFinite(isolatedPnl)
        ? wallet + crossPnl + isolatedPnl
        : null;
    const equity = Number.isFinite(declaredEquity)
      ? declaredEquity
      : derived !== null
        ? derived
        : Number.isFinite(available)
          ? available + (frozen || 0) + (margin || 0) + (crossPnl || 0) + (isolatedPnl || 0)
          : null;
    const used = Number.isFinite(margin) || Number.isFinite(frozen) ? (margin || 0) + (frozen || 0) : null;
    return {
      equityUsd: equity,
      walletBalanceUsd: wallet,
      marginUsedUsd: used,
      marginUsedPct: used !== null && equity !== null && equity > 0 ? (used / equity) * 100 : null,
    };
  }
}

function firstPricedDecimals(record: Record<string, unknown>): number {
  for (const name of ["quotePrecision", "pricePrecision"]) {
    const value = record[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return Number.NaN;
}

/** The account row's own position-mode words. */
function positionModeOf(row: unknown): "hedge" | "one-way" | "unknown" {
  const record = Array.isArray(row) ? row[0] : row;
  if (!record || typeof record !== "object") return "unknown";
  for (const name of ["positionMode", "posMode", "holdMode", "positionType"]) {
    const value = (record as Record<string, unknown>)[name];
    if (typeof value === "string" && value) {
      return /hedge|both.?side|dual/i.test(value) ? "hedge" : /one.?way|single|net/i.test(value) ? "one-way" : "unknown";
    }
  }
  return "unknown";
}
