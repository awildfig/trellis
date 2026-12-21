/**
 * The six exchanges besides Bybit, as the desk sees them: which they are,
 * what a key needs, how an adapter is built from stored keys, where a bot's
 * placed stops are remembered, and how an account read is shaped for the
 * screens.
 *
 * They are offered in every install, marked "Preview": each has passed the
 * shared checks against its practice copy and its public price reads have been
 * checked against the real exchange, but no order has yet been checked with a
 * real key. `TRELLIS_PREVIEW_EXCHANGES=0` hides them again; see `domain/readiness.ts`.
 */

import { existsSync } from "node:fs";
import { readRecordBook, writeFileAtomic } from "../state/files.ts";
import { dirname, join } from "node:path";
import { venues } from "../domain/venues.ts";
import { createAsterSigner } from "../execution/aster-signer.ts";
import type { BybitOpenOrder, BybitPosition, BybitWallet } from "../execution/bybit.ts";
import { createVenue } from "../execution/index.ts";
import { markPriceReader, type MarkReader, type MarkVenue } from "../execution/public-mark.ts";
import type { VenueAdapter } from "../execution/types.ts";
import { createWeexPublicData } from "../execution/weex-public.ts";
import type { FetchLike } from "../execution/wire.ts";
import { protectionSlot, takeOffProtection, type PlacedProtection, type ProtectionBook } from "../runtime/adapter-deal-venue.ts";

export const OTHER_VENUES = ["binance", "bitget", "bitunix", "blofin", "aster", "weex"] as const;
export type OtherVenue = (typeof OTHER_VENUES)[number];

export function isOtherVenue(id: string): id is OtherVenue {
  return (OTHER_VENUES as readonly string[]).includes(id);
}

/** Whether the exchanges still being checked may be connected. On unless switched off by hand. */
export function previewExchangesOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "false", "off", "no"].includes(String(env.TRELLIS_PREVIEW_EXCHANGES ?? "").trim().toLowerCase());
}

const catalogue = (id: string): any => venues.find((venue: any) => venue.id === id) ?? null;
export const venueLabel = (id: string): string => String(catalogue(id)?.label ?? id);
export const venueHasDemo = (id: string): boolean => catalogue(id)?.hasDemo === true;
export const needsPassphrase = (id: string): boolean => id === "bitget" || id === "blofin" || id === "weex" || id === "aster";

export interface OtherCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase: string;
}

export interface BuildOptions {
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  /** Test hook: where the exchange is. Real installs leave it unset. */
  readonly baseUrl?: string;
}

/** The mark-price read for one exchange and money kind. */
export function buildMark(venue: OtherVenue, env: "mainnet" | "demo", options: BuildOptions = {}): MarkReader {
  return markPriceReader(venue as MarkVenue, {
    env,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

/** The order adapter for one exchange, from keys the person gave. Throws with the reason when the keys cannot be used. */
export function buildAdapter(venue: OtherVenue, credentials: OtherCredentials, env: "mainnet" | "demo", options: BuildOptions = {}): VenueAdapter {
  const shared = {
    env,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  if (venue === "aster") {
    // The three boxes hold the API wallet, its private key and the main wallet.
    return createVenue(venue, {}, { ...shared, signer: createAsterSigner(credentials) });
  }
  if (venue === "weex") {
    const mark = buildMark(venue, env, options);
    const publicData = createWeexPublicData({
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    return createVenue(venue, credentials, { ...shared, marketData: { ...publicData, freshEligiblePrice: (symbol) => mark(symbol) } });
  }
  return createVenue(venue, credentials, shared);
}

/* ------------------------------------------------------ remembered stops */

/**
 * Where a bot's placed stops and targets are remembered between restarts:
 * `protection.json` beside the data file, one section per account. Without it
 * a restart would forget which stop on the exchange belongs to which trade,
 * and place a second one.
 */
export function fileProtectionBook(dataFile: string, accountId: string): ProtectionBook {
  const path = join(dirname(dataFile), "protection.json");
  // A damaged file is kept aside, never silently replaced.
  const read = () => readRecordBook<Record<string, PlacedProtection>>(path);
  return {
    keys: () => Object.keys(read()[accountId] ?? {}),
    get: (key) => read()[accountId]?.[key] ?? null,
    put: (key, value) => {
      const all = read();
      const mine = { ...(all[accountId] ?? {}) };
      if (value) mine[key] = value; else delete mine[key];
      if (Object.keys(mine).length) all[accountId] = mine; else delete all[accountId];
      writeFileAtomic(path, JSON.stringify(all, null, 2));
    },
  };
}

/** Forget everything remembered for an account that is being disconnected. */
export function dropProtectionBook(dataFile: string, accountId: string): void {
  const book = fileProtectionBook(dataFile, accountId);
  if (!existsSync(join(dirname(dataFile), "protection.json"))) return;
  for (const key of book.keys?.() ?? []) book.put(key, null);
}

/* --------------------------------------------------------- account read */

export interface OtherRead {
  readonly wallet: BybitWallet;
  readonly positions: BybitPosition[];
  readonly orders: BybitOpenOrder[];
}

/**
 * One read of an account on another exchange, in the shape the screens
 * already draw for Bybit. What the exchange does not say stays empty rather
 * than being guessed: there is no liquidation price here, and the stop and
 * target are the ones Trellis placed and the exchange still lists.
 *
 * A stop or target whose position is gone (the other one fired, or it was
 * closed on the exchange) is taken off here, so it cannot act on a later trade.
 */
export async function readOtherAccount(adapter: VenueAdapter, mark: MarkReader, book: ProtectionBook, label: string): Promise<OtherRead> {
  // Only what was remembered before the read can belong to a trade the read says is over.
  const remembered = (book.keys?.() ?? []).flatMap((key) => {
    const slot = protectionSlot(key);
    const row = slot ? book.get(key) : null;
    return slot && row ? [{ key, slot, row }] : [];
  });
  const [usage, held, listed] = await Promise.all([
    adapter.balances(),
    adapter.positions(),
    adapter.setup ? adapter.setup.openOrders() : Promise.resolve([]),
  ]);
  const isHeld = (rows: typeof held, slot: { symbol: string; positionSide: string }) =>
    rows.some((p) => p.symbol === slot.symbol && p.side === slot.positionSide && p.size > 0);
  let leftovers = remembered.filter(({ slot }) => !isHeld(held, slot));
  const removed = new Set<string>();
  if (leftovers.length) {
    // Never on one empty answer: an exchange can answer from a copy that is a moment behind.
    const again = await adapter.positions().catch(() => null);
    leftovers = again ? leftovers.filter(({ slot }) => !isHeld(again, slot)) : [];
    for (const { key, row } of leftovers) {
      try { await takeOffProtection(adapter, book, key, row); if (row.algoId) removed.add(row.algoId); } catch { /* tried again on the next read */ }
    }
  }
  const resting = listed.filter((order) => !removed.has(order.orderId));
  // A stop shows on a position only while the exchange lists it.
  const listedIds = new Set(resting.map((order) => order.orderId));
  const shown = (key: string): number | null => {
    const row = book.get(key);
    if (!row || !row.algoId) return null;
    // One placed while this read was under way is not in the list yet.
    const placedSince = !remembered.some((old) => old.row.algoId === row.algoId);
    return listedIds.has(row.algoId) || placedSince ? row.triggerPrice : null;
  };
  const equity = usage.equityUsd ?? usage.walletBalanceUsd ?? null;
  const used = usage.marginUsedUsd ?? null;
  const positions: BybitPosition[] = [];
  let unrealised: number | null = held.length ? 0 : null;
  for (const position of held) {
    if (!(position.size > 0)) continue;
    let markPrice: number | null = null;
    try { markPrice = await mark(position.symbol); } catch { markPrice = null; }
    const pnl = markPrice === null ? null
      : (position.side === "long" ? markPrice - position.avgEntry : position.avgEntry - markPrice) * position.size;
    if (pnl === null) unrealised = null; else if (unrealised !== null) unrealised += pnl;
    const value = markPrice === null ? null : markPrice * position.size;
    positions.push({
      symbol: position.symbol,
      side: position.side,
      positionIdx: position.side === "long" ? 1 : 2,
      size: position.size,
      sizeText: String(position.size),
      avgPrice: position.avgEntry,
      markPrice,
      liqPrice: null,
      leverage: position.leverage,
      positionValue: value,
      unrealisedPnl: pnl,
      takeProfit: shown(`${position.symbol}|${position.side}|take-profit`),
      stopLoss: shown(`${position.symbol}|${position.side}|stop-loss`),
      initialMargin: value !== null && position.leverage ? value / position.leverage : null,
      createdTime: null,
      updatedTime: null,
    });
  }
  return {
    wallet: {
      equity,
      walletBalance: usage.walletBalanceUsd ?? null,
      available: equity === null ? null : Math.max(0, equity - (used ?? 0)),
      initialMargin: used,
      maintenanceMargin: null,
      unrealisedPnl: unrealised,
      accountType: label,
      usdt: { equity, walletBalance: usage.walletBalanceUsd ?? null },
    },
    positions,
    orders: resting.map((order) => ({
      orderId: order.orderId,
      orderLinkId: order.clientId,
      symbol: order.symbol,
      side: order.side,
      orderType: order.type,
      price: order.price,
      qty: order.qty,
      filled: 0,
      reduceOnly: order.reduceOnly,
      triggerPrice: order.triggerPrice,
      stopOrderType: order.conditional ? "Stop" : "",
      status: "New",
      positionIdx: order.positionSide === "long" ? 1 : order.positionSide === "short" ? 2 : 0,
      createdTime: null,
    })),
  };
}

/** Why another exchange could not be read or refused a key, said plainly. */
export function otherSentence(label: string, error: unknown): string {
  const message = String((error as Error)?.message ?? error).replace(/\s+/g, " ").trim();
  if (/does not serve this computer's location|restricted location|HTTP 451/i.test(message)) {
    return `${label} does not serve the country this computer is in, so Trellis cannot reach it from here.`;
  }
  if (/timed? ?out|did not answer|fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(message)) {
    return `${label} did not answer. Check the internet connection and try again.`;
  }
  // The adapters lead with the address they called ("bitget /api/v2/...: "); people only need the exchange's words.
  return `${label} said: ${message.replace(/^[a-z]+ \/\S+: /, "").replace(/[.\s]+$/, "")}.`;
}
