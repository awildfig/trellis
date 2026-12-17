/**
 * Building and running a liquidation scalper: create, change, check, switch on
 * and off, and delete.
 *
 * A context (one account and market) has one liquidation scalper, in the
 * `bot1` slot. Its on/off state is `contexts[ctx].botSlots.bot1`; its settings
 * are the context's `entry`, `strategy` and `filters` blocks, which is where the
 * bot loop reads them. Every write goes through `domain/bot-builder.ts`, so a
 * saved bot always has a stop and settings the runtime can act on.
 *
 * Switching on runs the same checks as "Check these settings" and refuses on
 * any failure. One of those checks is that every trade the bot opens gets its
 * stop placed on the exchange. Until that part of the runtime is finished the
 * check fails, so a bot can be built and saved but not switched on.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { accounts, saveSettings, type ContextSettingsPublished, type Settings } from "../../state/store.ts";
import { openDeals } from "../../state/deals.ts";
import { isBotLoopActive } from "../../state/document.ts";
import {
  applyDraft, builderDocument, savedSettings, summarise, template, validate,
  type BotSettings, type Problem,
} from "../../domain/bot-builder.ts";
import { BOT, allowed, botStateOf, step, TransitionRefused, type BotEvent } from "../../domain/lifecycle.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

type Body = Record<string, any>;
type Deps = FamilyDeps & { readonly onSettingsPublished?: ContextSettingsPublished };

export const SCALPER_ID = "bot1";
const SCALPER_TYPE = "liq-scalper";
const NAME_CAP = 48;

/**
 * True once every trade a bot opens has its stop confirmed on the exchange and
 * the deal manager closes what it opens. Until then no bot may be switched on.
 */
export let botTradingReady = false;
export function setBotTradingReady(ready: boolean): void {
  botTradingReady = ready;
}

/* -------------------------------------------------------------------------- */

function parse(rc: RequestContext): Body | null {
  const text = rc.body.trim();
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function badBody(): Response {
  return json(400, { ok: false, error: "The request was not readable. Reload the page and try again." });
}

function contextOf(settings: Settings, body: Body): { ok: true; ctx: string } | { ok: false; response: Response } {
  const ctx = typeof body.ctx === "string" ? body.ctx.trim() : "";
  if (!ctx) {
    return { ok: false, response: json(400, { ok: false, error: "Choose an account and market first." }) };
  }
  if (!settings.contexts?.[ctx]) {
    return { ok: false, response: json(409, { ok: false, error: "That account or market is not on this desk anymore. Reload the page." }) };
  }
  return { ok: true, ctx };
}

function slotOf(settings: Settings, ctx: string): Body | undefined {
  return settings.contexts?.[ctx]?.botSlots?.[SCALPER_ID];
}

function isCreated(settings: Settings, ctx: string): boolean {
  return slotOf(settings, ctx)?.created === true;
}

function cleanName(value: unknown): string | null {
  if (value === undefined) return null;
  const name = String(value).replace(/\s+/g, " ").trim().slice(0, NAME_CAP);
  return name;
}

/**
 * Write a new settings document: file first, then the live copy, then tell the
 * feeds which contexts changed. A failed write leaves the live copy untouched.
 */
function publish(deps: Deps, next: Settings): Response | null {
  try {
    saveSettings(deps.config.dataFile, next);
  } catch (error) {
    return json(500, { ok: false, error: `The settings could not be written: ${(error as Error).message}` });
  }
  const previous = deps.settings.contexts;
  for (const key of Object.keys(deps.settings)) delete deps.settings[key];
  Object.assign(deps.settings, next);
  deps.onSettingsPublished?.(previous, deps.settings.contexts);
  return null;
}

/** Keep the legacy `bots[]` registration in step so older readers agree. */
function syncRegistration(next: Settings, ctx: string): void {
  const slot = next.contexts?.[ctx]?.botSlots?.[SCALPER_ID];
  if (!Array.isArray(next.bots)) return;
  const bot = next.bots.find((item: Body) => item?.id === SCALPER_ID);
  if (!bot) return;
  if (slot?.created) {
    bot.ctx = ctx;
    bot.created = true;
    bot.enabled = slot.enabled === true;
    if (slot.name) bot.name = slot.name;
  } else if (bot.ctx === ctx) {
    bot.created = false;
    bot.enabled = false;
  }
}

function writeSettings(context: Body, settings: BotSettings): void {
  context.entry = settings.entry;
  context.strategy = settings.strategy;
  context.filters = { ...(context.filters ?? {}), ...settings.filters };
}

function problemsResponse(problems: Problem[]): Response {
  return json(400, {
    ok: false,
    error: problems.length === 1 ? problems[0].message : `${problems.length} settings need a look: ${problems[0].message}`,
    problems,
  });
}

/* -------------------------------------------------------------------------- */
/* Checks                                                                      */
/* -------------------------------------------------------------------------- */

export interface Check {
  readonly id: string;
  readonly ok: boolean;
  readonly title: string;
  readonly detail: string;
  /** Where the person goes to fix it, when that is another screen. */
  readonly fix?: { readonly label: string; readonly href: string };
}

/** Everything that must be true before this bot may trade. */
export function checks(deps: Deps, ctx: string, settings: BotSettings): Check[] {
  const list: Check[] = [];
  const account = accounts(deps.settings).find((row) => row.contextId === ctx);
  const keys = deps.execution?.hasStoredAccountKeysForContext(ctx) ?? false;
  list.push(account && keys
    ? { id: "account", ok: true, title: "Exchange account connected", detail: `${account.label || account.id} is connected and its key is stored.` }
    : { id: "account", ok: false, title: "Exchange account connected",
        detail: "This market has no exchange key stored, so the bot has nothing to trade with.",
        fix: { label: "Connect an account", href: "#/accounts" } });

  const problems = validate(settings);
  list.push(problems.length
    ? { id: "settings", ok: false, title: "Settings make sense", detail: problems.map((problem) => problem.message).join(" ") }
    : { id: "settings", ok: true, title: "Settings make sense", detail: "Every setting is inside its limits, and the stop is nearer than the exchange's forced close." });

  const stop = Number(settings.strategy.slPct);
  list.push(Number.isFinite(stop) && stop > 0
    ? { id: "stop", ok: true, title: "Every trade has a stop", detail: `Trades close at ${stop}% loss from the average entry.` }
    : { id: "stop", ok: false, title: "Every trade has a stop", detail: "Set a stop under Stop." });

  list.push(botTradingReady
    ? { id: "protection", ok: true, title: "Stops are placed on the exchange", detail: "Each trade's stop is placed on the exchange as soon as the entry fills, so it works even if the desk is closed." }
    : { id: "protection", ok: false, title: "Stops are placed on the exchange",
        detail: "Not finished yet. You can build and save this bot now; switching on opens once the desk places every trade's stop on the exchange." });

  list.push(isBotLoopActive()
    ? { id: "loop", ok: true, title: "The desk is watching the market", detail: "The bot loop is running." }
    : { id: "loop", ok: false, title: "The desk is watching the market",
        detail: "The bot loop is not running on this desk, so a switched-on bot would not see any liquidations." });

  return list;
}

/* -------------------------------------------------------------------------- */
/* Routes                                                                      */
/* -------------------------------------------------------------------------- */

/** `GET /api/bots/builder`: the form, the defaults, the presets, and a bot's saved settings. */
function builderRead(rc: RequestContext, deps: Deps): Response {
  const doc = builderDocument();
  const ctx = rc.url.searchParams.get("ctx") ?? "";
  if (!ctx || !deps.settings.contexts?.[ctx]) return json(200, { ok: true, ...doc, ctx: null, bot: null });
  const created = isCreated(deps.settings, ctx);
  const saved = created ? savedSettings(deps.settings.contexts[ctx]) : template();
  const slot = slotOf(deps.settings, ctx) ?? {};
  return json(200, {
    ok: true, ...doc, ctx,
    bot: {
      id: SCALPER_ID, type: SCALPER_TYPE, created,
      enabled: created && slot.enabled === true,
      state: botStateOf(slot),
      stateWords: BOT.words[botStateOf(slot)],
      actions: allowed(BOT, botStateOf(slot)),
      name: slot.name || "Liquidation scalper",
      settings: saved,
      summary: summarise(saved),
      problems: validate(saved),
      checks: checks(deps, ctx, saved),
    },
  });
}

/**
 * `POST /api/bots/create`: `{ ctx, type: "liq-scalper", name?, preset?, settings? }`.
 * Always created switched off.
 */
function create(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  if (accounts(deps.settings).length === 0) {
    return json(400, {
      ok: false,
      error: "No exchange account is connected, so nothing can be traded yet. Connect your exchange API key under Accounts.",
    });
  }
  const scope = contextOf(deps.settings, body);
  if (!scope.ok) return scope.response;
  const type = String(body.type ?? SCALPER_TYPE);
  if (type !== SCALPER_TYPE) {
    return json(400, { ok: false, error: "Only the liquidation scalper can be created so far. The other kinds of bot are still being finished." });
  }
  if (isCreated(deps.settings, scope.ctx)) {
    return json(409, { ok: false, error: "This market already has a liquidation scalper. Open it from My bots to change it." });
  }
  const settings = applyDraft(template(String(body.preset ?? "careful")), body.settings);
  const problems = validate(settings);
  if (problems.length) return problemsResponse(problems);

  const name = cleanName(body.name) || "Liquidation scalper";
  const next = structuredClone(deps.settings);
  const context = next.contexts[scope.ctx];
  writeSettings(context, settings);
  const state = step(BOT, botStateOf(slotOf(deps.settings, scope.ctx)), "create");
  context.botSlots = { ...(context.botSlots ?? {}), [SCALPER_ID]: { created: true, enabled: false, state, name } };
  syncRegistration(next, scope.ctx);
  const failed = publish(deps, next);
  if (failed) return failed;
  return json(200, {
    ok: true, ctx: scope.ctx, id: SCALPER_ID, name, enabled: false,
    settings, summary: summarise(settings), checks: checks(deps, scope.ctx, settings),
  });
}

/**
 * `POST /api/bots/update`: `{ id, ctx, name?, settings?, enabled? }`.
 *
 * Settings are validated as a whole after the change. `enabled: true` runs the
 * checks and refuses on any failure; `enabled: false` always succeeds, because
 * pausing must never be blocked.
 */
function update(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const scope = contextOf(deps.settings, body);
  if (!scope.ok) return scope.response;
  if (String(body.id ?? SCALPER_ID) !== SCALPER_ID) {
    return json(400, { ok: false, error: "Only the liquidation scalper can be changed so far." });
  }
  if (!isCreated(deps.settings, scope.ctx)) {
    return json(404, { ok: false, error: "There is no liquidation scalper on this market yet. Create one first." });
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return json(400, { ok: false, error: "enabled must be true or false" });
  }

  const next = structuredClone(deps.settings);
  const context = next.contexts[scope.ctx];
  const slot = { ...context.botSlots[SCALPER_ID] };
  let settings = savedSettings(context);

  if (body.settings !== undefined) {
    settings = applyDraft(settings, body.settings);
    const problems = validate(settings);
    if (problems.length) return problemsResponse(problems);
    writeSettings(context, settings);
  }
  const name = cleanName(body.name);
  if (name !== null) {
    if (!name) return json(400, { ok: false, error: "Give the bot a name." });
    slot.name = name;
  }
  if (typeof body.enabled === "boolean") {
    const from = botStateOf(slot);
    const event: BotEvent | null = body.enabled
      ? (from === "paused" ? "resume" : from === "running" ? null : "start")
      : (from === "running" ? "pause" : null);
    if (event) {
      let to;
      try {
        to = step(BOT, from, event);
      } catch (error) {
        if (error instanceof TransitionRefused) {
          return json(409, { ok: false, error: `This bot is ${BOT.words[from]}, so it cannot be ${body.enabled ? "switched on" : "paused"} right now.`, state: from });
        }
        throw error;
      }
      if (to === "running") {
        const list = checks(deps, scope.ctx, settings);
        const failing = list.filter((check) => !check.ok);
        if (failing.length) {
          return json(409, {
            ok: false,
            error: `Not switched on: ${failing.map((check) => check.title.toLowerCase()).join(", ")} ${failing.length === 1 ? "is" : "are"} not ready yet.`,
            checks: list,
            state: from,
          });
        }
      }
      slot.state = to;
      slot.enabled = to === "running";
    }
  }
  context.botSlots = { ...context.botSlots, [SCALPER_ID]: slot };
  syncRegistration(next, scope.ctx);
  const failed = publish(deps, next);
  if (failed) return failed;
  return json(200, {
    ok: true, ctx: scope.ctx, id: SCALPER_ID, name: slot.name, enabled: slot.enabled === true,
    state: botStateOf(slot), actions: allowed(BOT, botStateOf(slot)),
    settings, summary: summarise(settings), checks: checks(deps, scope.ctx, settings),
  });
}

/**
 * `POST /api/bots/preflight`: `{ ctx, settings? }`. Checks a draft without
 * saving it. Also answers the figures for the "What this means" panel, so the
 * page and the server never compute them differently.
 */
function preflight(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const scope = contextOf(deps.settings, body);
  if (!scope.ok) return scope.response;
  const base = isCreated(deps.settings, scope.ctx) ? savedSettings(deps.settings.contexts[scope.ctx]) : template(String(body.preset ?? "careful"));
  const draft = body.settings ?? body.patch;
  const settings = applyDraft(base, draft);
  const list = checks(deps, scope.ctx, settings);
  return json(200, {
    ok: true, ctx: scope.ctx, ready: list.every((check) => check.ok),
    checks: list, problems: validate(settings), summary: summarise(settings), settings,
  });
}

/** `POST /api/bots/delete`: `{ id, ctx }`. Refused while the bot has open trades. */
function remove(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const scope = contextOf(deps.settings, body);
  if (!scope.ok) return scope.response;
  if (String(body.id ?? SCALPER_ID) !== SCALPER_ID) {
    return json(400, { ok: false, error: "Only the liquidation scalper can be deleted so far." });
  }
  if (!isCreated(deps.settings, scope.ctx)) {
    return json(404, { ok: false, error: "There is no liquidation scalper on this market to delete." });
  }
  const current = botStateOf(slotOf(deps.settings, scope.ctx));
  if (current === "running") {
    return json(409, { ok: false, error: "Switch the bot off before deleting it." });
  }
  if (!["off", "paused"].includes(current)) {
    return json(409, { ok: false, error: `This bot is ${BOT.words[current]}, so it cannot be deleted right now.` });
  }
  const open = openDeals(deps.config.dataFile, scope.ctx).filter((row) => (row.botId ?? SCALPER_ID) === SCALPER_ID);
  if (open.length) {
    return json(409, {
      ok: false,
      error: `This bot still has ${open.length} open ${open.length === 1 ? "trade" : "trades"}. Switch it off and close ${open.length === 1 ? "it" : "them"} first, then delete it.`,
    });
  }
  const next = structuredClone(deps.settings);
  const context = next.contexts[scope.ctx];
  context.botSlots = { ...(context.botSlots ?? {}), [SCALPER_ID]: { created: false, enabled: false } };
  syncRegistration(next, scope.ctx);
  const failed = publish(deps, next);
  if (failed) return failed;
  return json(200, { ok: true, ctx: scope.ctx, id: SCALPER_ID, deleted: true });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/bots/builder", handle: (rc, deps) => builderRead(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/create", handle: (rc, deps) => create(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/update", handle: (rc, deps) => update(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/preflight", handle: (rc, deps) => preflight(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/delete", handle: (rc, deps) => remove(rc, deps as Deps) },
];
