import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { readJsonObject, writeJsonObject } from "../state/files.ts";
import { classifySubmit, venueCode } from "./classify.ts";
import { compareNonnegativeDecimals } from "./format.ts";
import {
  ExecutionRefusal,
  type ProtectionIntent,
  type ProtectionRead,
  type ProtectionSlot,
  type VenueAdapter,
  type VenueProtection,
} from "./types.ts";

type Progress =
  | { phase: "pending"; algoId?: string }
  | { phase: "rejected"; conflict: boolean; message: string }
  | { phase: "owned" | "settled"; receipt: ProtectionRead };

interface ProtectionEntry {
  readonly accountId: string;
  readonly intent: ProtectionIntent;
  readonly progress: Progress;
}

type Ledger = Record<string, ProtectionEntry>;

export function newProtectionId(): string {
  return `trp-${randomBytes(24).toString("base64url")}`;
}

// Ids made before the rename start with "whp-"; they are still recognised so
// a restart or reconciliation finds orders already on the exchange.
export function isProtectionId(id: string | undefined): boolean {
  return typeof id === "string" && /^(?:trp|whp)-[a-zA-Z0-9_-]{32}$/.test(id);
}

function entryKey(accountId: string, clientId: string): string {
  return JSON.stringify([accountId, clientId]);
}

function slotKey(accountId: string, slot: ProtectionSlot): string {
  return JSON.stringify([accountId, slot.symbol, slot.positionSide, slot.kind]);
}

function validChildAmounts(receipt: ProtectionRead): boolean {
  const amounts = receipt.childAmounts;
  if (amounts === undefined) return true;
  if (!receipt.childOrderId || !amounts) return false;
  const { originalBase, executedBase, executedQuote } = amounts;
  return typeof originalBase === "string" && typeof executedBase === "string" &&
    typeof executedQuote === "string" && Number(originalBase) === receipt.state.orderQty &&
    Number(executedBase) === receipt.state.filledBase && Number(executedQuote) === receipt.state.filledQuote &&
    compareNonnegativeDecimals(originalBase, "0") === 1 &&
    compareNonnegativeDecimals(executedBase, originalBase) !== null &&
    compareNonnegativeDecimals(executedQuote, "0") !== null;
}

function continuesChild(previous: ProtectionRead, current: ProtectionRead): boolean {
  if (!previous.childOrderId) return true;
  if (current.childOrderId !== previous.childOrderId || !current.childAmounts) return false;
  const saved = previous.childAmounts;
  if (!saved) {
    // Older receipts have only rounded quantities. Establish an exact baseline
    // with a matching active read before accepting a terminal read.
    return (current.state.status === "resting" || current.state.status === "partial") &&
      (previous.state.orderQty === undefined || current.state.orderQty === previous.state.orderQty);
  }
  const { originalBase, executedBase, executedQuote } = current.childAmounts;
  const baseAdvance = compareNonnegativeDecimals(executedBase, saved.executedBase);
  const quoteAdvance = compareNonnegativeDecimals(executedQuote, saved.executedQuote);
  return compareNonnegativeDecimals(originalBase, saved.originalBase) === 0 &&
    baseAdvance !== null && baseAdvance >= 0 && quoteAdvance !== null && quoteAdvance >= 0;
}

function validEntry(key: string, entry: ProtectionEntry): boolean {
  const intent = entry?.intent;
  const progress = entry?.progress;
  if (!intent || !entry.accountId || !intent.clientId || key !== entryKey(entry.accountId, intent.clientId) ||
      !intent.symbol || !["long", "short"].includes(intent.positionSide) ||
      !["stop-loss", "take-profit"].includes(intent.kind) ||
      !Number.isFinite(intent.triggerPrice) || intent.triggerPrice <= 0 ||
      !Number.isFinite(intent.qty) || intent.qty <= 0) return false;
  if (progress?.phase === "pending") return progress.algoId === undefined || typeof progress.algoId === "string";
  if (progress?.phase === "rejected") return typeof progress.conflict === "boolean" && typeof progress.message === "string";
  const receipt = progress?.receipt;
  const state = receipt?.state;
  return (progress?.phase === "owned" || progress?.phase === "settled") &&
    typeof receipt?.algoId === "string" && Boolean(receipt.algoId) && typeof receipt.cancellable === "boolean" &&
    Boolean(state && [state.filledBase, state.filledQuote, state.avgPrice].every((value) => Number.isFinite(value) && value >= 0) &&
      (progress.phase === "settled" ? ["filled", "gone"] : ["resting", "partial"]).includes(state.status)) &&
    validChildAmounts(receipt);
}

export function protectionCapability(adapter: VenueAdapter): VenueProtection {
  if (!adapter.conditionals) throw new ExecutionRefusal(501, `${adapter.label} protection is not implemented`);
  return adapter.conditionals;
}

/** Durable ownership for one process and one account/symbol/leg/kind slot. */
export class ProtectionOrders {
  private readonly path: string;
  private readonly busySlots = new Set<string>();

  constructor(dataFile: string) {
    this.path = join(dirname(dataFile), "protective-orders.json");
  }

  private ledger(): Ledger {
    const file = readJsonObject(this.path);
    if (!file.exists) return {};
    const rows = file.value?.entries;
    if (file.value?.version !== 1 || !rows || typeof rows !== "object" || Array.isArray(rows) ||
        !Object.entries(rows as Ledger).every(([key, entry]) => validEntry(key, entry))) {
      throw new ExecutionRefusal(503, "Protective order ownership is unreadable", { held: true });
    }
    return rows;
  }

  private async save(entry: ProtectionEntry): Promise<void> {
    const key = entryKey(entry.accountId, entry.intent.clientId);
    for (let attempt = 0; ; attempt += 1) {
      // Reload on each attempt so a different slot written during a wait survives.
      const rows = this.ledger();
      rows[key] = entry;
      try {
        writeJsonObject(this.path, { version: 1, entries: rows });
        return;
      } catch (error) {
        const { code, syscall, message } = error as NodeJS.ErrnoException;
        if (process.platform !== "win32" || syscall !== "rename" ||
            (code !== "EPERM" && code !== "EBUSY") || attempt >= 3) {
          throw new ExecutionRefusal(503, `Protective order ownership could not be saved: ${message}`, { held: true });
        }
        await wait(25 * (attempt + 1));
      }
    }
  }

  private async inSlot<T>(keys: string[], work: () => Promise<T>): Promise<T> {
    if (keys.some((key) => this.busySlots.has(key))) {
      throw new ExecutionRefusal(409, "This protection slot or client ID is being reconciled", { held: true });
    }
    for (const key of keys) this.busySlots.add(key);
    try {
      return await work();
    } finally {
      for (const key of keys) this.busySlots.delete(key);
    }
  }

  private async refresh(capability: VenueProtection, entry: ProtectionEntry): Promise<ProtectionRead> {
    const { intent, progress } = entry;
    if (progress.phase === "settled") return progress.receipt;
    if (progress.phase === "rejected") {
      throw new ExecutionRefusal(progress.conflict ? 409 : 502, progress.message);
    }
    const previous = progress.phase === "owned" ? progress.receipt : null;
    const expected = progress.phase === "pending"
      ? (progress.algoId ? { algoId: progress.algoId } : undefined)
      : progress.receipt;
    let receipt: ProtectionRead | null;
    try {
      receipt = await capability.read(intent, expected);
    } catch (error) {
      throw new ExecutionRefusal(502, `Protection ${intent.clientId} is held: ${(error as Error).message}`, { held: true });
    }
    if (!receipt || (previous && (
      receipt.state.filledBase < previous.state.filledBase ||
      receipt.state.filledQuote < previous.state.filledQuote ||
      !continuesChild(previous, receipt)
    ))) {
      throw new ExecutionRefusal(502, `Protection ${intent.clientId} is held while exact venue state is unavailable`, { held: true });
    }
    const phase = receipt.state.status === "filled" || receipt.state.status === "gone" ? "settled" : "owned";
    if (phase === "settled" || JSON.stringify(previous) !== JSON.stringify(receipt)) {
      await this.save({ ...entry, progress: { phase, receipt } });
    }
    return receipt;
  }

  async submit(accountId: string, adapter: VenueAdapter, intent: ProtectionIntent, beforeSend?: () => void): Promise<ProtectionRead> {
    const capability = protectionCapability(adapter);
    const slot = slotKey(accountId, intent);
    const key = entryKey(accountId, intent.clientId);
    return this.inSlot([slot, key], async () => {
      const ledger = this.ledger();
      const existing = ledger[key];
      if (existing) {
        if (slotKey(accountId, existing.intent) !== slot || existing.intent.triggerPrice !== intent.triggerPrice ||
            existing.intent.qty !== intent.qty) {
          throw new ExecutionRefusal(409, "That protection client ID belongs to a different order intent");
        }
        return this.refresh(capability, existing);
      }
      if (!isProtectionId(intent.clientId)) {
        throw new ExecutionRefusal(400, "Protection requires a new server-issued preview ID");
      }
      const occupant = Object.values(ledger).find((entry) =>
        entry.progress.phase !== "settled" && entry.progress.phase !== "rejected" &&
        slotKey(entry.accountId, entry.intent) === slot);
      if (occupant) throw new ExecutionRefusal(409, `Protection slot is held by ${occupant.intent.clientId}`, { held: true });

      // A local record may adopt a lost response to its own send. A client ID
      // already present on the venue before this intent has no local owner.
      const pending: ProtectionEntry = { accountId, intent, progress: { phase: "pending" } };
      if (await capability.read(intent)) {
        const message = "That protection client ID already exists at the venue";
        await this.save({ ...pending, progress: { phase: "rejected", conflict: true, message } });
        throw new ExecutionRefusal(409, message);
      }
      await this.save(pending);
      let algoId: string;
      try {
        algoId = await capability.place(intent, beforeSend);
      } catch (error) {
        const classified = classifySubmit(adapter.venue, error);
        if (classified.outcome === "rejected") {
          const conflict = adapter.venue === "binance" && venueCode(classified.cause) === "-4116";
          await this.save({ ...pending, progress: { phase: "rejected", conflict, message: classified.message } });
          throw new ExecutionRefusal(conflict ? 409 : 502, classified.message);
        }
        return this.refresh(capability, pending);
      }
      const acknowledged: ProtectionEntry = { ...pending, progress: { phase: "pending", algoId } };
      await this.save(acknowledged);
      return this.refresh(capability, acknowledged);
    });
  }

  async inspect(
    accountId: string, adapter: VenueAdapter, scope: ProtectionSlot, clientId: string, cancel: boolean,
  ): Promise<ProtectionRead> {
    const capability = protectionCapability(adapter);
    const slot = slotKey(accountId, scope);
    return this.inSlot([slot], async () => {
      const entry = this.ledger()[entryKey(accountId, clientId)];
      if (!entry || slotKey(accountId, entry.intent) !== slot) {
        throw new ExecutionRefusal(404, "No locally owned protection matches this slot and client ID");
      }
      const current = await this.refresh(capability, entry);
      if (!cancel || current.state.status === "gone" || current.state.status === "filled") return current;
      // The venue must bind the mutation to the exact order, including any
      // identifiers that can be reused between this read and dispatch.
      const reason = current.childOrderId
        ? "The trigger has passed control to its execution order"
        : "Cancellation is held until the venue can bind it to the exact protection order";
      throw new ExecutionRefusal(409, reason, { held: true });
    });
  }
}
