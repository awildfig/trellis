/**
 * The Terminal's two plan routes, the Strategy Builder's engine calls, the
 * community gallery's three write routes, and the two scanner chart reads.
 *
 * What ties them together is that none of them can be answered from a stored
 * document alone: an order preview needs a live venue, a backtest needs candles
 * and the replay engine, and a gallery write needs the hub. On a credential-free
 * install they are therefore refusals, and the refusal is the behaviour: it is
 * the sentence the UI prints next to the button that failed.
 *
 * Two things here are easy to get wrong and are kept as the bundle has them:
 *
 *  - The QFL and Resistance Fade branches match their prefix *including the
 *    question mark* (spec/misc-routes.md), so a request with no query string
 *    never reaches them. `/status?` is implemented in `general.ts`; `/chart?`
 *    is the pair that lives here, and it obeys the same rule.
 *  - The gallery write routes are only ever reached with no local store: the
 *    shipped client build has none, so all three fall through to the hub and
 *    answer "no hub is set up" rather than validating their bodies first.
 *
 * Written from spec/misc-routes.md, spec/strategy-routes.md and the recorded
 * answers in `corpus/http-full-baseline.json`.
 */

import { createHmac, randomBytes } from "node:crypto";
import { json, type Response, type RequestContext } from "../pipeline.ts";
import { resolveContext, soleContext, type Settings } from "../../state/store.ts";
import { indicators, timeframes } from "../../domain/indicators.ts";
import {
  ExecutionRefusal,
  ExecutionService,
  type OrderPlan,
  type TicketRequest,
} from "../../execution/service.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";
import { isProtectionId } from "../../execution/protection.ts";

/* ------------------------------------------------------------------ shared */

/** The dispatcher's tail, byte for byte: no content-type at all (`dispatch.ts`). */
function notFound(): Response {
  return { status: 404, body: "not found", contentType: "" };
}

/**
 * The request body, parsed the way the shipped `E0` helper does it: a body that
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

/**
 * `ps` (spec/misc-routes.md): the soft context resolver. A request that names no
 * context falls back to the single live one, which is why a strategy body with
 * no `ctx` still reaches the document validator instead of refusing.
 */
function looseContext(settings: Settings, raw: unknown) {
  const named = typeof raw === "string" ? raw.trim() : "";
  if (!named) return soleContext(settings);
  return resolveContext(settings, named);
}

/** The two refusal sentences `ps` produces, and the label each route passes. */
function contextRefusal(label: string, raw: unknown): string {
  const named = typeof raw === "string" ? raw.trim() : "";
  if (!named) {
    return `${label} refused: this request did not name a context and there was not exactly one live context when it began. Reload the page before trying again.`;
  }
  return `${label} refused: context ${named} is not available anymore.`;
}

/* ------------------------------------------------- the scanner chart reads */

function scannerChart(rc: RequestContext, path: string, label: string): Response {
  // Spec/misc-routes.md: the branch is `startsWith("<path>?")`, so the query
  // string is part of the match. Without one the request falls the whole way
  // through the dispatcher and ends as the tail, not as a scanner refusal.
  if (!rc.request.url.includes(`${path}?`)) return notFound();
  // Spec/misc-routes.md: one sentence covers every reason the scanner cannot be
  // found (unknown id, wrong bot type, missing ctx, wrong owner, two claimants),
  // and a fresh install has no scanner at all.
  return json(404, { error: `${label} bot not found on this account and market`, ok: false });
}

/* ------------------------------------------- the Strategy Builder document */

const OPERATORS = ["lt", "gt", "cross_up", "cross_down"];

const indicatorById = new Map(indicators.map((indicator) => [indicator.id as string, indicator]));

interface Condition {
  readonly ind: string;
  readonly tf: string;
  readonly op: string;
  readonly value: number;
}

interface Group {
  readonly conditions: readonly Condition[];
}

interface StrategyDef {
  readonly long: readonly Group[];
  readonly short: readonly Group[];
}

interface DefRefusal {
  readonly ok: false;
  readonly errors: readonly string[];
}

interface DefAccepted {
  readonly ok: true;
  readonly def: StrategyDef;
}

/**
 * `y4` (`spec/strategy-routes.md` §save). The whole document validator is long;
 * this keeps the parts whose sentences the UI shows and that a fresh install can
 * reach: the unknown keys, the group and condition limits, the vocabulary, and
 * the empty-document refusal that the recorded `save` case answers with.
 */
function validateDef(raw: unknown): DefAccepted | DefRefusal {
  const errors: string[] = [];
  const document =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  for (const key of Object.keys(document)) {
    if (key !== "long" && key !== "short") errors.push(`unknown key: ${key}`);
  }

  const side = (name: "long" | "short"): Group[] => {
    const rawGroups = document[name];
    if (rawGroups === undefined) return [];
    if (!Array.isArray(rawGroups)) {
      errors.push(`${name} must be an array of groups`);
      return [];
    }
    if (rawGroups.length > 4) {
      errors.push(`${name}: at most 4 groups`);
      return [];
    }
    return rawGroups.map((rawGroup, index) => {
      const conditions = (rawGroup as Record<string, unknown> | null)?.conditions;
      const where = `${name} group ${index + 1}`;
      if (!Array.isArray(conditions) || conditions.length === 0) {
        errors.push(`${where}: needs conditions`);
        return { conditions: [] };
      }
      if (conditions.length > 8) {
        errors.push(`${where}: at most 8 conditions`);
        return { conditions: [] };
      }
      const validated: Condition[] = [];
      for (const condition of conditions) {
        const parsed = validateCondition(condition, errors);
        if (parsed) validated.push(parsed);
      }
      return { conditions: validated };
    });
  };

  const def: StrategyDef = { long: side("long"), short: side("short") };
  // The last refusal, and the first one a request with no body can reach: an
  // empty document is not a valid one.
  if (!errors.length && !def.long.length && !def.short.length) {
    errors.push("strategy needs at least one condition group");
  }
  return errors.length ? { ok: false, errors } : { ok: true, def };
}

function validateCondition(raw: unknown, errors: string[]): Condition | null {
  const condition = (raw ?? {}) as Record<string, any>;
  const ind = String(condition.ind ?? "");
  const indicator = indicatorById.get(ind);
  if (!indicator) {
    errors.push(`unknown indicator: ${ind || "(empty)"}`);
    return null;
  }
  const tf = String(condition.tf ?? "15m");
  if (!(timeframes as readonly string[]).includes(tf)) {
    errors.push(`${ind}: bad timeframe ${tf}`);
    return null;
  }
  const op = condition.op;
  if (typeof op !== "string" || !OPERATORS.includes(op)) {
    errors.push(`${ind}: op must be lt|gt|cross_up|cross_down`);
    return null;
  }
  const value = condition.value;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    errors.push(`${ind}: threshold must be a number`);
    return null;
  }
  const params = condition.params ?? {};
  for (const key of Object.keys(params)) {
    if (!(indicator.params as readonly any[]).some((param) => param.key === key)) {
      errors.push(`${ind}: unknown param ${key}`);
    }
  }
  return { ind, tf, op, value: Math.min(1e9, Math.max(-1e9, value)) };
}

/** The stored document the two engine routes fall back to when no `def` is posted. */
function storedDef(settings: Settings): unknown {
  return settings.botConfigs?.strategyBuilder?.def;
}

/* ------------------------------------------------ the Strategy Builder verbs */

function strategyEval(rc: RequestContext, settings: Settings): Response {
  // Spec/strategy-routes.md: the strict resolver here, and the refusal carries
  // the ctx the request named so the UI can say which one went missing.
  const raw = rc.url.searchParams.get("ctx");
  const named = raw ?? null;
  if (!raw || !raw.trim()) {
    return json(400, {
      ok: false,
      error: "Strategy Builder evaluation requires an exact ctx.",
      ctx: named,
    });
  }
  const ctx = resolveContext(settings, raw);
  if (!ctx) {
    return json(409, {
      ok: false,
      error: `Strategy Builder evaluation refused: context ${raw} is not available anymore.`,
      ctx: named,
    });
  }
  // `sbService` exists for every live context (bot6 is in the shipped seed), so
  // the dashboard is attached and the service reports itself as evaluating. No
  // candle has been read yet, so it holds no rows: nulls, not a guess.
  return json(200, { ok: true, ctx: ctx.id, rows: [], evaluating: true });
}

function strategySave(rc: RequestContext, settings: Settings): Response {
  const body = bodyOf(rc);
  // Spec/strategy-routes.md: `ps` answers 409 with the sentence inside `errors`,
  // because this route's envelope reports validation failures the same way.
  const ctx = looseContext(settings, body.ctx);
  if (!ctx) {
    return json(409, { ok: false, errors: [contextRefusal("Strategy Builder save", body.ctx)] });
  }
  const validated = validateDef(body.def);
  if (!validated.ok) return json(400, { ok: false, errors: validated.errors });

  // Pairs are trimmed, upper-cased, empty-dropped and capped at 30; the list is
  // what the running service watches, not the entry block's `manualPairs`.
  const pairs = (Array.isArray(body.pairs) ? body.pairs : [])
    .map((value: unknown) => String(value).trim().toUpperCase())
    .filter(Boolean)
    .slice(0, 30);
  if (!pairs.length) {
    return json(400, {
      ok: false,
      errors: ["add at least one pair to watch"],
      fieldKey: "builder.pairs",
      configKey: "strategyBuilder",
    });
  }
  // Beyond this the route validates the whole bot, persists the block and
  // restarts bot6. None of that exists in this slice, and answering 200 would
  // claim a save that did not happen.
  return json(501, { ok: false, error: "strategy save not implemented" });
}

function strategyVisualize(rc: RequestContext, settings: Settings): Response {
  const body = bodyOf(rc);
  // Spec/strategy-routes.md: the symbol gate precedes the context gate here, and
  // a blank symbol is refused before anything else is looked at.
  const symbol = String(body.symbol ?? "").toUpperCase();
  if (!symbol) return json(400, { ok: false, error: "symbol required" });

  const ctx = looseContext(settings, body.ctx);
  if (!ctx) return json(409, { ok: false, error: contextRefusal("Strategy visualizer", body.ctx) });

  const validated = validateDef(body.def ?? storedDef(settings));
  if (!validated.ok) return json(400, { ok: false, errors: validated.errors });
  if (!validated.def.long.length && !validated.def.short.length) {
    return json(400, { ok: false, error: "no conditions in the strategy yet — add a group first" });
  }
  return json(501, { ok: false, error: "strategy visualizer not implemented" });
}

function strategyBacktest(rc: RequestContext, settings: Settings): Response {
  const body = bodyOf(rc);
  // Spec/strategy-routes.md: `symbols` wins over `symbol`, upper-cased, trimmed,
  // de-duplicated and sorted, and the gate answers before the context is asked
  // for.
  const symbols = [
    ...new Set(
      (Array.isArray(body.symbols) && body.symbols.length ? body.symbols : [body.symbol])
        .map((value: unknown) => String(value ?? "").toUpperCase().trim())
        .filter(Boolean),
    ),
  ]
    .slice(0, 10)
    .sort();
  if (!symbols.length) return json(400, { ok: false, error: "symbol required" });

  const ctx = looseContext(settings, body.ctx);
  if (!ctx) return json(409, { ok: false, error: contextRefusal("Strategy backtest", body.ctx) });

  const validated = validateDef(body.def ?? storedDef(settings));
  if (!validated.ok) return json(400, { ok: false, errors: validated.errors });

  const sides =
    body.side === "short" ? ["short"] : body.side === "both" ? ["long", "short"] : ["long"];
  const groups = validated.def as unknown as Record<string, readonly Group[]>;
  const traded = sides.filter((name) => (groups[name] ?? []).length > 0);
  if (!traded.length) {
    return json(400, { ok: false, error: `no ${sides.join("/")} conditions in the strategy` });
  }
  return json(501, { ok: false, error: "strategy backtest not implemented" });
}

/* -------------------------------------------------- the community gallery */

const HUB_NO_KEY =
  "Publishing needs a community hub, and none is set up on this desk.";
const HUB_UNREACHABLE = "the community hub could not be reached";

/**
 * `hS()`/`w8e()` (spec/strategy-routes.md §gallery). With no local store every
 * write route forwards to the hub, and an install with no hub key never even
 * tries: it answers 400 and says no hub is set up.
 *
 * A keyed install would take the forwarding branch. There is no hub client in
 * this slice, so it reports the hub as unreachable (502) with the sentence the
 * client prints when its 10-second forward fails, rather than a 501 that would
 * not exist in the product.
 */
function hubWrite(settings: Settings): Response {
  const key = [settings.hubKey, settings.hub?.key]
    .find((candidate) => typeof candidate === "string" && candidate.trim());
  if (!key) return json(400, { ok: false, error: HUB_NO_KEY });
  return json(502, { ok: false, error: HUB_UNREACHABLE });
}

function strategiesPublish(_rc: RequestContext, settings: Settings): Response {
  return hubWrite(settings);
}

function strategiesDelete(_rc: RequestContext, settings: Settings): Response {
  return hubWrite(settings);
}

function strategiesVote(_rc: RequestContext, settings: Settings): Response {
  return hubWrite(settings);
}

/* -------------------------------------------------------- the Terminal */

function terminalPlan(rc: RequestContext, settings: Settings): Response {
  const body = bodyOf(rc);
  // Spec/misc-routes.md: `Dn(m.ctx, "Terminal plan")`, and the refusal echoes the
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
  // Spec/misc-routes.md: the order-ticket gate, labelled "Order preview", and its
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
  // The handler stays synchronous up to here so the recorded corpus case (no ctx)
  // is answered without a promise; only the live branch is asynchronous.
  if (!deps.execution) {
    return json(501, { ok: false, error: "order preview not implemented", owners: [] });
  }
  if (body.protection !== undefined && ctx.market !== "futures") {
    return json(409, { ok: false, error: "Protection requires a futures context", owners: [] });
  }
  return priceTicket(ctx.id, deps.execution, body, { owners: [] });
}

/**
 * The two steps the ticket exists for (spec/misc-routes.md): a preview that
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

/** The ticket body, narrowed to the adapter's own request (spec 5.1). */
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

/** The client id a preview minted, echoed back by the send (spec 8.2). */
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
  // Spec/misc-routes.md: both chart branches require the question mark, exactly
  // as the shipped `startsWith("<path>?")` test does.
  { method: "GET", path: "/api/qfl/chart", handle: (rc) => scannerChart(rc, "/api/qfl/chart", "QFL") },
  {
    method: "GET",
    path: "/api/resistance-fade/chart",
    handle: (rc) => scannerChart(rc, "/api/resistance-fade/chart", "Resistance Fade"),
  },

  { method: "GET", path: "/api/strategy/eval", handle: (rc, deps) => strategyEval(rc, deps.settings) },
  { method: "POST", path: "/api/strategy/save", handle: (rc, deps) => strategySave(rc, deps.settings) },
  {
    method: "POST",
    path: "/api/strategy/visualize",
    handle: (rc, deps) => strategyVisualize(rc, deps.settings),
  },
  {
    method: "POST",
    path: "/api/strategy/backtest",
    handle: (rc, deps) => strategyBacktest(rc, deps.settings),
  },

  // No local store exists in the client build, so all three take the hub branch.
  { method: "POST", path: "/api/strategies/publish", handle: (rc, deps) => strategiesPublish(rc, deps.settings) },
  { method: "POST", path: "/api/strategies/delete", handle: (rc, deps) => strategiesDelete(rc, deps.settings) },
  { method: "POST", path: "/api/strategies/vote", handle: (rc, deps) => strategiesVote(rc, deps.settings) },

  { method: "POST", path: "/api/terminal/order/plan", handle: (rc, deps) => terminalOrderPlan(rc, deps) },
  { method: "POST", path: "/api/terminal/order", handle: (rc, deps) => terminalOrderSend(rc, deps) },
  { method: "GET", path: "/api/terminal/order/protection", handle: terminalProtection },
  { method: "DELETE", path: "/api/terminal/order/protection", handle: terminalProtection },
  { method: "POST", path: "/api/terminal/plan", handle: (rc, deps) => terminalPlan(rc, deps.settings) },

  // Not here, on purpose:
  //   GET  /api/strategies/gallery      `general.ts` (source: "hub", empty list)
  //   GET  /api/strategy                `market.ts`  (the stored document + seed)
  //   GET  /api/strategy/indicators     `general.ts` (the catalogue)
  //   GET  /api/qfl/status, /api/resistance-fade/status
  //                                     `general.ts`, same question-mark rule
  //
  // The other four `/api/terminal/*` rows in the corpus are POSTs on routes the
  // bundle declares as GET, so they never match a branch and answer the plain
  // `not found` tail (`/api/terminal/deal`, `/exchange-position`,
  // `/hedge-position`, `/order/owners`). `GET /api/webhooks` is also the tail:
  // it is a string in the UI bundle only, and the server has no branch for it.
  // A route here would turn a tail into a wrong answer, so they are left out.
];
