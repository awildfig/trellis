/**
 * The first-boot adoption offer, in the two pieces the shipped product keeps.
 *
 * Read from `generated/server.deob.js`:
 *
 *   - `gW` (`:252653`) is an in-memory map keyed by account id. The boot
 *     reconcile pass fills it when it finds positions on an account this app
 *     did not open, with `{accountId, ctxKey, at, positions}` (`:246583`).
 *   - `accounts-offer.json` (`:145742`) remembers which accounts have an
 *     outstanding offer, as `{accounts: [id], at}`. `Hct` adds an id, `use`
 *     removes it.
 *   - `accounts-seen.json` (`:145699`) remembers which accounts have been seen
 *     at first boot, same shape. `k5e` adds, `j5e` asks. It is what stops the
 *     offer being re-made forever once the operator has answered.
 *
 * The map is deliberately process-local: an offer describes positions read from
 * the venue moments ago, so persisting it would let a restart offer to adopt a
 * position that has since closed.
 *
 * The commercial data directory is resolved from the configured data file, so
 * `CURRENTS_DATA=/srv/currents-desk/data/desk.json` puts both marker files beside it,
 * which is where the original's `_d()` puts them.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface OfferPosition {
  readonly symbol: string;
  readonly side: string;
  readonly size: number;
  readonly avgEntry: number;
}

export interface Offer {
  readonly accountId: string;
  readonly ctxKey: string;
  readonly at: number;
  readonly positions: readonly OfferPosition[];
}

const OFFER_FILE = "accounts-offer.json";
const SEEN_FILE = "accounts-seen.json";

/** `gW`: the offers themselves, per process. */
const live = new Map<string, Offer>();

export function recordOffer(offer: Offer): void {
  live.set(offer.accountId, offer);
}

export function peekOffer(accountId: string): Offer | undefined {
  return live.get(accountId);
}

export function takeOffer(accountId: string): Offer | undefined {
  const offer = live.get(accountId);
  live.delete(accountId);
  return offer;
}

/** Test seam: forget every in-memory offer. */
export function resetOffers(): void {
  live.clear();
}

function markerPath(dataFile: string, name: string): string {
  return join(dirname(dataFile), name);
}

function readSet(path: string): Set<string> {
  if (!existsSync(path)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { accounts?: unknown };
    const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    return new Set(list.filter((item): item is string => typeof item === "string" && item !== ""));
  } catch {
    // A malformed marker is an empty marker, which re-offers rather than
    // silently adopting. The original behaves the same way (`:145764`).
    return new Set();
  }
}

function writeSet(path: string, values: Set<string>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ accounts: [...values], at: Date.now() }), "utf8");
  } catch (error) {
    // The original only warns here (`:145769`): a failed marker write means the
    // offer is re-made next boot, which is recoverable, so it must not fail the
    // request that triggered it.
    console.warn(`[ctx-store] could not record the first-boot adoption offer: ${(error as Error).message}`);
  }
}

/** `sse().has(id)`: an offer is outstanding for this account. */
export function hasOutstanding(dataFile: string, accountId: string): boolean {
  return readSet(markerPath(dataFile, OFFER_FILE)).has(accountId);
}

/** `Hct`: remember that this account has been offered. */
export function markOffered(dataFile: string, accountId: string): void {
  const path = markerPath(dataFile, OFFER_FILE);
  const set = readSet(path);
  if (!accountId || set.has(accountId)) return;
  set.add(accountId);
  writeSet(path, set);
}

/** `use`: the offer has been answered, so stop re-making it. */
export function clearOffered(dataFile: string, accountId: string): void {
  const path = markerPath(dataFile, OFFER_FILE);
  const set = readSet(path);
  if (!accountId || !set.has(accountId)) return;
  set.delete(accountId);
  writeSet(path, set);
}

/** `j5e`: this account has been seen at first boot, so it is not new. */
export function firstBootSeen(dataFile: string, accountId: string): boolean {
  return readSet(markerPath(dataFile, SEEN_FILE)).has(accountId);
}

/** `k5e`: record the first boot of an account. */
export function markFirstBoot(dataFile: string, accountId: string): void {
  const path = markerPath(dataFile, SEEN_FILE);
  const set = readSet(path);
  if (!accountId || set.has(accountId)) return;
  set.add(accountId);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ accounts: [...set], at: Date.now() }), "utf8");
  } catch (error) {
    console.warn(`[ctx-store] could not record first boot of ${accountId}: ${(error as Error).message}`);
  }
}
