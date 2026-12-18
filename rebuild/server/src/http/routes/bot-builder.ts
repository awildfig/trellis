/**
 * The retired one-per-account liquidation scalper slot (`contexts[ctx].botSlots.bot1`).
 *
 * It ran on an older loop that opened positions without a stop, and it never
 * could be switched on in a release. Today's liquidation scalper is an
 * averaging bot that starts on forced closes (`routes/averaging.ts`), with its
 * stop and target on the exchange. What is left here lets an install that
 * still has an old slot switch it off and delete it; creating, changing,
 * checking or switching one on is refused with a sentence that says where to go.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { saveSettings, type ContextSettingsPublished, type Settings } from "../../state/store.ts";
import { openDeals } from "../../state/deals.ts";
import { BOT, allowed, botStateOf, step, TransitionRefused } from "../../domain/lifecycle.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

type Body = Record<string, any>;
type Deps = FamilyDeps & { readonly onSettingsPublished?: ContextSettingsPublished };

export const SCALPER_ID = "bot1";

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

/** Where every refused request points. */
const RETIRED = "The old one-per-account scalper is retired. Make a liquidation scalper under Create a bot: it is an averaging bot that waits for forced closes, with its stop and target on the exchange.";
function retired(): Response {
  return json(410, { ok: false, error: RETIRED });
}

/** A check line, as the averaging bot routes answer them. */
export interface Check {
  readonly id: string;
  readonly ok: boolean;
  readonly title: string;
  readonly detail: string;
  readonly fix?: { readonly label: string; readonly href: string };
}

/** `POST /api/bots/update`: only `{ id, ctx, enabled: false }` is still taken, to switch an old slot off. */
function update(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  if (body.enabled !== false || body.settings !== undefined || body.name !== undefined) return retired();
  const scope = contextOf(deps.settings, body);
  if (!scope.ok) return scope.response;
  if (String(body.id ?? SCALPER_ID) !== SCALPER_ID || !isCreated(deps.settings, scope.ctx)) {
    return json(404, { ok: false, error: "There is no old scalper on this market." });
  }
  const next = structuredClone(deps.settings);
  const context = next.contexts[scope.ctx];
  const slot = { ...context.botSlots[SCALPER_ID] };
  const from = botStateOf(slot);
  if (from === "running") {
    try {
      slot.state = step(BOT, from, "pause");
    } catch (error) {
      if (error instanceof TransitionRefused) return json(409, { ok: false, error: `This bot is ${BOT.words[from]}, so it cannot be switched off right now.`, state: from });
      throw error;
    }
  }
  slot.enabled = false;
  context.botSlots = { ...context.botSlots, [SCALPER_ID]: slot };
  syncRegistration(next, scope.ctx);
  const failed = publish(deps, next);
  if (failed) return failed;
  return json(200, { ok: true, ctx: scope.ctx, id: SCALPER_ID, enabled: false, state: botStateOf(slot), actions: allowed(BOT, botStateOf(slot)) });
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
  { method: "GET", path: "/api/bots/builder", handle: () => retired() },
  { method: "POST", path: "/api/bots/create", handle: () => retired() },
  { method: "POST", path: "/api/bots/update", handle: (rc, deps) => update(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/preflight", handle: () => retired() },
  { method: "POST", path: "/api/bots/delete", handle: (rc, deps) => remove(rc, deps as Deps) },
];
