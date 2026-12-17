/**
 * Bot lifecycle writes, the live-deal actions, the local feedback ledger and
 * notification routing.
 *
 * Written from spec/bots.md, spec/deals.md and spec/support.md. Where the spec
 * names a sentence it is quoted from there; where it only describes the step,
 * the wording is the one recorded from the shipped bundle and the sheet line is
 * cited next to it (`sheets/bots-rest.txt`, `sheets/deals.txt`,
 * `sheets/notify-routing.txt`).
 * On a credential-free install most of these refuse before they look at their
 * input, and the refusal sentence *is* the product: it is what the card shows
 * next to the button that failed, and rewording it changes the UI.
 *
 * Two rules run through the file:
 *
 *   - Gate order is behaviour, not tidiness. A bot that is not registered is
 *     refused with "only a Liq Scalper ..." before anyone asks what `op` was;
 *     the TradingView acknowledgement is checked before the bot is looked up;
 *     a delete resolves the bot id before it resolves a context, while an update
 *     resolves the context first.
 *   - A path that needs the bot runtime, the deal engine or the encrypted
 *     account store answers 501 instead of inventing a success. Every corpus
 *     case in this family refuses, so nothing here is a guess: the reachable
 *     refusals are exact and the unreachable success says what is missing.
 */

import { ExecutionService } from "../../execution/service.ts";
import { randomBytes } from "node:crypto";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import { accounts, CONTEXT_BOT_SLOTS, contextIds, exactContext, saveSettings, type Settings } from "../../state/store.ts";
import { bookClose, openDeals } from "../../state/deals.ts";
import { listFeedback } from "../../state/feedback.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

type Body = Record<string, any>;

/**
 * The fixed slots, `X4t` in the bundle: a slot belongs to whichever context the
 * request names, so it is never "on a different account". `bot5` (grid) and the
 * runtime-created bots (`bot2`, `opt-liq`) are not slots.
 */
const SLOT_IDS = CONTEXT_BOT_SLOTS;

/** `MUt` and `oTe`: the id shape and size of a bot order list. */
const BOT_ID = /^[A-Za-z0-9_.:-]{1,96}$/;
const ORDER_CAP = 400;
const ORDER_CONTEXT_CAP = 64;

const FEEDBACK_TEXT_CAP = 4000;
const COMMAND_BOT_ERROR = "only a Liq Scalper or Optimized Liq bot has webhook commands";

/**
 * `lhe`: the bots that carry webhook commands. Written as a lookup so the
 * "not this kind of bot" refusal covers "no such bot" the way the original does.
 */
function commandBot(settings: Settings, id: string): Body | null {
  const bot = botById(settings, id);
  return bot && (bot.type === "liq-scalper" || bot.type === "opt-liq") ? bot : null;
}

type Parsed = { kind: "object"; body: Body } | { kind: "other" } | { kind: "malformed" };

/**
 * The body is already read (spec/config.md), so this only has to decide what it
 * says. `malformed` is JSON that will not parse; `other` is valid JSON that is
 * not an object, which pre-flight refuses with its own sentence rather than a
 * generic one.
 */
function parseBody(rc: RequestContext): Parsed {
  const text = rc.body.trim();
  if (!text) return { kind: "object", body: {} };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "malformed" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "other" };
  return { kind: "object", body: value as Body };
}

function invalidJson(): Response {
  // This slice's own sentence for an unparseable body, shared with the config
  // write so one malformed request reads the same everywhere.
  return json(400, { error: "invalid JSON body", ok: false });
}

/**
 * `ps`: the per-action context gate.
 *
 * Three refusals, all 409 at the call sites: the named context is gone, no
 * context was named and more than one is running, or no context is running at
 * all. The fallback argument (`e`) of the original is the context captured when
 * the request began; this slice resolves nothing across await points, so there
 * is no captured value to fall back to.
 */
type Gated = { ok: true; ctx: string } | { ok: false; error: string };

function actionGate(settings: Settings, body: Body, action: string): Gated {
  const raw = typeof body.ctx === "string" ? body.ctx.trim() : "";
  if (raw) {
    if (Object.hasOwn(settings.contexts ?? {}, raw) && settings.contexts[raw]) return { ok: true, ctx: raw };
    return {
      ok: false,
      error: `${action} refused: context ${raw} is not running anymore. Reload the page before trying again.`,
    };
  }
  const ids = contextIds(settings);
  if (ids.length === 1) return { ok: true, ctx: ids[0] };
  return {
    ok: false,
    error: ids.length
      ? `${action} refused: this request did not name a context and ${ids.length} contexts are running. Reload the page before trying again.`
      : `${action} refused: no trading context is running.`,
  };
}

function actionReadGate(settings: Settings, rc: RequestContext, label: string): Gated {
  const ctx = rc.url.searchParams.get("ctx");
  if (!ctx?.trim() && contextIds(settings).length !== 1) {
    return { ok: false, error: `${label} refused: this request did not name a context and there was not exactly one live context when it began. Reload the page before trying again.` };
  }
  return actionGate(settings, { ctx }, label);
}

function exactCtx(settings: Settings, raw: unknown, action: string) {
  const scope = exactContext(settings, raw, action);
  return scope.ok ? { ok: true as const, ctx: scope.ctx.id } : scope;
}

function botsOf(settings: Settings): Body[] {
  const list = settings.bots;
  return Array.isArray(list) ? (list as Body[]) : [];
}

function botById(settings: Settings, id: string): Body | null {
  return botsOf(settings).find((bot) => bot && bot.id === id) ?? null;
}

/** The account a context key belongs to, from its `<account>:<market>` shape. */
function accountOf(ctx: string): string {
  const cut = ctx.indexOf(":");
  return cut > 0 ? ctx.slice(0, cut) : ctx;
}

function contextOfBot(bot: Body): string {
  return typeof bot.ctx === "string" ? bot.ctx : "";
}

/**
 * `M9t`: a bot that is not a slot names its own context, and changing it from
 * another account is refused rather than silently retargeted.
 */
function wrongContext(bot: Body, ctx: string): string | null {
  if (SLOT_IDS.has(String(bot.id ?? "")) || bot.type === "grid") return null;
  if (contextOfBot(bot) === ctx) return null;
  return `Bot ${bot.id} belongs to a different account or market. Switch to its account before changing it.`;
}

/* ------------------------------------------------------------------ */
/* Bots                                                                */
/* ------------------------------------------------------------------ */

function commandCredential(settings: Settings, id: string, ctx: string): Body | null {
  const key = id === "bot1" ? `bot1@${ctx}` : id;
  const store = settings.botCommandWebhooks ?? {};
  return Object.hasOwn(store, key) ? store[key] : null;
}

function botCommandWebhookRead(rc: RequestContext, { settings }: FamilyDeps): Response {
  const id = rc.url.searchParams.get("id") ?? "";
  const bot = commandBot(settings, id);
  if (!bot) return json(404, { ok: false, error: COMMAND_BOT_ERROR });
  const scope = actionReadGate(settings, rc, "Bot webhook commands");
  if (!scope.ok) return json(409, { ok: false, error: scope.error });
  if (id !== "bot1" && contextOfBot(bot) !== scope.ctx) {
    return json(409, { ok: false, error: `Bot ${id} belongs to a different account or market. Switch to its account before reading its webhook settings.` });
  }
  const ctx = scope.ctx;
  const credential = commandCredential(settings, id, ctx);
  return json(200, {
    ok: true, id, ctx, enabled: Boolean(credential),
    path: credential ? `/api/tv/${credential.token}` : null,
    secret: credential?.secret ?? null,
    actions: ["close", "close_all", "pause", "resume", "set_sl"],
    log: [],
  });
}

/** Checks bot type, context, operation and acknowledgement in that order. */
function botCommandWebhook(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const id = String(body.id ?? "");
  const bot = commandBot(deps.settings, id);
  if (!bot) {
    return json(404, {
      error: COMMAND_BOT_ERROR,
      ok: false,
    });
  }

  const gate = actionGate(deps.settings, body, "Bot webhook commands");
  if (!gate.ok) return json(409, { error: gate.error, ok: false });

  // `uW()` hangs off the TV runtime; nothing mints a command webhook in this
  // slice, so the map is consulted but always empty.
  const store = (deps.settings.botCommandWebhooks ?? {}) as Record<string, any>;
  const existing = store[String(bot.id ?? id)] ?? null;

  const op = String(body.op ?? "");
  if (op !== "enable" && op !== "rotate" && op !== "disable") {
    return json(400, { error: "op must be enable, rotate or disable", ok: false });
  }
  if (op === "enable" && existing) {
    return json(409, {
      error: "webhook commands are already on for this bot; use Rotate to replace the secret",
      ok: false,
    });
  }
  if (op === "rotate" && body.confirmation !== "ROTATE") {
    return json(400, {
      error:
        "type ROTATE to acknowledge that every existing alert for this bot will stop until its message is updated",
      ok: false,
    });
  }
  if (op !== "enable" && !existing) {
    return json(409, { error: "webhook commands are off for this bot", ok: false });
  }

  // Minting one would hand out an `/api/tv/<token>` path, and this rebuild does
  // not serve that endpoint: a path that answers 404 is worse than a refusal.
  return json(501, { error: "webhook command minting not implemented", ok: false });
}

/**
 * `POST /api/bots/delete` (spec/bots.md, delete).
 *
 * Id first, then the context, then ownership. The order is visible: an unknown
 * id is refused even when no context was named, and `ai-strategy` is reported as
 * unknown because it is not a bot any route may act on.
 *
 * The live-position check (`eAe`), the teardown table and the hedge hand-back
 * all need runtimes, so they are not reachable in this slice; a bot that gets
 * past the checks says so instead of claiming it was removed.
 */
function botDelete(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const id = String(body.id ?? "");
  const bot = botById(deps.settings, id);
  if (!bot || bot.type === "ai-strategy") {
    return json(400, { error: `unknown bot id: ${id}`, ok: false });
  }

  const named = typeof body.ctx === "string" ? body.ctx.trim() : "";
  let ctx = named;
  if (!ctx) {
    const gate = actionGate(deps.settings, body, "Bot delete");
    if (!gate.ok) return json(409, { error: gate.error, ok: false });
    ctx = gate.ctx;
  }

  const refused = wrongContext(bot, ctx);
  if (refused) return json(409, { error: refused, ok: false });

  return json(501, { error: "bot delete not implemented", ok: false });
}

/**
 * `POST /api/bots/retire` (spec/bots.md, retire).
 *
 * `Vqe` answers with a sentence, never a bare "no", and every one of them tells
 * the operator what to do instead. The three refusals a fresh install can reach
 * are here; the "cannot be retired right now" branch needs an account key store
 * that fails to read, which this slice does not have, so it is unreachable by
 * construction rather than skipped.
 */
function botRetire(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const id = String(body.id ?? "");
  const bot = botById(deps.settings, id);
  if (!bot || !id) {
    return json(400, {
      error: "unknown bot id \u2014 there is no registration on file to retire.",
      ok: false,
    });
  }

  const name = String(bot.name ?? "") || id;
  if (bot.retired) {
    return json(400, {
      error: `${name} (${id}) was already retired. Its registration is kept on file so past trades keep its name, and there is nothing further to do.`,
      ok: false,
    });
  }

  // `vpe`: a bot whose context belongs to a connected account is not retired,
  // it is deleted from its own card.
  const ctx = contextOfBot(bot);
  const connected = accounts(deps.settings).some((account) => account.contextId === ctx);
  if (connected) {
    return json(400, {
      error:
        `${name} (${id}) still belongs to a connected account` +
        (ctx ? ` (${ctx})` : "") +
        ", so retiring is not the control for it \u2014 delete it from its own card in My Bots, which refuses while it still holds open deals.",
      ok: false,
    });
  }

  // The retire record quotes the order-attribution ledger, which lives with the
  // execution pass. Refuse rather than write a record we cannot back with facts.
  return json(501, { error: "bot retire not implemented", ok: false });
}

/** `GET /api/bots/order` reads the saved display order for one context. */
function botOrderRead(rc: RequestContext, settings: Settings): Response {
  const gate = exactCtx(settings, rc.url.searchParams.get("ctx"), "Bot order");
  if (!gate.ok) return json(gate.status, { ok: false, error: gate.error });
  const order = settings.botOrder?.[gate.ctx];
  return json(200, { ok: true, ctx: gate.ctx, order: Array.isArray(order) ? order : [] });
}

function hedgeCoverage(rc: RequestContext, deps: FamilyDeps): Response {
  const scope = actionReadGate(deps.settings, rc, "Hedge coverage");
  if (!scope.ok) return json(409, { ok: false, error: scope.error });
  // This view uses the hedge runtime's venue snapshot. A persisted bot deal is
  // neither a fresh venue position nor proof that a hedge is attached.
  if (deps.execution?.hasStoredAccountKeysForContext(scope.ctx)) {
    return json(501, { ok: false, ctx: scope.ctx, error: "Hedge coverage requires the Hedge Bot position snapshot." });
  }
  return json(200, { ok: true, ctx: scope.ctx, openDeals: 0, unprotected: 0, rows: [], byReason: {} });
}

/**
 * `POST /api/bots/order` (spec/bots.md, and `Zme` for the four refusals).
 *
 * The order is a display preference: it is stored per context, unknown ids are
 * dropped rather than refused (the original keeps the intersection with the ids
 * that exist), and the answer is what was actually stored.
 */
function botOrder(rc: RequestContext, deps: FamilyDeps): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const gate = actionGate(deps.settings, body, "Bot order");
  if (!gate.ok) return json(409, { error: gate.error, ok: false });

  const order = body.order;
  if (!Array.isArray(order)) {
    return json(400, { error: "Bot order must be a list of bot ids", ok: false });
  }
  if (order.length > ORDER_CAP) {
    return json(400, { error: `Bot order lists more than ${ORDER_CAP} bots`, ok: false });
  }
  const seen = new Set<string>();
  for (const entry of order) {
    if (typeof entry !== "string" || !BOT_ID.test(entry)) {
      return json(400, { error: "Bot order contains an invalid bot id", ok: false });
    }
    if (seen.has(entry)) {
      return json(400, { error: "Bot order lists a bot twice", ok: false });
    }
    seen.add(entry);
  }

  // Grid ids belong in the order too in the original; this slice has no grid
  // service, so the id set is the registrations themselves.
  const known = new Set(botsOf(deps.settings).map((bot) => String(bot.id ?? "")));
  const kept = (order as string[]).filter((entry) => known.has(entry));

  const saved = deps.settings.botOrder;
  const document = saved && typeof saved === "object" && !Array.isArray(saved) ? { ...saved } : {};
  if (kept.length) document[gate.ctx] = kept;
  else delete document[gate.ctx];
  const contexts = Object.keys(document);
  const excess = contexts.length - ORDER_CONTEXT_CAP;
  if (excess > 0) {
    for (const context of contexts.filter((id) => id !== gate.ctx).slice(0, excess)) {
      delete document[context];
    }
  }

  try {
    saveSettings(deps.config.dataFile, { ...deps.settings, botOrder: document });
  } catch (error) {
    return json(400, { ok: false, error: (error as Error).message });
  }
  deps.settings.botOrder = document;

  return json(200, { ctx: gate.ctx, ok: true, order: kept });
}

/**
 * `POST /api/bots/update` (spec/bots.md, update).
 *
 * Settings first, then the registration: `enabled` and `create` are checked
 * before the id is looked up, so a bad boolean is reported even for a bot that
 * does not exist. `create:true` is only legal to un-create a bot, which is why
 * it demands `enabled:false` in the same request.
 */
function botUpdate(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const gate = actionGate(deps.settings, body, "Bot update");
  if (!gate.ok) return json(409, { error: gate.error, ok: false });

  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return json(400, { error: "enabled must be a boolean", ok: false });
  }
  if (body.create !== undefined && typeof body.create !== "boolean") {
    return json(400, { error: "create must be a boolean", ok: false });
  }
  if (body.create === true && body.enabled !== false) {
    return json(400, { error: "create:true requires enabled:false", ok: false });
  }

  const id = String(body.id ?? "");
  const bot = botById(deps.settings, id);
  if ((bot?.retired && !SLOT_IDS.has(String(bot?.id ?? ""))) || bot?.type === "ai-strategy") {
    return json(400, { error: "unknown bot id", ok: false });
  }
  if (!bot) return json(400, { error: `unknown bot id: ${id}`, ok: false });

  const refused = wrongContext(bot, gate.ctx);
  if (refused) return json(409, { error: refused, ok: false });

  // Enabling bot1 re-runs the credential and scanner guards (`mj`, `KW`), and
  // the write answers with the bot list and its live instances (`XL`, `pM`).
  // Neither exists in this slice, so the update stops here.
  return json(501, { error: "bot update not implemented", ok: false });
}

/**
 * `POST /api/bots/preflight` (spec/bots.md, pre-flight).
 *
 * `Zzt` decides four things in order and its sentences name the missing piece,
 * because the button that sends this is the only way to learn a configuration
 * will be rejected before it is saved.
 */
function botPreflight(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind !== "object") {
    return json(400, { error: "Pre-flight needs a JSON object", ok: false });
  }
  const body = parsed.body;

  if (typeof body.ctx !== "string" || !body.ctx.trim()) {
    return json(400, {
      error: "Pre-flight needs the exact selected account and market",
      ok: false,
    });
  }
  if (typeof body.type !== "string" || !body.type) {
    return json(400, { error: "Pre-flight needs the bot type", ok: false });
  }
  const patch = body.patch;
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return json(400, { error: "Pre-flight needs the draft settings", ok: false });
  }

  if (!deps.settings.contexts?.[body.ctx]) {
    return json(409, {
      error: `Pre-flight refused: context ${body.ctx} is not running anymore. Reload the page before trying again.`,
      ok: false,
    });
  }

  // The checks themselves read venue facts and the instrument catalogue.
  return json(501, { error: "pre-flight not implemented", ok: false });
}

/**
 * `POST /api/bots/tv-secret/rotate` (spec/bots.md, webhook commands).
 *
 * The acknowledgement is checked *before* the bot is looked up: the point of the
 * route is that the operator understood what rotation breaks, and that is true
 * whether or not the id is right. This is the one bot write a fresh install can
 * complete, so it mints a secret and returns the warning the UI shows.
 */
function tvSecretRotate(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  if (body.confirmation !== "ROTATE") {
    return json(400, {
      error:
        "type ROTATE to acknowledge that every existing TradingView alert for this bot will stop until its message is updated",
      ok: false,
    });
  }

  const id = String(body.id ?? "");
  const bot = botById(deps.settings, id);
  if (!bot || bot.type !== "tv-signal") {
    return json(404, { error: "TV Signal bot not found", ok: false });
  }

  const secret = randomBytes(24).toString("hex");
  const configs = (deps.settings.botConfigs ??= {}) as Record<string, any>;
  const namespace = String(bot.configNamespace ?? "tvSignal");
  configs[namespace] = { ...(configs[namespace] ?? {}), secret };

  const warning =
    `Every existing TradingView alert for ${String(bot.name ?? "")} now has the wrong secret. ` +
    "Update each alert message from this bot's new templates before relying on it.";
  return json(200, { id, ok: true, secret, warning });
}

/* ------------------------------------------------------------------ */
/* Deals                                                               */
/* ------------------------------------------------------------------ */

/**
 * The shared spine of the five deal routes (spec/deals.md).
 *
 * All five share the same three questions in the same order: the identifier,
 * then `GH`, which resolves the context that owns the deal, then the owner's
 * own method. `GH`'s refusal is a 409 that names the route and the context,
 * because "no open deal X here" is a different problem from "bad request".
 *
 * The owner methods (`dcaNow`, `retryDcaLadder`, `addFunds`, `updateDeal`) live
 * in the per-context deal engine, so a deal that does exist would be a 501; no
 * deal can exist in this slice, so that branch is unreachable and is not faked.
 */
function dealIdentifier(body: Body): string {
  return String(body.dealId ?? body.symbol ?? "");
}

function dealOwnership(settings: Settings, body: Body, identifier: string, label: string): Response {
  const gate = actionGate(settings, body, label);
  if (!gate.ok) return json(409, { error: gate.error, ok: false });
  // `Abe` walks the contexts' bots for one that claims the deal. There is no
  // runtime to ask, so nothing claims it, and the sentence says exactly that.
  return json(409, {
    error: `${label} refused: no open deal ${identifier} belongs to context ${gate.ctx}. Reload the page before trying again.`,
    ok: false,
  });
}

/**
 * `POST /api/deals/close`: a market close of one deal (spec/deals.md, "The close
 * path").
 *
 * The outcomes are the ones this path can reach: a settled close (200), a
 * refusal that names the reason (400 for a missing identifier, 409 for
 * ownership), and a 500 for a throw. There is no deadline branch here because
 * this build makes no exchange call that could outlive the request: the 504
 * exists for a close that may or may not have reached the venue, and this path
 * never reaches one.
 *
 * With no account on the context the product's own execution path is its paper
 * adapter, whose current price is 0 until a read fills it (`server.deob.js
 * 4383068`: `marketCloseBase` differences `taker(qty * cur)`). The close
 * therefore receives no quote. The product books exactly that
 * (`:4857421`): the whole basis becomes the loss on a long, and the row records
 * the entry price because a zero price is not a fill. The fixture family drives
 * this step on both servers; see `harness/state_fixtures.ps1`.
 */
function dealClose(rc: RequestContext, deps: FamilyDeps): Response {
  const parsed = parseBody(rc);
  // The product's body reader answers `{}` when the bytes will not parse
  // (`E0`, `:12906700`), so a malformed close reaches the identifier check and
  // gets the same 400 as an empty one rather than a different sentence.
  const body: Body = parsed.kind === "object" ? parsed.body : {};
  const identifier = dealIdentifier(body);
  if (!identifier) return json(400, { error: "symbol or dealId required", ok: false });

  // `Zdt`: an exchange-only or hedge-only row is a view, never a target.
  if (/#(?:exchange-only|hedge-only):/i.test(identifier)) {
    return json(409, {
      error: "Deal close refused: this exchange position is a read-only view, not a deal action target.",
      ok: false,
    });
  }

  const gate = actionGate(deps.settings, body, "Deal close");
  if (!gate.ok) return json(409, { error: gate.error, ok: false });

  // `GH`: each bot in the context is asked whether it claims the deal, and a
  // disagreement is refused rather than guessed at.
  // `GH` normalises the identifier itself (`:12172168`): the suffix after `#`
  // is not part of the symbol it compares.
  const wanted = identifier.split("#")[0].trim().toUpperCase();
  const rows = openDeals(deps.config.dataFile, gate.ctx).filter(
    (row) =>
      String(row.dealId ?? "").toUpperCase() === wanted || String(row.symbol ?? "").toUpperCase() === wanted,
  );
  const owners = [...new Set(rows.map((row) => row.botId))];
  if (owners.length !== 1) {
    return json(409, {
      error: owners.length
        ? `Deal close refused: ${owners.length} bots in context ${gate.ctx} claim ${identifier}; refusing to guess.`
        : `Deal close refused: no open deal ${identifier} belongs to context ${gate.ctx}. Reload the page before trying again.`,
      ok: false,
    });
  }

  // A connected account means a real position, whose close must book the quote
  // the venue's fill returned. This build has no exit-fill read, so it refuses
  // rather than book a paper loss against a live position.
  // The key store is the source of truth for live accounts; settings.accounts
  // alone can be empty while keys are stored.
  const liveAccount = deps.execution?.hasAccount(ExecutionService.accountOfContext(gate.ctx)) ?? false;
  if (liveAccount || accounts(deps.settings).some((candidate) => candidate.contextId === gate.ctx)) {
    return json(501, { error: "deal close on a connected account is not implemented", ok: false });
  }

  const row = rows[0];
  const avgEntry = Number(row.state?.avgEntry);
  if (!(Number.isFinite(avgEntry) && avgEntry > 0)) {
    return json(500, {
      error: `deal ${identifier} has no entry price, so its close cannot be booked`,
      ok: false,
    });
  }

  try {
    const closed = bookClose({
      dataFile: deps.config.dataFile,
      context: gate.ctx,
      botId: owners[0],
      identifier,
      exitQuote: 0,
      exitPrice: avgEntry,
    });
    return json(200, { ok: true, pnl: closed.closedPnl, ctx: gate.ctx });
  } catch (error) {
    return json(500, { ok: false, error: (error as Error)?.message ?? String(error) });
  }
}

/** `POST /api/deals/dca-now`: one rung, at market. */
function dealDcaNow(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};
  const identifier = dealIdentifier(body);
  if (!identifier) return json(400, { error: "symbol or dealId required", ok: false });
  return dealOwnership(deps.settings, body, identifier, "Deal DCA");
}

/** `POST /api/deals/dca-retry`: re-place the whole ladder on the exchange. */
function dealDcaRetry(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};
  const identifier = dealIdentifier(body);
  if (!identifier) return json(400, { error: "symbol or dealId required", ok: false });
  return dealOwnership(deps.settings, body, identifier, "Deal DCA retry");
}

/** `POST /api/deals/add-funds`: `usd` is checked with the identifier, not after. */
function dealAddFunds(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};
  const identifier = dealIdentifier(body);
  const usd = Number(body.usd);
  if (!identifier || !(usd > 0)) {
    return json(400, { error: "symbol/dealId and usd > 0 required", ok: false });
  }
  return dealOwnership(deps.settings, body, identifier, "Deal add funds");
}

/**
 * `POST /api/deals/override`: per-deal edits.
 *
 * spec/deals.md puts the take-profit ladder through `hD` before ownership is
 * resolved, and joins its messages with `; `. The spec does not quote those
 * messages and the sheet does not either, so this rebuild does not pretend to
 * have them: a ladder edit is answered by the ownership refusal like every other
 * edit, which is what a credential-free install returns anyway.
 */
function dealOverride(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};
  const identifier = dealIdentifier(body);
  if (!identifier) return json(400, { error: "symbol or dealId required", ok: false });
  return dealOwnership(deps.settings, body, identifier, "Deal edit");
}

/* ------------------------------------------------------------------ */
/* Feedback and notifications                                          */
/* ------------------------------------------------------------------ */

/**
 * The control-character strip `BL` applies before the 4000 cap. Newlines and
 * tabs survive, because a pasted stack trace is the point of the field.
 */
function clean(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, FEEDBACK_TEXT_CAP);
}

/**
 * `POST /api/feedback` (spec/support.md, the local ledger).
 *
 * `submit` cleans, then refuses an empty report with a sentence that is the
 * whole reason the route exists. An unknown kind becomes `note` rather than an
 * error, so this never refuses over a word.
 *
 * The ledger itself is `./data/feedback.jsonl`, and this slice does not write
 * files (see `state/store.ts`). A report is never acknowledged before it is on
 * disk, so the honest answer for a report that passes validation is the store's
 * own failure sentence: refused, not silently dropped, and never a 200 for
 * something that was not saved.
 */
function feedback(rc: RequestContext): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const text = clean(String(body.text ?? ""));
  if (!text) return json(400, { error: "say a little more than nothing", ok: false });

  return json(400, {
    error: "Feedback storage is unavailable; the report was not confirmed saved.",
    ok: false,
  });
}

/** `WO`: the five ways a Discord webhook URL is rejected (spec/support.md §notify). */
function webhookUrlProblem(raw: string): string | null {
  const value = raw.trim();
  if (!value) return "Enter a Discord webhook URL.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter a valid Discord webhook URL.";
  }
  const host = url.hostname.toLowerCase();
  const official =
    host === "discord.com" ||
    host === "www.discord.com" ||
    host === "canary.discord.com" ||
    host === "ptb.discord.com" ||
    host === "discordapp.com" ||
    host === "www.discordapp.com";
  if (url.protocol !== "https:" || !official || url.username || url.password || url.hash) {
    return "Use an official HTTPS Discord webhook URL.";
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const idOk = /^[0-9]{5,32}$/.test(parts[2] ?? "");
  const tokenOk = /^[A-Za-z0-9._-]{20,256}$/.test(parts[3] ?? "");
  if (parts.length !== 4 || parts[0] !== "api" || parts[1] !== "webhooks" || !idOk || !tokenOk) {
    return "Use the complete Discord /api/webhooks/<id>/<token> URL.";
  }
  return null;
}

/**
 * `GET /api/notify/routing` (spec/support.md, the two routes).
 *
 * The unconfigured env context inherits an empty install route. The account
 * store checks that there is no saved webhook or env mode that changes this.
 */
function notifyRoutingRead(rc: RequestContext, deps: FamilyDeps): Response {
  const raw = rc.url.searchParams.get("ctx");
  const gate = exactCtx(deps.settings, raw, "Notification routing read");
  if (!gate.ok) {
    return json(gate.status, { ctx: raw ?? null, error: gate.error, ok: false });
  }
  const legacyWebhook = deps.settings.notifications?.webhookUrl;
  if (gate.ctx === "env:futures" && deps.settingsAvailableAtBoot && (legacyWebhook == null || legacyWebhook === "")
    && deps.accountStore?.isEnvNotificationUnconfigured()) {
    return json(200, {
      ok: true, ctx: gate.ctx, accountId: "env",
      notification: {
        scope: "shared", configured: false, sharedConfigured: false, customConfigured: false,
        error: "shared Discord webhook is not configured",
        webhookInUse: { scope: "none", fingerprint: null, savedAt: null, source: "install" },
      },
    });
  }
  return json(501, {
    ctx: gate.ctx,
    error: "notification routing read not implemented",
    ok: false,
  });
}

/**
 * `PATCH /api/notify/routing`: which webhook an account's notices go to.
 *
 * The two scope sentences are deliberately different — "must be exactly shared
 * or custom" from this route and "must be shared or custom" from the helper it
 * calls — and a rebuild that unifies them changes two user-visible strings.
 *
 * Encryption is where this slice stops: `jft` stores the URL encrypted with the
 * account store's salt, and there is no account store here, so the answer is the
 * route's own crypto-failure sentence rather than a save that did not happen.
 */
function notifyRoutingWrite(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const gate = exactCtx(deps.settings, body.ctx, "Notification routing update");
  if (!gate.ok) {
    return json(gate.status, { ctx: body.ctx ?? null, error: gate.error, ok: false });
  }

  const accountId = accountOf(gate.ctx);
  if (body.accountId && body.accountId !== accountId) {
    return json(409, {
      ctx: gate.ctx,
      error: "Notification routing update refused: accountId does not own ctx.",
      ok: false,
    });
  }
  if (body.scope !== "shared" && body.scope !== "custom") {
    return json(400, {
      ctx: gate.ctx,
      error: "Notification scope must be exactly shared or custom.",
      ok: false,
    });
  }

  const url = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : "";
  if (url) {
    const problem = webhookUrlProblem(url);
    if (problem) return json(400, { ctx: gate.ctx, error: problem, ok: false });
  }

  return json(400, {
    ctx: gate.ctx,
    error: "The encrypted account store is unavailable; the webhook was not saved.",
    ok: false,
  });
}

/**
 * `POST /api/notify/test`: send one message through the chosen scope.
 *
 * The scope must be named exactly, and the answer is the attempt rather than a
 * success claim: a test can succeed while event notifications stay silent, and
 * the note says so. There is no notifier in this slice, so `notifier not ready`
 * is the truthful status 200 — the same answer the product gives before its
 * notifier exists.
 */
function notifyTest(rc: RequestContext, deps: { settings: Settings }): Response {
  const parsed = parseBody(rc);
  if (parsed.kind === "malformed") return invalidJson();
  const body: Body = parsed.kind === "object" ? parsed.body : {};

  const gate = exactCtx(deps.settings, body.ctx, "Notification test");
  if (!gate.ok) {
    return json(gate.status, { ctx: body.ctx ?? null, error: gate.error, ok: false });
  }
  if (body.scope !== "shared" && body.scope !== "custom") {
    return json(400, {
      ctx: gate.ctx,
      error: "Notification test requires the exact selected scope.",
      ok: false,
    });
  }

  return json(200, { ctx: gate.ctx, note: "notifier not ready", ok: false });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/bots/command-webhook", handle: botCommandWebhookRead },
  { method: "GET", path: "/api/preflight/hedge-coverage", handle: hedgeCoverage },
  { method: "GET", path: "/api/feedback", handle: async (rc, deps) => json(200, await listFeedback(deps.config.dataFile, rc.url.searchParams)) },
  { method: "POST", path: "/api/bots/command-webhook", handle: (rc, deps) => botCommandWebhook(rc, deps) },
  { method: "POST", path: "/api/bots/delete", handle: (rc, deps) => botDelete(rc, deps) },
  { method: "GET", path: "/api/bots/order", handle: (rc, deps) => botOrderRead(rc, deps.settings) },
  { method: "POST", path: "/api/bots/order", handle: (rc, deps) => botOrder(rc, deps) },
  { method: "POST", path: "/api/bots/preflight", handle: (rc, deps) => botPreflight(rc, deps) },
  { method: "POST", path: "/api/bots/retire", handle: (rc, deps) => botRetire(rc, deps) },
  { method: "POST", path: "/api/bots/tv-secret/rotate", handle: (rc, deps) => tvSecretRotate(rc, deps) },
  { method: "POST", path: "/api/bots/update", handle: (rc, deps) => botUpdate(rc, deps) },

  { method: "POST", path: "/api/deals/add-funds", handle: (rc, deps) => dealAddFunds(rc, deps) },
  { method: "POST", path: "/api/deals/close", handle: (rc, deps) => dealClose(rc, deps) },
  { method: "POST", path: "/api/deals/dca-now", handle: (rc, deps) => dealDcaNow(rc, deps) },
  { method: "POST", path: "/api/deals/dca-retry", handle: (rc, deps) => dealDcaRetry(rc, deps) },
  { method: "POST", path: "/api/deals/override", handle: (rc, deps) => dealOverride(rc, deps) },

  { method: "POST", path: "/api/feedback", handle: (rc) => feedback(rc) },

  { method: "GET", path: "/api/notify/routing", handle: (rc, deps) => notifyRoutingRead(rc, deps) },
  { method: "PATCH", path: "/api/notify/routing", handle: (rc, deps) => notifyRoutingWrite(rc, deps) },
  { method: "POST", path: "/api/notify/test", handle: (rc, deps) => notifyTest(rc, deps) },
];

/** `bots/create` lives in `general.ts`; it is registered there, not repeated. */
