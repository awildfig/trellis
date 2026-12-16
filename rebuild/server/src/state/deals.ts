/**
 * The deal books: what an open position and a closed trade look like on disk.
 *
 * The shipped product keeps one book per bot per context, at
 * `<data dir>/ctx/<context>/positions-<bot>.json`, where the context is the
 * context key with `:` replaced by `_` (`env:futures` -> `env_futures`). The
 * document has three keys this store owns and six it carries:
 *
 *     { realizedTotal, closed[], open[],
 *       pendingCloseNotices[], pendingDropCleanup[], retiredCleanupReceipts[],
 *       cleanupReceiptTransfers[], lastNewEntryAt }
 *
 * An `open[]` row is `{dealId, symbol, openedAt, enteredOnPct, leverage,
 * state:{...}}` and a `closed[]` row is `{ts, symbol, side, qty, entry, exit,
 * closedPnl, leverage, durationMs, dealId, cycleId, providerLifecycleId}`
 * (spec/bot-engine.md 4.3). Both are read and written here exactly as they are
 * stored: an unknown key on a row or on the document is carried through a
 * rewrite, because a fixture that was written by one build has to survive a
 * round trip through another.
 *
 * Three deliberate differences from the product, all of them recorded in
 * `spec/deals.md`:
 *
 *   - an unreadable book is reported and treated as empty; the product refuses
 *     to boot the context instead;
 *   - the close path here books a whole position, because a partial exit needs
 *     the fill stream rather than the position row;
 *   - nothing here places, amends or cancels an order. `bookClose` books an exit
 *     price the caller supplies; it is the arithmetic, not the order.
 */

import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { contextSlug, type JsonObject, parsePreservedJson, readJsonObject, writeJsonObject } from "./files.ts";
import type { Settings } from "./store.ts";

export type DealRow = Record<string, any>;

export interface DealProblem {
  /** The file, relative to the data directory, so a log line names a place. */
  readonly file: string;
  readonly reason: string;
}

export interface DealBook {
  readonly context: string;
  readonly botId: string;
  /** Absolute path of the book, so a write and the log agree. */
  readonly path: string;
  readonly exists: boolean;
  /** The document as read, kept so a write preserves every key we do not own. */
  readonly document: JsonObject;
  readonly open: DealRow[];
  readonly closed: DealRow[];
  readonly realizedTotal: number;
  readonly problems: readonly DealProblem[];
}

/** A row with the bot that owns it attached, which is not part of the row. */
export type OwnedRow = DealRow & { readonly botId: string };

/** The empty book. The six cleanup arrays are the product's own shape. */
function emptyDocument(): JsonObject {
  return {
    realizedTotal: 0,
    closed: [],
    open: [],
    pendingCloseNotices: [],
    pendingDropCleanup: [],
    retiredCleanupReceipts: [],
    cleanupReceiptTransfers: [],
  };
}

function isRow(value: unknown): value is DealRow {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** At most this many problems per book: one broken row is a report, a flood is a log file. */
const PROBLEM_CAP = 10;

function describeRow(index: number, list: string, reason: string): string {
  return `${list}[${index}] ${reason}`;
}

/**
 * Read one book. Missing, unreadable and partly malformed all answer with
 * whatever is usable, and the reason travels beside the rows rather than in a
 * throw: a route that reports a position must not fail because a different row
 * in the same file is wrong.
 */
export function readDealBook(
  dataFile: string, context: string, botId: string, { verifyAbsence = false, forBooking = false } = {},
): DealBook {
  const path = dealBookPath(dataFile, context, botId);
  const file = `${contextSlug(context)}/positions-${botId}.json`;
  const read = readJsonObject(path, { verifyAbsence, parse: forBooking ? parsePreservedJson : undefined });
  const problems: DealProblem[] = [];
  if (read.problem) problems.push({ file, reason: read.problem });

  const document = read.value ?? emptyDocument();
  const open = document.open;
  const closed = document.closed;

  const openRows: DealRow[] = [];
  if (open === undefined) {
    // A book written before the open list existed is not a broken book.
  } else if (!Array.isArray(open)) {
    problems.push({ file, reason: "open is not a list" });
  } else {
    open.forEach((row, index) => {
      if (!isRow(row)) {
        if (problems.length < PROBLEM_CAP) {
          problems.push({ file, reason: describeRow(index, "open", "is not an object") });
        }
        return;
      }
      if (typeof row.symbol !== "string" || !row.symbol) {
        if (problems.length < PROBLEM_CAP) {
          problems.push({ file, reason: describeRow(index, "open", "has no symbol") });
        }
        return;
      }
      if (!isRow(row.state)) {
        if (problems.length < PROBLEM_CAP) {
          problems.push({ file, reason: describeRow(index, "open", "has no state record") });
        }
        return;
      }
      openRows.push(row);
    });
  }

  const closedRows: DealRow[] = [];
  if (closed === undefined) {
    // Same tolerance for a book that predates the closed list.
  } else if (!Array.isArray(closed)) {
    problems.push({ file, reason: "closed is not a list" });
  } else {
    closed.forEach((row, index) => {
      if (!isRow(row)) {
        if (problems.length < PROBLEM_CAP) {
          problems.push({ file, reason: describeRow(index, "closed", "is not an object") });
        }
        return;
      }
      if (typeof row.symbol !== "string" || !row.symbol) {
        if (problems.length < PROBLEM_CAP) {
          problems.push({ file, reason: describeRow(index, "closed", "has no symbol") });
        }
        return;
      }
      closedRows.push(row);
    });
  }

  const realizedTotal = finite(document.realizedTotal) ?? 0;

  return {
    context,
    botId,
    path,
    exists: read.exists,
    document,
    open: openRows,
    closed: closedRows,
    realizedTotal,
    problems,
  };
}

/** `<data dir>/ctx/<slug>/positions-<bot>.json` (spec/state.md, deal store). */
export function dealBookPath(dataFile: string, context: string, botId: string): string {
  return join(dirname(dataFile), "ctx", contextSlug(context), `positions-${botId}.json`);
}

/**
 * Write a book back. Only the three keys this store owns are replaced; every
 * other key on the document and every key on every row is whatever the caller
 * read, so a round trip is a round trip.
 */
export function writeDealBook(book: DealBook, change: Partial<Pick<DealBook, "open" | "closed" | "realizedTotal">>): void {
  const document = book.document;
  document.open = change.open ?? book.open;
  document.closed = change.closed ?? book.closed;
  document.realizedTotal = change.realizedTotal ?? book.realizedTotal;
  for (const key of ["pendingCloseNotices", "pendingDropCleanup", "retiredCleanupReceipts", "cleanupReceiptTransfers"]) {
    if (!Array.isArray(document[key])) document[key] = [];
  }
  writeJsonObject(book.path, document);
}

/** Commit a confirmed regular position fill against the current book in one synchronous step. */
export function bookPositionFill(
  dataFile: string, initial: Pick<DealBook, "context" | "botId" | "exists">, row: DealRow,
): "booked" | "already-booked" {
  const { book, alreadyBooked } = inspectPositionBooking(dataFile, initial, row);
  if (alreadyBooked) return "already-booked";

  // The current document owns the history, totals and cleanup. A fill changes only these two fields.
  const document = {
    ...book.document,
    open: [...book.open, row],
    lastNewEntryAt: Math.max(finite(book.document.lastNewEntryAt) ?? 0, row.openedAt),
  };
  writeJsonObject(book.path, document);
  const saved = readJsonObject(book.path, { verifyAbsence: true, parse: parsePreservedJson });
  if (!isDeepStrictEqual(saved.value, document)) {
    throw new Error("the saved position book could not be verified");
  }
  return "booked";
}

/** Verify an exact open position without appending or rewriting anything. */
export function verifyBookedPositionFill(
  dataFile: string, initial: Pick<DealBook, "context" | "botId" | "exists">, row: DealRow,
): boolean {
  return inspectPositionBooking(dataFile, initial, row).alreadyBooked;
}

function inspectPositionBooking(
  dataFile: string, initial: Pick<DealBook, "context" | "botId" | "exists">, row: DealRow,
): { book: DealBook; alreadyBooked: boolean } {
  const book = readDealBook(dataFile, initial.context, initial.botId, { verifyAbsence: true, forBooking: true });
  if (book.problems.length > 0) {
    throw new Error(`the current deal book could not be read: ${book.problems[0].reason}`);
  }
  if (initial.exists && !book.exists) throw new Error("the deal book vanished before booking");

  const { orderId, clientId, venue } = row.state.openedWith;
  if (typeof orderId !== "string" || !orderId.trim() || typeof clientId !== "string" || !clientId.trim()) {
    throw new Error("the confirmed fill has no complete order identity");
  }

  const symbol = dealIdentifier(row.symbol);
  const dealId = String(row.dealId).trim().toUpperCase();
  const cycleId = `${dealId}@${row.openedAt}`;
  const sameOrder = (existing: DealRow) => {
    const origin = existing.state?.openedWith;
    return origin?.clientId === clientId ||
      (dealIdentifier(existing.symbol) === symbol && origin?.venue === venue && origin?.orderId === orderId);
  };
  const competing = book.open.filter((existing) =>
    (existing.state?.isOpen !== false && dealIdentifier(existing.symbol) === symbol) ||
    String(existing.dealId ?? "").trim().toUpperCase() === dealId ||
    sameOrder(existing),
  );
  const closedConflict = book.closed.some((existing) =>
    String(existing.cycleId ?? "").trim().toUpperCase() === cycleId ||
    (String(existing.dealId ?? "").trim().toUpperCase() === dealId && existing.openedAt === row.openedAt) ||
    sameOrder(existing),
  );
  if (closedConflict || competing.length > 1 ||
      (competing.length === 1 && !isDeepStrictEqual(competing[0], row))) {
    throw new Error("the confirmed fill conflicts with an existing position, deal or order identity");
  }

  const cleanup = book.document.pendingDropCleanup;
  if (cleanup !== undefined && (!Array.isArray(cleanup) || cleanup.some((key) => !cleanupSymbol(key)))) {
    throw new Error("the current deal book has unreadable pending cleanup");
  }
  if (pendingCleanupSymbols(book).has(symbol)) throw new Error("the symbol has pending close cleanup");
  return { book, alreadyBooked: competing.length === 1 };
}

/** The bots with a book on this context, in file-name order (bot1 before bot2). */
export function dealBotIds(dataFile: string, context: string): string[] {
  const directory = join(dirname(dataFile), "ctx", contextSlug(context));
  if (!existsSync(directory)) return [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .map((name) => /^positions-(.+)\.json$/.exec(name))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => match[1])
    .sort();
}

/** Every book on a context, read once. */
export function readDealBooks(dataFile: string, context: string): DealBook[] {
  return dealBotIds(dataFile, context).map((botId) => readDealBook(dataFile, context, botId));
}

/** Every open row on a context, each labelled with the bot whose book it is. */
export function openDeals(dataFile: string, context: string): OwnedRow[] {
  const rows: OwnedRow[] = [];
  for (const book of readDealBooks(dataFile, context)) {
    for (const row of book.open) rows.push({ ...row, botId: book.botId });
  }
  return rows;
}

/**
 * The strategy a restored row was opened with, when the row predates the field.
 *
 * The product builds the object in `XD.frozenStrategySnapshot`
 * (`server.deob.js:5508260`): the slot's stored strategy plus the entry order
 * type, cloned. `ensureOpenedWith` (`:5508268`) writes it onto a restored row
 * that has none, and the load loop calls that for every `open[]` row
 * (`:5517553`). The freeze is what makes a saved deal drawable: without it there
 * is no ladder, no take profit and no DCA cap to report, which is why a rebuild
 * that skipped the step answered "four levels" with an empty list.
 *
 * The slot's namespace decides where the strategy lives: the liq-scalper is
 * `root` and reads the context's own `strategy`, while a tv-signal or manual
 * slot reads `botConfigs[namespace]`.
 */
function slotStrategy(
  settings: Settings,
  context: string,
  botId: string,
): { strategy: JsonObject; entryOrderType: string } | null {
  const document = settings.contexts?.[context] as JsonObject | undefined;
  if (!document || typeof document !== "object") return null;
  const bots = Array.isArray(settings.bots) ? (settings.bots as JsonObject[]) : [];
  const bot = bots.find((row) => String(row?.id ?? "") === botId);
  const namespace = String(bot?.configNamespace ?? "root");
  const slot = namespace === "root" ? document : ((document.botConfigs?.[namespace] as JsonObject | undefined) ?? null);
  const strategy = slot?.strategy;
  if (!strategy || typeof strategy !== "object" || Array.isArray(strategy)) return null;
  const entry = (slot?.entry ?? document.entry ?? {}) as JsonObject;
  return {
    strategy: strategy as JsonObject,
    entryOrderType: String(entry.entryOrderType ?? "market"),
  };
}

/**
 * Freeze the strategy onto every restored row that lacks one, and carry the
 * book's `lastNewEntryAt` forward, the two things the product's load writes back
 * to disk. Called once at boot, before any route reads a book.
 *
 * Only this book's document is mutated, and only the fields the product's own
 * load writes; a book with a reported problem is left exactly as it was found,
 * because rewriting a partially read file would turn evidence into a "repaired"
 * document nobody can inspect.
 */
export function freezeRestoredDeals(dataFile: string, settings: Settings): void {
  for (const context of Object.keys(settings.contexts ?? {})) {
    for (const botId of dealBotIds(dataFile, context)) {
      const book = readDealBook(dataFile, context, botId);
      if (book.problems.length > 0) continue;
      const slot = slotStrategy(settings, context, botId);
      let changed = false;

      for (const row of book.open) {
        const state = row.state as DealRow;
        if (state.openedWith && typeof state.openedWith === "object") continue;
        if (!slot) continue;
        // A clone, not a spread of the settings object: the frozen block is a
        // copy of the strategy at this moment (`j7` = `structuredClone`,
        // `:4428663`), so a later settings edit cannot reach back into the row.
        state.openedWith = { ...structuredClone(slot.strategy), entryOrderType: slot.entryOrderType };
        changed = true;
      }

      // The product's load rule (`:5515449`): the running maximum of the stored
      // value and every open row this bot opened itself. Adopted and marketplace
      // rows are somebody else's entry and do not move it.
      let last = finite(book.document.lastNewEntryAt) ?? 0;
      for (const row of book.open) {
        if (row.adoptedFromVenue === true || row.marketplaceOwner) continue;
        last = Math.max(last, finite(row.openedAt) ?? 0);
      }
      if (last > 0 && finite(book.document.lastNewEntryAt) !== last) {
        book.document.lastNewEntryAt = last;
        changed = true;
      }

      if (changed) writeDealBook(book, { open: book.open });
    }
  }
}

/** Every closed row on a context, newest first, the order the UI reads. */
export function closedDeals(dataFile: string, context: string): OwnedRow[] {
  const rows: OwnedRow[] = [];
  for (const book of readDealBooks(dataFile, context)) {
    for (const row of book.closed) rows.push({ ...row, botId: book.botId });
  }
  return rows.sort((left, right) => (finite(right.ts) ?? 0) - (finite(left.ts) ?? 0));
}

/**
 * The HTTP identifier rule (spec/deals.md): the body names a `dealId` or a
 * symbol, `#` strips a stacked suffix (`SYMBOL#2` -> `SYMBOL`), and the symbol
 * is compared upper-cased.
 */
export function dealIdentifier(identifier: string): string {
  return String(identifier ?? "").split("#")[0].trim().toUpperCase();
}

function cleanupSymbol(key: unknown): string {
  return typeof key === "string" ? dealIdentifier(key.split(":")[0]) : "";
}

/** The symbols whose previous close is still being cleaned up (spec/bot-engine.md 4.3). */
export function pendingCleanupSymbols(book: DealBook): Set<string> {
  const keys = book.document.pendingDropCleanup;
  const symbols = new Set<string>();
  if (!Array.isArray(keys)) return symbols;
  for (const key of keys) {
    if (typeof key !== "string") continue;
    symbols.add(cleanupSymbol(key));
  }
  return symbols;
}

/** The open row a route named, and the bot that owns it, or null. */
export function findOpenDeal(dataFile: string, context: string, identifier: string): OwnedRow | null {
  const wanted = dealIdentifier(identifier);
  if (!wanted) return null;
  for (const row of openDeals(dataFile, context)) {
    if (String(row.dealId ?? "").toUpperCase() === wanted) return row;
    if (String(row.symbol ?? "").toUpperCase() === wanted) return row;
  }
  return null;
}

export interface BookCloseInput {
  readonly dataFile: string;
  readonly context: string;
  readonly botId: string;
  /** A dealId or a symbol, resolved by the same rule the routes use. */
  readonly identifier: string;
  /**
   * The quote the exit actually received. The product books this figure, not
   * `qty * price`: `marketCloseBase` returns the quote (the paper adapter's is
   * `server.deob.js:4383068`) and `closeTpBody` differences it against
   * `quoteSpent` (`:4857421`). On an install with no venue read the figure is
   * 0, which books the whole basis as a loss rather than inventing a fill
   * nobody got.
   */
  readonly exitQuote: number;
  /** The price recorded on the closed row: the market price, or the entry. */
  readonly exitPrice: number;
  /** `closeKind`, when the caller knows one. The paper path does not. */
  readonly closeKind?: string;
}

/**
 * Book a full close the way the product does (spec/bot-engine.md 4.2,
 * `server.deob.js:4857421`):
 *
 *     fee   = exit quote * takerFeePct / 100
 *     gross = side === "short" ? quoteSpent - exitQuote : exitQuote - quoteSpent
 *     realizedPnl = gross - fee
 *
 * `quoteSpent` is the fee-adjusted basis the entry recorded, so the entry fee is
 * already inside it. `realizedTotal` grows by the same number, the row moves
 * from `open` to the front of `closed`, and the book is written once.
 *
 * The closed row's key set is the product's (`:5282556`): `providerLifecycleId`
 * is present only on a marketplace copy, and `cycleId` is
 * `dealId + "@" + openedAt` (`Ad`, `:106151`), so a reopened symbol is a
 * different cycle.
 *
 * A refused close throws an Error whose message is a sentence for the log; the
 * routes turn refusals into their own envelopes, so nothing here words a
 * response.
 */
export function bookClose(input: BookCloseInput): DealRow {
  if (!Number.isFinite(input.exitQuote) || input.exitQuote < 0) {
    throw new Error(`cannot book a close at exchange quote ${input.exitQuote}: an exit quote must be zero or a positive number`);
  }
  if (!Number.isFinite(input.exitPrice) || input.exitPrice <= 0) {
    throw new Error(`cannot book a close at ${input.exitPrice}: an exit price must be a positive number`);
  }
  const book = readDealBook(input.dataFile, input.context, input.botId);
  const wanted = dealIdentifier(input.identifier);
  const index = book.open.findIndex(
    (row) =>
      String(row.dealId ?? "").toUpperCase() === wanted ||
      String(row.symbol ?? "").toUpperCase() === wanted,
  );
  if (index < 0) throw new Error(`no open deal ${wanted} in ${book.botId}'s book on ${input.context}`);

  const row = book.open[index];
  const state = row.state as DealRow;
  const side = String(state.side ?? "long") === "short" ? "short" : "long";
  const qty = finite(state.baseSize) ?? 0;
  const spent = finite(state.quoteSpent) ?? 0;
  const feePct = finite((state.openedWith as DealRow | undefined)?.takerFeePct) ?? 0;
  const fee = (input.exitQuote * feePct) / 100;
  const gross = side === "short" ? spent - input.exitQuote : input.exitQuote - spent;
  const realizedPnl = gross - fee;

  const openedAt = finite(row.openedAt) ?? finite(state.openedAt) ?? Date.now();
  const dealId = String(row.dealId ?? row.symbol);
  const ts = Date.now();
  const closedRow: DealRow = {
    ts,
    symbol: String(row.symbol),
    side,
    qty,
    entry: finite(state.avgEntry) ?? 0,
    exit: input.exitPrice,
    closedPnl: realizedPnl,
    leverage: finite(row.leverage) ?? null,
    durationMs: Math.max(0, ts - openedAt),
    dealId,
    cycleId: row.cycleId ?? `${dealId}@${openedAt}`,
  };
  if (input.closeKind) closedRow.closeKind = input.closeKind;
  if (typeof row.providerLifecycleId === "string" && row.providerLifecycleId) {
    closedRow.providerLifecycleId = row.providerLifecycleId;
  }

  const open = book.open.filter((_, position) => position !== index);
  const closed = [closedRow, ...book.closed];
  writeDealBook(book, { open, closed, realizedTotal: book.realizedTotal + realizedPnl });
  return closedRow;
}
