/**
 * Averaging bots: starters with real backfilled results, and create, change,
 * switch on and off, delete, and "test these settings on real prices".
 *
 * A market can hold any number of averaging bots, one per pair or more. They
 * live in `contexts[ctx].averagingBots[id]` as `{ name, state, enabled,
 * starter, settings }`, and move through the bot machine in
 * `domain/lifecycle.ts` like every other bot.
 */

import { liqFeedFacts } from "../../feed/liq.ts";
import { botBands } from "../../runtime/bot-bands.ts";
import { randomBytes } from "node:crypto";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import { accounts, saveSettings, type ContextSettingsPublished } from "../../state/store.ts";
import { openDeals } from "../../state/deals.ts";
import {
  AVERAGING_DEFAULT, AVERAGING_FIELDS, AVERAGING_GROUPS, STARTERS, applyAveragingDraft, averagingNeedsAtr, averagingSplits, starterSettings,
  summariseAveraging, validateAveraging, type AveragingSettings,
} from "../../domain/averaging-bot.ts";
import { BOT, allowed, botStateOf, step, TransitionRefused, type BotEvent } from "../../domain/lifecycle.ts";
import { backfill, backfillNow, BACKFILL_DAYS, CANDLE_MINUTES } from "../../runtime/backfill.ts";
import { type Check } from "./bot-builder.ts";
import { runnerActive } from "../../runtime/bot-runner.ts";
import { botsHalted } from "../../runtime/bot-safety.ts";
import { averagingAtrUnavailable, closeDeal, dealIsOpen, dealStoreFor, fundingOffsetUnavailable, splitTakeProfitUnavailable } from "../../runtime/deal-manager.ts";
import { DEAL } from "../../domain/lifecycle.ts";
import { SPLIT } from "../../domain/manual-bot.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";
import { READY_STRATEGIES, strategiesOf, strategyById } from "../../domain/strategy.ts";
import { forgetBotAlerts, startView } from "./strategy.ts";
import { testStrategy } from "../../runtime/strategy-test.ts";
import { bybitBars } from "../../runtime/candles.ts";
import { bybitFunding } from "../../runtime/funding.ts";

type Body = Record<string, any>;
type Deps = FamilyDeps & { readonly onSettingsPublished?: ContextSettingsPublished };

const NAME_CAP = 48;
const MAX_BOTS = 50;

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

const badBody = () => json(400, { ok: false, error: "The request was not readable. Reload the page and try again." });

function scope(deps: Deps, raw: unknown): string | Response {
  const ctx = typeof raw === "string" ? raw.trim() : "";
  if (!ctx) return json(400, { ok: false, error: "Choose an account and market first." });
  if (!deps.settings.contexts?.[ctx]) return json(409, { ok: false, error: "That account or market is not on this desk anymore. Reload the page." });
  return ctx;
}

function botsIn(context: Body | undefined): Record<string, Body> {
  const bots = context?.averagingBots;
  return bots && typeof bots === "object" && !Array.isArray(bots) ? bots : {};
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

function problems(settings: AveragingSettings, deps?: Deps): Response | null {
  const list = validateAveraging(settings);
  if (deps && settings.startWhen === "rules" && settings.strategyId && !strategyById(deps.settings, settings.strategyId)) {
    list.push({ path: "strategyId", message: "That strategy is not on this desk anymore. Choose another." });
  }
  if (!list.length) return null;
  return json(400, { ok: false, error: list.length === 1 ? list[0].message : `${list.length} settings need a look: ${list[0].message}`, problems: list });
}

export function averagingChecks(deps: Deps, ctx: string, settings: AveragingSettings): Check[] {
  const list: Check[] = [];
  const account = accounts(deps.settings).find((row) => row.contextId === ctx);
  const keys = deps.execution?.hasStoredAccountKeysForContext(ctx) ?? false;
  list.push(account && keys
    ? { id: "account", ok: true, title: "Exchange account connected", detail: `${account.label || account.id} is connected and its key is stored.` }
    : { id: "account", ok: false, title: "Exchange account connected", detail: "This market has no exchange key stored, so the bot has nothing to trade with.",
        fix: { label: "Connect an account", href: "#/accounts" } });
  const issues = validateAveraging(settings);
  list.push(issues.length
    ? { id: "settings", ok: false, title: "Settings make sense", detail: issues.map((issue) => issue.message).join(" ") }
    : { id: "settings", ok: true, title: "Settings make sense", detail: "Every setting is inside its limits." });
  const market = ctx.slice(ctx.lastIndexOf(":") + 1);
  const wanted = settings.category === "inverse" ? "inverse" : "futures";
  list.push(market === wanted || (wanted === "futures" && market !== "inverse" && market !== "spot")
    ? { id: "market", ok: true, title: "Right market", detail: settings.category === "inverse" ? "Coin-margined contract." : "USDT perpetual." }
    : { id: "market", ok: false, title: "Right market",
        detail: settings.category === "inverse" ? `${settings.symbol} is a coin-margined contract. Create this bot on the account's coin-margined market.` : `${settings.symbol} trades on the USDT market.` });
  list.push({ id: "margin", ok: true, title: "Margin follows your account",
    detail: `Bybit sets margin mode for the whole account, so the bot trades with whatever the account uses. This bot is set up for ${settings.marginMode} margin; if the account differs, the bot's page says so.` });
  if (settings.startWhen === "bands") {
    const bands = botBands();
    list.push(bands && bands.enabled
      ? { id: "bands", ok: true, title: "Liquidation bands on",
          detail: `Works out ${settings.symbol}'s band from ${settings.bandLookbackDays} ${settings.bandLookbackDays === 1 ? "day" : "days"} of ${settings.bandTimeframe} candles on Bybit, and trades only when the forced closes happen ${settings.side === "short" ? "above" : "below"} it. The band is ready a minute or two after the bot is switched on.` }
      : { id: "bands", ok: false, title: "Liquidation bands on",
          detail: "Bands are switched off on this install, so this bot would never open a trade. Start Trellis without TRELLIS_OFFLINE or TRELLIS_BANDS=0." });
  }
  if (settings.startWhen === "liquidation" || settings.startWhen === "bands") {
    const feed = liqFeedFacts();
    const health = feed?.health ?? null;
    list.push(feed
      ? { id: "start", ok: true, title: "Liquidation feed on",
          detail: `Opens a trade after at least ${Math.round(settings.liqMinUsd).toLocaleString("en-US")} USD of ${settings.side} positions on ${settings.symbol} are forcibly closed within ${settings.liqWindowSec} seconds.${health && health !== "live" ? " The feed is connecting; the bot waits until it is live." : ""}` }
      : { id: "start", ok: false, title: "Liquidation feed on",
          detail: "The liquidation feed is switched off on this install, so this bot would never open a trade. Start Trellis without TRELLIS_OFFLINE or TRELLIS_LIQ_FEED=0." });
  }
  if (settings.startWhen === "rules") {
    const strategy = strategyById(deps.settings, settings.strategyId);
    const both = settings.side === "both";
    const missing = !strategy ? null : (both ? ["long", "short"] as const : [settings.side as "long" | "short"]).find((side) => !strategy.def[side]?.length) ?? null;
    list.push(strategy && !missing
      ? { id: "start", ok: true, title: "Strategy ready", detail: `Opens a trade when "${strategy.name}" has a ${both ? "long or short" : settings.side} rule met on ${settings.symbol}.` }
      : { id: "start", ok: false, title: "Strategy ready",
          detail: strategy ? `"${strategy.name}" has no ${missing} rules, so this bot would ${both ? "only trade one way" : "never open a trade"}.` : "Choose a saved strategy, or build one in the Strategy builder.",
          fix: { label: "Open the Strategy builder", href: "#/strategies" } });
  }
  if (botsHalted(deps.settings)) {
    list.push({ id: "halt", ok: false, title: "Bots are not stopped", detail: "All bots were stopped. Press Resume bots on My bots first." });
  }
  if (settings.stopPct > 0 && settings.stopType === "limit") {
    list.push({ id: "stop", ok: false, title: "Stop can be placed",
      detail: "This bot was saved with a stop-limit stop, which Trellis no longer offers. Save the bot again to use a market stop." });
  }
  const venue = runnerActive && account && keys ? (deps.trading?.botVenue(ctx) ?? null) : null;
  if (averagingSplits(settings).length && (venue?.splitTakeProfit !== true || !venue.lookupSplit || settings.category !== "linear")) {
    list.push({ id: "split", ok: false, title: "Split take profit can be placed", detail: splitTakeProfitUnavailable });
  }
  if (averagingNeedsAtr(settings) && (!venue?.atrPct || settings.category !== "linear")) {
    list.push({ id: "atr", ok: false, title: "ATR can be read", detail: averagingAtrUnavailable });
  }
  if (settings.fundingOffset === "actual" && (!venue?.settledFunding || settings.category !== "linear")) {
    list.push({ id: "funding", ok: false, title: "Funding can be read", detail: fundingOffsetUnavailable });
  }
  list.push(!runnerActive
    ? { id: "orders", ok: false, title: "Orders are managed on the exchange",
        detail: "The desk's bot runner is not on, so nothing would look after this bot's orders. Start Trellis normally (bots are only off when TRELLIS_BOTS=0)." }
    : account && keys && !venue
    ? { id: "orders", ok: false, title: "Orders are managed on the exchange",
        detail: "Bots can trade on Bybit accounts so far. This account's exchange is not ready for bots yet." }
    : { id: "orders", ok: true, title: "Orders are managed on the exchange", detail: "The stop and target sit on the position on the exchange, and the next averaging orders rest there, re-placed after every fill." });
  return list;
}

function view(deps: Deps, ctx: string, id: string, bot: Body) {
  const settings = applyAveragingDraft(AVERAGING_DEFAULT, bot.settings);
  const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
  return {
    id, ctx, type: "averaging", name: bot.name, starter: bot.starter ?? null,
    state, stateWords: BOT.words[state], actions: allowed(BOT, state), enabled: state === "running",
    settings, summary: summariseAveraging(settings), problems: validateAveraging(settings),
    checks: averagingChecks(deps, ctx, settings),
    start: startView(deps, id, settings),
    deal: dealView(deps, id, settings),
  };
}

/** Where the bot's current deal is, in words, from the deal store. */
/** Said when the account's margin mode is not the one the bot was set up with. */
function marginNote(account: "isolated" | "cross" | undefined, wanted: "isolated" | "cross"): string | null {
  if (!account || account === wanted) return null;
  return account === "cross"
    ? "Your Bybit account uses cross margin, so this bot trades with cross margin too: a losing trade can draw on the whole balance. Margin mode is set for the whole account on Bybit."
    : "Your Bybit account uses isolated margin, so this bot trades with isolated margin too. Margin mode is set for the whole account on Bybit.";
}

function dealView(deps: Deps, id: string, settings: AveragingSettings) {
  const record = dealStoreFor(deps.config.dataFile).get(id);
  if (!record) return null;
  return {
    state: record.state, words: DEAL.words[record.state], open: dealIsOpen(record),
    number: record.seq, ordersFilled: record.filled, trades: record.doneTrades,
    note: [record.note, marginNote(record.marginMode, settings.marginMode)].filter(Boolean).join(" ") || null,
    ...(record.funding ? { fundingReceived: record.funding.received } : {}),
    ...(record.splitExits ? { splitNote: record.splitExits.note ?? null, splitExits: record.splitExits.levels.map((level) => ({
      pct: level.pct, share: level.share, state: level.state, words: SPLIT.words[level.state], price: level.order?.price ?? null,
      filledQty: level.done + (level.order?.filled ?? 0),
    })) } : {}),
    since: record.history.at(-1)?.at ?? record.updatedAt,
  };
}

/* -------------------------------------------------------------------------- */

/** `GET /api/bots/averaging?ctx=`: the form, the starters with real results, and this market's averaging bots. */
function read(rc: RequestContext, deps: Deps): Response {
  const wantResults = rc.url.searchParams.get("results") !== "0";
  const starters = STARTERS.map((starter) => ({
    id: starter.id, name: starter.name, note: starter.note, settings: starter.settings,
    summary: summariseAveraging(starter.settings),
    backfill: wantResults ? backfillNow(deps.config.dataFile, starter.settings) : null,
  }));
  const ctx = rc.url.searchParams.get("ctx") ?? "";
  const context = deps.settings.contexts?.[ctx];
  const bots = context ? Object.entries(botsIn(context)).map(([id, bot]) => view(deps, ctx, id, bot)) : [];
  return json(200, {
    ok: true, ctx: context ? ctx : null,
    groups: AVERAGING_GROUPS, fields: fieldsFor(deps), defaults: AVERAGING_DEFAULT,
    history: { days: BACKFILL_DAYS, candleMinutes: CANDLE_MINUTES, source: "Bybit" },
    starters, bots,
  });
}

/** The form's fields, with the saved strategies as the strategy choices. */
function fieldsFor(deps: Deps) {
  const saved = [...strategiesOf(deps.settings), ...READY_STRATEGIES].map((s) => ({ value: s.id, label: s.name }));
  const choices = [{ value: "", label: "Choose a strategy" }, ...saved];
  return AVERAGING_FIELDS.map((field) => (field.path === "strategyId" ? { ...field, options: choices } : field));
}

/** `POST /api/bots/averaging/test`: `{ settings }`, replayed over real prices. */
async function test(rc: RequestContext, deps: Deps): Promise<Response> {
  const body = parse(rc);
  if (!body) return badBody();
  if (!body.settings || typeof body.settings !== "object") return json(400, { ok: false, error: "Send the settings to test." });
  const settings = applyAveragingDraft(AVERAGING_DEFAULT, body.settings);
  const refused = problems(settings);
  if (refused) return refused;
  if (settings.startWhen === "rules") {
    // Trades open only where the strategy's rules were met, so the replay reads them too.
    const strategy = strategyById(deps.settings, settings.strategyId);
    const both = settings.side === "both";
    if (!strategy) return json(400, { ok: false, error: "Choose a saved strategy to test." });
    if (!(both ? [...strategy.def.long, ...strategy.def.short] : strategy.def[settings.side as "long" | "short"] ?? []).length) {
      return json(400, { ok: false, error: `"${strategy.name}" has no ${both ? "" : `${settings.side} `}rules to test.` });
    }
    try {
      const run = await testStrategy(settings, strategy.def, deps.bars ?? bybitBars(), Date.now(), { funding: deps.funding ?? bybitFunding() });
      const backfillResult = { ok: true, at: Date.now(), result: run.result };
      return json(200, { ok: true, backfill: backfillResult, summary: summariseAveraging(settings), signals: run.signals, base: run.base });
    } catch (error) {
      return json(502, { ok: false, error: (error as Error).message, summary: summariseAveraging(settings) });
    }
  }
  const result = await backfill(deps.config.dataFile, settings, { refresh: body.refresh === true });
  const note = settings.startWhen === "alert"
    ? "Alerts can't be replayed on past prices, so this shows the bot opening a trade whenever it is free. Your alerts decide how often it really trades."
    : settings.startWhen === "liquidation" || settings.startWhen === "bands"
    ? "Past forced closes can't be replayed, so this shows the bot opening a trade whenever it is free. In real trading it waits for a burst, so it trades less often."
    : undefined;
  return json(result.ok ? 200 : 502, { ok: result.ok, error: result.error, backfill: result, summary: summariseAveraging(settings), note });
}

/** `POST /api/bots/averaging/check`: checks and figures for a draft, nothing saved. */
function check(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const ctx = scope(deps, body.ctx);
  if (typeof ctx !== "string") return ctx;
  const base = (body.starter && starterSettings(String(body.starter))) || AVERAGING_DEFAULT;
  const settings = applyAveragingDraft(base, body.settings);
  const list = averagingChecks(deps, ctx, settings);
  return json(200, { ok: true, ctx, ready: list.every((c) => c.ok), checks: list, problems: validateAveraging(settings), summary: summariseAveraging(settings), settings });
}

/** `POST /api/bots/averaging/create`: `{ ctx, starter?, name?, settings? }`, always switched off. */
function create(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  if (accounts(deps.settings).length === 0) {
    return json(400, { ok: false, error: "No exchange account is connected, so nothing can be traded yet. Connect your exchange API key under Accounts." });
  }
  const ctx = scope(deps, body.ctx);
  if (typeof ctx !== "string") return ctx;
  const starter = body.starter ? STARTERS.find((item) => item.id === body.starter) : null;
  if (body.starter && !starter) return json(400, { ok: false, error: "That starter bot is not on this desk." });
  const settings = applyAveragingDraft(starter ? starter.settings : AVERAGING_DEFAULT, body.settings);
  const refused = problems(settings, deps);
  if (refused) return refused;
  const next = structuredClone(deps.settings);
  const context = next.contexts[ctx];
  const bots = { ...botsIn(context) };
  if (Object.keys(bots).length >= MAX_BOTS) return json(409, { ok: false, error: `A market can hold ${MAX_BOTS} averaging bots.` });
  const id = `avg-${randomBytes(4).toString("hex")}`;
  const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, NAME_CAP) || starter?.name || `${settings.symbol} averager`;
  const state = step(BOT, "none", "create");
  bots[id] = { name, state, enabled: false, starter: starter?.id ?? null, settings, createdAt: Date.now() };
  context.averagingBots = bots;
  const failed = publish(deps, next);
  if (failed) return failed;
  return json(200, { ok: true, ...view(deps, ctx, id, bots[id]) });
}

/** `POST /api/bots/averaging/update`: `{ ctx, id, name?, settings?, enabled? }`. */
function update(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const ctx = scope(deps, body.ctx);
  if (typeof ctx !== "string") return ctx;
  const id = String(body.id ?? "");
  const current = botsIn(deps.settings.contexts[ctx])[id];
  if (!current) return json(404, { ok: false, error: "There is no averaging bot with that id on this market." });
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return json(400, { ok: false, error: "enabled must be true or false" });

  const next = structuredClone(deps.settings);
  const bot = next.contexts[ctx].averagingBots[id];
  let settings = applyAveragingDraft(AVERAGING_DEFAULT, bot.settings);
  if (body.settings !== undefined) {
    settings = applyAveragingDraft(settings, body.settings);
    const refused = problems(settings, deps);
    if (refused) return refused;
    bot.settings = settings;
  }
  if (body.name !== undefined) {
    const name = String(body.name).replace(/\s+/g, " ").trim().slice(0, NAME_CAP);
    if (!name) return json(400, { ok: false, error: "Give the bot a name." });
    bot.name = name;
  }
  if (typeof body.enabled === "boolean") {
    const from = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
    const event: BotEvent | null = body.enabled
      ? (from === "paused" ? "resume" : from === "running" ? null : "start")
      : (from === "running" ? "pause" : null);
    if (event) {
      let to;
      try {
        to = step(BOT, from, event);
      } catch (error) {
        if (error instanceof TransitionRefused) return json(409, { ok: false, error: `This bot is ${BOT.words[from]}, so it cannot be ${body.enabled ? "switched on" : "paused"} right now.`, state: from });
        throw error;
      }
      if (to === "running") {
        const list = averagingChecks(deps, ctx, settings);
        const failing = list.filter((c) => !c.ok);
        if (failing.length) {
          return json(409, {
            ok: false, checks: list, state: from,
            error: `Not switched on: ${failing.map((c) => c.title.toLowerCase()).join(", ")} ${failing.length === 1 ? "is" : "are"} not ready yet.`,
          });
        }
      }
      bot.state = to;
      bot.enabled = to === "running";
    }
  }
  const failed = publish(deps, next);
  if (failed) return failed;
  return json(200, { ok: true, ...view(deps, ctx, id, bot) });
}

/**
 * `POST /api/bots/averaging/close`: `{ ctx, id }`. Close the bot's open trade
 * at the market now. The bot keeps its switch: a running bot opens its next
 * trade after its cooldown, so pause it first to stay out.
 */
async function closeTrade(rc: RequestContext, deps: Deps): Promise<Response> {
  const body = parse(rc);
  if (!body) return badBody();
  const ctx = scope(deps, body.ctx);
  if (typeof ctx !== "string") return ctx;
  const id = String(body.id ?? "");
  const bot = botsIn(deps.settings.contexts[ctx])[id];
  if (!bot) return json(404, { ok: false, error: "There is no averaging bot with that id on this market." });
  const store = dealStoreFor(deps.config.dataFile);
  const record = store.get(id);
  if (!record || !dealIsOpen(record)) return json(409, { ok: false, error: "This bot has no trade open right now." });
  if (record.state === "closing") return json(200, { ok: true, id, state: "closing", note: "The trade is already closing." });
  const asked = await closeDeal(id, store, Date.now());
  if (!asked) return json(409, { ok: false, error: `The trade is ${DEAL.words[record.state]}, so it cannot be closed right now.` });
  return json(200, { ok: true, id, state: store.get(id)?.state ?? "closing" });
}

/** `POST /api/bots/averaging/delete`: `{ ctx, id }`. Off or paused, with no open trades. */
function remove(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const ctx = scope(deps, body.ctx);
  if (typeof ctx !== "string") return ctx;
  const id = String(body.id ?? "");
  const bot = botsIn(deps.settings.contexts[ctx])[id];
  if (!bot) return json(404, { ok: false, error: "There is no averaging bot with that id on this market." });
  const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
  try {
    step(BOT, state, "delete");
  } catch {
    return json(409, { ok: false, error: state === "running" ? "Switch the bot off before deleting it." : `This bot is ${BOT.words[state]}, so it cannot be deleted right now.` });
  }
  if (dealIsOpen(dealStoreFor(deps.config.dataFile).get(id))) {
    return json(409, { ok: false, error: "This bot still has a trade open on the exchange. Wait for it to close, then delete it." });
  }
  const open = openDeals(deps.config.dataFile, ctx).filter((row) => row.botId === id);
  if (open.length) return json(409, { ok: false, error: `This bot still has ${open.length} open ${open.length === 1 ? "trade" : "trades"}. Close ${open.length === 1 ? "it" : "them"} first, then delete it.` });
  const next = structuredClone(deps.settings);
  delete next.contexts[ctx].averagingBots[id];
  const failed = publish(deps, next);
  if (failed) return failed;
  forgetBotAlerts(deps.config.dataFile, id);
  return json(200, { ok: true, ctx, id, deleted: true });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/bots/averaging", handle: (rc, deps) => read(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/test", handle: (rc, deps) => test(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/check", handle: (rc, deps) => check(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/create", handle: (rc, deps) => create(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/update", handle: (rc, deps) => update(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/close", handle: (rc, deps) => closeTrade(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/delete", handle: (rc, deps) => remove(rc, deps as Deps) },
];
