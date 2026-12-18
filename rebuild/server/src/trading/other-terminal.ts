/**
 * Trading by hand on the six exchanges besides Bybit: preview, place, set a
 * stop or target, close, cancel and close everything.
 *
 * It keeps the same promises as the Bybit desk (see `desk.ts`): nothing is
 * sent without a preview, no order is sent twice, and a stop that was asked
 * for and is not on the exchange is reported. What differs is said plainly:
 *
 *  - A stop or target is a separate order here, and it closes the whole side
 *    of the pair. Trellis remembers the ones it placed (`ProtectionBook`).
 *  - A limit order cannot carry a stop: it is set from Positions once the
 *    order has filled.
 *
 * Preview only: none of this is offered until an exchange has been checked
 * against the real exchange; see `comingLater` in `domain/venues.ts`.
 */

import { randomBytes } from "node:crypto";
import type { MarkReader } from "../execution/public-mark.ts";
import { VenueRefusal, VenueSubmitError, type MarketRules, type OrderState as VenueOrderState, type PositionSide, type VenueAdapter } from "../execution/types.ts";
import type { ProtectionBook } from "../runtime/adapter-deal-venue.ts";
import type { DealVenue } from "../runtime/deal-manager.ts";
import type { OrderState } from "./lifecycle.ts";
import { otherSentence } from "./other-venues.ts";

export interface OtherAccount {
  readonly accountId: string;
  readonly ctx: string;
  readonly label: string;
  /** The exchange's name as shown to people. */
  readonly name: string;
  readonly kind: "demo" | "real";
  readonly adapter: VenueAdapter;
  readonly mark: MarkReader;
  readonly book: ProtectionBook;
  /** The same view bots use: it knows the account's two-sided mode and looks after stops. */
  readonly deal: DealVenue;
}

export interface OtherPlan {
  readonly other: true;
  readonly accountId: string;
  readonly ctx: string;
  readonly symbol: string;
  readonly side: PositionSide;
  readonly type: "market" | "limit";
  readonly qty: number;
  readonly price?: number;
  readonly leverage: number;
  readonly stop?: number;
  readonly target?: number;
  readonly postOnly: boolean;
  readonly expiresAt: number;
}

/** A journal row, as the desk keeps it. */
export interface OtherEntry {
  id: string; at: number; ctx: string; accountId: string;
  kind: "open" | "close" | "protect" | "cancel" | "close-all";
  symbol: string; side?: PositionSide; type?: string; qty?: string; price?: string; stop?: string; target?: string;
  leverage?: number; outcome: OrderState; orderId?: string; filledQty?: number; avgPrice?: number; message?: string; unprotected?: boolean;
  [key: string]: unknown;
}

/** What the desk lends this module: its journal, clock and refusals. */
export interface OtherHost {
  now(): number;
  sleep(ms: number): Promise<void>;
  refuse(status: number, code: string, message: string): Error;
  /** A new journal row in its first state, not yet written. */
  entry(fields: Omit<OtherEntry, "id" | "at" | "outcome">): OtherEntry;
  journal(entry: OtherEntry): void;
  advance(entry: OtherEntry, to: OrderState): void;
  maxOrderUsdt(): number | null;
}

/**
 * Bring waiting journal rows up to date with the exchange: a resting order
 * that has since filled or been cancelled there, and an order whose answer
 * was lost. Rows still resting on the exchange are left alone. At most five
 * a turn, least recently looked at first, so one unreadable order never
 * holds up the rest.
 */
export async function otherFollowUp(
  adapter: VenueAdapter, host: OtherHost, waiting: OtherEntry[], resting: ReadonlySet<string>, lookedAt: Map<string, number>,
): Promise<void> {
  const due = waiting
    .filter((entry) => !entry.orderId || !resting.has(entry.orderId))
    .map((entry, index) => ({ entry, index, last: lookedAt.get(entry.id) ?? 0 }))
    .sort((a, b) => a.last - b.last || a.index - b.index)
    .slice(0, 5);
  for (const { entry } of due) {
    lookedAt.set(entry.id, host.now());
    try {
      let state;
      if (entry.orderId) {
        state = await adapter.getOrder(entry.symbol, entry.orderId);
      } else {
        const found = await adapter.getOrderByClientId?.(entry.symbol, entry.id, undefined, entry.at);
        if (found) {
          entry.orderId = found.orderId;
          state = found.state;
        }
      }
      if (!state) continue;
      if (state.status === "filled" || (state.status === "gone" && state.filledBase > 0)) {
        entry.filledQty = state.filledBase;
        entry.avgPrice = state.avgPrice;
        host.advance(entry, "filled");
      } else if (state.status === "gone") {
        host.advance(entry, "cancelled");
      } else if (entry.outcome === "unknown") {
        host.advance(entry, "placed");
      }
    } catch {
      // try again on the next read
    }
  }
}

/** Our own order id: letters and digits only, which every one of these exchanges takes. */
export function otherOrderId(kind: string, now: number): string {
  return `cd${kind}${now.toString(36)}${randomBytes(4).toString("hex")}`;
}

function floorTo(value: number, step: number): number {
  if (!(step > 0)) return value;
  const decimals = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
  return Number((Math.floor(value / step + 1e-9) * step).toFixed(Math.min(12, decimals)));
}
function roundTo(value: number, step: number): number {
  if (!(step > 0)) return value;
  const decimals = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
  return Number((Math.round(value / step) * step).toFixed(Math.min(12, decimals)));
}
const fixed = (value: number, decimals: number) => value.toFixed(decimals);
const baseOf = (symbol: string) => symbol.replace(/USDT$/, "");
const TAKER_FEE = 0.0006;

async function rulesOf(account: OtherAccount, host: OtherHost, symbol: string): Promise<MarketRules> {
  let rules: MarketRules | null;
  try {
    rules = await account.adapter.marketRules(symbol);
  } catch (error) {
    throw host.refuse(503, "rules-unread", `Could not read ${symbol} on ${account.name}. ${otherSentence(account.name, error)}`);
  }
  if (!rules) throw host.refuse(404, "no-pair", `${symbol} is not a USDT perpetual on ${account.name}.`);
  return rules;
}

async function priceOf(account: OtherAccount, host: OtherHost, symbol: string): Promise<number> {
  let mark: number | null;
  try {
    mark = await account.mark(symbol);
  } catch (error) {
    throw host.refuse(503, "price-unread", `The price for ${symbol} did not load. ${otherSentence(account.name, error)}`);
  }
  if (!mark || !(mark > 0)) throw host.refuse(503, "price-unread", `${account.name} sent no price for ${symbol}.`);
  return mark;
}

export interface OtherPreviewInput {
  readonly symbol: string; readonly side: PositionSide; readonly type: "market" | "limit";
  readonly sizeMode: "usdt" | "qty"; readonly size: number; readonly price?: number; readonly leverage: number;
  readonly stop?: number; readonly target?: number; readonly stopPct?: number; readonly targetPct?: number; readonly postOnly?: boolean;
}

export async function otherPreview(account: OtherAccount, host: OtherHost, input: OtherPreviewInput, ttlMs: number): Promise<{ plan: OtherPlan; view: Record<string, unknown> }> {
  const { symbol, side, type, name } = { ...input, name: account.name };
  const rules = await rulesOf(account, host, symbol);
  const marketPrice = await priceOf(account, host, symbol);

  let price: number | undefined;
  let reference = marketPrice;
  if (type === "limit") {
    if (!(Number(input.price) > 0)) throw host.refuse(400, "no-price", "A limit order needs a price.");
    price = roundTo(Number(input.price), rules.priceStep);
    reference = price;
  }
  if (!(Number(input.size) > 0)) throw host.refuse(400, "no-size", "Enter a size above zero.");
  const rawQty = input.sizeMode === "qty" ? Number(input.size) : Number(input.size) / reference;
  const qty = floorTo(rawQty, type === "market" ? rules.marketQtyStep ?? rules.qtyStep : rules.qtyStep);
  const notional = qty * reference;
  const minQty = type === "market" ? rules.marketMinQty ?? rules.minQty : rules.minQty;
  if (!(qty > 0) || qty < minQty) {
    throw host.refuse(400, "below-minimum", `That is below the smallest ${symbol} order, ${minQty} ${baseOf(symbol)} (about ${fixed(minQty * reference, 2)} USDT).`);
  }
  if (rules.minNotional && notional < rules.minNotional) {
    throw host.refuse(400, "below-minimum", `${name}'s smallest order is worth ${rules.minNotional} USDT. This one is worth ${fixed(notional, 2)} USDT.`);
  }
  if (rules.maxQty && qty > rules.maxQty) {
    throw host.refuse(400, "above-maximum", `That is above the largest single ${symbol} order, ${rules.maxQty} ${baseOf(symbol)}. Split it.`);
  }
  const cap = host.maxOrderUsdt();
  if (cap !== null && notional > cap) {
    throw host.refuse(400, "above-cap", `That is above your own limit of ${fixed(cap, 2)} USDT per order, set in Settings.`);
  }
  const leverage = Math.round(Number(input.leverage) || 0);
  if (!(leverage >= 1 && leverage <= 125)) throw host.refuse(400, "leverage-range", "Leverage runs from 1x to 125x.");

  const fromPct = (pct: number | undefined, isStop: boolean) => {
    if (!(Number(pct) > 0)) return undefined;
    const down = (side === "long") === isStop;
    return reference * (down ? 1 - Number(pct) / 100 : 1 + Number(pct) / 100);
  };
  if (!(Number(input.stop) > 0) && Number(input.stopPct) >= 100) {
    throw host.refuse(400, "stop-too-far", "The stop is a percent away from the entry price, so it has to be under 100. For example, 5 means 5% away.");
  }
  if (!(Number(input.target) > 0) && side === "short" && Number(input.targetPct) >= 100) {
    throw host.refuse(400, "target-too-far", "For a short, the target is a percent below the entry price, so it has to be under 100.");
  }
  const stopWanted = Number(input.stop) > 0 ? Number(input.stop) : fromPct(input.stopPct, true);
  const targetWanted = Number(input.target) > 0 ? Number(input.target) : fromPct(input.targetPct, false);
  const stop = stopWanted && stopWanted > 0 ? roundTo(stopWanted, rules.priceStep) : null;
  const target = targetWanted && targetWanted > 0 ? roundTo(targetWanted, rules.priceStep) : null;
  if (type === "limit" && (stop !== null || target !== null)) {
    throw host.refuse(400, "limit-with-stop", `On ${name} a stop or target is its own order and needs the position to exist first. Send the limit order without them, then set them on Positions once it has filled.`);
  }
  if (stop !== null && (side === "long" ? stop >= reference : stop <= reference)) {
    throw host.refuse(400, "stop-wrong-side", side === "long" ? "For a long, the stop goes below the entry price." : "For a short, the stop goes above the entry price.");
  }
  if (target !== null && (side === "long" ? target <= reference : target >= reference)) {
    throw host.refuse(400, "target-wrong-side", side === "long" ? "For a long, the target goes above the entry price." : "For a short, the target goes below the entry price.");
  }

  let available: number | null;
  let same = false;
  try {
    const [usage, held] = await Promise.all([account.adapter.balances(), account.adapter.positions()]);
    const equity = usage.equityUsd ?? usage.walletBalanceUsd ?? null;
    available = equity === null ? null : Math.max(0, equity - (usage.marginUsedUsd ?? 0));
    same = held.some((position) => position.symbol === symbol && position.side === side && position.size > 0);
  } catch (error) {
    throw host.refuse(503, "account-unread", `Could not read the account before the preview. ${otherSentence(name, error)}`);
  }
  const margin = notional / leverage;
  const fee = notional * TAKER_FEE;
  if (available !== null && margin + fee > available) {
    throw host.refuse(400, "not-enough-margin", `This needs about ${fixed(margin + fee, 2)} USDT of margin and the account has ${fixed(available, 2)} USDT free. Make it smaller or raise the leverage.`);
  }
  const warnings: string[] = [];
  if (same && (stop !== null || target !== null)) warnings.push(`You already hold a ${side} here. The stop and target apply to the whole ${side}, not only this order.`);
  const stopPct = stop !== null ? Math.abs(reference - stop) / reference * 100 : null;
  if (stopPct !== null && stopPct >= 90 / leverage) {
    warnings.push(`The stop is ${fixed(stopPct, 2)}% away, close to the ${fixed(100 / leverage, 1)}% move that would use up the margin at ${leverage}x. ${name} may close the position before the stop.`);
  }
  if (stop === null) warnings.push("There is no stop. A sharp move against you is limited only by the margin.");
  if (account.kind === "real") warnings.push("This is a real account. The order uses real money.");
  warnings.push(`${name} is a preview here: checked against a practice copy, not yet against ${name} itself. Start small.`);

  const plan: OtherPlan = {
    other: true, accountId: account.accountId, ctx: account.ctx, symbol, side, type, qty,
    ...(price !== undefined ? { price } : {}), leverage,
    ...(stop !== null ? { stop } : {}), ...(target !== null ? { target } : {}),
    postOnly: type === "limit" && input.postOnly === true, expiresAt: host.now() + ttlMs,
  };
  return {
    plan,
    view: {
      expiresInSec: ttlMs / 1000,
      account: { id: account.accountId, label: account.label, kind: account.kind },
      symbol, side, type, qty: String(qty), qtyAsked: rawQty, rounded: Math.abs(rawQty - qty) > 1e-12,
      qtyStep: String(rules.qtyStep), price: price !== undefined ? String(price) : null, referencePrice: reference,
      notional, leverage, margin, fee, stop: stop !== null ? String(stop) : null, target: target !== null ? String(target) : null,
      lossAtStop: stop !== null ? qty * Math.abs(reference - stop) + fee * 2 : null,
      gainAtTarget: target !== null ? qty * Math.abs(target - reference) - fee * 2 : null,
      stopPct, targetPct: target !== null ? Math.abs(target - reference) / reference * 100 : null,
      positionMode: "hedge", available, warnings,
    },
  };
}

/**
 * Send one order and settle what happened to it. A lost answer is looked up
 * by our own id, twice, and never sent again.
 */
async function sendSettled(account: OtherAccount, host: OtherHost, entry: OtherEntry, send: () => Promise<string>): Promise<string> {
  host.journal(entry);
  try {
    const orderId = await send();
    entry.orderId = orderId;
    host.advance(entry, "placed");
    return orderId;
  } catch (error) {
    const refusedOutright = error instanceof VenueRefusal || (error instanceof VenueSubmitError && error.outcome === "rejected");
    if (refusedOutright) {
      entry.message = otherSentence(account.name, error);
      host.advance(entry, "refused");
      throw host.refuse(409, "order-refused", entry.message);
    }
    for (const wait of [800, 2_500]) {
      await host.sleep(wait);
      try {
        const found = await account.adapter.getOrderByClientId?.(entry.symbol, entry.id);
        if (found) {
          entry.orderId = found.orderId;
          entry.message = `${account.name}'s answer was lost, and the order was found on ${account.name} by its id.`;
          host.advance(entry, "placed");
          return found.orderId;
        }
      } catch {
        // keep looking once more
      }
    }
    entry.message = `${account.name} did not confirm this order and it was not found afterwards. It was not sent again. Check Positions before trying again.`;
    host.advance(entry, "unknown");
    throw host.refuse(503, "order-unknown", entry.message);
  }
}

/** What a market order traded, read back from the exchange. */
async function readFill(account: OtherAccount, host: OtherHost, symbol: string, orderId: string): Promise<VenueOrderState | null> {
  for (const wait of [0, 400, 1_200]) {
    if (wait) await host.sleep(wait);
    try {
      const state = await account.adapter.getOrder(symbol, orderId);
      if (state && (state.status === "filled" || state.status === "gone")) return state;
    } catch {
      // read again
    }
  }
  return null;
}

/** Put the stop and target on the exchange, and say whether they are there. */
async function protectNow(account: OtherAccount, symbol: string, side: PositionSide, stop: number | null | undefined, target: number | null | undefined): Promise<{ ok: boolean; stop: number | null; target: number | null; message?: string }> {
  let failure: unknown = null;
  try {
    await account.deal.protect({ symbol, leg: side, ...(stop !== undefined ? { stopLoss: stop } : {}), ...(target !== undefined ? { takeProfit: target } : {}) });
  } catch (error) {
    failure = error;
  }
  const position = await account.deal.position(symbol, side).catch(() => null);
  const missingStop = typeof stop === "number" && position?.stopLoss == null;
  const missingTarget = typeof target === "number" && position?.takeProfit == null;
  if (!failure && !missingStop && !missingTarget) return { ok: true, stop: position?.stopLoss ?? null, target: position?.takeProfit ?? null };
  const what = missingStop && missingTarget ? "The stop and the target are" : missingStop ? "The stop is" : missingTarget ? "The target is" : "The stop or target is";
  return {
    ok: false, stop: position?.stopLoss ?? null, target: position?.takeProfit ?? null,
    message: `${what} not on ${account.name}${failure ? ` (${otherSentence(account.name, failure)})` : ""}. The position is open without ${missingStop || !missingTarget ? "its stop" : "its target"}: set it again on Positions, or close the position.`,
  };
}

export async function otherPlace(account: OtherAccount, host: OtherHost, plan: OtherPlan): Promise<Record<string, unknown>> {
  try {
    // Sets two-sided mode first, then the leverage on the side that trades.
    await account.deal.setLeverage(plan.symbol, plan.leverage);
  } catch (error) {
    throw host.refuse(409, "leverage-refused", `The leverage could not be set, so nothing was sent. ${otherSentence(account.name, error)}`);
  }
  const entry = host.entry({
    ctx: plan.ctx, accountId: plan.accountId, kind: "open", symbol: plan.symbol, side: plan.side, type: plan.type, qty: String(plan.qty),
    ...(plan.price !== undefined ? { price: String(plan.price) } : {}),
    ...(plan.stop !== undefined ? { stop: String(plan.stop) } : {}), ...(plan.target !== undefined ? { target: String(plan.target) } : {}),
    leverage: plan.leverage,
  });
  const orderId = await sendSettled(account, host, entry, async () => (await account.adapter.placeOrder({
    symbol: plan.symbol, side: plan.side === "long" ? "buy" : "sell", positionSide: plan.side, type: plan.type, qty: plan.qty,
    ...(plan.price !== undefined ? { price: plan.price } : {}), ...(plan.postOnly ? { postOnly: true } : {}), clientId: entry.id,
  })).orderId);
  const result: Record<string, unknown> = { orderId, clientId: entry.id, symbol: plan.symbol, side: plan.side, qty: String(plan.qty) };
  if (plan.type !== "market") {
    result.resting = true;
    result.note = `The limit order is waiting on ${account.name}. Set its stop and target on Positions once it fills.`;
    return result;
  }
  const filled = await readFill(account, host, plan.symbol, orderId);
  if (filled && !(filled.filledBase > 0)) {
    entry.message = `${account.name} took the order, then cancelled it without trading. Nothing was bought or sold.`;
    host.advance(entry, "cancelled");
    throw host.refuse(409, "order-not-filled", entry.message);
  }
  if (filled) {
    if (filled.filledBase < plan.qty) entry.message = `Only ${filled.filledBase} of ${plan.qty} traded; ${account.name} cancelled the rest.`;
    entry.filledQty = filled.filledBase;
    entry.avgPrice = filled.avgPrice;
    host.advance(entry, "filled");
    result.filledQty = filled.filledBase;
    result.avgPrice = filled.avgPrice;
  }
  if (plan.stop !== undefined || plan.target !== undefined) {
    const protection = await protectNow(account, plan.symbol, plan.side, plan.stop, plan.target);
    result.protection = protection;
    if (!protection.ok) { entry.unprotected = true; entry.message = protection.message; }
  }
  host.journal(entry);
  return result;
}

export async function otherProtect(account: OtherAccount, host: OtherHost, input: { symbol: string; side: PositionSide; stop?: number | null; target?: number | null }): Promise<Record<string, unknown>> {
  const { symbol, side } = input;
  const rules = await rulesOf(account, host, symbol);
  const held = (await account.adapter.positions().catch((error) => {
    throw host.refuse(503, "account-unread", `Could not read the position. ${otherSentence(account.name, error)}`);
  })).find((position) => position.symbol === symbol && position.side === side && position.size > 0);
  if (!held) throw host.refuse(404, "no-position", `There is no open ${side} on ${symbol}.`);
  const mark = await priceOf(account, host, symbol);
  const level = (value: number | null | undefined) => (value === undefined ? undefined : value === null || !(Number(value) > 0) ? null : roundTo(Number(value), rules.priceStep));
  const stop = level(input.stop);
  const target = level(input.target);
  if (typeof stop === "number" && (side === "long" ? stop >= mark : stop <= mark)) {
    throw host.refuse(400, "stop-wrong-side", side === "long" ? `For a long, the stop goes below the current price (${mark}).` : `For a short, the stop goes above the current price (${mark}).`);
  }
  if (typeof target === "number" && (side === "long" ? target <= mark : target >= mark)) {
    throw host.refuse(400, "target-wrong-side", side === "long" ? `For a long, the target goes above the current price (${mark}).` : `For a short, the target goes below the current price (${mark}).`);
  }
  const entry = host.entry({
    ctx: account.ctx, accountId: account.accountId, kind: "protect", symbol, side,
    ...(typeof stop === "number" ? { stop: String(stop) } : {}), ...(typeof target === "number" ? { target: String(target) } : {}),
  });
  host.journal(entry);
  const protection = await protectNow(account, symbol, side, stop, target);
  if (!protection.ok) {
    entry.message = protection.message;
    entry.unprotected = true;
    host.advance(entry, "refused");
    throw host.refuse(409, "protect-refused", protection.message ?? "The stop or target could not be set.");
  }
  host.advance(entry, "done");
  return { symbol, side, stop: protection.stop, target: protection.target };
}

export async function otherClose(account: OtherAccount, host: OtherHost, input: { symbol: string; side: PositionSide; fraction?: number }): Promise<Record<string, unknown>> {
  const { symbol, side } = input;
  const rules = await rulesOf(account, host, symbol);
  const held = (await account.adapter.positions().catch((error) => {
    throw host.refuse(503, "account-unread", `Could not read the position. ${otherSentence(account.name, error)}`);
  })).find((position) => position.symbol === symbol && position.side === side && position.size > 0);
  if (!held) throw host.refuse(404, "no-position", `There is no open ${side} on ${symbol}.`);
  const fraction = Number(input.fraction) > 0 && Number(input.fraction) < 1 ? Number(input.fraction) : 1;
  const step = rules.marketQtyStep ?? rules.qtyStep;
  const qty = fraction === 1 ? held.size : floorTo(held.size * fraction, step);
  if (!(qty > 0)) throw host.refuse(400, "below-minimum", `That part of the position is smaller than ${account.name}'s smallest order. Close the whole position instead.`);
  // What protects the position now, so the part that stays open keeps it.
  const before = fraction === 1 ? null : await account.deal.position(symbol, side).catch(() => null);
  const entry = host.entry({ ctx: account.ctx, accountId: account.accountId, kind: "close", symbol, side, type: "market", qty: String(qty) });
  const orderId = await sendSettled(account, host, entry, async () => (await account.adapter.placeOrder({
    symbol, side: side === "long" ? "sell" : "buy", positionSide: side, type: "market", qty, reduceOnly: true, closing: true, clientId: entry.id,
  })).orderId);
  const filled = await readFill(account, host, symbol, orderId);
  const complete = Boolean(filled) && filled!.filledBase >= qty - step / 2;
  if (filled) {
    entry.filledQty = filled.filledBase;
    entry.avgPrice = filled.avgPrice;
    host.advance(entry, "filled");
  }
  const result: Record<string, unknown> = { orderId, symbol, side, qty: String(qty), filledQty: filled?.filledBase ?? null, avgPrice: filled?.avgPrice ?? null, confirmed: Boolean(filled), complete };
  // A whole close leaves the stop and target behind as separate orders: this read takes them off.
  // A part close leaves them sized for the old position: put them back at the new size.
  const after = await account.deal.position(symbol, side).catch(() => null);
  if (after && before && (before.stopLoss !== null || before.takeProfit !== null)) {
    const protection = await protectNow(account, symbol, side, before.stopLoss ?? undefined, before.takeProfit ?? undefined);
    if (!protection.ok) { result.unprotected = true; result.message = protection.message; entry.unprotected = true; entry.message = protection.message; host.journal(entry); }
  }
  return result;
}

export async function otherCancel(account: OtherAccount, host: OtherHost, input: { symbol: string; orderId: string }): Promise<Record<string, unknown>> {
  const { symbol, orderId } = input;
  const entry = host.entry({ ctx: account.ctx, accountId: account.accountId, kind: "cancel", symbol, orderId });
  host.journal(entry);
  try {
    // A stop or target Trellis placed is taken off through the book that remembers it.
    let wasProtection = false;
    for (const side of ["long", "short"] as const) {
      for (const kind of ["stop-loss", "take-profit"] as const) {
        if (account.book.get(`${symbol}|${side}|${kind}`)?.algoId !== orderId) continue;
        await account.deal.protect({ symbol, leg: side, ...(kind === "stop-loss" ? { stopLoss: null } : { takeProfit: null }) });
        wasProtection = true;
      }
    }
    if (!wasProtection) await account.adapter.cancelOrder(symbol, orderId);
  } catch (error) {
    entry.message = otherSentence(account.name, error);
    host.advance(entry, "refused");
    throw host.refuse(409, "cancel-refused", `The order could not be cancelled. ${entry.message}`);
  }
  host.advance(entry, "done");
  return { cancelled: true, orderId };
}

export async function otherCloseAll(account: OtherAccount, host: OtherHost): Promise<Record<string, unknown>> {
  const problems: string[] = [];
  const closed: string[] = [];
  const setup = account.adapter.setup!;
  let symbols = new Set<string>();
  try {
    const [orders, held] = await Promise.all([setup.openOrders(), account.adapter.positions()]);
    symbols = new Set([...orders.map((order) => order.symbol), ...held.filter((position) => position.size > 0).map((position) => position.symbol)]);
  } catch (error) {
    problems.push(`Could not read the account. ${otherSentence(account.name, error)}`);
  }
  for (const symbol of symbols) {
    try {
      await setup.cancelAll(symbol);
      for (const side of ["long", "short"] as const) for (const kind of ["stop-loss", "take-profit"] as const) account.book.put(`${symbol}|${side}|${kind}`, null);
    } catch (error) {
      problems.push(`Open orders on ${symbol}: ${otherSentence(account.name, error)}`);
    }
  }
  // Two passes: the second closes anything that filled during the first.
  for (let pass = 0; pass < 2; pass++) {
    let held;
    try {
      held = (await account.adapter.positions()).filter((position) => position.size > 0);
    } catch (error) {
      problems.push(`Positions: ${otherSentence(account.name, error)}`);
      break;
    }
    if (!held.length) break;
    for (const position of held) {
      try {
        const result = await otherClose(account, host, { symbol: position.symbol, side: position.side });
        if (result.complete) closed.push(`${position.symbol} ${position.side}`);
        else if (result.confirmed) problems.push(`${position.symbol} ${position.side}: only ${result.filledQty} of ${result.qty} was closed; the rest is still open.`);
        else problems.push(`${position.symbol} ${position.side}: the close was sent but not confirmed. Check Positions.`);
      } catch (error) {
        problems.push(`${position.symbol} ${position.side}: ${(error as Error).message}`);
      }
    }
  }
  try {
    const still = (await account.adapter.positions()).filter((position) => position.size > 0);
    if (still.length) problems.push(`${still.length} position${still.length === 1 ? " is" : "s are"} still open on ${account.name}. Check Positions.`);
  } catch (error) {
    problems.push(`Could not check that every position is closed. ${otherSentence(account.name, error)}`);
  }
  return { closed, problems };
}
