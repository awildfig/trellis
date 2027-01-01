/**
 * Manual trading on Bybit: connect an account, read it, and trade by hand.
 *
 * This is the one place the Accounts screen, the Terminal and Positions go
 * through for a Bybit account. It keeps four promises:
 *
 *  1. A key is checked with Bybit before it is kept, and a key that can
 *     withdraw is refused.
 *  2. Nothing is sent without a preview the person saw. The preview hands back
 *     a one-time token; the order sent is exactly the one previewed.
 *  3. No order is sent twice. Every order carries our own id, written to the
 *     order journal before it is sent. If Bybit's answer is lost, the desk asks
 *     Bybit for that id instead of sending again.
 *  4. A stop that was asked for and is not on the position is reported in red,
 *     with a way to close the position at once.
 *
 * Orders and account connections are state machines (see `lifecycle.ts`):
 * every journal entry and every connected account names its state and keeps
 * the path it took, and only the listed moves are allowed.
 */

import { dealIsOpen, dealStoreFor } from "../runtime/deal-manager.ts";
import { publicMarket, type PublicMarket } from "../execution/public-market.ts";
import { adapterDealVenue, type ProtectionBook } from "../runtime/adapter-deal-venue.ts";
import { adapterLegVenue, hedgesOn } from "../runtime/adapter-leg-venue.ts";
import { bybitDealVenue } from "../runtime/bybit-deal-venue.ts";
import type { DealVenue } from "../runtime/deal-manager.ts";
import { bybitManualVenue, type ManualVenue } from "../runtime/bybit-manual-venue.ts";
import { blofinManualVenue } from "../runtime/blofin-manual-venue.ts";
import { BlofinVenue } from "../execution/blofin.ts";
import { bybitLegVenue } from "../runtime/bybit-leg-venue.ts";
import type { LegVenue } from "../runtime/leg-venue.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../state/files.ts";
import { dirname, join } from "node:path";
import { begin, CONNECTION, move, ORDER, type ConnectionState, type OrderState, type Step, type Tracked } from "./lifecycle.ts";
import {
  BybitError,
  BybitVenue,
  onStep,
  type BybitClosedTrade,
  type BybitOpenOrder,
  type BybitPosition,
  type BybitRules,
  type BybitWallet,
} from "../execution/bybit.ts";
import { BybitPublic } from "../execution/bybit-public.ts";
import { BYBIT_DEMO, BYBIT_MAINNET } from "../execution/bybit.ts";
import type { MarkReader } from "../execution/public-mark.ts";
import { VenueSubmitError, type CredentialCheck, type PositionSide, type VenueAdapter } from "../execution/types.ts";
import {
  otherCancel, otherClose, otherCloseAll, otherOrderId, otherPlace, otherPreview, otherProtect,
  otherFollowUp,
  type OtherAccount, type OtherEntry, type OtherHost, type OtherPlan,
} from "./other-terminal.ts";
import {
  buildAdapter, buildMark, dropProtectionBook, fileProtectionBook, isOtherVenue, needsPassphrase, otherSentence,
  readOtherAccount, venueHasDemo, venueLabel, type OtherCredentials, type OtherVenue,
} from "./other-venues.ts";
import type { FetchLike } from "../execution/wire.ts";
import { AccountStore, type AccountStoreFile, type StoredAccount } from "../state/account-store.ts";
import { saveSettings, type Settings } from "../state/store.ts";

/* ------------------------------------------------------------------ types */

export type AccountKind = "demo" | "real";

/** A refusal with a stable code and a sentence a person can act on. */
export class TradeRefusal extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = "TradeRefusal";
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
  }
}

export interface ConnectRequest {
  readonly exchange: string;
  readonly kind: AccountKind;
  readonly label?: string;
  readonly apiKey: string;
  readonly apiSecret: string;
  /** Bitget, BloFin and WEEX keys come with one; on Aster this box holds the main wallet address. */
  readonly passphrase?: string;
}

export interface KeyCheck {
  readonly permissionsChecked: boolean;
  readonly notes: string[];
  readonly equity: number | null;
}

export interface AccountSnapshot {
  readonly accountId: string;
  readonly ctx: string;
  readonly exchange: string;
  readonly kind: AccountKind;
  readonly label: string;
  readonly readAt: number;
  readonly wallet: BybitWallet;
  readonly marginMode: string | null;
  readonly positions: Array<BybitPosition & { owner: string; protectedBy: { stop: boolean; target: boolean } }>;
  readonly orders: BybitOpenOrder[];
}

export interface PreviewRequest {
  readonly ctx: string;
  readonly symbol: string;
  readonly side: PositionSide;
  readonly type: "market" | "limit";
  /** "usdt" sizes by position value, "qty" by coins. */
  readonly sizeMode: "usdt" | "qty";
  readonly size: number;
  readonly price?: number;
  readonly leverage: number;
  readonly stop?: number;
  readonly target?: number;
  /** Stop and target as a percent from the entry price the preview reads, used when no price is given. */
  readonly stopPct?: number;
  readonly targetPct?: number;
  readonly postOnly?: boolean;
}

interface PlannedOrder {
  readonly accountId: string;
  readonly ctx: string;
  readonly symbol: string;
  readonly side: PositionSide;
  readonly type: "market" | "limit";
  readonly qty: string;
  readonly price?: string;
  readonly leverage: number;
  readonly positionIdx: 0 | 1 | 2;
  readonly stop?: string;
  readonly target?: string;
  readonly postOnly: boolean;
  readonly expiresAt: number;
}

export interface JournalEntry {
  readonly id: string;
  readonly at: number;
  readonly ctx: string;
  readonly accountId: string;
  readonly kind: "open" | "close" | "protect" | "cancel" | "close-all";
  readonly symbol: string;
  readonly side?: PositionSide;
  readonly type?: string;
  readonly qty?: string;
  readonly price?: string;
  readonly stop?: string;
  readonly target?: string;
  readonly leverage?: number;
  /** The order's state in the `ORDER` machine. */
  outcome: OrderState;
  /** Every state the entry has been in, oldest first. */
  history?: Step<OrderState>[];
  orderId?: string;
  filledQty?: number;
  avgPrice?: number;
  message?: string;
  unprotected?: boolean;
  /** Filled with a stop or target that has not been checked on the position yet. */
  protectionPending?: boolean;
}

export interface TradingDeskOptions {
  readonly accounts: AccountStore;
  readonly settings: Settings;
  readonly dataFile: string;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  /** Test hook: where Bybit is. Real installs leave it unset. */
  readonly bybitBaseUrl?: string;
  readonly sleep?: (ms: number) => Promise<void>;
  /** The bot that owns a position (its name), or null when no bot does. */
  readonly ownerOf?: (ctx: string, symbol: string, side: PositionSide) => string | null;
  /**
   * Lets the six exchanges still being checked be connected, marked
   * "Preview". On in a normal install; `TRELLIS_PREVIEW_EXCHANGES=0` hides them.
   */
  readonly previewExchanges?: boolean;
  /** Test hook: where each of the other exchanges is (`TRELLIS_BINANCE_REST` and so on). Real installs leave it unset. */
  readonly otherBaseUrls?: Partial<Record<OtherVenue, string>>;
  /** Test hooks: how another exchange's adapter and price read are built. */
  readonly adapterFor?: (venue: OtherVenue, credentials: OtherCredentials, env: "mainnet" | "demo") => VenueAdapter;
  readonly markFor?: (venue: OtherVenue, env: "mainnet" | "demo") => MarkReader;
  /** Test hook: how another exchange's public chart and book are read. */
  readonly publicFor?: (venue: OtherVenue, env: "mainnet" | "demo") => PublicMarket;
}

const PREVIEW_TTL_MS = 2 * 60_000;
const SNAPSHOT_TTL_MS = 2_000;
const JOURNAL_LIMIT = 500;
/** Bybit's taker fee for USDT perpetuals at the base tier, used for estimates only. */
const TAKER_FEE = 0.00055;

/* -------------------------------------------------------- plain sentences */

/** Bybit refusal codes, said plainly. Unknown codes keep Bybit's own words. */
export function bybitSentence(error: unknown): string {
  const inner = error instanceof VenueSubmitError ? error.cause : error;
  if (inner instanceof BybitError) {
    switch (inner.retCode) {
      case 10003: case 10004: case 33004:
        return "Bybit did not accept this key. Check that you copied the whole key and secret, and that a Demo key is used for a Demo account and a real key for a real one.";
      case 10005:
        return "This key is not allowed to do that. On Bybit, give the key read and write access to Contracts: Orders and Positions.";
      case 10010:
        return "Bybit refused this key from this computer's address. The key is tied to other addresses on Bybit: add this one, or remove the tie.";
      case 10006: case 10018:
        return "Bybit asked the desk to slow down. Wait a few seconds and try again.";
      case 110004: case 110007: case 110012: case 110044: case 110045:
        return "There is not enough free margin in the account for this order. Make it smaller, raise the leverage, or add funds on Bybit.";
      case 110017:
        return "There is no position left to close on this side.";
      case 110013:
        return "Bybit would not set that leverage for this pair. Pick a lower leverage.";
      case 110094: case 110090:
        return "The order is below Bybit's smallest allowed size for this pair. Make it larger.";
      case 30208: case 30209: case 110003:
        return "Bybit rejected the price as too far from the market. Use a price closer to the last trade.";
      case 10001:
        return `Bybit refused the order: ${inner.message.replace(/^bybit \d+: /, "")}.`;
      default:
        return `Bybit refused it (code ${inner.retCode}): ${inner.message.replace(/^bybit \d+: /, "")}.`;
    }
  }
  const message = (inner as Error)?.message ?? String(inner);
  if (/403|country/i.test(message)) {
    return "Bybit refused this computer's internet address. Bybit blocks some countries, so the desk has to run somewhere Bybit allows.";
  }
  if (/timed? ?out|did not answer|transport failed|fetch failed/i.test(message)) {
    return "Bybit did not answer. Check the internet connection and try again.";
  }
  return `Bybit could not be reached: ${message}`;
}

/* ------------------------------------------------------------- the desk */

export class TradingDesk {
  private readonly accounts: AccountStore;
  private readonly settings: Settings;
  private readonly dataFile: string;
  private readonly fetchFn?: FetchLike;
  private readonly now: () => number;
  private readonly baseUrl?: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly venues = new Map<string, { binding: string; venue: BybitVenue }>();
  private readonly snapshots = new Map<string, { at: number; value: Promise<AccountSnapshot> }>();
  private readonly previews = new Map<string, PlannedOrder | OtherPlan>();
  private readonly busy = new Set<string>();
  private readonly publics = new Map<string, BybitPublic>();
  private readonly ownerOf: TradingDeskOptions["ownerOf"];
  private readonly previewOn: boolean;
  private readonly adapterFor: NonNullable<TradingDeskOptions["adapterFor"]>;
  private readonly markFor: NonNullable<TradingDeskOptions["markFor"]>;
  private readonly publicFor: NonNullable<TradingDeskOptions["publicFor"]>;
  private readonly publics = new Map<string, PublicMarket>();
  private readonly others = new Map<string, { binding: string; adapter: VenueAdapter; mark: MarkReader; book: ProtectionBook; deal: DealVenue; grid: LegVenue }>();

  constructor(options: TradingDeskOptions) {
    this.accounts = options.accounts;
    this.settings = options.settings;
    this.dataFile = options.dataFile;
    this.fetchFn = options.fetch;
    this.now = options.now ?? Date.now;
    this.baseUrl = options.bybitBaseUrl;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.ownerOf = options.ownerOf;
    this.previewOn = options.previewExchanges === true;
    const build = (venue: OtherVenue) => ({
      ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
      ...(options.otherBaseUrls?.[venue] ? { baseUrl: options.otherBaseUrls[venue] } : {}),
      now: this.now,
    });
    this.adapterFor = options.adapterFor ?? ((venue, credentials, env) => buildAdapter(venue, credentials, env, build(venue)));
    this.markFor = options.markFor ?? ((venue, env) => buildMark(venue, env, build(venue)));
    this.publicFor = options.publicFor ?? ((venue, env) => publicMarket(venue, { env, ...build(venue) }));
  }

  /**
   * The chart and order book of another exchange's account, read from that
   * exchange's public pages (no key). Null for a Bybit account or an unknown ctx.
   */
  otherPublic(ctx: string | null | undefined): { exchange: OtherVenue; label: string; market: PublicMarket } | null {
    if (!this.previewOn || !ctx) return null;
    const row = this.accounts.find(accountOf(ctx), this.accounts.read());
    const exchange = row ? AccountStore.venueOf(row) : "";
    if (!row || !isOtherVenue(exchange)) return null;
    const env = row.env === "demo" ? "demo" : "mainnet";
    const key = `${exchange}:${env}`;
    let market = this.publics.get(key);
    if (!market) { market = this.publicFor(exchange, env); this.publics.set(key, market); }
    return { exchange, label: venueLabel(exchange), market };
  }

  /** Whether the exchanges still being checked can be connected in this install. */
  get previewExchanges(): boolean {
    return this.previewOn;
  }

  /** Public prices: from the Demo host for a Demo account, the main host otherwise. */
  market(kind: AccountKind = "real"): BybitPublic {
    const base = this.baseUrl ?? (kind === "demo" ? BYBIT_DEMO : BYBIT_MAINNET);
    let found = this.publics.get(base);
    if (!found) {
      found = new BybitPublic({ baseUrl: base, ...(this.fetchFn ? { fetch: this.fetchFn } : {}), now: this.now });
      this.publics.set(base, found);
    }
    return found;
  }

  private newVenue(kind: AccountKind, apiKey: string, apiSecret: string): BybitVenue {
    return new BybitVenue(apiKey, apiSecret, {
      demo: kind === "demo",
      ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
      ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
      now: this.now,
    });
  }

  /* ------------------------------------------------------------ accounts */

  /** Ask Bybit what this key can do. Refuses with the reason; never stores anything. */
  async checkKey(venue: BybitVenue, kind: AccountKind): Promise<KeyCheck> {
    let wallet: BybitWallet;
    try {
      wallet = await venue.wallet();
    } catch (error) {
      if (error instanceof BybitError && error.retCode === 10001) {
        throw new TradeRefusal(409, "not-unified", "Bybit did not show a Unified Trading Account for this key. The desk trades USDT perpetuals in a Unified Trading Account: upgrade the account on Bybit first.");
      }
      throw new TradeRefusal(409, "key-refused", bybitSentence(error));
    }
    const notes: string[] = [];
    let info;
    try {
      info = await venue.keyInfo();
    } catch (error) {
      if (kind === "real") {
        throw new TradeRefusal(409, "key-unchecked", `Bybit did not say what this key is allowed to do, so it was not kept. ${bybitSentence(error)}`);
      }
      info = null;
    }
    if (info) {
      if (info.canWithdraw) {
        throw new TradeRefusal(409, "key-can-withdraw", "This key can withdraw money, so the desk will not keep it. Make a new key on Bybit with withdrawals switched off.");
      }
      if (info.readOnly) {
        throw new TradeRefusal(409, "key-read-only", "This key is read only. Make a key with read and write access to Contracts: Orders and Positions.");
      }
      if (!info.canTrade) {
        throw new TradeRefusal(409, "key-cannot-trade", "This key cannot place contract orders. On Bybit, tick Contracts: Orders and Positions for this key.");
      }
      if (!info.ipBound) {
        notes.push(kind === "real"
          ? "This key is not tied to an internet address, so it would work from anywhere if it leaked. On a server, tie it to the server's address on Bybit. Bybit also ends unbound keys after 90 days."
          : "This key is not tied to an internet address. That is fine for Demo money; Bybit ends unbound keys after 90 days.");
      }
    } else {
      notes.push("Bybit Demo does not say what a key is allowed to do, so only the account read was checked. Demo money cannot be withdrawn.");
    }
    return { permissionsChecked: info !== null, notes, equity: wallet.equity };
  }

  /** Connects and disconnects run one at a time, so two never write the key file over each other. */
  private accountQueue: Promise<unknown> = Promise.resolve();

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.accountQueue.then(action, action);
    this.accountQueue = next.catch(() => undefined);
    return next;
  }

  connect(request: ConnectRequest): Promise<{ account: Record<string, unknown>; check: KeyCheck }> {
    return this.serial(() => this.connectNow(request));
  }

  private async connectNow(request: ConnectRequest): Promise<{ account: Record<string, unknown>; check: KeyCheck }> {
    const exchange = String(request.exchange ?? "").trim().toLowerCase();
    if (isOtherVenue(exchange) && this.previewOn) return this.connectOther(exchange, request);
    if (exchange !== "bybit") {
      throw new TradeRefusal(409, "exchange-not-ready", "Only Bybit can be connected in this version. Other exchanges follow once each one passes the same checks.");
    }
    const kind: AccountKind = request.kind === "real" ? "real" : "demo";
    const apiKey = String(request.apiKey ?? "").trim();
    const apiSecret = String(request.apiSecret ?? "").trim();
    if (!/^[A-Za-z0-9]{8,64}$/.test(apiKey)) {
      throw new TradeRefusal(400, "key-shape", "That does not look like a Bybit API key. Copy the key again from Bybit, without spaces.");
    }
    if (!/^[A-Za-z0-9]{8,128}$/.test(apiSecret)) {
      throw new TradeRefusal(400, "secret-shape", "That does not look like a Bybit API secret. Copy the secret again; Bybit shows it only once, so you may need a new key.");
    }
    const fingerprint = createHash("sha256").update(`bybit:${kind}:${apiKey}`).digest("hex").slice(0, 16);
    const file = this.accounts.read();
    if (file.accounts.some((row) => row.keyFingerprint === fingerprint)) {
      throw new TradeRefusal(409, "key-already-connected", "This key is already connected.");
    }

    const connection: Tracked<ConnectionState> = begin(CONNECTION, this.now());
    let check: KeyCheck;
    try {
      check = await this.checkKey(this.newVenue(kind, apiKey, apiSecret), kind);
    } catch (error) {
      move(CONNECTION, connection, "refused", this.now());
      throw error;
    }
    move(CONNECTION, connection, "connected", this.now());

    const id = `bybit-${kind}-${randomBytes(3).toString("hex")}`;
    const label = String(request.label ?? "").trim().slice(0, 40) || (kind === "demo" ? "Bybit Demo" : "Bybit");
    const now = this.now();
    let row: StoredAccount;
    try {
      row = {
        id,
        exchange: "bybit",
        label,
        env: kind === "demo" ? "demo" : "mainnet",
        markets: ["futures"],
        apiKeyEnc: this.accounts.seal(file.salt, apiKey),
        apiSecretEnc: this.accounts.seal(file.salt, apiSecret),
        keyTail: apiKey.slice(-4),
        keyFingerprint: fingerprint,
        connectedAt: now,
        keyCheck: { at: now, permissionsChecked: check.permissionsChecked, notes: check.notes },
        connection,
      };
    } catch (error) {
      throw new TradeRefusal(500, "key-store", `The key could not be locked away on this computer: ${(error as Error).message}`);
    }
    const next: AccountStoreFile = {
      ...file,
      activeId: file.activeId ?? id,
      accounts: [...file.accounts, row],
    };
    this.accounts.write(next);
    this.mirror(row);
    return { account: this.publicRow(row), check };
  }

  /**
   * Connect one of the six exchanges still being checked. Same promises as
   * Bybit: the key is checked with the exchange before it is kept, and a key
   * the exchange says can withdraw is refused.
   */
  private async connectOther(exchange: OtherVenue, request: ConnectRequest): Promise<{ account: Record<string, unknown>; check: KeyCheck }> {
    const name = venueLabel(exchange);
    const kind: AccountKind = request.kind === "real" ? "real" : "demo";
    if (kind === "demo" && !venueHasDemo(exchange)) {
      throw new TradeRefusal(400, "no-demo", `${name} has no practice-money mode. Choose a real account, and start small.`);
    }
    const credentials: OtherCredentials = {
      apiKey: String(request.apiKey ?? "").trim(),
      apiSecret: String(request.apiSecret ?? "").trim(),
      passphrase: String(request.passphrase ?? "").trim(),
    };
    const usable = (text: string) => text.length >= 6 && text.length <= 256 && !/\s/.test(text);
    if (!usable(credentials.apiKey)) throw new TradeRefusal(400, "key-shape", `That does not look like a ${name} key. Copy it again from ${name}, without spaces.`);
    if (!usable(credentials.apiSecret)) throw new TradeRefusal(400, "secret-shape", `That does not look like a ${name} secret. Copy it again; most exchanges show it only once, so you may need a new key.`);
    if (needsPassphrase(exchange) && !credentials.passphrase) {
      throw new TradeRefusal(400, "passphrase-missing", exchange === "aster"
        ? "Aster also needs the address of the wallet you sign in to Aster with."
        : `${name} keys come with a passphrase you chose when making the key. Enter it too.`);
    }
    const env = kind === "demo" ? "demo" : "mainnet";
    const fingerprint = createHash("sha256").update(`${exchange}:${kind}:${credentials.apiKey}`).digest("hex").slice(0, 16);
    const file = this.accounts.read();
    if (file.accounts.some((row) => row.keyFingerprint === fingerprint)) {
      throw new TradeRefusal(409, "key-already-connected", "This key is already connected.");
    }

    const connection: Tracked<ConnectionState> = begin(CONNECTION, this.now());
    let verdict: CredentialCheck;
    let equity: number | null = null;
    try {
      let adapter: VenueAdapter;
      try {
        adapter = this.adapterFor(exchange, credentials, env);
      } catch (error) {
        throw new TradeRefusal(400, "key-shape", otherSentence(name, error).replace(`${name} said: `, ""));
      }
      if (!adapter.setup) throw new TradeRefusal(409, "exchange-not-ready", `${name} cannot be connected yet.`);
      try {
        verdict = await adapter.setup.verifyCredentials();
      } catch (error) {
        throw new TradeRefusal(409, "key-refused", `${name} did not accept this key. ${otherSentence(name, error)}`);
      }
      if (!verdict.canRead) throw new TradeRefusal(409, "key-refused", `${name} did not let this key read the account. Check the key, the secret${needsPassphrase(exchange) ? " and the passphrase" : ""}.`);
      if (verdict.canWithdraw === true) {
        throw new TradeRefusal(409, "key-can-withdraw", `This key can withdraw money, so the desk will not keep it. Make a new key on ${name} with withdrawals switched off.`);
      }
      if (verdict.canTrade === false) {
        throw new TradeRefusal(409, "key-cannot-trade", `This key cannot place futures orders. On ${name}, give the key permission to trade futures.`);
      }
      try {
        const usage = await adapter.balances();
        equity = usage.equityUsd ?? usage.walletBalanceUsd ?? null;
      } catch (error) {
        throw new TradeRefusal(409, "key-refused", `The futures account could not be read with this key. ${otherSentence(name, error)}`);
      }
    } catch (error) {
      move(CONNECTION, connection, "refused", this.now());
      throw error;
    }
    move(CONNECTION, connection, "connected", this.now());

    const notes = [...verdict.notes];
    if (verdict.canWithdraw === null) {
      notes.push(`${name} does not tell the desk whether this key can withdraw. Check on ${name} that withdrawals are switched off for it.`);
    }
    notes.push(`Bots trade ${name} in two-sided (hedge) mode. The desk switches the account to it before a bot's first order.`);
    notes.push(`${name} is a preview here: it has been checked against a practice copy, not yet against ${name} itself.`);
    const check: KeyCheck = { permissionsChecked: verdict.canWithdraw !== null && verdict.canTrade !== null, notes, equity };

    const id = `${exchange}-${kind}-${randomBytes(3).toString("hex")}`;
    const label = String(request.label ?? "").trim().slice(0, 40) || (kind === "demo" ? `${name} Demo` : name);
    const now = this.now();
    let row: StoredAccount;
    try {
      row = {
        id,
        exchange,
        label,
        env,
        markets: ["futures"],
        apiKeyEnc: this.accounts.seal(file.salt, credentials.apiKey),
        apiSecretEnc: this.accounts.seal(file.salt, credentials.apiSecret),
        ...(credentials.passphrase ? { apiPassphraseEnc: this.accounts.seal(file.salt, credentials.passphrase) } : {}),
        keyTail: credentials.apiKey.slice(-4),
        keyFingerprint: fingerprint,
        connectedAt: now,
        keyCheck: { at: now, permissionsChecked: check.permissionsChecked, notes },
        connection,
      };
    } catch (error) {
      throw new TradeRefusal(500, "key-store", `The key could not be locked away on this computer: ${(error as Error).message}`);
    }
    this.accounts.write({ ...file, activeId: file.activeId ?? id, accounts: [...file.accounts, row] });
    this.mirror(row);
    return { account: this.publicRow(row), check };
  }

  /** Whether the desk works with this stored account: Bybit always, the others only in preview. */
  private handles(row: StoredAccount | null | undefined): boolean {
    if (!row || !row.apiKeyEnc || !row.apiSecretEnc) return false;
    const venue = AccountStore.venueOf(row);
    return venue === "bybit" || (this.previewOn && isOtherVenue(venue));
  }

  /**
   * An account on one of the other six exchanges, with its adapter, price
   * read and remembered stops; null when the context is not such an account
   * or the preview switch is off.
   */
  private other(ctx: string): { row: StoredAccount; exchange: OtherVenue; kind: AccountKind; adapter: VenueAdapter; mark: MarkReader; book: ProtectionBook; deal: DealVenue; grid: LegVenue } | null {
    if (!this.previewOn) return null;
    const accountId = accountOf(ctx);
    const file = this.accounts.read();
    const row = this.accounts.find(accountId, file);
    const exchange = row ? AccountStore.venueOf(row) : "";
    if (!row || !isOtherVenue(exchange) || !row.apiKeyEnc) return null;
    const kind: AccountKind = row.env === "demo" ? "demo" : "real";
    const binding = JSON.stringify([file.salt, row.env, row.apiKeyEnc, row.apiSecretEnc, row.apiPassphraseEnc ?? null]);
    const cached = this.others.get(accountId);
    if (cached && cached.binding === binding) return { row, exchange, kind, ...cached };
    let credentials;
    try {
      credentials = this.accounts.credentialsFor(accountId, file);
    } catch (error) {
      throw new TradeRefusal(409, "key-unreadable", `The stored key could not be opened: ${(error as Error).message}. Remove the account and connect it again.`);
    }
    const env = kind === "demo" ? "demo" : "mainnet";
    const adapter = this.adapterFor(exchange, credentials, env);
    const mark = this.markFor(exchange, env);
    const book = fileProtectionBook(this.dataFile, accountId);
    // One view per account, kept: what each has learned about the account
    // (that it is in two-sided mode, a pair's rules) must outlive a bot's round.
    const built = { binding, adapter, mark, book, deal: adapterDealVenue(adapter, mark, book), grid: adapterLegVenue(adapter, mark, book) };
    this.others.set(accountId, built);
    return { row, exchange, kind, ...built };
  }

  /** The settings document's copy of an account, so every screen sees it. Keys never go here. */
  private mirror(row: StoredAccount): void {
    const settings = this.settings;
    const ctx = `${row.id}:futures`;
    const list = Array.isArray(settings.accounts) ? settings.accounts.filter((item: any) => item?.id !== row.id) : [];
    list.push({
      id: row.id,
      venue: AccountStore.venueOf(row) || "bybit",
      contextId: ctx,
      label: row.label,
      env: row.env,
      markets: ["futures"],
      // The settings copy only says a key exists; the key itself is in accounts.json.
      apiKeyEnc: "stored",
      keyTail: row.keyTail,
      validation: row.keyCheck ?? null,
    });
    settings.accounts = list;
    settings.contexts ??= {};
    if (!settings.contexts[ctx]) {
      const template = Object.values(settings.contexts)[0] as Settings | undefined;
      const context: Settings = template ? structuredClone(template) : {};
      // A new account never inherits a running bot.
      for (const slot of Object.values(context.botSlots ?? {}) as Settings[]) slot.enabled = false;
      // Averaging bots belong to the account they were made on (their ids key their deals).
      delete context.averagingBots;
      delete context.manualBot;
      settings.contexts[ctx] = context;
    }
    saveSettings(this.dataFile, settings);
  }

  remove(accountId: string): Promise<void> {
    return this.serial(() => this.removeNow(accountId));
  }

  private async removeNow(accountId: string): Promise<void> {
    const file = this.accounts.read();
    const row = this.accounts.find(accountId, file);
    const listed = Array.isArray(this.settings.accounts) && this.settings.accounts.some((item: any) => item?.id === accountId);
    if (!row && !listed) throw new TradeRefusal(404, "no-account", "That account is not connected.");
    if (dealStoreFor(this.dataFile).all().some((deal) => deal.account === `${accountId}:futures` && deal.cruiserEntry && dealIsOpen(deal))) {
      throw new TradeRefusal(409, "cruiser-trade-open", "Close this account's open Cruiser trades before disconnecting it.");
    }
    if (row) move(CONNECTION, connectionOf(row), "disconnected", this.now());
    const remaining = file.accounts.filter((item) => item.id !== accountId);
    this.accounts.write({
      ...file,
      activeId: file.activeId === accountId ? (remaining[0]?.id ?? null) : file.activeId,
      accounts: remaining,
    });
    this.settings.accounts = (this.settings.accounts ?? []).filter((item: any) => item?.id !== accountId);
    if (this.settings.contexts) delete this.settings.contexts[`${accountId}:futures`];
    saveSettings(this.dataFile, this.settings);
    this.venues.delete(accountId);
    this.others.delete(accountId);
    this.snapshots.delete(accountId);
    if (row && isOtherVenue(AccountStore.venueOf(row))) dropProtectionBook(this.dataFile, accountId);
  }

  private publicRow(row: StoredAccount): Record<string, unknown> {
    return {
      id: row.id,
      exchange: AccountStore.venueOf(row) || "bybit",
      kind: row.env === "demo" ? "demo" : "real",
      label: row.label,
      ctx: `${row.id}:futures`,
      keyTail: row.keyTail ?? null,
      connectedAt: row.connectedAt ?? null,
      keyCheck: row.keyCheck ?? null,
      connection: connectionOf(row).state,
    };
  }

  /** Move an account's connection and save it. Ignores a move that is not allowed from where it is. */
  private moveConnection(accountId: string, to: ConnectionState): void {
    const file = this.accounts.read();
    const row = this.accounts.find(accountId, file);
    if (!row) return;
    const connection = connectionOf(row);
    if (connection.state === to) return;
    try {
      move(CONNECTION, connection, to, this.now());
    } catch {
      return;
    }
    this.accounts.write({ ...file, accounts: file.accounts.map((item) => item.id === accountId ? { ...item, connection } : item) });
  }

  /** The accounts this desk holds keys for and works with. */
  list(): Record<string, unknown>[] {
    return this.accounts.list()
      .filter((row) => this.handles(row))
      .map((row) => this.publicRow(row));
  }

  /** Whether a context belongs to an account the desk holds keys for and works with. */
  ownsContext(ctx: string | null | undefined): boolean {
    if (!ctx) return false;
    return this.handles(this.accounts.find(accountOf(ctx)));
  }

  private account(ctx: string): { row: StoredAccount; kind: AccountKind; venue: BybitVenue } {
    const accountId = accountOf(ctx);
    const file = this.accounts.read();
    const row = this.accounts.find(accountId, file);
    if (row && this.previewOn && isOtherVenue(AccountStore.venueOf(row)) && row.apiKeyEnc) {
      const name = venueLabel(AccountStore.venueOf(row));
      throw new TradeRefusal(409, "exchange-not-ready", `That is not available on ${name} yet.`);
    }
    if (!row || AccountStore.venueOf(row) !== "bybit" || !row.apiKeyEnc) {
      throw new TradeRefusal(409, "no-account", "Connect a Bybit account on the Accounts screen first.");
    }
    const kind: AccountKind = row.env === "demo" ? "demo" : "real";
    const binding = JSON.stringify([file.salt, row.env, row.apiKeyEnc, row.apiSecretEnc]);
    const cached = this.venues.get(accountId);
    if (cached && cached.binding === binding) return { row, kind, venue: cached.venue };
    let credentials;
    try {
      credentials = this.accounts.credentialsFor(accountId, file);
    } catch (error) {
      throw new TradeRefusal(409, "key-unreadable", `The stored key could not be opened: ${(error as Error).message}. Remove the account and connect it again.`);
    }
    const venue = this.newVenue(kind, credentials.apiKey, credentials.apiSecret);
    this.venues.set(accountId, { binding, venue });
    return { row, kind, venue };
  }

  /**
   * The deal manager's view of a market's Bybit account, or null when the
   * market has no usable Bybit key. Orders go through the same `BybitVenue`
   * as manual trading, so every one carries the broker id.
   */
  botVenue(ctx: string): DealVenue | null {
    let found;
    try {
      const other = this.other(ctx);
      if (other) return other.deal;
      found = this.account(ctx);
    } catch {
      return null;
    }
    const { kind, venue } = found;
    return bybitDealVenue(venue, async (symbol) => (await this.market(kind).ticker(symbol))?.mark ?? null);
  }

  /** The Manual bot's view of an eligible account. */
  manualVenue(ctx: string): ManualVenue | null {
    try {
      const other = this.other(ctx);
      if (other) return other.exchange === "blofin" && other.kind === "demo" && other.adapter instanceof BlofinVenue
        ? blofinManualVenue(other.adapter, ctx) : null;
      return bybitManualVenue(this.account(ctx).venue);
    } catch {
      return null;
    }
  }

  /**
   * The Hedge bot's and Grids' view of a market's account (both sides of a
   * pair at once), or null when the market has no usable key. On Bybit,
   * orders go through the same `BybitVenue` as manual trading, so every one
   * carries the broker id. On the other six, the account's adapter serves it,
   * once that adapter can hold a stop for one hedge step.
   */
  legVenue(ctx: string): LegVenue | null {
    try {
      const other = this.other(ctx);
      if (other) return hedgesOn(other.adapter) ? other.grid : null;
    } catch {
      return null;
    }
    let found;
    try {
      found = this.account(ctx);
    } catch {
      return null;
    }
    const { kind, venue } = found;
    return bybitLegVenue(venue, async (symbol) => (await this.market(kind).ticker(symbol))?.mark ?? null);
  }

  /** Grids' view of an account: the same as the Hedge bot's, and on every exchange. */
  gridVenue(ctx: string): LegVenue | null {
    try {
      const other = this.other(ctx);
      if (other) return other.grid;
    } catch {
      return null;
    }
    return this.legVenue(ctx);
  }

  /** An account on one of the other six exchanges, as trading by hand needs it. */
  private otherAccount(ctx: string): OtherAccount | null {
    const found = this.other(ctx);
    if (!found) return null;
    return {
      accountId: found.row.id, ctx: `${found.row.id}:futures`, label: String(found.row.label ?? venueLabel(found.exchange)),
      name: venueLabel(found.exchange), kind: found.kind, adapter: found.adapter, mark: found.mark, book: found.book, deal: found.deal,
    };
  }

  /**
   * A pair's price and order rules on one of the other six exchanges, for the
   * Terminal's ticket; null when the context is not such an account.
   */
  async otherMarket(ctx: string | null | undefined, symbol: string): Promise<Record<string, unknown> | null> {
    const found = ctx ? this.other(ctx) : null;
    if (!found) return null;
    const name = venueLabel(found.exchange);
    let rules;
    let mark: number | null;
    try {
      [rules, mark] = await Promise.all([found.adapter.marketRules(symbol), found.mark(symbol)]);
    } catch (error) {
      throw new TradeRefusal(503, "price-unread", `The price for ${symbol} did not load. ${otherSentence(name, error)}`);
    }
    if (!rules) throw new TradeRefusal(404, "no-pair", `${symbol} is not a USDT perpetual on ${name}.`);
    return {
      symbol,
      exchange: name,
      // Only the mark price is read here; the chart and order book come from `otherPublic`.
      ticker: { symbol, last: mark, mark, bid: null, ask: null, change24hPct: null, high24h: null, low24h: null, fundingRate: null },
      rules: { minQty: rules.minQty, qtyStep: String(rules.qtyStep), tickSize: String(rules.priceStep), minNotional: rules.minNotional, maxLeverage: 125, minLeverage: 1 },
    };
  }

  /** What trading by hand on another exchange borrows from the desk: its journal, clock and refusals. */
  private otherHost(): OtherHost {
    return {
      now: () => this.now(),
      sleep: (ms) => this.sleep(ms),
      refuse: (status, code, message) => new TradeRefusal(status, code, message),
      entry: (fields) => ({ id: otherOrderId(fields.kind === "open" ? "o" : fields.kind === "close" ? "c" : "n", this.now()), at: this.now(), ...fields, ...this.fresh() }) as OtherEntry,
      journal: (entry) => this.journal(entry as unknown as JournalEntry),
      advance: (entry, to) => this.advance(entry as unknown as JournalEntry, to),
      maxOrderUsdt: () => {
        const cap = Number(this.settings.manualTrading?.maxOrderUsdt);
        return Number.isFinite(cap) && cap > 0 ? cap : null;
      },
    };
  }

  /* --------------------------------------------------------- live reads */

  /** Check a retired deal's pair directly on the exchange before archiving its local record. */
  async legacyPairIsClear(ctx: string, raw: string): Promise<boolean> {
    const symbol = cleanSymbol(raw);
    if (symbol !== raw) return false;
    const accountVenue = () => this.other(ctx)?.adapter ?? this.account(ctx).venue;
    const adapter = accountVenue();
    if (!adapter.setup) throw new TradeRefusal(409, "orders-unread", "This exchange cannot verify the pair's open orders.");
    const flat = async () => !(await adapter.positions()).some((row) => row.symbol === symbol && row.size > 0);
    if (!await flat()) return false;
    const orders = await adapter.setup.openOrders(symbol);
    return orders.length === 0 && await flat() && accountVenue() === adapter;
  }

  /** The same read for an account on one of the other six exchanges. */
  private async otherSnapshot(found: NonNullable<ReturnType<TradingDesk["other"]>>, fresh: boolean): Promise<AccountSnapshot> {
    const { row, exchange, kind, adapter, mark, book } = found;
    const cached = this.snapshots.get(row.id);
    if (!fresh && cached && this.now() - cached.at < SNAPSHOT_TTL_MS) return cached.value;
    const name = venueLabel(exchange);
    const value = (async () => {
      try {
        const read = await readOtherAccount(adapter, mark, book, name);
        // Orders that were waiting (or never confirmed) and are no longer resting: find out what became of them.
        const since = this.now() - 7 * 24 * 60 * 60 * 1000;
        const waiting = this.readJournal().filter((entry) => entry.accountId === row.id && (entry.kind === "open" || entry.kind === "close")
          && (entry.outcome === "placed" || entry.outcome === "unknown") && entry.at >= since);
        if (waiting.length) {
          await otherFollowUp(adapter, this.otherHost(), waiting as unknown as OtherEntry[], new Set(read.orders.map((order) => order.orderId)), this.lookedAt);
        }
        const ours = new Set(this.readJournal().filter((entry) => entry.accountId === row.id && entry.kind === "open").map((entry) => `${entry.symbol}|${entry.side}`));
        if (connectionOf(row).state === "key-problem") this.moveConnection(row.id, "connected");
        return {
          accountId: row.id,
          ctx: `${row.id}:futures`,
          exchange,
          kind,
          label: String(row.label ?? name),
          readAt: this.now(),
          wallet: read.wallet,
          marginMode: null,
          positions: read.positions.map((position) => ({
            ...position,
            owner: this.ownerOf?.(`${row.id}:futures`, position.symbol, position.side)
              ?? (ours.has(`${position.symbol}|${position.side}`) ? "Terminal" : "Outside the desk"),
            protectedBy: { stop: position.stopLoss !== null, target: position.takeProfit !== null },
          })),
          orders: read.orders,
        };
      } catch (error) {
        this.snapshots.delete(row.id);
        throw new TradeRefusal(503, "account-unread", `Could not read the account. ${otherSentence(name, error)}`);
      }
    })();
    this.snapshots.set(row.id, { at: this.now(), value });
    return value;
  }

  async snapshot(ctx: string, fresh = false): Promise<AccountSnapshot> {
    const other = this.other(ctx);
    if (other) return this.otherSnapshot(other, fresh);
    const { row, kind, venue } = this.account(ctx);
    const cached = this.snapshots.get(row.id);
    if (!fresh && cached && this.now() - cached.at < SNAPSHOT_TTL_MS) return cached.value;
    const value = (async () => {
      try {
        let [wallet, positions, orders, marginMode] = await Promise.all([
          venue.wallet(),
          venue.openPositions(),
          venue.openOrders(),
          venue.marginMode(),
        ]);
        if (connectionOf(row).state === "key-problem") this.moveConnection(row.id, "connected");
        // When a waiting order turned out to have filled, its stop may have just
        // been set, so read the positions again.
        if (await this.reconcile(venue, row.id, orders)) positions = await venue.openPositions();
        const ours = new Set(this.readJournal().filter((entry) => entry.accountId === row.id && entry.kind === "open").map((entry) => `${entry.symbol}|${entry.side}`));
        return {
          accountId: row.id,
          ctx: `${row.id}:futures`,
          exchange: "bybit" as const,
          kind,
          label: String(row.label ?? "Bybit"),
          readAt: this.now(),
          wallet,
          marginMode,
          positions: positions.map((position) => ({
            ...position,
            owner: this.ownerOf?.(`${row.id}:futures`, position.symbol, position.side)
              ?? (ours.has(`${position.symbol}|${position.side}`) ? "Terminal" : "Outside the desk"),
            protectedBy: { stop: position.stopLoss !== null, target: position.takeProfit !== null },
          })),
          orders,
        };
      } catch (error) {
        this.snapshots.delete(row.id);
        if (error instanceof TradeRefusal) throw error;
        if (error instanceof BybitError && KEY_TURNED_AWAY.has(error.retCode)) {
          this.moveConnection(row.id, "key-problem");
          throw new TradeRefusal(409, "key-problem", `Bybit turned the stored key away. ${bybitSentence(error)} Make a new key on Bybit, then remove this account and connect it again.`);
        }
        throw new TradeRefusal(503, "account-unread", `Could not read the account. ${bybitSentence(error)}`);
      }
    })();
    this.snapshots.set(row.id, { at: this.now(), value });
    return value;
  }

  /**
   * Bring journal entries that are still waiting (a limit order on Bybit, or an
   * order whose answer was lost) up to date with what Bybit says happened.
   * A few per read, newest first, so a refresh stays quick.
   */
  /**
   * A limit order's stop and target start once it fills: check they are on the
   * position, and mark the entry unprotected when they could not be set.
   * Only the newest stop or target asked for on this position counts: an older
   * order must not loosen a newer one, or one set from Positions.
   */
  private async protectFill(venue: BybitVenue, accountId: string, entry: JournalEntry, protectedNow: Set<string>): Promise<{ ok: boolean; message?: string } | null> {
    if (entry.kind !== "open" || !entry.side || !(entry.stop || entry.target)) return null;
    const key = `${entry.symbol}|${entry.side}`;
    // Stop and target each follow the newest request for that level alone: a
    // newer target does not replace an older stop, and the reverse.
    const later = this.readJournal().filter((other) => other.accountId === accountId && other.id !== entry.id
      && `${other.symbol}|${other.side}` === key && other.at > entry.at
      && (other.kind === "protect" || other.kind === "open") && other.outcome !== "refused" && other.outcome !== "cancelled");
    const stop = entry.stop && !later.some((other) => other.stop) && !protectedNow.has(`${key}|stop`) ? entry.stop : undefined;
    const target = entry.target && !later.some((other) => other.target) && !protectedNow.has(`${key}|target`) ? entry.target : undefined;
    if (!stop && !target) {
      if (entry.protectionPending) { entry.protectionPending = false; this.journal(entry); }
      return null;
    }
    let protection: { ok: boolean; message?: string };
    try {
      const mode = await venue.symbolPositionMode(entry.symbol);
      protection = await this.ensureProtection(venue, {
        symbol: entry.symbol,
        positionIdx: BybitVenue.positionIdx(mode, entry.side),
        ...(stop ? { stop } : {}),
        ...(target ? { target } : {}),
      });
    } catch (error) {
      // Keep it waiting so the next read checks again, and say so meanwhile.
      entry.protectionPending = true;
      entry.message = `Filled. The stop and target could not be checked yet (${bybitSentence(error)}); the desk checks again on the next read.`;
      this.journal(entry);
      throw error;
    }
    if (stop) protectedNow.add(`${key}|stop`);
    if (target) protectedNow.add(`${key}|target`);
    entry.protectionPending = false;
    if (!protection.ok) {
      entry.unprotected = true;
      entry.message = protection.message;
    }
    this.journal(entry);
    return protection;
  }

  /** When each waiting journal entry was last looked up on Bybit, by turn. */
  private readonly lookedAt = new Map<string, number>();
  private lookTurn = 0;

  private async reconcile(venue: BybitVenue, accountId: string, open: BybitOpenOrder[]): Promise<boolean> {
    let filledAny = false;
    const protectedNow = new Set<string>();
    const resting = new Set(open.map((order) => order.orderId));
    const since = this.now() - 7 * 24 * 60 * 60 * 1000;
    const waiting = this.readJournal()
      .filter((entry) => entry.accountId === accountId && (entry.kind === "open" || entry.kind === "close"))
      .filter((entry) => (entry.outcome === "placed" || entry.outcome === "unknown" || (entry.outcome === "filled" && entry.protectionPending)) && entry.at >= since)
      .filter((entry) => !entry.orderId || !resting.has(entry.orderId))
      // Least recently looked at first (newest first among equals), so orders
      // Bybit cannot find never keep older ones from being brought up to date.
      .map((entry, index) => ({ entry, index, last: this.lookedAt.get(entry.id) ?? 0 }))
      .sort((a, b) => a.last - b.last || a.index - b.index)
      .slice(0, 5)
      .map((item) => item.entry);
    for (const entry of waiting) {
      this.lookedAt.set(entry.id, ++this.lookTurn);
      try {
        if (entry.outcome === "filled") {
          // Already filled: only its stop and target still need checking.
          // A stop set now changes the position, so it is read again.
          if (await this.protectFill(venue, accountId, entry, protectedNow)) filledAny = true;
          continue;
        }
        let state;
        if (entry.orderId) {
          state = await venue.getOrder(entry.symbol, entry.orderId);
        } else {
          const lookup = await venue.getOrderByClientId(entry.symbol, entry.id);
          if (lookup) {
            entry.orderId = lookup.orderId;
            state = lookup.state;
          }
        }
        if (!state) continue;
        if (state.status === "filled" || (state.status === "gone" && state.filledBase > 0)) {
          entry.filledQty = state.filledBase;
          entry.avgPrice = state.avgPrice;
          if (entry.kind === "open" && (entry.stop || entry.target)) entry.protectionPending = true;
          this.advance(entry, "filled");
          filledAny = true;
          await this.protectFill(venue, accountId, entry, protectedNow);
        } else if (state.status === "gone") {
          this.advance(entry, "cancelled");
        } else if (entry.outcome === "unknown") {
          this.advance(entry, "placed");
        }
      } catch {
        // try again on the next read
      }
    }
    return filledAny;
  }

  async closedTrades(ctx: string): Promise<BybitClosedTrade[]> {
    // Every close of the last seven days, so the weekly total and win rate are whole.
    const since = this.now() - 7 * 24 * 60 * 60 * 1000;
    const other = this.other(ctx);
    if (other) {
      if (!other.adapter.closedTrades) return [];
      const name = venueLabel(other.exchange);
      try {
        return await other.adapter.closedTrades(since);
      } catch (error) {
        throw new TradeRefusal(503, "history-unread", `Could not read closed trades. ${otherSentence(name, error)}`);
      }
    }
    const { venue } = this.account(ctx);
    try {
      return await venue.closedPnl({ startTime: since });
    } catch (error) {
      throw new TradeRefusal(503, "history-unread", `Could not read closed trades. ${bybitSentence(error)}`);
    }
  }

  /* ------------------------------------------------------------- preview */

  private async rulesFor(venue: BybitVenue, symbol: string): Promise<BybitRules> {
    let rules: BybitRules | null;
    try {
      rules = await venue.marketRules(symbol);
    } catch (error) {
      throw new TradeRefusal(503, "rules-unread", `The pair list did not load. ${bybitSentence(error)}`);
    }
    if (!rules) throw new TradeRefusal(404, "no-pair", `${symbol} is not a Bybit USDT perpetual.`);
    return rules;
  }

  async preview(input: PreviewRequest): Promise<Record<string, unknown>> {
    const symbol = cleanSymbol(input.symbol);
    const side: PositionSide = input.side === "short" ? "short" : "long";
    const type = input.type === "limit" ? "limit" : "market";
    const elsewhere = this.otherAccount(input.ctx);
    if (elsewhere) {
      const { plan, view } = await otherPreview(elsewhere, this.otherHost(), { ...input, symbol, side, type }, PREVIEW_TTL_MS);
      const token = randomBytes(12).toString("hex");
      this.prunePreviews();
      this.previews.set(token, plan);
      return { token, ...view };
    }
    const { row, kind, venue } = this.account(input.ctx);
    const rules = await this.rulesFor(venue, symbol);
    const ticker = await this.market(kind).ticker(symbol).catch((error) => {
      throw new TradeRefusal(503, "price-unread", `The price for ${symbol} did not load. ${bybitSentence(error)}`);
    });
    const marketPrice = side === "long" ? ticker?.ask ?? ticker?.last : ticker?.bid ?? ticker?.last;
    if (!marketPrice || !(marketPrice > 0)) throw new TradeRefusal(503, "price-unread", `Bybit sent no price for ${symbol}.`);

    let priceText: string | undefined;
    let reference = marketPrice;
    if (type === "limit") {
      if (!(Number(input.price) > 0)) throw new TradeRefusal(400, "no-price", "A limit order needs a price.");
      priceText = onStep(Number(input.price), rules.priceStepText ?? String(rules.priceStep), "nearest");
      reference = Number(priceText);
    }

    if (!(Number(input.size) > 0)) throw new TradeRefusal(400, "no-size", "Enter a size above zero.");
    const rawQty = input.sizeMode === "qty" ? Number(input.size) : Number(input.size) / reference;
    const qty = onStep(rawQty, rules.qtyStepText ?? String(rules.qtyStep), "down");
    const qtyNumber = Number(qty);
    const notional = qtyNumber * reference;
    if (!(qtyNumber > 0) || qtyNumber < rules.minQty) {
      throw new TradeRefusal(400, "below-minimum", `That is below the smallest ${symbol} order, ${rules.minQty} ${baseOf(symbol)} (about ${fixed(rules.minQty * reference, 2)} USDT).`);
    }
    if (rules.minNotionalValue && notional < rules.minNotionalValue) {
      throw new TradeRefusal(400, "below-minimum", `Bybit's smallest order is worth ${rules.minNotionalValue} USDT. This one is worth ${fixed(notional, 2)} USDT.`);
    }
    const maxQty = type === "market" ? rules.maxMarketQty ?? rules.maxQty : rules.maxQty;
    if (maxQty && qtyNumber > maxQty) {
      throw new TradeRefusal(400, "above-maximum", `That is above the largest single ${symbol} order, ${maxQty} ${baseOf(symbol)}. Split it.`);
    }
    const cap = Number(this.settings.manualTrading?.maxOrderUsdt);
    if (Number.isFinite(cap) && cap > 0 && notional > cap) {
      throw new TradeRefusal(400, "above-cap", `That is above your own limit of ${fixed(cap, 2)} USDT per order, set in Settings.`);
    }

    const leverage = Math.round(Number(input.leverage) || 0);
    if (!(leverage >= Math.max(1, rules.minLeverage) && leverage <= rules.maxLeverage)) {
      throw new TradeRefusal(400, "leverage-range", `Leverage for ${symbol} runs from ${Math.max(1, rules.minLeverage)}x to ${rules.maxLeverage}x.`);
    }

    const tick = rules.priceStepText ?? String(rules.priceStep);
    // A percent is measured from the price read just now, never from a price the page held.
    const fromPct = (pct: number | undefined, isStop: boolean) => {
      if (!(Number(pct) > 0)) return undefined;
      const down = (side === "long") === isStop;
      return reference * (down ? 1 - Number(pct) / 100 : 1 + Number(pct) / 100);
    };
    // A percent stop of 100 or more has no price on the losing side; refuse it
    // rather than send the order with no stop.
    if (!(Number(input.stop) > 0) && Number(input.stopPct) >= 100) {
      throw new TradeRefusal(400, "stop-too-far", "The stop is a percent away from the entry price, so it has to be under 100. For example, 5 means 5% away.");
    }
    if (!(Number(input.target) > 0) && side === "short" && Number(input.targetPct) >= 100) {
      throw new TradeRefusal(400, "target-too-far", "For a short, the target is a percent below the entry price, so it has to be under 100.");
    }
    const stopWanted = Number(input.stop) > 0 ? Number(input.stop) : fromPct(input.stopPct, true);
    const targetWanted = Number(input.target) > 0 ? Number(input.target) : fromPct(input.targetPct, false);
    const stopText = stopWanted && stopWanted > 0 ? onStep(stopWanted, tick, "nearest") : undefined;
    const targetText = targetWanted && targetWanted > 0 ? onStep(targetWanted, tick, "nearest") : undefined;
    const stop = stopText ? Number(stopText) : null;
    const target = targetText ? Number(targetText) : null;
    if (stop !== null && (side === "long" ? stop >= reference : stop <= reference)) {
      throw new TradeRefusal(400, "stop-wrong-side", side === "long"
        ? "For a long, the stop goes below the entry price."
        : "For a short, the stop goes above the entry price.");
    }
    if (target !== null && (side === "long" ? target <= reference : target >= reference)) {
      throw new TradeRefusal(400, "target-wrong-side", side === "long"
        ? "For a long, the target goes above the entry price."
        : "For a short, the target goes below the entry price.");
    }

    let mode: "one-way" | "hedge";
    let existing: BybitPosition[];
    let wallet: BybitWallet;
    try {
      [mode, existing, wallet] = await Promise.all([
        venue.symbolPositionMode(symbol),
        venue.openPositions(symbol),
        venue.wallet(),
      ]);
    } catch (error) {
      throw new TradeRefusal(503, "account-unread", `Could not read the account before the preview. ${bybitSentence(error)}`);
    }
    const margin = notional / leverage;
    const fee = notional * TAKER_FEE;
    const warnings: string[] = [];
    if (wallet.available !== null && margin + fee > wallet.available) {
      throw new TradeRefusal(400, "not-enough-margin", `This needs about ${fixed(margin + fee, 2)} USDT of margin and the account has ${fixed(wallet.available, 2)} USDT free. Make it smaller or raise the leverage.`);
    }
    const opposite = existing.find((position) => position.size > 0 && position.side !== side);
    const same = existing.find((position) => position.size > 0 && position.side === side);
    if (mode === "one-way" && opposite) {
      warnings.push(`One-way mode. This order reduces your ${opposite.sizeText} ${baseOf(symbol)} ${opposite.side} first.`);
    }
    if (same && (stopText || targetText)) {
      warnings.push(`Stop and target apply to the whole ${side} position.`);
    }
    if (same && same.leverage && same.leverage !== leverage) {
      warnings.push(`The open ${side} switches from ${same.leverage}x to ${leverage}x.`);
    }
    const stopPct = stop !== null ? Math.abs(reference - stop) / reference * 100 : null;
    if (stopPct !== null && stopPct >= 90 / leverage) {
      warnings.push(`Bybit may liquidate the position before the stop at ${leverage}x.`);
    }
    if (stop === null) warnings.push("No stop loss set. The position can stay open as losses grow.");
    if (kind === "real") warnings.push("Uses real money.");

    const token = randomBytes(12).toString("hex");
    const planned: PlannedOrder = {
      accountId: row.id,
      ctx: `${row.id}:futures`,
      symbol,
      side,
      type,
      qty,
      ...(priceText ? { price: priceText } : {}),
      leverage,
      positionIdx: BybitVenue.positionIdx(mode, side),
      ...(stopText ? { stop: stopText } : {}),
      ...(targetText ? { target: targetText } : {}),
      postOnly: type === "limit" && input.postOnly === true,
      expiresAt: this.now() + PREVIEW_TTL_MS,
    };
    this.prunePreviews();
    this.previews.set(token, planned);

    const loss = stop !== null ? qtyNumber * Math.abs(reference - stop) + fee * 2 : null;
    const gain = target !== null ? qtyNumber * Math.abs(target - reference) - fee * 2 : null;
    return {
      token,
      expiresInSec: PREVIEW_TTL_MS / 1000,
      account: { id: row.id, label: row.label, kind },
      symbol,
      side,
      type,
      qty,
      qtyAsked: rawQty,
      rounded: Math.abs(rawQty - qtyNumber) > 1e-12,
      qtyStep: rules.qtyStepText,
      price: priceText ?? null,
      referencePrice: reference,
      notional,
      leverage,
      margin,
      fee,
      stop: stopText ?? null,
      target: targetText ?? null,
      lossAtStop: loss,
      gainAtTarget: gain,
      stopPct,
      targetPct: target !== null ? Math.abs(target - reference) / reference * 100 : null,
      positionMode: mode,
      available: wallet.available,
      warnings,
    };
  }

  private prunePreviews(): void {
    const now = this.now();
    for (const [token, plan] of this.previews) if (plan.expiresAt < now) this.previews.delete(token);
  }

  /* --------------------------------------------------------------- send */

  /** Mint our own order id: `cd-` + kind + time + random, inside Bybit's 36 characters. */
  private linkId(kind: string): string {
    return `cd-${kind}-${this.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  }

  private async lock<T>(key: string, action: () => Promise<T>): Promise<T> {
    if (this.busy.has(key)) {
      throw new TradeRefusal(409, "busy", "An order for this pair is still being sent. Wait for it to finish.");
    }
    this.busy.add(key);
    try {
      return await action();
    } finally {
      this.busy.delete(key);
    }
  }

  /**
   * Send one order and settle what happened to it. Returns the order id, or
   * throws a `TradeRefusal`. A lost answer is looked up by our own id, twice,
   * and never sent again.
   */
  private async sendSettled(
    venue: BybitVenue,
    entry: JournalEntry,
    send: (beforeSend: () => void) => Promise<string>,
  ): Promise<string> {
    this.journal(entry);
    try {
      const orderId = await send(() => undefined);
      entry.orderId = orderId;
      this.advance(entry, "placed");
      return orderId;
    } catch (error) {
      if (error instanceof VenueSubmitError && error.outcome === "rejected") {
        entry.message = bybitSentence(error);
        this.advance(entry, "refused");
        throw new TradeRefusal(409, "order-refused", entry.message);
      }
      // The answer was lost. Ask Bybit for our own id before saying anything.
      for (const wait of [800, 2_500]) {
        await this.sleep(wait);
        try {
          const found = await venue.getOrderByClientId(entry.symbol, entry.id);
          if (found) {
            entry.orderId = found.orderId;
            entry.message = "Bybit's answer was lost, and the order was found on Bybit by its id.";
            this.advance(entry, "placed");
            return found.orderId;
          }
        } catch {
          // keep looking once more
        }
      }
      entry.message = "Bybit did not confirm this order and it was not found afterwards. It was not sent again. Check Positions before trying again.";
      this.advance(entry, "unknown");
      throw new TradeRefusal(503, "order-unknown", entry.message);
    }
  }

  async place(token: string): Promise<Record<string, unknown>> {
    const plan = this.previews.get(String(token ?? ""));
    if (!plan) throw new TradeRefusal(409, "preview-gone", "This preview has already been used or is too old. Preview the order again.");
    this.previews.delete(String(token));
    if (plan.expiresAt < this.now()) throw new TradeRefusal(409, "preview-gone", "This preview is more than two minutes old. Preview the order again so the price is current.");
    if ("other" in plan) {
      const elsewhere = this.otherAccount(plan.ctx);
      if (!elsewhere) throw new TradeRefusal(409, "no-account", "That account is not connected anymore.");
      return this.lock(`${plan.accountId}|${plan.symbol}`, async () => {
        try {
          return await otherPlace(elsewhere, this.otherHost(), plan);
        } finally {
          this.snapshots.delete(plan.accountId);
        }
      });
    }
    const { venue } = this.account(plan.ctx);
    return this.lock(`${plan.accountId}|${plan.symbol}`, async () => {
      try {
        await venue.setLeverage(plan.symbol, plan.leverage);
      } catch (error) {
        throw new TradeRefusal(409, "leverage-refused", `The leverage could not be set, so nothing was sent. ${bybitSentence(error)}`);
      }
      const entry: JournalEntry = {
        id: this.linkId("o"),
        at: this.now(),
        ctx: plan.ctx,
        accountId: plan.accountId,
        kind: "open",
        symbol: plan.symbol,
        side: plan.side,
        type: plan.type,
        qty: plan.qty,
        ...(plan.price ? { price: plan.price } : {}),
        ...(plan.stop ? { stop: plan.stop } : {}),
        ...(plan.target ? { target: plan.target } : {}),
        leverage: plan.leverage,
        ...this.fresh(),
      };
      const orderId = await this.sendSettled(venue, entry, () => venue.createOrder({
        symbol: plan.symbol,
        side: plan.side === "long" ? "buy" : "sell",
        type: plan.type,
        qty: plan.qty,
        ...(plan.price ? { price: plan.price } : {}),
        positionIdx: plan.positionIdx,
        orderLinkId: entry.id,
        postOnly: plan.postOnly,
        ...(plan.stop ? { stopLoss: plan.stop } : {}),
        ...(plan.target ? { takeProfit: plan.target } : {}),
      }).then((placed) => placed.orderId));

      this.snapshots.delete(plan.accountId);
      const result: Record<string, unknown> = { orderId, clientId: entry.id, symbol: plan.symbol, side: plan.side, qty: plan.qty };
      if (plan.type === "market") {
        const filled = await this.readFill(venue, plan.symbol, orderId);
        if (filled === "nothing") {
          entry.message = "Bybit took the order, then cancelled it without trading. Nothing was bought or sold.";
          this.advance(entry, "cancelled");
          throw new TradeRefusal(409, "order-not-filled", entry.message);
        }
        if (filled) {
          if (filled.filledBase < Number(plan.qty)) entry.message = `Only ${filled.filledBase} of ${plan.qty} traded; Bybit cancelled the rest.`;
          entry.filledQty = filled.filledBase;
          entry.avgPrice = filled.avgPrice;
          this.advance(entry, "filled");
          result.filledQty = filled.filledBase;
          result.avgPrice = filled.avgPrice;
        }
        if (plan.stop || plan.target) {
          const protection = await this.ensureProtection(venue, plan);
          result.protection = protection;
          if (!protection.ok) entry.unprotected = true;
        }
        this.journal(entry);
      } else {
        result.resting = true;
        result.note = plan.stop || plan.target
          ? "The limit order is waiting on Bybit. Its stop and target start working once it fills."
          : "The limit order is waiting on Bybit.";
      }
      return result;
    });
  }

  /**
   * Read how a sent order ended. Returns the fill (whole or part), "nothing"
   * when Bybit ended it without any trade, or null when it is not known yet.
   */
  private async readFill(venue: BybitVenue, symbol: string, orderId: string) {
    for (const wait of [300, 1_000, 2_000]) {
      await this.sleep(wait);
      try {
        const state = await venue.getOrder(symbol, orderId);
        if (state && state.status === "filled") return state;
        if (state && state.status === "gone") return state.filledBase > 0 ? state : "nothing" as const;
      } catch {
        // try again
      }
    }
    return null;
  }

  /**
   * After a market fill, check that the stop and target asked for are on the
   * position. If not, set them once more; if that fails too, say so loudly.
   */
  private async ensureProtection(venue: BybitVenue, plan: Pick<PlannedOrder, "symbol" | "positionIdx" | "stop" | "target">): Promise<{ ok: boolean; stop: number | null; target: number | null; message?: string }> {
    const read = async () => (await venue.openPositions(plan.symbol)).find((row) => row.positionIdx === plan.positionIdx && row.size > 0) ?? null;
    let position: BybitPosition | null = null;
    try {
      position = await read();
    } catch {
      position = null;
    }
    // The levels on Bybit must be the ones previewed, not an older stop left on the position.
    const differs = (want: string | undefined, have: number | null) =>
      want !== undefined && (have === null || Math.abs(have - Number(want)) > Math.abs(Number(want)) * 1e-9);
    const missing = (row: BybitPosition | null) =>
      !row || differs(plan.stop, row.stopLoss) || differs(plan.target, row.takeProfit);
    if (position && !missing(position)) return { ok: true, stop: position.stopLoss, target: position.takeProfit };
    try {
      await venue.setTradingStop({
        symbol: plan.symbol,
        positionIdx: plan.positionIdx,
        ...(plan.stop ? { stopLoss: plan.stop } : {}),
        ...(plan.target ? { takeProfit: plan.target } : {}),
      });
      position = await read();
    } catch {
      // reported below
    }
    if (position && !missing(position)) return { ok: true, stop: position.stopLoss, target: position.takeProfit };
    return {
      ok: false,
      stop: position?.stopLoss ?? null,
      target: position?.takeProfit ?? null,
      message: "The position is open but its stop is not on Bybit. Set it again from Positions, or close the position now.",
    };
  }

  private async position(venue: BybitVenue, symbol: string, side: PositionSide): Promise<BybitPosition> {
    let rows: BybitPosition[];
    try {
      rows = await venue.openPositions(symbol);
    } catch (error) {
      throw new TradeRefusal(503, "account-unread", `Could not read the position. ${bybitSentence(error)}`);
    }
    const found = rows.find((row) => row.side === side && row.size > 0);
    if (!found) throw new TradeRefusal(404, "no-position", `There is no open ${side} on ${symbol}.`);
    return found;
  }

  async protect(input: { ctx: string; symbol: string; side: PositionSide; stop?: number | null; target?: number | null }): Promise<Record<string, unknown>> {
    const symbol = cleanSymbol(input.symbol);
    const side: PositionSide = input.side === "short" ? "short" : "long";
    const elsewhere = this.otherAccount(input.ctx);
    if (elsewhere) {
      return this.lock(`${elsewhere.accountId}|${symbol}`, async () => {
        try {
          return await otherProtect(elsewhere, this.otherHost(), { symbol, side, stop: input.stop, target: input.target });
        } finally {
          this.snapshots.delete(elsewhere.accountId);
        }
      });
    }
    const { row, venue } = this.account(input.ctx);
    const rules = await this.rulesFor(venue, symbol);
    const position = await this.position(venue, symbol, side);
    const mark = position.markPrice ?? position.avgPrice;
    const tick = rules.priceStepText ?? String(rules.priceStep);
    const text = (value: number | null | undefined): string | undefined =>
      value === undefined ? undefined : value === null || value === 0 ? "0" : onStep(Number(value), tick, "nearest");
    const stop = text(input.stop);
    const target = text(input.target);
    if (stop === undefined && target === undefined) throw new TradeRefusal(400, "nothing-to-change", "Give a stop, a target, or both.");
    if (stop && stop !== "0" && (side === "long" ? Number(stop) >= mark : Number(stop) <= mark)) {
      throw new TradeRefusal(400, "stop-wrong-side", `The stop has to be ${side === "long" ? "below" : "above"} the mark price, ${mark}.`);
    }
    if (target && target !== "0" && (side === "long" ? Number(target) <= mark : Number(target) >= mark)) {
      throw new TradeRefusal(400, "target-wrong-side", `The target has to be ${side === "long" ? "above" : "below"} the mark price, ${mark}.`);
    }
    const entry: JournalEntry = {
      id: this.linkId("p"), at: this.now(), ctx: `${row.id}:futures`, accountId: row.id, kind: "protect",
      symbol, side, ...(stop ? { stop } : {}), ...(target ? { target } : {}), ...this.fresh(),
    };
    this.journal(entry);
    try {
      await venue.setTradingStop({ symbol, positionIdx: position.positionIdx, ...(stop !== undefined ? { stopLoss: stop } : {}), ...(target !== undefined ? { takeProfit: target } : {}) });
    } catch (error) {
      entry.message = bybitSentence(error);
      this.advance(entry, "refused");
      throw new TradeRefusal(409, "protect-refused", entry.message);
    }
    this.advance(entry, "done");
    this.snapshots.delete(row.id);
    return { symbol, side, stop: stop ?? null, target: target ?? null };
  }

  async close(input: { ctx: string; symbol: string; side: PositionSide; fraction?: number }): Promise<Record<string, unknown>> {
    const symbol = cleanSymbol(input.symbol);
    const side: PositionSide = input.side === "short" ? "short" : "long";
    const elsewhere = this.otherAccount(input.ctx);
    if (elsewhere) {
      return this.lock(`${elsewhere.accountId}|${symbol}`, async () => {
        try {
          return await otherClose(elsewhere, this.otherHost(), { symbol, side, fraction: input.fraction });
        } finally {
          this.snapshots.delete(elsewhere.accountId);
        }
      });
    }
    const { row, venue } = this.account(input.ctx);
    return this.lock(`${row.id}|${symbol}`, async () => {
      const rules = await this.rulesFor(venue, symbol);
      const position = await this.position(venue, symbol, side);
      const fraction = Number(input.fraction ?? 1);
      if (!(fraction > 0 && fraction <= 1)) throw new TradeRefusal(400, "bad-fraction", "Close between 1% and 100% of the position.");
      const step = rules.qtyStepText ?? String(rules.qtyStep);
      let qty = fraction >= 1 ? position.sizeText : onStep(position.size * fraction, step, "down");
      if (fraction < 1 && Number(qty) < rules.minQty) qty = onStep(rules.minQty, step, "down");
      if (Number(qty) > position.size) qty = position.sizeText;
      const entry: JournalEntry = {
        id: this.linkId("c"), at: this.now(), ctx: `${row.id}:futures`, accountId: row.id, kind: "close",
        symbol, side, type: "market", qty, ...this.fresh(),
      };
      const orderId = await this.sendSettled(venue, entry, () => venue.createOrder({
        symbol,
        side: side === "long" ? "sell" : "buy",
        type: "market",
        qty,
        positionIdx: position.positionIdx,
        orderLinkId: entry.id,
        reduceOnly: true,
      }).then((placed) => placed.orderId));
      const filled = await this.readFill(venue, symbol, orderId);
      if (filled === "nothing") {
        entry.message = "Bybit took the close, then cancelled it without trading. The position is still open.";
        this.advance(entry, "cancelled");
        this.snapshots.delete(row.id);
        throw new TradeRefusal(409, "close-not-filled", entry.message);
      }
      if (filled) {
        if (filled.filledBase < Number(qty)) entry.message = `Only ${filled.filledBase} of ${qty} was closed; Bybit cancelled the rest.`;
        entry.filledQty = filled.filledBase;
        entry.avgPrice = filled.avgPrice;
        this.advance(entry, "filled");
      }
      this.snapshots.delete(row.id);
      if (!filled) {
        entry.message = "The close was sent and Bybit has it, but the fill was not confirmed yet. Check Positions.";
        this.journal(entry);
      }
      // Complete only when the whole asked amount traded; a part fill leaves some open.
      const complete = Boolean(filled) && (filled as { filledBase: number }).filledBase >= Number(qty) * (1 - 1e-9);
      return { orderId, symbol, side, qty, filledQty: filled?.filledBase ?? null, avgPrice: filled?.avgPrice ?? null, confirmed: Boolean(filled), complete };
    });
  }

  async cancel(input: { ctx: string; symbol: string; orderId: string }): Promise<Record<string, unknown>> {
    const symbol = cleanSymbol(input.symbol);
    const elsewhere = this.otherAccount(input.ctx);
    if (elsewhere) {
      return this.lock(`${elsewhere.accountId}|${symbol}`, async () => {
        try {
          return await otherCancel(elsewhere, this.otherHost(), { symbol, orderId: String(input.orderId ?? "") });
        } finally {
          this.snapshots.delete(elsewhere.accountId);
        }
      });
    }
    const { row, venue } = this.account(input.ctx);
    try {
      await venue.cancelOrder(symbol, String(input.orderId ?? ""));
    } catch (error) {
      throw new TradeRefusal(409, "cancel-refused", bybitSentence(error));
    }
    const orderId = String(input.orderId);
    const entry: JournalEntry = { id: this.linkId("x"), at: this.now(), ctx: `${row.id}:futures`, accountId: row.id, kind: "cancel", symbol, orderId, ...this.fresh() };
    this.journal(entry);
    // Bybit cancels in the background: its answer only means the request was taken.
    // Read the order until it has ended before saying it is gone.
    let ended: Awaited<ReturnType<BybitVenue["getOrder"]>> = null;
    for (const wait of [200, 800, 2_000]) {
      await this.sleep(wait);
      try {
        const state = await venue.getOrder(symbol, orderId);
        if (state && (state.status === "gone" || state.status === "filled")) { ended = state; break; }
      } catch {
        // look again
      }
    }
    this.snapshots.delete(row.id);
    const original = this.readJournal().find((item) => item.accountId === row.id && item.kind !== "cancel" && item.orderId === orderId);
    const open = original && (original.outcome === "placed" || original.outcome === "unknown");
    if (!ended) {
      entry.message = "Bybit took the cancel but the order has not ended yet. Check Positions in a moment.";
      this.advance(entry, "unknown");
      return { cancelled: false, pending: true, orderId, message: entry.message };
    }
    if (ended.filledBase > 0) {
      entry.message = `The order traded ${ended.filledBase} before it ended.`;
      this.advance(entry, "done");
      if (open) {
        original.filledQty = ended.filledBase;
        original.avgPrice = ended.avgPrice;
        if (original.kind === "open" && (original.stop || original.target)) original.protectionPending = true;
        this.advance(original, "filled");
        // It traded before the cancel landed, so its stop and target now apply.
        // If the check fails it stays waiting, and the next read checks again.
        let protection: { ok: boolean; message?: string } | null = null;
        try {
          protection = await this.protectFill(venue, row.id, original, new Set());
        } catch (error) {
          protection = { ok: false, message: `Its stop and target could not be checked yet (${bybitSentence(error)}); the desk checks again on the next read.` };
        }
        if (protection && !protection.ok) {
          entry.message += ` ${protection.message}`;
          this.journal(entry);
          return { cancelled: ended.status !== "filled", filledQty: ended.filledBase, orderId, unprotected: true, message: entry.message };
        }
      }
      return { cancelled: ended.status !== "filled", filledQty: ended.filledBase, orderId, message: entry.message };
    }
    this.advance(entry, "done");
    if (open) this.advance(original, "cancelled");
    return { cancelled: true, orderId };
  }

  /** The panic control: cancel every open order, then close every position at market. */
  async closeAll(ctx: string): Promise<Record<string, unknown>> {
    const elsewhere = this.otherAccount(ctx);
    if (elsewhere) {
      return this.lock(`${elsewhere.accountId}|all`, async () => {
        try {
          return await otherCloseAll(elsewhere, this.otherHost());
        } finally {
          this.snapshots.delete(elsewhere.accountId);
        }
      });
    }
    const { row, venue } = this.account(ctx);
    const problems: string[] = [];
    try {
      await venue.cancelAll();
    } catch (error) {
      problems.push(`Open orders: ${bybitSentence(error)}`);
    }
    // Bybit cancels in the background, and an order can still fill meanwhile.
    // Wait until no order is left before reading positions, so a late fill is
    // closed too.
    try {
      let left = await venue.openOrders();
      for (const wait of [500, 1_500]) {
        if (!left.length) break;
        await this.sleep(wait);
        left = await venue.openOrders();
      }
      if (left.length) problems.push(`${left.length} open order${left.length === 1 ? " is" : "s are"} still on Bybit. Cancel them from Positions.`);
    } catch (error) {
      problems.push(`Could not check that the orders are gone. ${bybitSentence(error)}`);
    }
    const closed: string[] = [];
    const tried = new Set<string>();
    // Two passes: the second closes anything that appeared during the first.
    for (let pass = 0; pass < 2; pass += 1) {
      let positions: BybitPosition[] = [];
      try {
        positions = await venue.openPositions();
      } catch (error) {
        problems.push(`Positions: ${bybitSentence(error)}`);
        break;
      }
      const fresh = positions.filter((position) => !tried.has(`${position.symbol}|${position.side}`));
      if (!fresh.length) break;
      for (const position of fresh) {
        tried.add(`${position.symbol}|${position.side}`);
        try {
          const result = await this.close({ ctx, symbol: position.symbol, side: position.side });
          if (result.complete) closed.push(`${position.symbol} ${position.side}`);
          else if (result.confirmed) problems.push(`${position.symbol} ${position.side}: only ${result.filledQty} of ${result.qty} was closed; the rest is still open.`);
          else problems.push(`${position.symbol} ${position.side}: the close was sent but not confirmed. Check Positions.`);
        } catch (error) {
          problems.push(`${position.symbol} ${position.side}: ${(error as Error).message}`);
        }
      }
    }
    // Last look: anything still open is said plainly.
    if (!problems.length) {
      try {
        const still = await venue.openPositions();
        if (still.length) problems.push(`${still.length} position${still.length === 1 ? " is" : "s are"} still open on Bybit. Check Positions.`);
      } catch (error) {
        problems.push(`Could not check that every position is closed. ${bybitSentence(error)}`);
      }
    }
    const entry: JournalEntry = { id: this.linkId("a"), at: this.now(), ctx: `${row.id}:futures`, accountId: row.id, kind: "close-all", symbol: "", ...this.fresh(), message: problems.join(" ") || `Closed ${closed.length}` };
    this.advance(entry, problems.length ? "refused" : "done");
    this.snapshots.delete(row.id);
    return { closed, problems };
  }

  /* ------------------------------------------------------------- journal */

  private journalPath(): string {
    return join(dirname(this.dataFile), "manual-orders.json");
  }

  readJournal(): JournalEntry[] {
    const path = this.journalPath();
    if (!existsSync(path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      return Array.isArray(parsed?.entries) ? parsed.entries : [];
    } catch {
      return [];
    }
  }

  /** A new entry's starting state and path. */
  private fresh(): { outcome: OrderState; history: Step<OrderState>[] } {
    const tracked = begin(ORDER, this.now());
    return { outcome: tracked.state, history: tracked.history };
  }

  /** Move an entry along the `ORDER` machine and write it down. An impossible move throws. */
  private advance(entry: JournalEntry, to: OrderState): void {
    const tracked: Tracked<OrderState> = { state: entry.outcome, history: entry.history ?? [{ state: entry.outcome, at: entry.at }] };
    move(ORDER, tracked, to, this.now());
    entry.outcome = tracked.state;
    entry.history = tracked.history;
    this.journal(entry);
  }

  /** Write or update one entry, newest first. Written before every send. */
  private journal(entry: Partial<JournalEntry> & { kind: JournalEntry["kind"]; ctx: string; accountId: string; symbol: string; outcome: JournalEntry["outcome"] }, fresh = false): void {
    const full = { id: entry.id ?? this.linkId("n"), at: entry.at ?? this.now(), ...entry } as JournalEntry;
    const rows = this.readJournal().filter((row) => fresh || row.id !== full.id);
    rows.unshift(full);
    const path = this.journalPath();
    writeFileAtomic(path, JSON.stringify({ entries: rows.slice(0, JOURNAL_LIMIT) }, null, 1));
  }

  journalFor(ctx: string): JournalEntry[] {
    const accountId = accountOf(ctx);
    return this.readJournal().filter((row) => row.accountId === accountId).slice(0, 100);
  }
}

/* --------------------------------------------------------------- helpers */

/** Bybit answers that mean the key itself was turned away. */
const KEY_TURNED_AWAY = new Set([10003, 10004, 10005, 10010, 33004]);

/** An account's connection machine. Rows saved before it existed count as connected. */
function connectionOf(row: StoredAccount): Tracked<ConnectionState> {
  const saved = row.connection as Tracked<ConnectionState> | undefined;
  if (saved && typeof saved.state === "string" && Array.isArray(saved.history)) {
    return { state: saved.state, history: [...saved.history] };
  }
  const at = typeof row.connectedAt === "number" ? row.connectedAt : 0;
  return { state: "connected", history: [{ state: "connected", at }] };
}

export function accountOf(ctx: string): string {
  const index = String(ctx).lastIndexOf(":");
  return index > 0 ? ctx.slice(0, index) : ctx;
}

export function cleanSymbol(raw: unknown): string {
  const symbol = String(raw ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z0-9]{2,20}USDT$/.test(symbol)) throw new TradeRefusal(400, "bad-pair", "Name a USDT perpetual pair, like BTCUSDT.");
  return symbol;
}

function baseOf(symbol: string): string {
  return symbol.replace(/USDT$/, "");
}

function fixed(value: number, decimals: number): string {
  return Number.isFinite(value) ? value.toFixed(decimals) : "?";
}
