/**
 * The venue interface: one shape every adapter answers to, and the exact
 * vocabulary the deal engine reads back.
 *
 * Nothing here is shared "convenience" state. There are four statuses
 * (`resting | partial | filled | gone`), not a boolean, because a zero-fill
 * cancel and a filled order are different facts about a position and must not
 * be collapsed.
 */

/** Venues this build has an adapter for. `aster` needs an injected signer. */
export type VenueId = "bybit" | "binance" | "bitget" | "bitunix" | "weex" | "blofin" | "aster";

/** Names that are declared somewhere but have no adapter body. Never invented. */
export type UnsupportedVenueId = "okx" | "gate" | "hyperliquid" | "kucoin" | "mexc";

export type Side = "buy" | "sell";
export type PositionSide = "long" | "short";
export type OrderType = "market" | "limit";

/**
 * The normalised order state: `filledBase` must
 * be finite and >= 0 for the row to mean anything, and `gone` must not carry
 * the contradiction `filledBase === 0 && filledQuote > 0`.
 */
export type OrderStatus = "resting" | "partial" | "filled" | "gone";

/** What a caller hands to `placeOrder`. */
export interface OrderRequest {
  /** Internal symbol, already upper-case and unseparated (`BTCUSDT`). */
  readonly symbol: string;
  readonly side: Side;
  readonly positionSide: PositionSide;
  readonly type: OrderType;
  /** Base quantity, except BloFin coin-M where `contracts` is required. */
  readonly qty: number;
  /** BloFin coin-M only; a refusal, not a fallback, on Bitunix and WEEX. */
  readonly contracts?: number;
  readonly price?: number;
  /** This order reduces the leg. Every adapter tests `closing || reduceOnly`. */
  readonly closing?: boolean;
  readonly reduceOnly?: boolean;
  readonly postOnly?: boolean;
  /** Canonical id, `TR<bot>-<kind>-<ts>-<rand>`, at most 32 characters. */
  readonly clientId?: string;
  /** In-process guard checked immediately before each attempt to send this order. */
  readonly beforeSend?: () => void;
  /** The bot booking journal requires a lossless acknowledged order ID. */
  readonly exactOrderId?: true;
}

/** What `placeOrder` answers with: the venue's id, nothing inferred. */
export interface PlacedOrder {
  readonly orderId: string;
}

/** What a poll of one order answers with, or `null` for proved absence. */
export interface PositionOrderRead {
  readonly clientId: string;
  readonly side: Side;
  readonly leg: PositionSide;
  readonly requireLeg?: true;
  readonly weexOwnership?: WeexOrderOwnership;
}

export interface WeexOrderOwnership {
  readonly source: "detail-client" | "complete-lists";
  readonly symbol: string;
  readonly orderId: string;
  readonly clientId: string;
  readonly side: Side;
  readonly leg: PositionSide;
}

export interface PositionExecution {
  readonly base: string;
  readonly quote: string | null;
  readonly average?: string;
  readonly orderBase?: string;
}

export interface WeexExecution {
  readonly base: string;
  readonly quote: string;
  readonly quoteSource: "supplied" | "derived";
  readonly average?: string;
}

export interface OrderState {
  readonly status: OrderStatus;
  readonly filledBase: number;
  readonly filledQuote: number;
  readonly avgPrice: number;
  readonly orderQty?: number;
  readonly orderPrice?: number;
  /** True when the venue itself stated the filled quantity rather than it being derived. */
  readonly filledBaseStated?: boolean;
  /** Validated execution amounts from an order read for the original bot entry. */
  readonly positionExecution?: PositionExecution;
  readonly weexOwnership?: WeexOrderOwnership;
  readonly weexExecution?: WeexExecution;
}

/**
 * One order found by its client id.
 *
 * This exists because a lost submit leaves a client id and nothing else. The
 * order id was in the answer that never arrived, so the only way to establish
 * the order's fate without sending a duplicate is to ask the venue for the id we
 * chose. `orderId` is returned alongside the state because the caller needs it
 * for every later read.
 */
export interface ClientIdLookup {
  readonly orderId: string;
  readonly state: OrderState;
}

export type ProtectionKind = "stop-loss" | "take-profit";

export interface ProtectionSlot {
  readonly symbol: string;
  readonly positionSide: PositionSide;
  readonly kind: ProtectionKind;
}

export interface ProtectionIntent extends ProtectionSlot {
  readonly clientId: string;
  readonly triggerPrice: number;
  /** Confirmed size at submit time. The trigger closes the entire named leg. */
  readonly qty: number;
}

export interface ProtectionIdentity {
  readonly algoId: string;
  readonly childOrderId?: string;
}

export interface ProtectionRead extends ProtectionIdentity {
  readonly state: OrderState;
  readonly cancellable: boolean;
  /** Exact venue quantities persisted with the verified child identity. */
  readonly childAmounts?: {
    readonly originalBase: string;
    readonly executedBase: string;
    readonly executedQuote: string;
  };
}

export interface VenueProtection {
  place(intent: ProtectionIntent, beforeSend?: () => void): Promise<string>;
  read(intent: ProtectionIntent, expected?: ProtectionIdentity): Promise<ProtectionRead | null>;
  /** Removes the stop or target. Resolves when the exchange confirms it is gone. */
  cancel?(intent: ProtectionIntent, identity: ProtectionIdentity): Promise<void>;
}

/** A refusal the route can print, including whether the slot is still held. */
export class ExecutionRefusal extends Error {
  readonly status: number;
  readonly held: boolean;

  constructor(status: number, message: string, options: { held?: boolean } = {}) {
    super(message);
    this.name = "ExecutionRefusal";
    this.status = status;
    this.held = options.held ?? false;
  }
}

export interface Position {
  readonly symbol: string;
  readonly side: PositionSide;
  readonly size: number;
  readonly avgEntry: number;
  readonly leverage: number | null;
}

/** The account shape `accountUsage()` answers with on every venue. */
export interface AccountUsage {
  readonly equityUsd: number | null;
  readonly walletBalanceUsd: number | null;
  readonly marginUsedUsd: number | null;
  readonly marginUsedPct: number | null;
}

/**
 * Market rules, in the venue's own units. `qtyStep` and `priceStep` keep the
 * venue's published string where the venue publishes a string (Binance), so the
 * grid assertion can be exact rather than float-tolerant.
 */
export interface MarketRules {
  readonly symbol: string;
  readonly qtyStep: number;
  readonly priceStep: number;
  readonly minQty: number;
  readonly minNotional: number | null;
  readonly marketQtyStep?: number;
  readonly marketMinQty?: number;
  /** The limit-order maximum, or a shared maximum when the venue uses one. */
  readonly maxQty?: number | null;
  /** The market-order maximum, including any shared maximum that also applies. */
  readonly maxMarketQty?: number | null;
  /** The step as the venue published it, when it publishes text. */
  readonly qtyStepText?: string;
  readonly qtyStepMarketText?: string;
  readonly priceStepText?: string;
}

export interface Instrument extends MarketRules {
  readonly base?: string;
  readonly market: "futures" | "usdc" | "inverse";
}

export type AccountPositionMode = "hedge" | "one-way" | "unknown";

export type MarginMode = "isolated" | "cross";

/**
 * What a key may do, read from the exchange at connect time. `null` means the
 * exchange does not say (for example Binance demo has no key-permission read),
 * which the account screen shows as "could not check" rather than as a pass.
 */
export interface CredentialCheck {
  readonly canRead: boolean;
  readonly canTrade: boolean | null;
  readonly canWithdraw: boolean | null;
  /** Plain facts the account screen may show, such as "IP restricted". */
  readonly notes: readonly string[];
}

/** One resting order, normal or conditional, as the exchange lists it. */
export interface OpenOrder {
  readonly symbol: string;
  readonly orderId: string;
  /** As the exchange holds it (BloFin drops the hyphens; Bitunix stops have none). */
  readonly clientId: string;
  readonly side: Side;
  readonly positionSide: PositionSide | null;
  readonly type: string;
  readonly qty: number;
  readonly price: number | null;
  readonly triggerPrice: number | null;
  readonly reduceOnly: boolean;
  readonly conditional: boolean;
}

/**
 * Account setup an exchange must accept before a bot may trade there. Every
 * method resolves only when the exchange has confirmed the setting (a "no
 * change needed" answer counts as confirmed) and rejects otherwise, so a
 * caller can treat a resolved promise as a fact about the account.
 */
export interface VenueSetup {
  setLeverage(symbol: string, leverage: number): Promise<void>;
  setMarginMode(symbol: string, mode: MarginMode): Promise<void>;
  setPositionMode(mode: "hedge" | "one-way"): Promise<void>;
  verifyCredentials(): Promise<CredentialCheck>;
  openOrders(symbol?: string): Promise<OpenOrder[]>;
  /** Cancels every resting order the exchange lists for the symbol, conditionals included. */
  cancelAll(symbol: string): Promise<void>;
}

/**
 * A stop for part of one leg: a reduce-only conditional market order for
 * `qty`, which closes that much of the leg when the mark reaches
 * `triggerPrice` (a long leg's stop sells on a fall, a short leg's buys on a
 * rise). The Hedge bot keeps one per hedge step, so unlike `VenueProtection`
 * it never closes the whole leg.
 */
export interface StepStopRequest {
  readonly symbol: string;
  readonly positionSide: PositionSide;
  /** Already on the exchange's size step. */
  readonly qty: number;
  readonly triggerPrice: number;
  readonly clientId: string;
}

/** What the caller remembers of a step stop it sent, for exchanges whose stops carry no client id. */
export interface KnownStepStop {
  readonly positionSide: PositionSide;
  readonly qty: number;
  readonly triggerPrice: number;
  /** Empty while the exchange's answer to the placement is unknown. */
  readonly orderId: string;
}

export interface StepStops {
  /**
   * The exchange keeps no client id on these stops (Bitunix), so the caller
   * must remember each one it sends and pass it to `read` as `known`.
   */
  readonly noClientIds?: true;
  /** Resolves with the exchange's id for the waiting stop. */
  place(request: StepStopRequest): Promise<string>;
  /**
   * The stop carrying this client id, or `null` for proved absence. `resting`
   * means still waiting for its trigger; once triggered, the state is that of
   * the market order it sent.
   */
  read(symbol: string, clientId: string, sentAfter?: number, known?: KnownStepStop): Promise<ClientIdLookup | null>;
  /** Resolves when the exchange confirms the waiting stop is gone. */
  cancel(symbol: string, orderId: string): Promise<void>;
}

/**
 * How an exchange attaches a stop: as its own conditional order (`order`),
 * or as a setting on the position (`position`, Bybit and Bitget).
 */
export type ProtectionStyle = "order" | "position";

/** The interface every adapter implements, and the only surface callers see. */
/** One close of part or all of a leg, as the exchange's own history shows it. */
export interface ClosedTrade {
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

export interface VenueAdapter {
  readonly venue: VenueId;
  readonly label: string;
  readonly conditionals?: VenueProtection;
  /** Stops for part of a leg, as the Hedge bot needs them. */
  readonly stepStops?: StepStops;
  readonly protectionStyle?: ProtectionStyle;
  /** Present once the adapter implements every account-setup call. */
  readonly setup?: VenueSetup;

  accountPositionMode?(): Promise<AccountPositionMode>;

  placeOrder(request: OrderRequest): Promise<PlacedOrder>;
  cancelOrder(symbol: string, orderId: string): Promise<void>;
  /** `null` means proved absent, never "the read failed". */
  getOrder(symbol: string, orderId: string, position?: PositionOrderRead): Promise<OrderState | null>;
  /**
   * The order carrying this client id, or `null` for proved absence.
   *
   * Optional on purpose. Every venue in the set can be asked, but only the ones
   * with a read this build has implemented provide it, and a venue without it
   * makes an ambiguous submit *unresolvable* rather than guessed at. That
   * distinction is what keeps a lost answer from becoming a duplicate order, so
   * it belongs in the type.
   *
   * `sentAfter` is when the caller sent the order (ms), when it knows. An
   * exchange that can only search its history by time starts there, so an
   * order that rested for days is still found after a long pause.
   */
  getOrderByClientId?(symbol: string, clientId: string, position?: PositionOrderRead, sentAfter?: number): Promise<ClientIdLookup | null>;

  positions(): Promise<Position[]>;
  balances(): Promise<AccountUsage>;
  /** Closes since `since` (ms), newest first, read from the exchange's own history. */
  closedTrades?(since: number): Promise<ClosedTrade[]>;

  /** Loads the instrument census on first use, like every adapter does. */
  marketRules(symbol: string): Promise<MarketRules | null>;
  instruments(): Promise<Instrument[]>;
}

/**
 * The submit classification.
 * `rejected` = the venue refused definitively, clear the hold. `ambiguous` =
 * the venue may or may not have it, hold the id and never retry with a new one.
 */
export class VenueSubmitError extends Error {
  readonly outcome: "rejected" | "ambiguous";
  override readonly cause?: unknown;
  declare readonly notAttempted?: true;

  constructor(outcome: "rejected" | "ambiguous", message: string, cause?: unknown, options?: { notAttempted: true }) {
    super(message);
    this.name = "VenueSubmitError";
    this.outcome = outcome;
    this.cause = cause;
    if (options?.notAttempted) this.notAttempted = true;
  }

  /** The adapter may have made preflight reads. It never dispatched an order. */
  static beforeOrderDispatch(message: string, cause?: unknown): VenueSubmitError {
    return new VenueSubmitError("rejected", message, cause, { notAttempted: true });
  }
}

/** A refusal raised before anything left the process (`notAttempted`). */
export class VenueRefusal extends Error {
  readonly notAttempted = true;

  constructor(message: string) {
    super(message);
    this.name = "VenueRefusal";
  }
}

/** The answer contradicted the question; never read as absence. */
export class VenueOrderUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VenueOrderUnreadable";
  }
}

/** A venue that exists in name only, kept out rather than invented. */
export class UnsupportedVenueError extends Error {
  readonly venue: string;
  readonly why: string;

  constructor(venue: string, why: string) {
    super(`${venue} has no adapter in this build: ${why}`);
    this.name = "UnsupportedVenueError";
    this.venue = venue;
    this.why = why;
  }
}
