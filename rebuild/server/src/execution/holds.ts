/**
 * The one journal for ticket slots. Every writer re-reads it before replacing
 * it, so an ordinary ticket cannot overwrite a bot's newer reservation.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { parsePreservedJson, readJsonObject, type JsonObject } from "../state/files.ts";
import { compareNonnegativeDecimals, plainDecimal } from "./format.ts";
import {
  binanceProgressAboveTerminal, bitgetSavedPair, comparePositionPair, matchesBinanceTerminal, matchesBitgetTerminal, positionFillProven,
  samePositionFill, validExecutionAmount, validPositionEntry, validPositionFill, validPositionProgress, validSavedPositionAmounts,
  type PositionEntryFill, type PositionEntryOwner,
} from "./position-entry.ts";
import { matchingWeexOwnership } from "./position-order-read.ts";
import type { WeexOrderOwnership } from "./types.ts";

type PositionOperation = "submit" | "client-read" | "order-read";

interface PendingPositionResult {
  readonly id: string;
  readonly operation: PositionOperation;
  readonly slot: string;
  readonly token: string;
  readonly clientId: string;
  readonly orderId?: string;
}

interface LegacyPrecisionHold {
  readonly orderId: string;
  readonly clientId: string;
  readonly exactRead: PositionEntryFill;
}

interface WeexQuoteConflict {
  readonly slot: string;
  readonly token: string;
  readonly clientId: string;
  readonly orderId: string;
  readonly exactRead: PositionEntryFill;
}

export interface HeldSubmit {
  readonly slot: string;
  readonly token: string;
  readonly clientId: string;
  readonly symbol: string;
  readonly kind: string;
  readonly at: number;
  readonly positionEntry?: PositionEntryOwner;
  readonly orderId?: string;
  readonly clientOrderVerified?: true;
  readonly weexOwnership?: WeexOrderOwnership;
  readonly observedBase?: number;
  readonly observedBaseText?: string;
  readonly observedQuoteText?: string;
  readonly clientFill?: PositionEntryFill;
  readonly fill?: PositionEntryFill;
  readonly pendingResult?: PendingPositionResult;
  readonly legacyPrecision?: LegacyPrecisionHold;
  readonly weexQuoteConflict?: WeexQuoteConflict;
}

interface Journal {
  readonly document: JsonObject;
  readonly submits: Record<string, HeldSubmit>;
}

const knownJournals = new Set<string>();
const journalDirectories = new Map<string, string>();
const object = (value: unknown): value is JsonObject => Boolean(value && typeof value === "object" && !Array.isArray(value));
const identity = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value;

export class SubmitJournalError extends Error {}
export class PositionResultArmError extends SubmitJournalError {}
class PositionResultConflict extends SubmitJournalError {}

function pathFor(dataFile: string, createDirectory = false, requireResolved = false): string {
  const directory = resolve(dirname(dataFile));
  const previous = journalDirectories.get(directory);
  try {
    if (createDirectory && !previous) mkdirSync(directory, { recursive: true });
    const canonical = realpathSync.native(directory);
    if (previous && previous !== canonical) throw new Error("the journal directory changed");
    journalDirectories.set(directory, canonical);
    return join(canonical, "pending-submits.json");
  } catch (error) {
    if (!createDirectory && !requireResolved && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return join(previous ?? directory, "pending-submits.json");
    }
    throw new SubmitJournalError("The submission journal directory cannot be resolved: " + (error as Error).message);
  }
}

/** The database stores no orders. SQLite's OS lock lasts only for this synchronous write. */
function withJournalWriter<T>(path: string, write: () => T): T {
  const lockFile = path + ".writer.sqlite";
  let lock: DatabaseSync | undefined;
  try {
    const existing = lstatSync(lockFile, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error("the writer lock must be a regular file with one link");
    lock = new DatabaseSync(lockFile);
    // No wait: a busy writer can safely refuse the synchronous send guard.
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock?.close();
    throw new SubmitJournalError("The submission journal writer is busy or unavailable: " + (error as Error).message);
  }
  try {
    return write();
  } finally {
    lock.close();
  }
}

/** Evidence from the original synchronous submit guard, before it allowed dispatch. */
export class FreshSubmitArmFailure extends PositionResultArmError {
  readonly unusedMarker?: HeldSubmit;

  constructor(message: string, unusedMarker: HeldSubmit | undefined, cause: unknown) {
    super(message, { cause });
    this.unusedMarker = unusedMarker;
  }
}

function validPendingResult(entry: HeldSubmit, slot: string): boolean {
  const pending = entry.pendingResult;
  if (pending === undefined) return true;
  return object(pending) && Boolean(entry.positionEntry) &&
    identity(pending.id) && pending.slot === slot && pending.token === entry.token &&
    pending.clientId === entry.clientId && pending.orderId === entry.orderId &&
    (pending.operation === "order-read" ? identity(pending.orderId) :
      (pending.operation === "submit" || pending.operation === "client-read") && pending.orderId === undefined);
}

function readableSavedFill(fill: PositionEntryFill, owner: PositionEntryOwner): boolean {
  return owner.venue === "bitget" ? validSavedPositionAmounts(fill, owner.qty) : validPositionFill(fill, owner.qty);
}

function checkedJournal(document: JsonObject | null): Journal {
  if (!document || !object(document.submits)) throw new Error("the journal has no valid submits map");
  for (const [slot, entry] of Object.entries(document.submits)) {
    if (!object(entry) || !identity(entry.clientId) ||
        (entry.token !== undefined && !identity(entry.token)) ||
        (entry.slot !== undefined && entry.slot !== slot) ||
        !validPendingResult(entry as HeldSubmit, slot)) throw new Error("an entry has invalid slot, client, or pending result identity");
    if (entry.positionEntry !== undefined &&
        (!identity(entry.token) || !identity(entry.symbol) || entry.kind !== "en" ||
          !validPositionEntry(entry.positionEntry) ||
          (entry.orderId !== undefined && !identity(entry.orderId)) ||
          (entry.clientOrderVerified !== undefined && (entry.clientOrderVerified !== true || !entry.orderId)) ||
          (entry.observedBase !== undefined &&
            (!entry.orderId || typeof entry.observedBase !== "number" ||
              !(entry.observedBase > 0 && entry.observedBase <= entry.positionEntry.qty))) ||
          (entry.observedBaseText !== undefined &&
            (entry.observedBase === undefined || !validExecutionAmount(entry.observedBaseText, entry.observedBase))) ||
          (entry.observedQuoteText !== undefined &&
            (entry.observedBaseText === undefined || !validExecutionAmount(entry.observedQuoteText, Number(entry.observedQuoteText)) ||
              !(Number(entry.observedQuoteText) > 0 && Number.isFinite(Number(entry.observedQuoteText))))) ||
          (entry.clientFill !== undefined && (!entry.orderId || !readableSavedFill(entry.clientFill, entry.positionEntry))) ||
          (entry.fill !== undefined && (!entry.orderId || !readableSavedFill(entry.fill, entry.positionEntry))))) {
      throw new Error("a position entry has invalid ownership or fill evidence");
    }
  }
  return { document, submits: document.submits };
}

function load(path: string): Journal {
  try {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error("the journal is not a regular file");
    const result = readJsonObject(path, { verifyAbsence: true, parse: parsePreservedJson });
    if (result.problem) throw new Error(result.problem);
    if (!result.exists) {
      if (knownJournals.has(path)) throw new Error("the previously read journal is missing");
      return { document: {}, submits: {} };
    }
    knownJournals.add(path);
    return checkedJournal(result.value);
  } catch (error) {
    throw new SubmitJournalError("The submission journal cannot be read: " + (error as Error).message);
  }
}

const journalRenameWait = new Int32Array(new SharedArrayBuffer(4));
const journalRenameDelaysMs = [5, 10, 20];

function replaceJournal(temporary: string, path: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, path);
      return;
    } catch (error) {
      const delay = journalRenameDelaysMs[attempt];
      if (process.platform !== "win32" || delay === undefined ||
          (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // Keep the request synchronous so the writer lock cannot change hands while Windows releases the target.
      Atomics.wait(journalRenameWait, 0, 0, delay);
    }
  }
}

function persist(path: string, { document, submits }: Journal): void {
  const expected = { ...document, submits, at: Date.now() };
  const temporary = path + "." + randomUUID() + ".tmp";
  let staged = false;
  try {
    writeFileSync(temporary, JSON.stringify(expected, null, 2), { encoding: "utf8", flag: "wx", flush: true });
    staged = true;
    const readback = readJsonObject(temporary, { parse: parsePreservedJson });
    if (!isDeepStrictEqual(checkedJournal(readback.value).document, expected)) {
      throw new Error("the staged journal did not match the proposed write");
    }
    replaceJournal(temporary, path);
    staged = false;
    knownJournals.add(path);
    if (!isDeepStrictEqual(load(path).document, expected)) throw new Error("journal readback did not match the write");
  } catch (error) {
    throw new SubmitJournalError("The submission journal could not be saved and verified: " + (error as Error).message);
  } finally {
    if (staged) {
      try { unlinkSync(temporary); } catch { /* the uncommitted file is never read */ }
    }
  }
}

function current(submits: Journal["submits"], slot: string): HeldSubmit | null {
  if (!Object.hasOwn(submits, slot)) return null;
  const entry = submits[slot];
  const token = entry.token ?? JSON.stringify(["legacy", slot, entry.clientId, entry.at]);
  return { ...entry, slot, token };
}

export function heldSubmit(dataFile: string, slot: string): HeldSubmit | null {
  return current(load(pathFor(dataFile)).submits, slot);
}

export function holdSubmit(dataFile: string, entry: Omit<HeldSubmit, "token">): HeldSubmit {
  const path = pathFor(dataFile, true);
  return withJournalWriter(path, () => {
    const journal = load(path);
    if (current(journal.submits, entry.slot)) throw new SubmitJournalError("The submission slot is already held");
    const held = { ...entry, token: randomUUID() };
    persist(path, { ...journal, submits: { ...journal.submits, [entry.slot]: held } });
    return held;
  });
}

export function verifySubmit(dataFile: string, owner: HeldSubmit): void {
  if (!isDeepStrictEqual(heldSubmit(dataFile, owner.slot), owner)) {
    throw new SubmitJournalError("The original submission reservation changed");
  }
}

type PositionProof = Pick<HeldSubmit,
  "orderId" | "observedBase" | "observedBaseText" | "observedQuoteText" | "weexOwnership" | "clientFill" | "fill" |
  "legacyPrecision" | "weexQuoteConflict">;
type PositionRelease = { readonly before: HeldSubmit; readonly after: null; readonly unusedMarker?: HeldSubmit };
type PositionProposal = PositionRelease | { readonly before: HeldSubmit; readonly after: HeldSubmit };

const positionProposals = new Map<string, PositionProposal>();

function proposalKey(path: string, slot: string): string {
  return JSON.stringify([path, slot]);
}

function applyPositionProposal(path: string, journal: Journal, { before, after }: PositionProposal): void {
  const stored = current(journal.submits, before.slot);
  if (isDeepStrictEqual(stored, after)) return;
  if (!isDeepStrictEqual(stored, before)) {
    throw new PositionResultConflict("The original position result checkpoint changed");
  }
  if (after === null) delete journal.submits[before.slot];
  else journal.submits[before.slot] = after;
  persist(path, journal);
}

function writePositionProposal(path: string, proposal: PositionProposal): void {
  withJournalWriter(path, () => applyPositionProposal(path, load(path), proposal));
}

function commitPositionResult(path: string, proposal: PositionProposal): void {
  withJournalWriter(path, () => commitOwnedPositionResult(path, load(path), proposal));
}

function commitOwnedPositionResult(path: string, journal: Journal, proposal: PositionProposal): void {
  try {
    applyPositionProposal(path, journal, proposal);
  } catch {
    // The replacement may have committed before its readback failed.
    // Compare the slot again before taking any further action.
    applyPositionProposal(path, load(path), proposal);
  }
}

function freshUnarmedSubmit(owner: HeldSubmit): boolean {
  return Boolean(owner.positionEntry && !owner.pendingResult && owner.orderId === undefined &&
    owner.clientOrderVerified === undefined && owner.weexOwnership === undefined && owner.observedBase === undefined &&
    owner.observedBaseText === undefined && owner.observedQuoteText === undefined &&
    owner.clientFill === undefined && owner.fill === undefined &&
    owner.legacyPrecision === undefined && owner.weexQuoteConflict === undefined);
}

/** Called only when the original attempt has positive proof of no dispatch. */
export function releaseUnusedFreshSubmit(dataFile: string, owner: HeldSubmit, unusedMarker?: HeldSubmit): void {
  const canonical = journalDirectories.get(resolve(dirname(dataFile)));
  if (!canonical || !freshUnarmedSubmit(owner)) throw new SubmitJournalError("The original fresh submission cannot be verified");
  const path = join(canonical, "pending-submits.json");
  const key = proposalKey(path, owner.slot);
  if (unusedMarker) {
    const { pendingResult, ...unmarked } = unusedMarker;
    if (pendingResult?.operation !== "submit" ||
        !validPendingResult(unusedMarker, owner.slot) || !isDeepStrictEqual(unmarked, owner)) {
      throw new SubmitJournalError("The unused checkpoint does not belong to the original fresh submission");
    }
  }
  const proposal: PositionRelease = { before: owner, after: null, ...(unusedMarker ? { unusedMarker } : {}) };
  const retained = positionProposals.get(key);
  if (retained && !isDeepStrictEqual(retained, proposal)) throw new SubmitJournalError("Another position result already owns this slot");
  // Keep the live proof even when the directory or writer is unavailable.
  positionProposals.set(key, proposal);
  reconcilePositionRelease(dataFile, path, key, proposal);
}

function reconcilePositionRelease(dataFile: string, path: string, key: string, proposal: PositionRelease): HeldSubmit | null {
  return withJournalWriter(path, () => {
    if (pathFor(dataFile, false, true) !== path) throw new PositionResultConflict("The original journal directory changed");
    const journal = load(path);
    const slot = proposal.before.slot;
    const held = current(journal.submits, slot);
    if (held && held.token === proposal.before.token) {
      if (!isDeepStrictEqual(held, proposal.before) && !isDeepStrictEqual(held, proposal.unusedMarker)) {
        throw new PositionResultConflict("The original position result checkpoint changed");
      }
      commitOwnedPositionResult(path, journal, { before: held, after: null });
      positionProposals.delete(key);
      return null;
    }
    if (held && journal.submits[slot].token === undefined) {
      throw new PositionResultConflict("The replacement submission has no verifiable owner token");
    }
    // A verified deletion or a distinct durable token supersedes only this local proposal.
    positionProposals.delete(key);
    return held;
  });
}

/** Read the normal ticket slot after reconciling any retained, definite release. */
export function positionSlot(dataFile: string, slot: string): HeldSubmit | null {
  const path = pathFor(dataFile);
  const key = proposalKey(path, slot);
  const proposal = positionProposals.get(key);
  if (proposal?.after === null) return reconcilePositionRelease(dataFile, path, key, proposal);
  const held = current(load(path).submits, slot);
  if (!proposal) return held;
  if (!isDeepStrictEqual(held, proposal.before) && !isDeepStrictEqual(held, proposal.after)) {
    throw new SubmitJournalError("The original position result checkpoint changed");
  }
  return held;
}

export function checkPositionResult(dataFile: string, owner: HeldSubmit): HeldSubmit | null {
  const path = pathFor(dataFile);
  const key = proposalKey(path, owner.slot);
  const proposal = positionProposals.get(key);
  if (proposal?.after === null) {
    const held = reconcilePositionRelease(dataFile, path, key, proposal);
    if (!held && owner.token === proposal.before.token && owner.clientId === proposal.before.clientId) return null;
    if (!isDeepStrictEqual(held, owner)) throw new PositionResultConflict("The original position result owner changed");
  } else if (proposal) {
    if (owner.token !== proposal.before.token || owner.clientId !== proposal.before.clientId) {
      throw new SubmitJournalError("The original position result owner changed");
    }
    commitPositionResult(path, proposal);
    positionProposals.delete(key);
    return proposal.after;
  }
  if (owner.pendingResult) {
    const { operation, clientId, orderId } = owner.pendingResult;
    throw new SubmitJournalError(
      `Client ${clientId}${orderId ? ` (order ${orderId})` : ""}: the previous ${operation} result was lost before it was saved; reservation retained`,
    );
  }
  verifySubmit(dataFile, owner);
  return owner;
}

export function armPositionResult(
  dataFile: string, owner: HeldSubmit, operation: PositionOperation, recheckBeforeSend?: () => void,
): HeldSubmit {
  const fresh = operation === "submit" && freshUnarmedSubmit(owner);
  let path: string;
  try {
    path = pathFor(dataFile, false, fresh);
  } catch (error) {
    if (fresh) throw new FreshSubmitArmFailure((error as Error).message, undefined, error);
    throw error;
  }
  const pendingResult = {
    id: randomUUID(), operation, slot: owner.slot, token: owner.token, clientId: owner.clientId,
    ...(owner.orderId !== undefined ? { orderId: owner.orderId } : {}),
  };
  const next = { ...owner, pendingResult };
  if (owner.pendingResult || !validPendingResult(next, owner.slot)) {
    throw new SubmitJournalError("The position result checkpoint cannot be armed");
  }
  try {
    writePositionProposal(path, { before: owner, after: next });
  } catch (error) {
    // Only this synchronous arm call knows that dispatch has yet to begin.
    // A later recovery process can never make this inference from the marker.
    let stored: HeldSubmit | null;
    try {
      stored = current(load(path).submits, owner.slot);
    } catch (readError) {
      if (fresh) throw new FreshSubmitArmFailure("The protected operation's checkpoint could not be read back", next, readError);
      throw new PositionResultArmError("The protected operation's checkpoint could not be read back", { cause: readError });
    }
    if (fresh && isDeepStrictEqual(stored, owner)) {
      throw new FreshSubmitArmFailure("The original reservation was unchanged after the checkpoint failed", next, error);
    }
    if (!isDeepStrictEqual(stored, next)) {
      if (fresh) throw new FreshSubmitArmFailure("The protected operation's exact checkpoint was not verified", next, error);
      throw new PositionResultArmError("The protected operation's exact checkpoint was not verified", { cause: error });
    }
    if (recheckBeforeSend) {
      try {
        recheckBeforeSend();
      } catch (refusal) {
        const reason = (refusal as Error)?.message ?? String(refusal);
        try {
          writePositionProposal(path, { before: next, after: owner });
        } catch (undoError) {
          if (fresh) throw new FreshSubmitArmFailure(reason, next, undoError);
          throw new PositionResultArmError("The unused checkpoint could not be cleared", { cause: undoError });
        }
        if (fresh) throw new FreshSubmitArmFailure(reason, next, refusal);
        throw refusal;
      }
      let confirmed: HeldSubmit | null;
      try {
        confirmed = heldSubmit(dataFile, owner.slot);
      } catch (readError) {
        if (fresh) {
          throw new FreshSubmitArmFailure("The revalidated submission checkpoint could not be read", next, readError);
        }
        throw new PositionResultArmError("The revalidated submission checkpoint changed or could not be read", { cause: readError });
      }
      if (!isDeepStrictEqual(confirmed, next)) {
        if (fresh) throw new FreshSubmitArmFailure("The revalidated submission checkpoint changed", next, error);
        throw new PositionResultArmError("The revalidated submission checkpoint changed");
      }
    }
  }
  return next;
}

/** A larger two-sided partial is obsolete only with two matching terminal receipts. */
export function bitgetTerminalRepair(owner: HeldSubmit, fill: PositionEntryFill) {
  const original = owner.positionEntry;
  if (original?.venue !== "bitget" || !owner.orderId || !owner.clientFill ||
      !positionFillProven("bitget", fill) || !matchesBitgetTerminal(fill, owner.clientFill, original.qty) ||
      (owner.fill && !matchesBitgetTerminal(owner.fill, owner.clientFill, original.qty))) return undefined;
  const pair = bitgetSavedPair(fill, original.qty);
  if (!pair || !owner.observedBaseText || !owner.observedQuoteText ||
      comparePositionPair(pair.base, pair.quote, owner.observedBaseText, owner.observedQuoteText) !== 1) return undefined;
  return { observedBase: fill.base, observedBaseText: pair.base, observedQuoteText: pair.quote };
}

export function reconcileBitgetCachedProgress(dataFile: string, owner: HeldSubmit): HeldSubmit {
  const progress = owner.fill && !owner.pendingResult && bitgetTerminalRepair(owner, owner.fill);
  if (!progress) return owner;
  const after = { ...owner, ...progress };
  commitPositionResult(pathFor(dataFile), { before: owner, after });
  return after;
}

export function binanceLegacyCollision(owner: HeldSubmit, exactRead: PositionEntryFill) {
  const pair = exactRead.execution;
  if (owner.positionEntry?.venue !== "binance" || !owner.orderId || !pair ||
      !validPositionFill(exactRead, owner.positionEntry.qty) || !positionFillProven("binance", exactRead) ||
      (owner.observedBaseText !== undefined &&
        !validPositionProgress(owner.observedBaseText, owner.observedQuoteText, pair.base, pair.quote))) return undefined;
  const terminals = [owner.fill, owner.clientFill];
  if (terminals.some((receipt) => receipt?.execution && !matchesBinanceTerminal(exactRead, receipt))) return undefined;
  // The number can identify lost precision. It cannot justify a fill.
  if (!terminals.some((receipt) => receipt && !receipt.execution &&
      receipt.base === exactRead.base && !matchesBinanceTerminal(exactRead, receipt))) return undefined;
  return { orderId: owner.orderId, clientId: owner.clientId, exactRead };
}

/** Compare an owned pinned detail with every saved terminal for that order. */
export function checkWeexTerminalDetail(owner: HeldSubmit, exactRead: PositionEntryFill):
  { matches: true } | { matches: false; conflict?: WeexQuoteConflict } {
  const original = owner.positionEntry;
  const terminals = [owner.fill, owner.clientFill].filter((receipt) => receipt !== undefined);
  if (!terminals.length) return { matches: true };
  if (original?.venue !== "weex" || !owner.orderId || !validPositionFill(exactRead, original.qty) ||
      !matchingWeexOwnership(exactRead.weexOwnership, owner.symbol, owner.orderId, {
        clientId: owner.clientId, side: original.side, leg: original.leg,
      })) return { matches: false };
  const pair = exactRead.weexExecution;
  if (!pair || terminals.some((receipt) => receipt.weexExecution && !samePositionFill(exactRead, receipt))) {
    return { matches: false };
  }
  const legacy = terminals.filter((receipt) => !receipt.weexExecution);
  // The canonical spelling establishes only what the older file retained.
  const unequalAmounts = legacy.some((receipt) => comparePositionPair(
    plainDecimal(receipt.base), plainDecimal(receipt.quote), pair.base, pair.quote,
  ) !== 0);
  if (unequalAmounts && (owner.observedBaseText === undefined ||
      validPositionProgress(owner.observedBaseText, owner.observedQuoteText, pair.base, pair.quote))) {
    return { matches: false, conflict: {
      slot: owner.slot, token: owner.token, orderId: owner.orderId, clientId: owner.clientId, exactRead,
    } };
  }
  return !unequalAmounts && legacy.every((receipt) => receipt.avgPrice === exactRead.avgPrice)
    ? { matches: true } : { matches: false };
}

export function roundedWeexPinnedReceipt(owner: HeldSubmit): PositionEntryFill | undefined {
  return owner.positionEntry?.venue === "weex" && owner.fill && !owner.fill.weexExecution &&
    (owner.fill.weexOwnership || owner.weexOwnership) ? owner.fill : undefined;
}

export function heldWeexTerminalPrecisionLost(owner: HeldSubmit): boolean {
  return roundedWeexPinnedReceipt(owner) !== undefined && owner.clientFill !== undefined &&
    owner.clientFill.weexExecution === undefined;
}

/** Two compatible retained receipts allow a fresh pinned read, without inferring their wire digits. */
export function canRecheckWeexTerminalPair(owner: HeldSubmit): boolean {
  const original = owner.positionEntry;
  const pinned = roundedWeexPinnedReceipt(owner);
  const client = owner.clientFill;
  if (!original || !pinned || !client || owner.weexQuoteConflict !== undefined) return false;
  const position = { clientId: owner.clientId, side: original.side, leg: original.leg };
  if (!matchingWeexOwnership(pinned.weexOwnership, owner.symbol, owner.orderId, position) ||
      (owner.weexOwnership && !matchingWeexOwnership(owner.weexOwnership, owner.symbol, owner.orderId, position)) ||
      (client.weexOwnership
        ? !matchingWeexOwnership(client.weexOwnership, owner.symbol, owner.orderId, position)
        : client.identityVerified !== true || client.weexExecution !== undefined)) return false;
  const pair = client.weexExecution;
  return pinned.avgPrice === client.avgPrice &&
    comparePositionPair(plainDecimal(pinned.base), plainDecimal(pinned.quote),
      pair?.base ?? plainDecimal(client.base), pair?.quote ?? plainDecimal(client.quote)) === 0;
}

/** An older writer may have saved only the rounded projection of an execution amount. */
export function weexLegacyProgressFloor(owner: HeldSubmit): number | undefined {
  return owner.positionEntry?.venue === "weex" && owner.observedBaseText === undefined ? owner.observedBase : undefined;
}

export function weexProgressBeyondLegacyFloor(floor: number, base: number, exactBase?: string): boolean {
  return base > floor && validExecutionAmount(exactBase, base);
}

export function settlePositionResult(dataFile: string, owner: HeldSubmit, proof: PositionProof): HeldSubmit;
export function settlePositionResult(dataFile: string, owner: HeldSubmit, proof: null): null;
export function settlePositionResult(dataFile: string, owner: HeldSubmit, proof: PositionProof | null): HeldSubmit | null {
  const operation = owner.pendingResult?.operation;
  const original = owner.positionEntry;
  const obsoleteBinanceProgress = original?.venue === "binance" && operation === "order-read" && !owner.fill && owner.clientFill &&
    proof?.fill && positionFillProven("binance", proof.fill) && matchesBinanceTerminal(proof.fill, owner.clientFill) &&
    binanceProgressAboveTerminal(owner.clientFill, owner.observedBase ?? 0, owner.observedBaseText);
  const bitgetRepair = operation === "order-read" && proof?.fill && bitgetTerminalRepair(owner, proof.fill);
  const correctsObsolete = obsoleteBinanceProgress || bitgetRepair;
  const floor = owner.observedBaseText ?? plainDecimal(owner.observedBase ?? 0);
  const pair = proof?.fill?.execution ?? proof?.fill?.weexExecution;
  const uncertainty = proof?.legacyPrecision;
  const recordsUncertainty = uncertainty && operation === "order-read" && !proof?.fill &&
    isDeepStrictEqual(uncertainty, binanceLegacyCollision(owner, uncertainty.exactRead));
  const quoteConflict = proof?.weexQuoteConflict;
  const quoteDecision = quoteConflict && checkWeexTerminalDetail(owner, quoteConflict.exactRead);
  const recordsQuoteConflict = quoteConflict && operation === "order-read" && !proof?.fill &&
    quoteDecision && !quoteDecision.matches && isDeepStrictEqual(quoteConflict, quoteDecision.conflict);
  const position = original && { clientId: owner.clientId, side: original.side, leg: original.leg };
  const orderId = proof?.orderId ?? owner.orderId;
  const oldVerified = original?.venue === "weex" && position
    ? matchingWeexOwnership(owner.fill?.weexOwnership, owner.symbol, orderId, position)
    : original && owner.fill && positionFillProven(original.venue, owner.fill);
  const upgradingWeexPair = proof?.fill !== undefined && canRecheckWeexTerminalPair(owner) &&
    checkWeexTerminalDetail(owner, proof.fill).matches;
  if (upgradingWeexPair && heldWeexTerminalPrecisionLost(owner)) {
    throw new SubmitJournalError("The older WEEX terminal receipts lack exact executed amounts; reservation retained");
  }
  const legacyFloor = weexLegacyProgressFloor(owner);
  const newFill = proof?.fill ?? proof?.clientFill;
  if (original?.venue === "weex" && proof && newFill) {
    const exact = newFill.weexExecution;
    if ((proof.observedBase !== undefined && proof.observedBase !== newFill.base) ||
        (proof.observedBaseText !== undefined &&
          (!exact || compareNonnegativeDecimals(proof.observedBaseText, exact.base) !== 0)) ||
        (proof.observedQuoteText !== undefined &&
          (!exact || compareNonnegativeDecimals(proof.observedQuoteText, exact.quote) !== 0))) {
      throw new SubmitJournalError("The WEEX final and progress amounts disagree; reservation retained");
    }
  }
  const updatesProgress = proof?.observedBase !== undefined ||
    proof?.observedBaseText !== undefined || proof?.observedQuoteText !== undefined;
  const unprovenProgress = legacyFloor !== undefined && (updatesProgress || newFill !== undefined) &&
    (!position || !matchingWeexOwnership(proof?.weexOwnership ?? newFill?.weexOwnership, owner.symbol, orderId, position) ||
      (newFill && !weexProgressBeyondLegacyFloor(legacyFloor, newFill.base, newFill.weexExecution?.base)) ||
      (updatesProgress && (proof?.observedBase === undefined ||
        !weexProgressBeyondLegacyFloor(legacyFloor, proof.observedBase, proof.observedBaseText))));
  if (!operation || !original || (proof === null && operation !== "submit") ||
      owner.legacyPrecision !== undefined || (uncertainty !== undefined && !recordsUncertainty) ||
      owner.weexQuoteConflict !== undefined || (quoteConflict !== undefined && !recordsQuoteConflict) ||
      unprovenProgress ||
      (proof?.orderId !== undefined && owner.orderId !== undefined && owner.orderId !== proof.orderId) ||
      (proof?.fill !== undefined && (operation !== "order-read" || !positionFillProven(original.venue, proof.fill) ||
        ((oldVerified || roundedWeexPinnedReceipt(owner)) && !upgradingWeexPair) || (original.venue === "weex" && position &&
          (!matchingWeexOwnership(proof.fill.weexOwnership, owner.symbol, orderId, position) ||
            !checkWeexTerminalDetail(owner, proof.fill).matches)))) ||
      (proof?.weexOwnership !== undefined && (operation === "submit" || original.venue !== "weex" || !position ||
        !matchingWeexOwnership(proof.weexOwnership, owner.symbol, orderId, position))) ||
      (proof?.clientFill !== undefined && (operation !== "client-read" || owner.clientFill !== undefined)) ||
      (original.venue === "weex" && operation === "order-read" && (owner.fill || owner.clientFill) &&
        proof?.fill === undefined && updatesProgress) ||
      (original.venue === "bitget" && operation === "order-read" && owner.clientFill &&
        ((proof?.fill !== undefined && (!matchesBitgetTerminal(proof.fill, owner.clientFill, original.qty) ||
          (owner.fill && !matchesBitgetTerminal(owner.fill, owner.clientFill, original.qty)))) ||
          (proof?.observedBase !== undefined && proof.fill === undefined))) ||
      (proof?.observedQuoteText !== undefined && (proof.observedBaseText === undefined ||
        (!correctsObsolete && !validPositionProgress(floor, owner.observedQuoteText,
          proof.observedBaseText, proof.observedQuoteText)))) ||
      (proof?.fill !== undefined && !correctsObsolete &&
        !validPositionProgress(floor, owner.observedQuoteText, pair?.base ?? plainDecimal(proof.fill.base), pair?.quote ?? null)) ||
      (proof?.observedBase !== undefined && (operation === "submit" ||
        (owner.observedQuoteText !== undefined && proof.observedQuoteText === undefined) ||
        (!correctsObsolete && proof.observedBase < (owner.observedBase ?? 0))))) {
    throw new SubmitJournalError("The original submission reservation changed");
  }
  const { pendingResult, ...checkpoint } = owner;
  const proposal: PositionProposal = proof === null ? { before: owner, after: null }
    : { before: owner, after: { ...checkpoint, ...proof, ...(bitgetRepair || {}) } };
  const path = pathFor(dataFile);
  const key = proposalKey(path, owner.slot);
  const retained = positionProposals.get(key);
  if (retained && !isDeepStrictEqual(retained, proposal)) {
    throw new SubmitJournalError("The proposed position result changed");
  }
  positionProposals.set(key, proposal);
  commitPositionResult(path, proposal);
  positionProposals.delete(key);
  return proposal.after;
}

export function releaseSubmit(dataFile: string, owner: HeldSubmit): void {
  const path = pathFor(dataFile);
  withJournalWriter(path, () => {
    const journal = load(path);
    const stored = current(journal.submits, owner.slot);
    if (stored?.token !== owner.token || stored?.pendingResult || stored?.weexQuoteConflict !== undefined ||
        (owner.positionEntry && !isDeepStrictEqual(stored, owner))) {
      if (owner.positionEntry) throw new SubmitJournalError("The original submission reservation changed");
      return;
    }
    delete journal.submits[owner.slot];
    persist(path, journal);
  });
}

/** Test seam for the in-process check against a journal disappearing. */
export function resetHolds(): void {
  knownJournals.clear();
  journalDirectories.clear();
  positionProposals.clear();
}
