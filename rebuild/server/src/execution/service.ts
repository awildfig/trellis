/**
 * The execution service: the layer between a route and a venue adapter.
 *
 * An adapter on its own only proves the wire. This layer resolves the account,
 * reads the key store, honours the host override an operator actually uses, and
 * carries a submit past a lost answer:
 *
 *   - the base host per venue comes from `TRELLIS_<VENUE>_REST`, falling back
 *     to the venue's own host. That is how a demo host, or a fake venue in
 *     tests, is selected;
 *   - credentials come from the key store by account id, never from the
 *     settings document;
 *   - the size a caller asks for is restated in the venue's own number policy
 *     before the plan is shown, and the text the plan shows is the text the
 *     venue receives;
 *   - a submit is held by its client id before it is sent and only released on
 *     a definite answer. An ambiguous answer is resolved by looking the client
 *     id up, never by sending a second order;
 *   - an acknowledged order is read back once. An ack that no read can confirm
 *     is a failure, not a success with a missing detail.
 *
 * The service owns no product policy about *whether* to trade. It knows how to
 * price, send, hold and reconcile; the caller decides what to send.
 */

import {
  createVenue,
  decimalCountOfStep,
  gridAssert,
  stepFloor,
  stepNearest,
  nearestLot,
  plainDecimal,
  precisionRender,
  ExecutionRefusal,
  type AccountPositionMode,
  type OrderRequest,
  type OrderState,
  type OrderType,
  type Position,
  type PositionSide,
  type ProtectionKind,
  type ProtectionSlot,
  type Side,
  type VenueAdapter,
  type VenueId,
  VenueSubmitError,
} from "./index.ts";
import { onStep } from "./bybit.ts";
import { classifySubmit } from "./classify.ts";
import {
  armPositionResult, binanceLegacyCollision, bitgetTerminalRepair, canRecheckWeexTerminalPair, checkPositionResult,
  checkWeexTerminalDetail, FreshSubmitArmFailure, heldWeexTerminalPrecisionLost, holdSubmit, positionSlot, PositionResultArmError,
  reconcileBitgetCachedProgress, releaseUnusedFreshSubmit, releaseSubmit, roundedWeexPinnedReceipt, settlePositionResult,
  verifySubmit, weexLegacyProgressFloor, weexProgressBeyondLegacyFloor, type HeldSubmit,
} from "./holds.ts";
import {
  binanceProgressAboveTerminal, bitgetSavedPair, consistentPositionQuantity, finalPositionFill, matchesBinanceTerminal, matchesBitgetTerminal,
  positionFillProven, positionReadAmounts, positionReadProven, samePositionFill, validPositionEntry, validPositionProgress,
  type BookPositionEntry, type PositionEntryFill, type PositionEntryOwner, type PositionEntryReceipt,
  type PositionEntryResult, type PositionEntryTerms, type VerifyBookedPositionEntry,
} from "./position-entry.ts";
import { compareNonnegativeDecimals } from "./format.ts";
import { matchingWeexOwnership } from "./position-order-read.ts";
import type { PositionOrderRead } from "./types.ts";
import { newProtectionId, protectionCapability, ProtectionOrders } from "./protection.ts";
import { createWeexPublicData, weexPublicBaseUrl } from "./weex-public.ts";
import type { WeexMarketData } from "./weex.ts";
import type { AsterSigner } from "./aster.ts";
import { createAsterSigner } from "./aster-signer.ts";
import {
  AccountKeyError, AccountStore, unknownAccountMessage, type AccountCredentials, type AccountStoreFile, type StoredAccount,
} from "../state/account-store.ts";

/** `TRELLIS_<VENUE>_REST`, one per venue. */
export const VENUE_REST_ENV: Readonly<Record<VenueId, string>> = {
  aster: "TRELLIS_ASTER_REST",
  binance: "TRELLIS_BINANCE_REST",
  bitget: "TRELLIS_BITGET_REST",
  bitunix: "TRELLIS_BITUNIX_REST",
  bybit: "TRELLIS_BYBIT_REST",
  blofin: "TRELLIS_BLOFIN_REST",
  weex: "TRELLIS_WEEX_REST",
};

/**
 * The number policy each adapter applies, by venue.
 * Two of the four round a size the venue would otherwise receive differently,
 * and those two are the reason the plan exists.
 */
export const VENUE_NUMBER_POLICY: Readonly<Record<VenueId, string>> = {
  aster: "grid-assert",
  binance: "grid-assert",
  bitget: "grid-assert",
  bitunix: "grid-assert",
  bybit: "step-floor",
  blofin: "nearest-lot",
  weex: "grid-assert",
};

/** A staged number: the value that will be sent and the exact text for it. */
export interface StagedNumber {
  readonly value: number;
  readonly text: string;
  /** True when the policy moved the caller's number. */
  readonly changed: boolean;
  readonly note: string | null;
}

/** The priced ticket. Nothing here has been sent. */
export interface OrderPlan {
  readonly venue: VenueId;
  readonly label: string;
  readonly accountId: string;
  readonly symbol: string;
  readonly side: Side;
  readonly positionSide: PositionSide;
  readonly type: OrderType;
  readonly qty: number;
  readonly wireQty: string | null;
  readonly price: number | null;
  readonly wirePrice: string | null;
  readonly notional: number | null;
  readonly numberPolicy: string;
  readonly reduceOnly: boolean;
  readonly postOnly: boolean;
  readonly clientId: string;
  readonly protection?: {
    readonly kind: ProtectionKind;
    readonly triggerPrice: number;
    readonly wireTriggerPrice: string;
    readonly closePosition: true;
  };
}

/** One reconciled order: the venue's own state, plus the leg it affects. */
export interface Reconciliation {
  readonly orderId: string;
  readonly symbol: string;
  readonly positionSide: PositionSide;
  readonly state: OrderState;
  /** True when the venue proved the order absent (a `null` read, never a failed one). */
  readonly absent: boolean;
  readonly position: Position | null;
}

export interface SubmittedOrder {
  readonly orderId: string;
  readonly clientId: string;
  readonly reconciliation: Reconciliation;
}

export { ExecutionRefusal };

export class PositionEntryUnbooked extends ExecutionRefusal {
  readonly receipt: PositionEntryReceipt;

  constructor(receipt: PositionEntryReceipt, error: unknown) {
    super(502, `${receipt.venue}: order ${receipt.orderId} (client ${receipt.clientId}) filled but unbooked: ` +
      ((error as Error)?.message ?? String(error)), { held: true });
    this.receipt = receipt;
  }
}

function verifiedOrderId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function positionMarket(context: string): string {
  const separator = context.lastIndexOf(":");
  return separator < 0 ? "futures" : context.slice(separator + 1).toLowerCase();
}

function unreconciledLegacyQuantity(clientId: string, orderId: string | undefined): ExecutionRefusal {
  return new ExecutionRefusal(502, `Order ${orderId} (client ${clientId}): the older terminal receipt lacks exact executed quantity. ` +
    "The fresh amount cannot be reconciled with the saved receipt. Reservation retained.", { held: true });
}

function unreconciledWeexQuote(clientId: string, orderId: string | undefined): ExecutionRefusal {
  return new ExecutionRefusal(502, `WEEX order ${orderId} (client ${clientId}): the older receipt lacks exact execution provenance. ` +
    "Reconciliation requires the original executed quantity and quote, or an execution average with proof the quote was absent. " +
    "Reservation retained.", { held: true });
}

function unreconciledWeexProgress(clientId: string, orderId: string | undefined): ExecutionRefusal {
  return new ExecutionRefusal(502, `WEEX order ${orderId} (client ${clientId}): the older partial fill lacks exact executed quantity. ` +
    "The current amount does not prove progress beyond the saved rounding range. Reservation retained.", { held: true });
}

function contradictoryWeexTerminals(held: HeldSubmit): ExecutionRefusal {
  return new ExecutionRefusal(502,
    `WEEX order ${held.orderId} (client ${held.clientId}): the saved terminal receipts disagree or lack matching order ownership. ` +
    "Reconcile the original executed amounts for this order and side. Reservation retained.", { held: true });
}

function positionProgress(state: OrderState) {
  if (state.filledBaseStated === false || state.filledBase <= 0) return {};
  const execution = positionReadAmounts(state);
  return {
    observedBase: state.filledBase,
    ...(execution ? { observedBaseText: execution.base } : {}),
    ...(execution?.quote ? { observedQuoteText: execution.quote } : {}),
  };
}

function guardedSend(beforeSend?: () => void): OrderRequest["beforeSend"] {
  if (!beforeSend) return undefined;
  return () => {
    try {
      beforeSend();
    } catch (error) {
      throw new VenueSubmitError("rejected", (error as Error)?.message ?? String(error), error);
    }
  };
}

function orderRequest(plan: OrderPlan, beforeSend?: () => void): OrderRequest {
  return {
    symbol: plan.symbol,
    side: plan.side,
    positionSide: plan.positionSide,
    type: plan.type,
    qty: plan.qty,
    ...(plan.price !== null ? { price: plan.price } : {}),
    ...(plan.reduceOnly ? { reduceOnly: true, closing: true } : {}),
    ...(plan.postOnly ? { postOnly: true } : {}),
    clientId: plan.clientId,
    ...(beforeSend ? { beforeSend: guardedSend(beforeSend) } : {}),
  };
}

export interface ExecutionServiceOptions {
  readonly accounts: AccountStore;
  /** Beside the data file: the hold and the store's sibling files live there. */
  readonly dataFile: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /**
   * The caller's budget for one venue request. Every request gets the
   * caller's timeout **plus** a fixed 5000 ms, and the deadline
   * releases the waiter rather than cancelling the venue's work.
   */
  readonly requestTimeoutMs?: number;
  /** Test seam; the real transport is the platform `fetch`. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const VENUE_TIMEOUT_HEADROOM_MS = 5_000;

type KnownPositionMode = Exclude<AccountPositionMode, "unknown">;
type PositionModeSnapshot = {
  mode: AccountPositionMode;
  changed: { from: KnownPositionMode | null; to: KnownPositionMode } | null;
};

type UnavailablePositionMode = { kind: "keyless" | "unsupported" };
type PositionModeRead = UnavailablePositionMode | ({ kind: "binance" } & PositionModeSnapshot);
type PositionModeBinding = UnavailablePositionMode | {
  kind: "binance";
  account: StoredAccount;
  file: AccountStoreFile;
  binding: string;
};
const UNKNOWN_POSITION_MODE: PositionModeSnapshot = { mode: "unknown", changed: null };

interface PositionModeSession {
  readonly binding: string;
  readonly read: () => Promise<AccountPositionMode>;
  lastVerified: KnownPositionMode | null;
  pending?: Promise<PositionModeSnapshot>;
}

/** `TR<bot>-<kind>-<base36 ms>-<10 base36 chars>`, capped at 32. Ids made before the rename
 *  start with `LQ` and are still accepted wherever an id is read back. */
export function mintClientId(kind: string, botId = 0, now = Date.now()): string {
  const stamp = now.toString(36);
  const random = BigInt(`0x${randomHex(6)}`).toString(36).padStart(10, "0");
  const safeKind = String(kind || "en").replace(/[^a-zA-Z0-9]/g, "").toLowerCase() || "x";
  const id = `TR${botId}-${safeKind}-${stamp}-${random}`;
  if (id.length > 32) {
    throw new ExecutionRefusal(400, `order client id is too long (${id.length}/32): ${id}`);
  }
  return id;
}

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  // A client id only has to be unique per slot, and this is called once per
  // order, so the platform generator is enough; no dependency is pulled in.
  globalThis.crypto.getRandomValues(buffer);
  return [...buffer].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Restate one number in the venue's published policy.
 *
 * This deliberately duplicates the adapter's *publish* rule rather than calling
 * into it, because the plan has to show the operator what will be sent before
 * anything is sent. The test asserts the two agree by comparing this text with
 * what the venue's ledger received, so a drift between plan and wire fails
 * loudly instead of quietly resizing an order.
 */
export function stageNumber(options: {
  venue: VenueId;
  value: number;
  what: "quantity" | "price";
  symbol: string;
  step: number;
  stepText?: string;
  dp?: number;
}): StagedNumber {
  const { venue, value, what, symbol, step } = options;
  const policy = VENUE_NUMBER_POLICY[venue];
  const stepText = options.stepText ?? String(step);

  if (policy === "grid-assert") {
    // The strictest policy: assert the grid, snap only a float artefact, and
    // refuse a real off-grid number rather than sending a different size.
    let text: string;
    try {
      text = gridAssert(value, stepText, what, symbol);
    } catch {
      // A typed number off the pair's step is rounded here, where the preview
      // shows it, so the adapter (which refuses off-grid numbers) never sees
      // one. A size rounds down, so an order is never bigger than asked; a
      // price rounds to the nearest tick.
      const stepNumber = Number(stepText);
      const dp = decimalCountOfStep(stepNumber);
      const snapped = what === "quantity" ? stepFloor(stepNumber, dp, value) : stepNearest(stepNumber, dp, value);
      if (!(snapped > 0)) {
        throw new ExecutionRefusal(400, `${venue}: ${what} ${value} is smaller than one ${stepText} step on ${symbol}. Nothing was sent.`);
      }
      try {
        text = gridAssert(snapped, stepText, what, symbol);
      } catch (error) {
        throw new ExecutionRefusal(400, (error as Error)?.message ?? String(error));
      }
      return {
        value: Number(text), text, changed: true,
        note: `${venue}: ${what} ${value} rounded to ${text}; ${symbol} trades in steps of ${stepText}`,
      };
    }
    return { value: Number(text), text, changed: Number(text) !== value, note: null };
  }
  if (policy === "precision-render") {
    const dp = options.dp ?? decimalCountOfStep(step);
    const rendered = precisionRender(value, dp, { step, what, symbol });
    if (!rendered.ok) throw new ExecutionRefusal(409, rendered.note ?? `${venue}: ${what} refused`);
    return {
      value: Number(rendered.text),
      text: rendered.text,
      changed: Number(rendered.text) !== value,
      note: rendered.delta > 0 ? `${venue}: ${what} rendered at ${dp} decimals` : null,
    };
  }
  if (policy === "nearest-lot") {
    // BloFin: nearest lot, never below one lot. The text is the same
    // plain-decimal renderer the adapter uses, so the plan and the wire agree to
    // the character rather than to the value.
    const rounded = nearestLot(value, 1, step);
    const text = plainDecimal(rounded);
    return {
      value: rounded,
      text,
      changed: rounded !== value,
      note:
        rounded !== value
          ? `${venue}: ${what} ${value} is ${step} per lot, and the venue is asked for ${text}`
          : null,
    };
  }
  if (policy === "step-floor") {
    // Bybit: a size is floored onto the step and a price goes to the nearest
    // tick, with the same function the adapter uses, so plan and wire agree.
    const text = onStep(value, stepText, what === "quantity" ? "down" : "nearest");
    if (what === "quantity" && !(Number(text) > 0)) {
      throw new ExecutionRefusal(400, `${venue}: ${what} ${value} rounds to zero on the ${stepText} step for ${symbol}. Nothing was sent.`);
    }
    return {
      value: Number(text),
      text,
      changed: Number(text) !== value,
      note: Number(text) !== value ? `${venue}: ${what} ${value} is sent as ${text}, on the ${stepText} step` : null,
    };
  }
  const text = plainDecimal(value);
  return { value, text, changed: false, note: null };
}

export class ExecutionService {
  private readonly accounts: AccountStore;
  private readonly dataFile: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  private readonly adapters = new Map<string, VenueAdapter>();
  private readonly positionModeSessions = new Map<string, PositionModeSession>();
  private readonly submittingSlots = new Set<string>();
  private readonly protections: ProtectionOrders;
  /** WEEX only: the public instrument census, built once and shared. */
  private weexCache: WeexMarketData | null = null;
  /** Aster only: the EIP-712 signer per account, built once and shared. */
  private readonly asterSigners = new Map<string, AsterSigner>();

  constructor(options: ExecutionServiceOptions) {
    this.accounts = options.accounts;
    this.dataFile = options.dataFile;
    this.protections = new ProtectionOrders(options.dataFile);
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchFn = options.fetch;
  }

  /** Configuration metadata only. This never opens credentials or a venue. */
  hasStoredAccountKeysForContext(ctx: string): boolean {
    const account = this.accounts.find(ExecutionService.accountOfContext(ctx));
    return Boolean(account?.apiKeyEnc && account?.apiSecretEnc);
  }

  async readPositionMode(ctx: string): Promise<PositionModeRead> {
    const accountId = ExecutionService.accountOfContext(ctx);
    const scope = this.positionModeBinding(ctx, accountId);
    if (scope.kind !== "binance") {
      this.positionModeSessions.delete(ctx);
      return scope;
    }

    // A key change starts a new observation history. Keep the reader's adapter
    // separate from the order cache so a GET cannot prime a trading session.
    const { binding, account, file } = scope;
    const unavailable: PositionModeRead = { kind: "binance", ...UNKNOWN_POSITION_MODE };
    let session = this.positionModeSessions.get(ctx);
    if (session?.binding !== binding) {
      this.positionModeSessions.delete(ctx);
      try {
        const adapter = this.buildVenue(accountId, account, file);
        const read = adapter.accountPositionMode?.bind(adapter);
        if (!read) return { kind: "unsupported" };
        session = { binding, read, lastVerified: null };
        this.positionModeSessions.set(ctx, session);
      } catch {
        return unavailable;
      }
    }

    const snapshot = await this.refreshPositionMode(session);
    if (this.positionModeSessions.get(ctx) !== session) return unavailable;
    const current = this.positionModeBinding(ctx, accountId);
    if (current.kind !== "binance" || current.binding !== binding) {
      this.positionModeSessions.delete(ctx);
      return unavailable;
    }
    return { kind: "binance", ...snapshot };
  }

  private positionModeBinding(ctx: string, accountId: string): PositionModeBinding {
    const file = this.accounts.read();
    const account = this.accounts.find(accountId, file);
    if (!account?.apiKeyEnc || !account.apiSecretEnc) return { kind: "keyless" };
    const env = String(account.env ?? "").toLowerCase();
    if (AccountStore.venueOf(account) !== "binance" || ctx !== `${accountId}:futures` ||
        (account.markets !== undefined && (!Array.isArray(account.markets) || !account.markets.includes("futures"))) ||
        !["", "live", "mainnet", "demo"].includes(env)) return { kind: "unsupported" };
    const binding = JSON.stringify([file.salt, env, account.apiKeyEnc, account.apiSecretEnc, account.apiPassphraseEnc]);
    return { kind: "binance", account, file, binding };
  }

  private refreshPositionMode(session: PositionModeSession): Promise<PositionModeSnapshot> {
    // Overlapping reads of the same binding share a single venue observation.
    session.pending ??= session.read().then((mode) => {
      if (mode === "unknown") return UNKNOWN_POSITION_MODE;
      const from = session.lastVerified;
      session.lastVerified = mode;
      return { mode, changed: from === mode ? null : { from, to: mode } };
    }, () => UNKNOWN_POSITION_MODE).finally(() => {
      session.pending = undefined;
    });
    return session.pending;
  }

  /** The host this venue is reached on: the override first, then its own. */
  venueBaseUrl(venue: VenueId): string | undefined {
    const name = VENUE_REST_ENV[venue];
    const configured = (this.env[name] ?? "").trim();
    return configured || undefined;
  }

  /**
   * The WEEX public-data cache: `WEEX_PUBLIC_REST`, then the signed override,
   * then the venue's own public host. One instance per service,
   * so its 30-minute census is shared by every WEEX account.
   */
  private weexMarketData(): WeexMarketData {
    if (!this.weexCache) {
      this.weexCache = createWeexPublicData({
        baseUrl: weexPublicBaseUrl(this.env, this.venueBaseUrl("weex")),
        ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
        timeoutMs: this.requestTimeoutMs + VENUE_TIMEOUT_HEADROOM_MS,
        now: this.now,
      });
    }
    return this.weexCache;
  }

  /**
   * The Aster signer for one account, built once and reused.
   *
   * Aster is the one venue whose credential is a wallet, and its three slots do
   * not mean what their names suggest: `apiKey` is the API wallet ADDRESS, `apiSecret` that wallet's
   * private key, and `passphrase` the master account wallet that owns it. All
   * three are needed before a string can be signed; when one is missing this
   * returns `undefined` and the adapter keeps its own refusal, which already
   * says what is missing and what it means (aster.ts, `call()`).
   *
   * The master wallet does not enter the signature. It is carried because the
   * venue counts its order limit per ACCOUNT and every API wallet of one account
   * has to be paced together (`181`), and because a wrong one means the wrong
   * book. `aster-signer.ts` says the same thing at the top.
   */
  private asterSigner(accountId: string, credentials: AccountCredentials): AsterSigner | undefined {
    const cached = this.asterSigners.get(accountId);
    if (cached) return cached;
    if (!credentials.apiKey || !credentials.apiSecret || !credentials.passphrase) return undefined;
    // A malformed address or key refuses here with its own sentence, which the
    // caller below turns into a 409 without editing it.
    const signer = createAsterSigner(credentials);
    this.asterSigners.set(accountId, signer);
    return signer;
  }

  /**
   * Whether the key store holds this account. A store that will not open
   * answers true, so a caller deciding "is this a live account?" errs safe.
   */
  hasAccount(accountId: string): boolean {
    try {
      return this.accounts.find(accountId) !== null;
    } catch {
      return true;
    }
  }

  /**
   * The adapter for one account id, built once and reused.
   *
   * A demo row selects the venue's demo host only when no override names one:
   * an operator pointing an install at a local venue means it.
   */
  venue(accountId: string): VenueAdapter {
    const cached = this.adapters.get(accountId);
    if (cached) return cached;
    const account = this.accounts.find(accountId);
    if (!account) throw new ExecutionRefusal(409, unknownAccountMessage(accountId));
    const adapter = this.buildVenue(accountId, account);
    this.adapters.set(accountId, adapter);
    return adapter;
  }

  private buildVenue(accountId: string, account: StoredAccount, file?: AccountStoreFile): VenueAdapter {
    const venueId = AccountStore.venueOf(account) as VenueId;
    try {
      const credentials = this.accounts.credentialsFor(accountId, file);
      return createVenue(venueId, credentials, {
        env: String(account.env ?? "").toLowerCase() === "demo" ? "demo" : "mainnet",
        baseUrl: this.venueBaseUrl(venueId),
        timeoutMs: this.requestTimeoutMs + VENUE_TIMEOUT_HEADROOM_MS,
        fetch: this.fetchFn,
        now: this.now,
        // WEEX prices from public instrument data rather than a signed read
        // (weex.ts, `marketData`), so the service has to hand it a census or
        // every entry refuses. Both hosts come from the same operator overrides.
        ...(venueId === "weex" ? { marketData: this.weexMarketData() } : {}),
        // Aster signs every mutation with the API wallet,
        // so the adapter is handed a signer built from the three wallet slots.
        ...(venueId === "aster" ? { signer: this.asterSigner(accountId, credentials) } : {}),
      });
    } catch (error) {
      // A key store that will not open is the operator's problem to fix, not a
      // venue answer, so it leaves as a refusal with the store's own sentence.
      const message = error instanceof AccountKeyError ? error.message : (error as Error)?.message ?? String(error);
      throw new ExecutionRefusal(409, message);
    }
  }

  /** The account id a context names: `ctx` keys are `<accountId>:<market>`. */
  static accountOfContext(ctx: string): string {
    const index = ctx.lastIndexOf(":");
    return index > 0 ? ctx.slice(0, index) : ctx;
  }

  /**
   * Price a ticket without sending it.
   *
   * The order object is the adapter's own (`OrderRequest`) plus the
   * two fields a ticket carries: `reduceOnly` (the synonym every adapter tests)
   * and a client id we mint here so the plan the operator reads is the id the
   * venue will see.
   */
  async plan(accountId: string, request: TicketRequest, clientId?: string): Promise<OrderPlan> {
    const adapter = this.venue(accountId);
    if (request.protection) {
      protectionCapability(adapter);
      if (request.type !== "market" || request.postOnly || request.price !== undefined ||
          (request.side === "sell" ? request.positionSide !== "long" : request.positionSide !== "short")) {
        throw new ExecutionRefusal(400, "Protection requires a market close on the named hedge leg");
      }
    }
    if ((request.closing === true || request.reduceOnly === true) &&
        request.side !== (request.positionSide === "long" ? "sell" : "buy")) {
      throw new ExecutionRefusal(
        400,
        `A closing order on the ${request.positionSide} leg must ${request.positionSide === "long" ? "sell" : "buy"}; this one would add to the position instead. Nothing was sent.`,
      );
    }
    const rules = await adapter.marketRules(request.symbol).catch((error: unknown) => {
      throw new ExecutionRefusal(502, (error as Error)?.message ?? String(error));
    });
    if (!rules) {
      throw new ExecutionRefusal(
        409,
        `${adapter.venue}: ${request.symbol} is not in the venue's published instrument list, so no size can be priced. Nothing was sent.`,
      );
    }
    const quantity = stageNumber({
      venue: adapter.venue,
      value: request.qty,
      what: "quantity",
      symbol: request.symbol,
      step: request.type === "market" && rules.marketQtyStep ? rules.marketQtyStep : rules.qtyStep,
      stepText: request.type === "market" ? rules.qtyStepMarketText : rules.qtyStepText,
    });
    let price: StagedNumber | null = null;
    if (request.type === "limit") {
      if (!(typeof request.price === "number" && Number.isFinite(request.price) && request.price > 0)) {
        throw new ExecutionRefusal(400, `A limit order needs a price. Nothing was sent.`);
      }
      price = stageNumber({
        venue: adapter.venue,
        value: request.price,
        what: "price",
        symbol: request.symbol,
        step: rules.priceStep,
        stepText: rules.priceStepText,
      });
    }
    const trigger = request.protection && stageNumber({
      venue: adapter.venue,
      value: request.protection.triggerPrice,
      what: "price",
      symbol: request.symbol,
      step: rules.priceStep,
      stepText: rules.priceStepText,
    });
    const id = clientId ?? (request.protection ? newProtectionId() : mintClientId("mo", 0, this.now()));
    return {
      venue: adapter.venue,
      label: adapter.label,
      accountId,
      symbol: request.symbol,
      side: request.side,
      positionSide: request.positionSide,
      type: request.type,
      qty: quantity.value,
      wireQty: trigger ? null : quantity.text,
      price: price ? price.value : null,
      wirePrice: price ? price.text : null,
      notional: price ? quantity.value * price.value : null,
      numberPolicy: VENUE_NUMBER_POLICY[adapter.venue],
      reduceOnly: Boolean(trigger) || request.closing === true || request.reduceOnly === true,
      postOnly: request.postOnly === true,
      clientId: id,
      ...(request.protection && trigger ? {
        protection: {
          kind: request.protection.kind,
          triggerPrice: trigger.value,
          wireTriggerPrice: trigger.text,
          closePosition: true,
        },
      } : {}),
    };
  }

  /**
   * Send a planned ticket, holding it by client id for the whole attempt.
   *
   * The order of operations is the specification (8.3-8.4): resolve a held id
   * *before* anything is sent, write the new hold *before* the send, and only
   * clear it on a definite answer. An ambiguous answer is resolved against the
   * venue by the client id, which is the only handle that survives a lost
   * response.
   */
  async submit(
    accountId: string,
    _request: TicketRequest,
    plan: OrderPlan,
    options: { beforeSend?: () => void } = {},
  ): Promise<SubmittedOrder> {
    if (plan.protection) {
      if (plan.accountId !== accountId) throw new ExecutionRefusal(409, "Protection plan belongs to a different account");
      const proof = await this.protections.submit(accountId, this.venue(accountId), {
        symbol: plan.symbol,
        positionSide: plan.positionSide,
        kind: plan.protection.kind,
        qty: plan.qty,
        triggerPrice: plan.protection.triggerPrice,
        clientId: plan.clientId,
      }, guardedSend(options.beforeSend));
      return {
        orderId: proof.algoId,
        clientId: plan.clientId,
        reconciliation: await this.withPosition(accountId, plan.symbol, proof.algoId, plan.positionSide, proof.state),
      };
    }
    const slot = submitSlot(accountId, "ticket", plan.symbol, "ticket");
    return this.inSubmitSlot(slot, plan.symbol, () => this.submitInSlot(accountId, plan, slot, options.beforeSend));
  }

  private async inSubmitSlot<T>(slot: string, symbol: string, action: () => Promise<T>): Promise<T> {
    if (this.submittingSlots.has(slot)) {
      throw new ExecutionRefusal(409, `${symbol}: an order submission is already being resolved`, { held: true });
    }
    this.submittingSlots.add(slot);
    try {
      return await action();
    } finally {
      this.submittingSlots.delete(slot);
    }
  }

  /** A fresh print can wake the original position entry without authorizing another send. */
  async recoverPositionEntry(
    context: string, symbol: string, book: BookPositionEntry, verifyBooked?: VerifyBookedPositionEntry,
  ): Promise<PositionEntryResult | null> {
    const accountId = ExecutionService.accountOfContext(context);
    const slot = submitSlot(accountId, "ticket", symbol, "ticket");
    const previous = positionSlot(this.dataFile, slot);
    if (!previous?.positionEntry) return null;
    const owner = previous.positionEntry;
    return this.inSubmitSlot(slot, symbol, async () => {
      if (owner.context !== context || owner.accountId !== accountId || previous.symbol !== symbol ||
          owner.market !== positionMarket(context)) {
        throw new ExecutionRefusal(409, `${symbol}: the position reservation belongs to another context`, { held: true });
      }
      let held = checkPositionResult(this.dataFile, previous);
      if (!held) return null;
      if (owner.venue === "binance" && held.legacyPrecision !== undefined) {
        throw unreconciledLegacyQuantity(held.clientId, held.orderId);
      }
      if (owner.venue === "weex" && held.weexQuoteConflict !== undefined) {
        throw unreconciledWeexQuote(held.clientId, held.orderId);
      }
      if (owner.venue === "binance" && held.fill && held.clientFill &&
          (!matchesBinanceTerminal(held.fill, held.clientFill) || !matchesBinanceTerminal(held.clientFill, held.fill))) {
        throw new ExecutionRefusal(502, `Client ${held.clientId}: the saved terminal receipts disagree; reservation retained`, { held: true });
      }
      if (owner.venue === "bitget" &&
          ((held.fill && !bitgetSavedPair(held.fill, owner.qty)) ||
           (held.clientFill && !bitgetSavedPair(held.clientFill, owner.qty)) ||
           (held.fill && held.clientFill && !matchesBitgetTerminal(held.fill, held.clientFill, owner.qty)))) {
        throw new ExecutionRefusal(502, `Client ${held.clientId}: the saved Bitget terminal amounts lack matching exact proof; reservation retained`, { held: true });
      }
      const adapter = this.venue(accountId);
      if (adapter.venue !== owner.venue) {
        throw new ExecutionRefusal(409, `${symbol}: the position reservation belongs to another venue`, { held: true });
      }
      const roundedPinned = roundedWeexPinnedReceipt(held);
      if (roundedPinned && !canRecheckWeexTerminalPair(held)) {
        if (!held.clientFill) throw unreconciledWeexQuote(held.clientId, held.orderId);
        throw contradictoryWeexTerminals(held);
      }
      const replay = !roundedPinned && held.fill && (owner.venue === "weex"
        ? matchingWeexOwnership(held.fill.weexOwnership, held.symbol, held.orderId, { ...owner, clientId: held.clientId })
        : positionFillProven(owner.venue, held.fill)) ? held.fill : undefined;
      if (replay && owner.venue === "weex" && held.clientFill && !checkWeexTerminalDetail(held, replay).matches) {
        throw contradictoryWeexTerminals(held);
      }
      if (replay) held = reconcileBitgetCachedProgress(this.dataFile, held);
      const replayPair = replay?.execution ?? replay?.weexExecution;
      const legacyFloor = weexLegacyProgressFloor(held);
      if (replay && (
        (legacyFloor === undefined &&
          !validPositionProgress(held.observedBaseText ?? plainDecimal(held.observedBase ?? 0), held.observedQuoteText,
            replayPair?.base ?? plainDecimal(replay.base), replayPair?.quote ?? null)) ||
        (owner.venue !== "weex" && replayPair && held.clientFill &&
          positionFillProven(owner.venue, held.clientFill) && !samePositionFill(replay, held.clientFill))
      )) {
        throw new ExecutionRefusal(502, `Client ${held.clientId}: the saved fill contradicts earlier execution proof; reservation retained`, { held: true });
      }
      if (replay && legacyFloor !== undefined &&
          !weexProgressBeyondLegacyFloor(legacyFloor, replay.base, replay.weexExecution?.base)) {
        // An exact committed row proves this entry was already booked, even
        // though the rounded floor cannot authorize a new book write.
        if (held.orderId && replay.weexExecution && replay.base === legacyFloor) {
          const receipt = { ...owner, symbol, clientId: held.clientId, orderId: held.orderId, fill: replay };
          const committed = this.verifyExistingWeexBooking(held, receipt, verifyBooked);
          if (committed) return committed;
        }
        throw unreconciledWeexProgress(held.clientId, held.orderId);
      }
      if (!replay) {
        const matches = (await adapter.instruments()).filter((instrument) => instrument.symbol === symbol);
        if (matches.length !== 1 || matches[0].market !== owner.market) {
          throw new ExecutionRefusal(409, `${symbol}: the reservation's original market could not be verified`, { held: true });
        }
      }
      return this.finishPositionEntry(adapter, held, owner, book, replay, verifyBooked);
    });
  }

  async submitPositionEntry(
    context: string, market: string, plan: OrderPlan, terms: PositionEntryTerms,
    book: BookPositionEntry, beforeSend: () => void,
  ): Promise<PositionEntryResult> {
    const accountId = ExecutionService.accountOfContext(context);
    const { symbol, clientId } = plan;
    const slot = submitSlot(accountId, "ticket", symbol, "ticket");
    const owner: PositionEntryOwner = {
      accountId, context, market, botId: "bot1", venue: plan.venue,
      leg: plan.positionSide, side: plan.side, qty: plan.qty, terms,
    };
    if (!validPositionEntry(owner) || plan.accountId !== accountId || market !== positionMarket(context) ||
        !symbol || symbol.trim() !== symbol || !/^(?:TR|LQ)1-en-[0-9a-z]+-[0-9a-z]+$/.test(clientId) ||
        plan.type !== "market" || plan.reduceOnly || plan.postOnly || plan.protection) {
      throw new ExecutionRefusal(409, "The original position entry plan could not be verified");
    }
    return this.inSubmitSlot(slot, symbol, async () => {
      const existing = positionSlot(this.dataFile, slot);
      if (existing) {
        throw new ExecutionRefusal(409, `${symbol}: the slot is held by client ${existing.clientId}`, { held: true });
      }
      const adapter = this.venue(accountId);
      if (adapter.venue !== owner.venue) throw new ExecutionRefusal(409, "The position entry venue changed");
      let held = holdSubmit(this.dataFile, {
        slot, clientId, symbol, kind: "en", at: this.now(), positionEntry: owner,
      });
      let placed;
      let passedSendGuard = false;
      let failedAfterSendGuard = false;
      let armError: PositionResultArmError | undefined;
      let unusedSubmitRefusal: ExecutionRefusal | undefined;
      const refuseUnused = (refusal: ExecutionRefusal, unusedMarker?: HeldSubmit): never => {
        unusedSubmitRefusal = refusal;
        try {
          releaseUnusedFreshSubmit(this.dataFile, held, unusedMarker);
        } catch {
          unusedSubmitRefusal = new ExecutionRefusal(refusal.status, `${refusal.message}. Reservation cleanup pending`, { held: true });
        }
        throw unusedSubmitRefusal;
      };
      try {
        const request = orderRequest(plan, () => {
          if (unusedSubmitRefusal) throw unusedSubmitRefusal;
          if (armError) throw armError;
          try {
            try {
              beforeSend();
            } catch (error) {
              if (!passedSendGuard) {
                refuseUnused(error instanceof ExecutionRefusal ? error : new ExecutionRefusal(502, (error as Error)?.message ?? String(error)));
              }
              throw error;
            }
            if (passedSendGuard) verifySubmit(this.dataFile, held);
            else {
              try {
                held = armPositionResult(this.dataFile, held, "submit", beforeSend);
              } catch (error) {
                if (error instanceof FreshSubmitArmFailure) {
                  refuseUnused(new ExecutionRefusal(502, `Client ${clientId}: ${error.message}. Order was not dispatched`), error.unusedMarker);
                }
                throw error;
              }
            }
          } catch (error) {
            failedAfterSendGuard = passedSendGuard;
            if (error instanceof PositionResultArmError) armError = error;
            throw error;
          }
          passedSendGuard = true;
        });
        placed = await adapter.placeOrder(adapter.venue === "weex" || adapter.venue === "bitget"
          ? { ...request, exactOrderId: true } : request);
      } catch (error) {
        if (unusedSubmitRefusal) throw unusedSubmitRefusal;
        const classified = classifySubmit(adapter.venue, error);
        if (armError || failedAfterSendGuard) {
          throw new ExecutionRefusal(502, `Client ${clientId}: ${classified.message}; reservation retained`, { held: true });
        }
        if (classified.outcome === "rejected") {
          if (!passedSendGuard && (error as { notAttempted?: unknown })?.notAttempted === true) {
            refuseUnused(new ExecutionRefusal(502, classified.message));
          }
          try {
            if (held.pendingResult) settlePositionResult(this.dataFile, held, null);
            else releaseSubmit(this.dataFile, held);
          } catch {
            throw new ExecutionRefusal(502, `Client ${clientId}: ${classified.message}. Reservation cleanup pending`, { held: true });
          }
          throw new ExecutionRefusal(502, classified.message);
        }
        if (held.pendingResult) held = settlePositionResult(this.dataFile, held, {});
        return this.finishPositionEntry(adapter, held, owner, book);
      }
      if (unusedSubmitRefusal) throw unusedSubmitRefusal;
      if (armError) {
        throw new ExecutionRefusal(502, `Client ${clientId}: ${armError.message}; reservation retained`, { held: true });
      }
      if (!held.pendingResult) {
        throw new ExecutionRefusal(502, `Client ${clientId}: submission did not verify its result checkpoint`, { held: true });
      }
      held = settlePositionResult(this.dataFile, held, verifiedOrderId(placed?.orderId) ? { orderId: placed.orderId } : {});
      return this.finishPositionEntry(adapter, held, owner, book);
    });
  }

  private async finishPositionEntry(
    adapter: VenueAdapter, held: HeldSubmit, owner: PositionEntryOwner, book: BookPositionEntry,
    replay?: PositionEntryFill, verifyBooked?: VerifyBookedPositionEntry,
  ): Promise<PositionEntryResult> {
    const { clientId, symbol } = held;
    const position = { clientId, side: owner.side, leg: owner.leg };
    let orderId = held.orderId;
    let fill = replay;
    const olderFinal = !replay ? held.fill ?? (owner.venue === "weex" ? held.clientFill : undefined) : undefined;
    verifySubmit(this.dataFile, held);
    if (!orderId) {
      // The current Aster lookup permits a missing client-ID echo. It cannot
      // establish ownership of a lost acknowledgement for unattended booking.
      if (adapter.venue === "aster") {
        throw new ExecutionRefusal(502, `Client ${clientId}: exact client ownership is unverified; reservation retained`, { held: true });
      }
      held = armPositionResult(this.dataFile, held, "client-read");
      const resolved = await this.resolveByClientId(adapter, symbol, clientId, position);
      if (!resolved.found) {
        settlePositionResult(this.dataFile, held, {});
        throw this.heldRefusal(adapter.venue, symbol, clientId, resolved);
      }
      if (!verifiedOrderId(resolved.found.orderId)) {
        settlePositionResult(this.dataFile, held, {});
        throw new ExecutionRefusal(502, `Client ${clientId}: exact lookup has no usable order ID`, { held: true });
      }
      const { orderId: foundId, state } = resolved.found;
      if (!positionReadProven(owner.venue, state) || !consistentPositionQuantity(state, owner.qty)) {
        settlePositionResult(this.dataFile, held, {});
        throw new ExecutionRefusal(502,
          `Order ${foundId} (client ${clientId}) has contradictory execution amounts; reservation retained`, { held: true });
      }
      const clientFill = finalPositionFill(state, owner.qty, owner.venue);
      held = settlePositionResult(this.dataFile, held, {
        orderId: foundId,
        ...(state.weexOwnership ? { weexOwnership: state.weexOwnership } : {}),
        ...positionProgress(state),
        ...(clientFill ? { clientFill } : {}),
      });
      orderId = foundId;
    }
    if (!fill) {
      let state: OrderState | null;
      const terminal = owner.venue === "binance" ? olderFinal ?? held.clientFill : undefined;
      const bitgetTerminal = owner.venue === "bitget" ? held.clientFill : undefined;
      const needLegacyLeg = terminal && !positionFillProven(owner.venue, terminal);
      const obsoleteBinanceProgress = terminal && !held.fill &&
        binanceProgressAboveTerminal(terminal, held.observedBase ?? 0, held.observedBaseText);
      held = armPositionResult(this.dataFile, held, "order-read");
      try {
        state = await adapter.getOrder(symbol, orderId, {
          ...position, weexOwnership: held.weexOwnership, ...(needLegacyLeg ? { requireLeg: true } : {}),
        });
      } catch {
        settlePositionResult(this.dataFile, held, {});
        throw new ExecutionRefusal(502, `Order ${orderId} (client ${clientId}) could not be read back; reservation retained`, { held: true });
      }
      fill = finalPositionFill(state, owner.qty, owner.venue) ?? undefined;
      const obsoleteProgress = obsoleteBinanceProgress || (fill && bitgetTerminalRepair(held, fill));
      const observedBase = obsoleteProgress ? 0 : held.observedBase ?? held.clientFill?.base ?? 0;
      const clientFill = held.clientFill && positionFillProven(owner.venue, held.clientFill) ? held.clientFill : undefined;
      const clientPair = clientFill?.execution ?? clientFill?.weexExecution;
      const observedText = obsoleteProgress ? undefined : held.observedBaseText ?? held.clientFill?.execution?.base ?? clientPair?.base;
      const observedQuote = (obsoleteProgress ? undefined : held.observedQuoteText) ??
        (clientPair && (!observedText || compareNonnegativeDecimals(clientPair.base, observedText) === 0) ? clientPair.quote : undefined);
      const readAmounts = state && positionReadAmounts(state);
      const amountConflict = observedQuote !== undefined && (readAmounts
        ? !validPositionProgress(observedText ?? plainDecimal(observedBase), observedQuote, readAmounts.base, readAmounts.quote)
        : owner.venue === "weex" && Boolean(fill));
      const terminalChanged = fill && ((terminal && !matchesBinanceTerminal(fill, terminal)) ||
        (owner.venue === "binance" && held.clientFill && !matchesBinanceTerminal(fill, held.clientFill)) ||
        (bitgetTerminal && !matchesBitgetTerminal(fill, bitgetTerminal, owner.qty)));
      const legacyMismatch = fill && owner.venue === "binance" ? [terminal, held.clientFill].find(
        (receipt) => receipt && !receipt.execution && !matchesBinanceTerminal(fill, receipt),
      ) : undefined;
      const weexTerminal = owner.venue === "weex" && fill ? checkWeexTerminalDetail(held, fill) : undefined;
      const savedFillChanged = weexTerminal ? !weexTerminal.matches :
        owner.venue !== "binance" && olderFinal && fill && !samePositionFill(fill, olderFinal);
      const invalidReply = state && (!positionReadProven(owner.venue, state) ||
        !consistentPositionQuantity(state, owner.qty));
      const legacyFloor = weexLegacyProgressFloor(held);
      const invalidRead = invalidReply || (legacyFloor === undefined && state &&
        !consistentPositionQuantity(state, owner.qty, observedBase, observedText));
      if (invalidRead ||
          amountConflict || terminalChanged || savedFillChanged ||
          (!weexTerminal && owner.venue !== "binance" && owner.venue !== "bitget" &&
            fill && clientFill && !samePositionFill(fill, clientFill))) {
        const collision = !invalidReply && !amountConflict && legacyMismatch && fill ? binanceLegacyCollision(held, fill) : undefined;
        const quoteConflict = !invalidReply && !amountConflict && weexTerminal && !weexTerminal.matches
          ? weexTerminal.conflict : undefined;
        settlePositionResult(this.dataFile, held, {
          ...(collision ? { legacyPrecision: collision } : {}),
          ...(quoteConflict ? { weexQuoteConflict: quoteConflict } : {}),
        });
        if (legacyMismatch) throw unreconciledLegacyQuantity(clientId, orderId);
        if (quoteConflict || (savedFillChanged && owner.venue === "weex" && olderFinal &&
            !matchingWeexOwnership(olderFinal.weexOwnership, symbol, orderId, position))) {
          throw unreconciledWeexQuote(clientId, orderId);
        }
        throw new ExecutionRefusal(502, `Order ${orderId} (client ${clientId}) has contradictory execution amounts; reservation retained`, { held: true });
      }
      const roundedPinned = fill && weexTerminal?.matches && canRecheckWeexTerminalPair(held)
        ? roundedWeexPinnedReceipt(held) : undefined;
      const missingTerminalPrecision = roundedPinned !== undefined && heldWeexTerminalPrecisionLost(held);
      const lacksLegacyProgress = legacyFloor !== undefined && state && state.filledBaseStated !== false && state.filledBase > 0 &&
          (!weexProgressBeyondLegacyFloor(legacyFloor, state.filledBase, state.weexExecution?.base) ||
            !matchingWeexOwnership(state.weexOwnership, symbol, orderId, position));
      if (missingTerminalPrecision || lacksLegacyProgress) {
        held = settlePositionResult(this.dataFile, held, {});
        if (roundedPinned && (missingTerminalPrecision || roundedPinned.base === legacyFloor)) {
          if (legacyFloor !== undefined && roundedPinned.base < legacyFloor) {
            throw new ExecutionRefusal(502, `WEEX order ${orderId} (client ${clientId}): the terminal amount is below saved executed progress. Reservation retained.`,
              { held: true });
          }
          const receipt = { ...owner, symbol, clientId, orderId, fill: roundedPinned };
          const committed = this.verifyExistingWeexBooking(held, receipt, verifyBooked);
          if (committed) return committed;
        }
        if (missingTerminalPrecision) {
          throw new ExecutionRefusal(502, `WEEX order ${orderId} (client ${clientId}): the older terminal receipts lack exact executed amounts. ` +
            "Reconcile the original executed amounts for this order and side. Reservation retained.", { held: true });
        }
        throw unreconciledWeexProgress(clientId, orderId);
      }
      if (!fill) {
        // A legacy terminal amount waits for an exact final read. A later
        // partial cannot change the original final receipt or its floor.
        const advancedBase = state && (readAmounts
          ? compareNonnegativeDecimals(readAmounts.base, observedText ?? plainDecimal(observedBase)) === 1
          : state.filledBase > observedBase);
        const progress = !terminal && !bitgetTerminal && !olderFinal && state && (advancedBase ||
          (!observedQuote && readAmounts?.quote && state.filledBase >= observedBase)) &&
          (owner.venue !== "weex" || !observedQuote || readAmounts?.quote)
          ? positionProgress(state) : {};
        settlePositionResult(this.dataFile, held, {
          ...progress, ...(state?.weexOwnership ? { weexOwnership: state.weexOwnership } : {}),
        });
        throw new ExecutionRefusal(502, `Order ${orderId} (client ${clientId}) has no verified final fill; reservation retained`, { held: true });
      }
      try {
        held = settlePositionResult(this.dataFile, held, {
          fill, ...(state && readAmounts ? positionProgress(state) : {}),
          ...(state?.weexOwnership ? { weexOwnership: state.weexOwnership } : {}),
        });
      } catch (error) {
        throw new PositionEntryUnbooked({ ...owner, symbol, clientId, orderId, fill }, error);
      }
    }
    const receipt = { ...owner, symbol, clientId, orderId, fill };
    let booking: PositionEntryResult["booking"];
    try {
      verifySubmit(this.dataFile, held);
      booking = book(receipt);
    } catch (error) {
      throw new PositionEntryUnbooked(receipt, error);
    }
    return this.releaseBookedPosition(held, receipt, booking);
  }

  private releaseBookedPosition(
    held: HeldSubmit, receipt: PositionEntryReceipt, booking: PositionEntryResult["booking"],
  ): PositionEntryResult {
    try {
      releaseSubmit(this.dataFile, held);
      return { receipt, booking, cleanupPending: false };
    } catch {
      return { receipt, booking, cleanupPending: true };
    }
  }

  private verifyExistingWeexBooking(
    held: HeldSubmit, receipt: PositionEntryReceipt, verifyBooked?: VerifyBookedPositionEntry,
  ): PositionEntryResult | undefined {
    if (!verifyBooked) return undefined;
    try {
      if (!verifyBooked(receipt)) return undefined;
    } catch (error) {
      throw new ExecutionRefusal(502, `WEEX order ${receipt.orderId} (client ${receipt.clientId}): ` +
        `could not verify the existing book row: ${error instanceof Error ? error.message : String(error)}. Reservation retained.`,
        { held: true });
    }
    return this.releaseBookedPosition(held, receipt, "already-booked");
  }

  protection(accountId: string, scope: ProtectionSlot, clientId: string, cancel: boolean) {
    return this.protections.inspect(accountId, this.venue(accountId), scope, clientId, cancel);
  }

  private async submitInSlot(
    accountId: string,
    plan: OrderPlan,
    slot: string,
    beforeSend?: () => void,
  ): Promise<SubmittedOrder> {
    const adapter = this.venue(accountId);
    const held = positionSlot(this.dataFile, slot);
    if (held) {
      if (held.positionEntry) {
        throw new ExecutionRefusal(409, `${plan.symbol}: the slot is held by a bot position entry`, { held: true });
      }
      const resolved = await this.resolveByClientId(adapter, plan.symbol, held.clientId);
      if (resolved.found) {
        releaseSubmit(this.dataFile, held);
        if (held.clientId === plan.clientId) {
          // A resend of the same ticket: the order found is this one.
          const reconciliation = await this.reconcile(accountId, plan.symbol, resolved.found.orderId, plan.positionSide);
          return { orderId: resolved.found.orderId, clientId: held.clientId, reconciliation };
        }
        // A different ticket: the earlier order went through, but do not hand
        // it back as if it were this one, which was never sent.
        await this.reconcile(accountId, plan.symbol, resolved.found.orderId, plan.positionSide).catch(() => undefined);
        throw new ExecutionRefusal(
          409,
          `${plan.symbol}: your earlier order ${resolved.found.orderId} (client ${held.clientId}) went through on the exchange. ` +
            "This order was not sent. Check your position, then send it again if you still want it.",
        );
      }
      throw this.heldRefusal(adapter.venue, plan.symbol, held.clientId, resolved);
    }

    const clientId = plan.clientId;
    const owner = holdSubmit(this.dataFile, {
      slot,
      clientId,
      symbol: plan.symbol,
      kind: "mo",
      at: this.now(),
    });

    let orderId: string;
    try {
      const placed = await adapter.placeOrder(orderRequest(plan, beforeSend));
      orderId = placed.orderId;
    } catch (error) {
      const classified = classifySubmit(adapter.venue, error);
      if (classified.outcome === "rejected") {
        // A definite refusal clears the hold: the id is free and re-usable.
        releaseSubmit(this.dataFile, owner);
        throw new ExecutionRefusal(502, classified.message);
      }
      const resolved = await this.resolveByClientId(adapter, plan.symbol, clientId);
      if (resolved.found) {
        releaseSubmit(this.dataFile, owner);
        const reconciliation = await this.reconcile(accountId, plan.symbol, resolved.found.orderId, plan.positionSide);
        return { orderId: resolved.found.orderId, clientId, reconciliation };
      }
      // The hold stays. An unknown outcome is held, never retried with a new id.
      throw this.heldRefusal(adapter.venue, plan.symbol, clientId, resolved);
    }

    releaseSubmit(this.dataFile, owner);
    const reconciliation = await this.reconcile(accountId, plan.symbol, orderId, plan.positionSide, { strict: true });
    return { orderId, clientId, reconciliation };
  }

  /**
   * Read one order back and the leg it touches.
   *
   * `getOrder` answers `null` only for a proved absence; this maps it
   * to the `gone` state with no fill, which is the vocabulary the rest of the
   * system reads. `strict` turns an absence straight after an ack into a
   * failure, because an order the venue just accepted must be readable.
   */
  async reconcile(
    accountId: string,
    symbol: string,
    orderId: string,
    positionSide?: PositionSide,
    options: { strict?: boolean } = {},
  ): Promise<Reconciliation> {
    const adapter = this.venue(accountId);
    let state: OrderState | null;
    try {
      state = await adapter.getOrder(symbol, orderId);
    } catch (error) {
      throw new ExecutionRefusal(
        502,
        `${adapter.venue}: order ${orderId} could not be read back — ${(error as Error)?.message ?? String(error)}`,
      );
    }
    if (state === null && options.strict) {
      throw new ExecutionRefusal(
        502,
        `${adapter.venue}: order ${orderId} was acknowledged but the venue's own order read proves it absent. ` +
          "Check the exchange before retrying; nothing here will send a second order.",
      );
    }
    return this.withPosition(accountId, symbol, orderId, positionSide ?? "long", state);
  }

  private async withPosition(
    accountId: string, symbol: string, orderId: string, leg: PositionSide, state: OrderState | null,
  ): Promise<Reconciliation> {
    let position: Position | null = null;
    try {
      const rows = await this.venue(accountId).positions();
      position = rows.find((row) => row.symbol === symbol && row.side === leg) ?? null;
    } catch {
      // A position read that fails says nothing about the order. The state above
      // is still the venue's answer, so the leg is reported as unknown rather
      // than the whole reconciliation failing.
      position = null;
    }
    return {
      orderId,
      symbol,
      positionSide: leg,
      state: state ?? { status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 },
      absent: state === null,
      position,
    };
  }

  /** The venue's client-id lookup, or the reason it could not answer. */
  private async resolveByClientId(
    adapter: VenueAdapter,
    symbol: string,
    clientId: string,
    position?: PositionOrderRead,
  ): Promise<{ found: { orderId: string; state: OrderState } | null; supported: boolean; why: string }> {
    if (typeof adapter.getOrderByClientId !== "function") {
      return { found: null, supported: false, why: "" };
    }
    try {
      const found = position
        ? await adapter.getOrderByClientId(symbol, clientId, position)
        : await adapter.getOrderByClientId(symbol, clientId);
      return { found, supported: true, why: "" };
    } catch (error) {
      return {
        found: null,
        supported: true,
        why: (error as Error)?.message ?? String(error),
      };
    }
  }

  /** The three refusals a held submit produces. */
  private heldRefusal(
    venue: VenueId,
    symbol: string,
    clientId: string,
    resolved: { supported: boolean; why: string },
  ): ExecutionRefusal {
    const hold = `pending-submits.json in ${this.dataFile}`;
    if (!resolved.supported) {
      return new ExecutionRefusal(
        502,
        `${venue}: ${symbol} ticket submit ${clientId} has an ambiguous outcome and this market exposes no ` +
          `client-id lookup; refusing any retry. Verify the venue manually, then clear ${hold} deliberately.`,
        { held: true },
      );
    }
    if (resolved.why) {
      return new ExecutionRefusal(
        502,
        `${venue}: ${symbol} ticket submit ${clientId} remains ambiguous because exact client-id truth is ` +
          `unreadable: ${resolved.why}`,
        { held: true },
      );
    }
    return new ExecutionRefusal(
      502,
      `${venue}: ${symbol} ticket submit ${clientId} is still awaiting exchange truth after a lost response; ` +
        "refusing another order",
      { held: true },
    );
  }
}

/** A ticket, before the venue rules are loaded: the adapter's request, narrowed. */
export interface TicketRequest {
  readonly symbol: string;
  readonly side: Side;
  readonly positionSide: PositionSide;
  readonly type: OrderType;
  readonly qty: number;
  readonly price?: number;
  readonly closing?: boolean;
  readonly reduceOnly?: boolean;
  readonly postOnly?: boolean;
  readonly protection?: { readonly kind: ProtectionKind; readonly triggerPrice: number };
}

/** `submitSlot`: `<scope>|bot<n>|<group>|<symbol>|<tag>`. */
export function submitSlot(scope: string, group: string, symbol: string, tag: string): string {
  return `${scope}|${group}|${symbol}|${tag}`;
}
