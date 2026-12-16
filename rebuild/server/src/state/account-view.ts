/**
 * The account read model.
 *
 * `GET /api/accounts` is not the stored record: the product decorates every
 * account with a connection verdict, the markets it can run, a trading chip and
 * its runtime contexts (spec/accounts.md, "Dotting the i's"). This module builds
 * that view from the record this rebuild stores, and derives every value it can
 * from the record rather than repeating a constant.
 *
 * The rebuild stores accounts inside its settings document instead of the
 * product's separate `data/accounts.json`, and it cannot hold exchange keys: it
 * has no encrypted key store, so an account here always reports that it has no
 * usable credential. That is a fact about this build, not a placeholder.
 */

import type { Settings } from "./store.ts";

export interface AccountRecord {
  readonly id: string;
  readonly venue: string;
  readonly contextId: string;
  readonly label: string;
  readonly markets?: readonly string[];
  readonly env?: string;
  readonly tradeMode?: string | number;
  readonly maxPerPairSide?: number;
  readonly hedgeAggregate?: boolean;
  readonly credGen?: string;
  readonly notification?: Record<string, unknown>;
  readonly accountLocked?: unknown;
  readonly asterMasterWallet?: unknown;
  readonly bitunixSingleTradeConfirmedAt?: unknown;
  readonly validation?: unknown;
  readonly menuMarkets?: readonly string[];
  readonly apiKeyEnc?: string;
}

export type AccountView = Record<string, any>;

/** The account that owns a context key, or null when the context is the env one. */
export function accountForContext(settings: Settings, contextKey: string): AccountRecord | null {
  const list = Array.isArray(settings.accounts) ? (settings.accounts as AccountRecord[]) : [];
  return list.find((account) => account && account.contextId === contextKey) ?? null;
}

/** `env keys` is the product's label for an install with no connected account. */
export function accountLabelFor(settings: Settings, contextKey: string): string {
  return accountForContext(settings, contextKey)?.label ?? "env keys";
}

/** The account id inside a context key: `seedacct:futures` -> `seedacct`. */
export function accountIdOf(contextKey: string): string {
  const cut = contextKey.indexOf(":");
  return cut > 0 ? contextKey.slice(0, cut) : contextKey;
}

/** The active account, which this rebuild takes to be the first one stored. */
export function activeAccount(settings: Settings): AccountRecord | null {
  const list = Array.isArray(settings.accounts) ? (settings.accounts as AccountRecord[]) : [];
  return list[0] ?? null;
}

/**
 * The primary context: the active account's own context when one is connected,
 * otherwise the first context in the settings document. The product's global is
 * written by the same two cases.
 */
export function primaryContextOf(settings: Settings): string {
  const account = activeAccount(settings);
  if (account && account.contextId) return account.contextId;
  return Object.keys(settings.contexts ?? {})[0] ?? "";
}

/**
 * The sentence a keyless account gets in the Accounts list. The reference's own
 * wording, captured in `harness/fixtures-state/account-ref.json`, and different
 * from the state document's `tradingBlocked` sentence on purpose: one names the
 * account row, the other names the market the header is showing.
 */
export function noCredentialsSentence(): string {
  return "No API key is stored for this account, so it cannot place, read or close an order. Edit the account and connect its exchange API key.";
}

/** The state document's chip when the active account holds no key. */
export function tradingBlockedSentence(): string {
  return "No exchange credentials are bound here, so this market cannot place, read or close an order. Select a connected account in the header, or reconnect its API key under Accounts.";
}

function marketsOf(account: AccountRecord): string[] {
  const list = Array.isArray(account.markets) ? account.markets.filter((m) => typeof m === "string") : [];
  return list.length ? [...list] : ["futures"];
}

function tradeModeOf(account: AccountRecord): string {
  // The stored field is either the deal mode (`stacked`) or a venue constant;
  // anything that is not `stacked` is one deal per pair (spec/accounts.md).
  return account.tradeMode === "stacked" ? "stacked" : "position";
}

function environmentOf(account: AccountRecord): string {
  const env = String(account.env ?? "");
  if (env === "live" || env === "mainnet" || !env) return "mainnet";
  return env;
}

function notificationOf(account: AccountRecord): Record<string, unknown> {
  const stored = account.notification && typeof account.notification === "object" ? account.notification : {};
  const shared = Boolean(stored.sharedConfigured);
  const custom = Boolean(stored.customConfigured);
  return {
    configured: shared || custom,
    customConfigured: custom,
    mode: String(stored.mode ?? "inherit"),
    scope: String(stored.scope ?? "shared"),
    sharedConfigured: shared,
  };
}

/**
 * One account, decorated. `hasKey` is passed rather than read from the record so
 * a future encrypted store only has to change the caller.
 */
export function accountView(account: AccountRecord, hasKey: boolean, active: boolean): AccountView {
  const markets = marketsOf(account);
  const market = markets[0] ?? "futures";
  const sentence = hasKey ? null : noCredentialsSentence();
  const connected = hasKey ? [...markets] : [];
  return {
    accountLocked: account.accountLocked ?? null,
    active,
    activeMarket: market,
    asterMasterWallet: account.asterMasterWallet ?? null,
    bitunixSingleTradeConfirmedAt: account.bitunixSingleTradeConfirmedAt ?? null,
    connectedMarkets: connected,
    connection: {
      byMarket: Object.fromEntries(
        markets.map((entry) => [
          entry,
          hasKey
            ? { reason: null, state: "unverified" }
            : { reason: sentence, state: "failed" },
        ]),
      ),
      connectedMarkets: connected,
      state: hasKey ? "unverified" : "failed",
    },
    credGen: String(account.credGen ?? ""),
    env: environmentOf(account),
    exchange: account.venue,
    hedgeAggregate: Boolean(account.hedgeAggregate),
    id: account.id,
    label: account.label,
    markets,
    maxPerPairSide: Number(account.maxPerPairSide ?? 1) || 1,
    menuMarkets: Array.isArray(account.menuMarkets) ? [...account.menuMarkets] : [],
    noTrade: hasKey
      ? null
      : { chip: "NOT TRADING", code: "no-credentials", sentence },
    notification: notificationOf(account),
    runtimeContexts: markets.map((entry) => ({
      accountLocked: account.accountLocked ?? null,
      bitunixMultiTrade: [],
      // A context the account holds is booted in this process, which is what the
      // field reports; the venue feed's own health is `feedHealth` on the state
      // document, where an unstarted stream is `stale`.
      feedHealth: "live",
      key: `${account.id}:${entry}`,
      keysAccountId: account.id,
      market: entry,
      noTrade: true,
      parkReason: null,
      ready: true,
    })),
    tradeMode: tradeModeOf(account),
    validation: account.validation ?? null,
  };
}

/** Every stored account, decorated. An account holds a key only if it stored one. */
export function accountsView(settings: Settings): AccountView[] {
  const list = Array.isArray(settings.accounts) ? (settings.accounts as AccountRecord[]) : [];
  const active = activeAccount(settings);
  return list.map((account) => {
    const hasKey = Boolean(account && account.apiKeyEnc);
    return accountView(account, hasKey, Boolean(active && active.id === account.id));
  });
}

/**
 * The `tradingBlocked` chip for a context. With no account at all the seed's
 * sentence stands (it is the env install's own wording, carried as data); with
 * an account that holds no key the chip names that account instead.
 */
export function tradingBlockedFor(settings: Settings, contextKey: string): Record<string, unknown> | null {
  const account = accountForContext(settings, contextKey);
  if (!account) return null;
  if (account.apiKeyEnc) return null;
  return { chip: "NOT TRADING", code: "no-credentials", sentence: tradingBlockedSentence() };
}
