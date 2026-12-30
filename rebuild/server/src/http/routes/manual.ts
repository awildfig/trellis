/**
 * The Manual bot's routes. One per account, kept in `contexts[ctx].manualBot`
 * as `{ name, state, enabled, settings, takesFrom, createdAt }`. It moves
 * through the bot machine like every other bot; the trades it looks after are
 * in `manual-trades.json` (see `runtime/manual-runner.ts`).
 *
 *   GET  /api/bots/manual?ctx=      the form, the bot if there is one, its trades
 *   POST /api/bots/manual/check     { ctx, settings }
 *   POST /api/bots/manual/create    { ctx, name?, settings? } always switched off
 *   POST /api/bots/manual/update    { ctx, name?, settings?, enabled? }
 *   POST /api/bots/manual/trade     { ctx, symbol, side, action: "take" | "leave" }
 *   POST /api/bots/manual/delete    { ctx }
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { accounts, saveSettings, type ContextSettingsPublished } from "../../state/store.ts";
import {
  applyManualDraft, MANUAL_DEFAULT, MANUAL_FIELDS, MANUAL_GROUPS, MANUAL_TRADE, SPLIT, summariseManual, validateManual, type ManualSettings,
} from "../../domain/manual-bot.ts";
import { allowed, BOT, botStateOf, step, TransitionRefused, type BotEvent } from "../../domain/lifecycle.ts";
import { askTrade, manualBotOf, manualCapabilityProblems, manualFeedLive, manualRunnerActive, manualRunning, manualStoreFor, tradeKey } from "../../runtime/manual-runner.ts";
import type { ManualVenue } from "../../runtime/bybit-manual-venue.ts";
import { botsHalted } from "../../runtime/bot-safety.ts";
import type { Check } from "./bot-builder.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

type Body = Record<string, any>;
type Deps = FamilyDeps & { readonly onSettingsPublished?: ContextSettingsPublished };

const NAME_CAP = 48;
const NONE = "There is no Manual bot on this account yet.";

function parse(rc: RequestContext): Body | null {
  try {
    const value = JSON.parse(rc.body.trim() || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The request's body and account, or the refusal to answer with. */
function open(rc: RequestContext, deps: Deps): { body: Body; ctx: string } | Response {
  const body = parse(rc);
  if (!body) return json(400, { ok: false, error: "The request was not readable. Reload the page and try again." });
  const ctx = scope(deps, body.ctx);
  return typeof ctx === "string" ? { body, ctx } : ctx;
}

function scope(deps: Deps, raw: unknown): string | Response {
  const ctx = typeof raw === "string" ? raw.trim() : "";
  if (!ctx) return json(400, { ok: false, error: "Choose an account and market first." });
  if (!deps.settings.contexts?.[ctx]) return json(409, { ok: false, error: "That account or market is not on this desk anymore. Reload the page." });
  return ctx;
}

function publish(deps: Deps, next: Body): Response | null {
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

function refusedSettings(settings: ManualSettings, venue: ManualVenue | null | undefined): Response | null {
  const list = [...validateManual(settings), ...manualCapabilityProblems(venue, settings)];
  if (!list.length) return null;
  return json(400, { ok: false, error: list.length === 1 ? list[0].message : `${list.length} settings need a look: ${list[0].message}`, problems: list });
}

function checks(deps: Deps, ctx: string, settings: ManualSettings): Check[] {
  const account = accounts(deps.settings).find((row) => row.contextId === ctx);
  const keys = Boolean(account) && (deps.trading?.ownsContext(ctx) ?? false);
  const venue = deps.trading?.manualVenue(ctx);
  const issues = [...validateManual(settings), ...manualCapabilityProblems(venue, settings)];
  const list: Check[] = [
    keys
      ? { id: "account", ok: true, title: "Exchange account connected", detail: `${account!.label || account!.id} is connected and its key is stored.` }
      : { id: "account", ok: false, title: "Exchange account connected", detail: "This market has no exchange key stored, so the bot cannot see your trades.",
          fix: { label: "Connect an account", href: "#/accounts" } },
    { id: "settings", ok: !issues.length, title: "Settings make sense", detail: issues.length ? issues.map((issue) => issue.message).join(" ") : "Every setting is inside its limits." },
  ];
  if (keys && !venue) {
    list.push({ id: "exchange", ok: false, title: "Works on this exchange", detail: "Choose a Bybit account or a BloFin Demo account." });
  }
  if (botsHalted(deps.settings)) list.push({ id: "halt", ok: false, title: "Bots are not stopped", detail: "All bots were stopped. Press Resume bots on My bots first." });
  if (!manualRunnerActive) {
    list.push({ id: "orders", ok: false, title: "Trellis is watching your trades", detail: "The desk's bot runner is not on, so nothing would look for your trades. Start Trellis normally (bots are only off when TRELLIS_BOTS=0)." });
  }
  return list;
}

async function readiness(venue: ManualVenue | null | undefined): Promise<Check | null> {
  if (!venue?.requireReady) return null;
  try {
    await venue.requireReady();
    return { id: "mode", ok: true, title: "BloFin position mode is ready", detail: "Standard hedge mode is on and Multi-Position is off." };
  } catch (error) {
    return { id: "mode", ok: false, title: "BloFin position mode is ready", detail: (error as Error).message };
  }
}

function tradesView(deps: Deps, ctx: string, running: boolean) {
  const book = manualStoreFor(deps.config.dataFile).get(ctx);
  return Object.values(book?.trades ?? {}).map((trade) => ({
    symbol: trade.symbol, side: trade.side, state: trade.state,
    words: running ? MANUAL_TRADE.words[trade.state] : "not looked after while the bot is off",
    size: trade.size, entry: trade.entry, mark: trade.mark, pnl: trade.pnl, stop: trade.stopNow, target: trade.targetNow,
    stopOwner: trade.stopOwner, targetOwner: trade.targetOwner, tpPct: trade.tpPct, slPct: trade.slPct,
    placedMs: trade.placedMs ?? null, note: [trade.note, trade.splitNote].filter(Boolean).join(" ") || null,
    levels: (trade.splits ?? []).filter((level) => (trade.state !== "left" || level.id !== null) && (!level.small || level.state === "filled")).map((level) => ({
      pct: level.pct, share: level.share, price: level.price, state: level.state, words: SPLIT.words[level.state], moved: level.moved,
    })),
    stopMoved: trade.stopAt ?? null, warning: trade.warning, openedAt: trade.openedAt ?? trade.foundAt,
    trailing: trade.trail ? { active: trade.trailPeak != null && trade.stopOwner === "bot" && trade.stopNow !== null, peak: trade.trailPeak ?? null } : null,
    actions: running ? allowed(MANUAL_TRADE, trade.state).filter((event) => event === "take" || event === "leave") : [],
  })).sort((a, b) => b.openedAt - a.openedAt);
}

function view(deps: Deps, ctx: string, bot: Body) {
  const settings = applyManualDraft(MANUAL_DEFAULT, bot.settings);
  const venue = deps.trading?.manualVenue(ctx);
  const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
  return {
    id: "manual", ctx, type: "manual", name: bot.name, state, stateWords: BOT.words[state], actions: allowed(BOT, state), enabled: state === "running",
    settings, summary: summariseManual(settings), problems: [...validateManual(settings), ...manualCapabilityProblems(venue, settings)], checks: checks(deps, ctx, settings),
    support: venue?.support ?? null,
    trades: tradesView(deps, ctx, manualRunning(bot)),
    /** Heard live from the exchange, or read every second while that feed is away. */
    live: manualFeedLive(ctx),
  };
}

function read(rc: RequestContext, deps: Deps): Response {
  const ctx = scope(deps, rc.url.searchParams.get("ctx"));
  if (typeof ctx !== "string") return ctx;
  const bot = manualBotOf(deps.settings, ctx);
  const support = deps.trading?.manualVenue(ctx)?.support ?? null;
  const groups = support ? MANUAL_GROUPS.filter((group) => (support.split || group.id !== "split") && (support.followStop || group.id !== "even")) : MANUAL_GROUPS;
  const fields = MANUAL_FIELDS.filter((field) => groups.some((group) => group.id === field.group));
  return json(200, { ok: true, ctx, groups, fields, defaults: MANUAL_DEFAULT, support, bot: bot ? view(deps, ctx, bot) : null });
}

async function check(rc: RequestContext, deps: Deps): Promise<Response> {
  const asked = open(rc, deps);
  if (!("ctx" in asked)) return asked as Response;
  const { body, ctx } = asked as { body: Body; ctx: string };
  const settings = applyManualDraft(MANUAL_DEFAULT, body.settings);
  const venue = deps.trading?.manualVenue(ctx);
  const problems = [...validateManual(settings), ...manualCapabilityProblems(venue, settings)];
  const list = checks(deps, ctx, settings);
  const mode = await readiness(venue);
  if (mode) list.push(mode);
  return json(200, { ok: true, ctx, ready: list.every((item) => item.ok), checks: list, problems, summary: summariseManual(settings), settings });
}

const cleanName = (raw: unknown) => String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, NAME_CAP);

function create(rc: RequestContext, deps: Deps): Response {
  const asked = open(rc, deps);
  if (!("ctx" in asked)) return asked as Response;
  const { body, ctx } = asked as { body: Body; ctx: string };
  if (!accounts(deps.settings).length) return json(400, { ok: false, error: "No exchange account is connected yet. Connect your exchange API key under Accounts." });
  if (manualBotOf(deps.settings, ctx)) return json(409, { ok: false, error: "This account already has a Manual bot. Open it from My bots to change it." });
  const venue = deps.trading?.manualVenue(ctx);
  if (!venue) return json(409, { ok: false, error: "Choose a Bybit account or a BloFin Demo account." });
  const settings = applyManualDraft(MANUAL_DEFAULT, body.settings);
  const refused = refusedSettings(settings, venue);
  if (refused) return refused;
  const next = structuredClone(deps.settings) as Body;
  next.contexts[ctx].manualBot = { name: cleanName(body.name) || "Manual bot", state: step(BOT, "none", "create"), enabled: false, settings, takesFrom: 0, createdAt: Date.now() };
  return publish(deps, next) ?? json(200, { ok: true, ...view(deps, ctx, next.contexts[ctx].manualBot) });
}

const sameScope = (a: ManualSettings, b: ManualSettings) => a.side === b.side && a.pairMode === b.pairMode && (a.pairMode === "all" || a.pairs.join() === b.pairs.join());

async function update(rc: RequestContext, deps: Deps): Promise<Response> {
  const asked = open(rc, deps);
  if (!("ctx" in asked)) return asked as Response;
  const { body, ctx } = asked as { body: Body; ctx: string };
  if (!manualBotOf(deps.settings, ctx)) return json(404, { ok: false, error: NONE });
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return json(400, { ok: false, error: "enabled must be true or false" });
  const venue = deps.trading?.manualVenue(ctx);
  const mode = body.enabled === true && !manualRunning(manualBotOf(deps.settings, ctx)) ? await readiness(venue) : null;
  if (!manualBotOf(deps.settings, ctx)) return json(404, { ok: false, error: NONE });
  const next = structuredClone(deps.settings) as Body;
  const bot = next.contexts[ctx].manualBot;
  let settings = applyManualDraft(MANUAL_DEFAULT, bot.settings);
  if (body.settings !== undefined) {
    const changed = applyManualDraft(settings, body.settings);
    const refused = refusedSettings(changed, deps.trading?.manualVenue(ctx));
    if (refused) return refused;
    // A wider choice of pairs covers trades opened from now on, not ones already open.
    if (!sameScope(settings, changed)) bot.takesFrom = Date.now();
    bot.settings = settings = changed;
  }
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    if (!name) return json(400, { ok: false, error: "Give the bot a name." });
    bot.name = name;
  }
  if (typeof body.enabled === "boolean") {
    const from = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
    const event: BotEvent | null = body.enabled ? (from === "paused" ? "resume" : from === "running" ? null : "start") : (from === "running" ? "pause" : null);
    if (event) {
      let to;
      try {
        to = step(BOT, from, event);
      } catch (error) {
        if (error instanceof TransitionRefused) return json(409, { ok: false, error: `This bot is ${BOT.words[from]}, so it cannot be ${body.enabled ? "switched on" : "paused"} right now.`, state: from });
        throw error;
      }
      if (to === "running") {
        const list = checks(deps, ctx, settings);
        if (mode) list.push(mode);
        if (venue?.support?.venue === "blofin" && deps.trading?.manualVenue(ctx)?.source !== venue.source) {
          return json(409, { ok: false, error: "The BloFin Demo connection changed during setup. Try starting the Manual bot again." });
        }
        const failing = list.filter((item) => !item.ok);
        if (failing.length) {
          return json(409, { ok: false, checks: list, state: from, error: `Not switched on: ${failing.map((item) => item.title.toLowerCase()).join(", ")} ${failing.length === 1 ? "is" : "are"} not ready yet.` });
        }
        bot.takesFrom = Date.now();
      }
      bot.state = to;
      bot.enabled = to === "running";
    }
  }
  return publish(deps, next) ?? json(200, { ok: true, ...view(deps, ctx, bot) });
}

function trade(rc: RequestContext, deps: Deps): Response {
  const asked = open(rc, deps);
  if (!("ctx" in asked)) return asked as Response;
  const { body, ctx } = asked as { body: Body; ctx: string };
  const bot = manualBotOf(deps.settings, ctx);
  if (!bot) return json(404, { ok: false, error: NONE });
  if (!manualRunning(bot)) return json(409, { ok: false, error: "Switch the Manual bot on first." });
  if (body.action !== "take" && body.action !== "leave") return json(400, { ok: false, error: 'action must be "take" or "leave"' });
  const symbol = String(body.symbol ?? "").toUpperCase();
  const side = body.side === "short" ? "short" : "long";
  try {
    const row = askTrade(manualStoreFor(deps.config.dataFile), ctx, tradeKey(symbol, side), body.action, applyManualDraft(MANUAL_DEFAULT, bot.settings), Date.now());
    if (!row) return json(404, { ok: false, error: `The Manual bot sees no open ${symbol} ${side} on this account.` });
    return json(200, { ok: true, symbol, side, state: row.state });
  } catch (error) {
    if (error instanceof TransitionRefused) return json(409, { ok: false, error: `That trade is already ${error.from}.` });
    throw error;
  }
}

function remove(rc: RequestContext, deps: Deps): Response {
  const asked = open(rc, deps);
  if (!("ctx" in asked)) return asked as Response;
  const { ctx } = asked as { ctx: string };
  const bot = manualBotOf(deps.settings, ctx);
  if (!bot) return json(404, { ok: false, error: NONE });
  const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
  try {
    step(BOT, state, "delete");
  } catch {
    return json(409, { ok: false, error: state === "running" ? "Switch the bot off before deleting it." : `This bot is ${BOT.words[state]}, so it cannot be deleted right now.` });
  }
  const next = structuredClone(deps.settings) as Body;
  delete next.contexts[ctx].manualBot;
  const failed = publish(deps, next);
  if (failed) return failed;
  manualStoreFor(deps.config.dataFile).remove(ctx);
  return json(200, { ok: true, ctx, id: "manual", deleted: true });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/bots/manual", handle: (rc, deps) => read(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/manual/check", handle: (rc, deps) => check(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/manual/create", handle: (rc, deps) => create(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/manual/update", handle: (rc, deps) => update(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/manual/trade", handle: (rc, deps) => trade(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/manual/delete", handle: (rc, deps) => remove(rc, deps as Deps) },
];
