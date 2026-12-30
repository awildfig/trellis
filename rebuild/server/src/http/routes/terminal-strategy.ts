/**
 * The Terminal's plan and order routes, and the two scanner chart reads.
 *
 * What ties them together is that none of them can be answered from a stored
 * document alone: an order preview needs a live venue. On a credential-free
 * install they are refusals, and the refusal is the sentence the UI prints
 * next to the button that failed.
 *
 * The QFL and Resistance Fade branches match their prefix *including the
 * question mark*, so a request with no query string never reaches them.
 */

import { createHmac, randomBytes } from "node:crypto";
import { json, type Response, type RequestContext } from "../pipeline.ts";
import { resolveContext, type Settings } from "../../state/store.ts";
import {
  ExecutionRefusal,
  ExecutionService,
  type OrderPlan,
  type TicketRequest,
} from "../../execution/service.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";
import { isProtectionId } from "../../execution/protection.ts";
import { scanPrices, scannerTimeframe, SCANNER_LOOKBACK, SCANNER_MINUTES, type PriceScanner } from "../../domain/price-scanner.ts";

/* ------------------------------------------------------------------ shared */

/** The dispatcher's tail, byte for byte: no content-type at all (`dispatch.ts`). */
function notFound(): Response {
  return { status: 404, body: "not found", contentType: "" };
}

/**
 * The request body: a body that
 * is not JSON becomes `{}` rather than a 400, because every one of these routes
 * reads named fields and treats their absence as a validation failure.
 */
function bodyOf(rc: RequestContext): Record<string, any> {
  if (!rc.body.trim()) return {};
  try {
    const parsed = JSON.parse(rc.body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------- the scanner chart reads */

async function scannerChart(rc: RequestContext, deps: FamilyDeps, path: string, mode: PriceScanner): Promise<Response> {
  if (!rc.request.url.includes(`${path}?`)) return notFound();
  const ctx = resolveContext(deps.settings, rc.url.searchParams.get("ctx"));
  if (!ctx || ctx.market !== "futures") return json(400, { ok: false, error: "Choose a futures account and market." });
  const symbol = (rc.url.searchParams.get("symbol") ?? "").trim().toUpperCase();
  const timeframe = scannerTimeframe(rc.url.searchParams.get("timeframe") ?? "15m");
  if (!/^[A-Z0-9]{2,20}USDT$/.test(symbol) || !timeframe) return json(400, { ok: false, error: "Choose a USDT perpetual pair and candle interval." });
  if (!deps.bars) return json(503, { ok: false, error: "The candle feed is unavailable." });
  const minutes = SCANNER_MINUTES[timeframe];
  const now = Date.now();
  try {
    const bars = await deps.bars(symbol, "linear", minutes, now - (SCANNER_LOOKBACK + 1) * minutes * 60_000, now);
    return json(200, { ok: true, symbol, timeframe, ...scanPrices(mode, bars, minutes, now) });
  } catch {
    return json(502, { ok: false, error: "The scanner could not read closed candles. Try again." });
  }
}

/* -------------------------------------------------------- the Terminal */

function terminalPlan(rc: RequestContext, settings: Settings): Response {
  const body = bodyOf(rc);
  // The "Terminal plan" context gate, and the refusal echoes the
  // ctx the body named — null when it named none.
  const raw = body.ctx ?? null;
  const named = typeof raw === "string" ? raw.trim() : "";
  if (!named) {
    return json(400, {
      ok: false,
      ctx: raw,
      error: "Terminal plan requires an exact ctx.",
    });
  }
  const ctx = resolveContext(settings, named);
  if (!ctx) {
    return json(409, {
      ok: false,
      ctx: raw,
      error: `Terminal plan refused: context ${named} is not available anymore.`,
    });
  }
  // `dealId` or a symbol, with any `#n` suffix stripped for display.
  const target = String(body.dealId ?? body.symbol ?? "").trim();
  if (!target) return json(400, { ok: false, error: "dealId required" });
  // With no deal store there is nothing open to preview, and this is the route's
  // own sentence for a target it cannot find in the context.
  return json(409, {
    ok: false,
    error: `Terminal plan refused: ${target.split("#")[0].toUpperCase()} is no longer open in context ${ctx.id}. Reload the page.`,
  });
}

function terminalOrderPlan(rc: RequestContext, deps: FamilyDeps): Response | Promise<Response> {
  const body = bodyOf(rc);
  // The order-ticket gate, labelled "Order preview", and its
  // refusal always carries the (empty) owner list the ticket panel renders.
  const raw = body.ctx ?? null;
  const named = typeof raw === "string" ? raw.trim() : "";
  if (!named) {
    return json(400, {
      ok: false,
      error: "Order preview requires an exact ctx.",
      owners: [],
    });
  }
  const ctx = resolveContext(deps.settings, named);
  if (!ctx) {
    return json(409, {
      ok: false,
      error: `Order preview refused: context ${named} is not available anymore.`,
      owners: [],
    });
  }
  // Past the context gate the ticket is priced from the venue's own instrument
  // facts, so the route needs the execution service and the account's stored key.
  // The handler stays synchronous up to here so a request with no ctx is
  // answered without a promise; only the live branch is asynchronous.
  if (!deps.execution) {
    return json(501, { ok: false, error: "order preview not implemented", owners: [] });
  }
  if (body.protection !== undefined && ctx.market !== "futures") {
    return json(409, { ok: false, error: "Protection requires a futures context", owners: [] });
  }
  return priceTicket(ctx.id, deps.execution, body, { owners: [] });
}

/**
 * The two steps the ticket exists for: a preview that
 * prices the order, then a send that carries `confirmQty` back.
 *
 * The plan is not stored on the server: the operator's confirmation is compared
 * with a fresh pricing of the same body, which is stricter than a cached plan in
 * the one place it matters, because a venue rule that moved between the two
 * requests is caught before anything is sent.
 */
function terminalOrderSend(rc: RequestContext, deps: FamilyDeps): Response | Promise<Response> {
  const body = bodyOf(rc);
  const raw = body.ctx ?? null;
  const named = typeof raw === "string" ? raw.trim() : "";
  if (!named) return json(400, { ok: false, error: "Order requires an exact ctx." });
  const ctx = resolveContext(deps.settings, named);
  if (!ctx) {
    return json(409, { ok: false, error: `Order refused: context ${named} is not available anymore.` });
  }
  if (!deps.execution) {
    return json(501, { ok: false, error: "order send not implemented" });
  }
  if (body.protection !== undefined && ctx.market !== "futures") {
    return json(409, { ok: false, error: "Protection requires a futures context" });
  }
  // A venue error is the only one that may carry the plan as evidence, so the
  // send path answers 502 with the sentence the venue produced.
  return sendTicket(ctx.id, deps.execution, body);
}

/** The ticket body, narrowed to the adapter's own request. */
function ticketOf(body: Record<string, any>): TicketRequest | string {
  const symbol = String(body.symbol ?? "").trim().toUpperCase();
  if (!symbol) return "Name a symbol. Nothing was sent.";
  const side = String(body.side ?? "").trim().toLowerCase();
  if (side !== "buy" && side !== "sell") return 'side must be "buy" or "sell". Nothing was sent.';
  const type = String(body.type ?? "").trim().toLowerCase();
  if (type !== "market" && type !== "limit") {
    return 'type must be "market" or "limit". Nothing was sent.';
  }
  const qty = Number(body.qty);
  if (!Number.isFinite(qty) || qty <= 0) return "qty must be a positive number. Nothing was sent.";
  const declared = String(body.positionSide ?? "").trim().toLowerCase();
  const closing = body.reduceOnly === true || body.closing === true;
  // A close has to name the leg it closes; guessing the leg from the side
  // would turn "sell to close a long" into "sell to open a short".
  if (closing && declared !== "long" && declared !== "short") {
    return "A closing order needs an explicit positionSide (long or short). Nothing was sent.";
  }
  const positionSide = declared === "short" ? "short" : declared === "long" ? "long" : side === "buy" ? "long" : "short";
  const price = body.price === undefined || body.price === null ? undefined : Number(body.price);
  let protection: TicketRequest["protection"];
  if (body.protection !== undefined) {
    const kind = body.protection?.kind;
    const triggerPrice = body.protection?.triggerPrice;
    if ((kind !== "stop-loss" && kind !== "take-profit") ||
        typeof triggerPrice !== "number" || !Number.isFinite(triggerPrice) || triggerPrice <= 0) {
      return "Protection requires a stop-loss or take-profit kind and a positive triggerPrice.";
    }
    if (declared !== "long" && declared !== "short") return "Protection requires an explicit positionSide.";
    protection = { kind, triggerPrice };
  }
  return {
    symbol,
    side,
    positionSide,
    type,
    qty,
    ...(price !== undefined ? { price } : {}),
    ...(body.reduceOnly === true || body.closing === true ? { reduceOnly: true } : {}),
    ...(body.postOnly === true ? { postOnly: true } : {}),
    ...(protection ? { protection } : {}),
  };
}

/** The client id a preview minted, echoed back by the send. */
function clientIdOf(body: Record<string, any>): string | undefined {
  const raw = body.clientId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

const protectionPreviewKey = randomBytes(32);

function protectionConfirmation(ctx: string, plan: OrderPlan): string {
  const intent = [ctx, plan.venue, plan.symbol, plan.positionSide, plan.side, plan.type, plan.qty,
    plan.protection?.kind, plan.protection?.wireTriggerPrice, plan.clientId];
  return createHmac("sha256", protectionPreviewKey).update(JSON.stringify(intent)).digest("base64url");
}

function planBody(ctx: string, plan: OrderPlan, extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    ctx,
    plan: {
      accountId: plan.accountId,
      label: plan.label,
      venue: plan.venue,
      symbol: plan.symbol,
      side: plan.side,
      positionSide: plan.positionSide,
      type: plan.type,
      qty: plan.qty,
      wireQty: plan.wireQty,
      price: plan.price,
      wirePrice: plan.wirePrice,
      notional: plan.notional,
      numberPolicy: plan.numberPolicy,
      reduceOnly: plan.reduceOnly,
      postOnly: plan.postOnly,
      clientId: plan.clientId,
      ...(plan.protection ? { protection: { ...plan.protection, confirmation: protectionConfirmation(ctx, plan) } } : {}),
    },
    owner: null,
    ownerName: null,
    refusals: [] as string[],
    ...extra,
  };
}

/** Turn any refusal from the execution service into the route's envelope. */
function refusalAnswer(error: unknown, plan: OrderPlan | null, extra: Record<string, unknown> = {}): Response {
  if (error instanceof ExecutionRefusal) {
    return json(error.status, {
      ok: false,
      error: error.message,
      ...(plan ? { plan } : {}),
      held: error.held,
      ...extra,
    });
  }
  return json(502, {
    ok: false,
    error: (error as Error)?.message ?? String(error),
    ...(plan ? { plan } : {}),
    ...extra,
  });
}

async function priceTicket(
  ctx: string,
  execution: ExecutionService,
  body: Record<string, any>,
  extra: Record<string, unknown>,
): Promise<Response> {
  const ticket = ticketOf(body);
  if (typeof ticket === "string") return json(400, { ok: false, error: ticket, owners: [], ...extra });
  const accountId = ExecutionService.accountOfContext(ctx);
  try {
    const plan = await execution.plan(accountId, ticket, ticket.protection ? undefined : clientIdOf(body));
    return json(200, planBody(ctx, plan, extra));
  } catch (error) {
    return refusalAnswer(error, null, { owners: [], ...extra });
  }
}

async function sendTicket(
  ctx: string,
  execution: ExecutionService,
  body: Record<string, any>,
): Promise<Response> {
  // `confirmQty` is the whole reason the ticket is two steps: a send that cannot
  // say what the operator read is not a confirmation.
  const confirmed = Number(body.confirmQty);
  if (!Number.isFinite(confirmed) || confirmed <= 0) {
    return json(400, { ok: false, error: "This order was not previewed. Nothing was sent." });
  }
  const ticket = ticketOf(body);
  if (typeof ticket === "string") return json(400, { ok: false, error: ticket });
  const clientId = clientIdOf(body);
  if (!ticket.protection && isProtectionId(clientId)) {
    return json(400, { ok: false, error: "This ID is reserved for a protection preview." });
  }
  if (ticket.protection && (!isProtectionId(clientId) || body.confirmClosePosition !== true ||
      typeof body.confirmProtection !== "string" ||
      typeof body.confirmTriggerPrice !== "number" || !Number.isFinite(body.confirmTriggerPrice))) {
    return json(400, { ok: false, error: "Confirm the previewed protection intent and whole-leg close." });
  }
  const accountId = ExecutionService.accountOfContext(ctx);
  let plan: OrderPlan;
  try {
    // The id the preview showed is the id that goes on the wire. A send that
    // arrives with no id is a fresh intent, so one is minted here.
    plan = await execution.plan(accountId, ticket, clientId);
  } catch (error) {
    return refusalAnswer(error, null);
  }
  const tolerance = Math.max(Math.abs(plan.qty) * 1e-12, 1e-12);
  if (Math.abs(confirmed - plan.qty) > tolerance) {
    return json(409, {
      ok: false,
      error:
        "The market moved while you were reading: the venue's size rules now price this order at " +
        `${plan.qty}, not ${confirmed}. Nothing was sent - check it and send again.`,
      plan,
    });
  }
  if (plan.protection && (body.confirmTriggerPrice !== plan.protection.triggerPrice ||
      body.confirmProtection !== protectionConfirmation(ctx, plan))) {
    return json(409, { ok: false, error: "The protection confirmation does not match this preview. Preview the exact order again." });
  }
  try {
    const submitted = await execution.submit(accountId, ticket, plan);
    return json(200, {
      ...planBody(ctx, plan),
      orderId: submitted.orderId,
      clientId: submitted.clientId,
      order: submitted.reconciliation.state,
      position: submitted.reconciliation.position,
      dealConfig: null,
    });
  } catch (error) {
    return refusalAnswer(error, plan);
  }
}

async function terminalProtection(rc: RequestContext, deps: FamilyDeps): Promise<Response> {
  const query = rc.url.searchParams;
  const ctx = resolveContext(deps.settings, query.get("ctx") ?? "");
  if (!ctx || ctx.market !== "futures") {
    return json(409, { ok: false, error: "Protection requires an exact futures context." });
  }
  const symbol = query.get("symbol")?.trim().toUpperCase();
  const positionSide = query.get("positionSide");
  const kind = query.get("kind");
  const clientId = query.get("clientId")?.trim();
  if (!symbol || !clientId || (positionSide !== "long" && positionSide !== "short") ||
      (kind !== "stop-loss" && kind !== "take-profit")) {
    return json(400, { ok: false, error: "Name the owned symbol, positionSide, kind and clientId." });
  }
  if (!deps.execution) return json(501, { ok: false, error: "protection management not implemented" });
  try {
    const { algoId, childOrderId, state, cancellable } = await deps.execution.protection(ExecutionService.accountOfContext(ctx.id), {
      symbol, positionSide, kind,
    }, clientId, rc.method === "DELETE");
    return json(200, { ok: true, ctx: ctx.id, clientId, algoId, childOrderId, state, cancellable });
  } catch (error) {
    return refusalAnswer(error, null);
  }
}

/* ----------------------------------------------------------------- export */

export const routes: FamilyRoute[] = [
  // Both chart branches require the question mark: the test is
  // `startsWith("<path>?")`.
  { method: "GET", path: "/api/qfl/chart", handle: (rc, deps) => scannerChart(rc, deps, "/api/qfl/chart", "qfl") },
  {
    method: "GET",
    path: "/api/resistance-fade/chart",
    handle: (rc, deps) => scannerChart(rc, deps, "/api/resistance-fade/chart", "resistance"),
  },

  { method: "POST", path: "/api/terminal/order/plan", handle: (rc, deps) => terminalOrderPlan(rc, deps) },
  { method: "POST", path: "/api/terminal/order", handle: (rc, deps) => terminalOrderSend(rc, deps) },
  { method: "GET", path: "/api/terminal/order/protection", handle: terminalProtection },
  { method: "DELETE", path: "/api/terminal/order/protection", handle: terminalProtection },
  { method: "POST", path: "/api/terminal/plan", handle: (rc, deps) => terminalPlan(rc, deps.settings) },

  // Not here, on purpose:
  //   The Strategy builder's routes      `strategy.ts`
  //   GET  /api/strategy/indicators     `general.ts` (the catalogue)
  //   GET  /api/qfl/status, /api/resistance-fade/status
  //                                     `general.ts`, same question-mark rule
  //
  // POSTs to the GET-only `/api/terminal/*` routes (`/api/terminal/deal`,
  // `/exchange-position`, `/hedge-position`, `/order/owners`) never match a
  // branch and answer the plain `not found` tail. `GET /api/webhooks` is also
  // the tail: the server has no branch for it.
  // A route here would turn a tail into a wrong answer, so they are left out.
];
