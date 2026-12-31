/**
 * The Strategy builder and TradingView alerts.
 *
 * Strategies are saved by name in `settings.strategies[id] = { name, def,
 * updatedAt }`, apart from any market, so one strategy can serve bots on
 * several pairs. A bot uses one by setting "Opens a trade" to "When my
 * strategy's rules are met" (`startWhen: "rules"`, `strategyId`).
 *
 *   GET  /api/strategy                     saved strategies, the indicators a rule can use
 *   POST /api/strategy/save                { id?, name, def }
 *   POST /api/strategy/delete              { id }   refused while a bot uses it
 *   POST /api/strategy/check               { def, side, symbol }   the rules on live prices now
 *   POST /api/strategy/backtest            { def, side, settings } the rules and an averaging bot on past prices
 *
 *   GET  /api/bots/averaging/alerts        ?ctx&id  the bot's alert address, message and recent alerts
 *   POST /api/bots/averaging/alerts/rotate { ctx, id }  a new secret
 *   POST /api/bots/averaging/alerts/test   { ctx, id, action }  send the bot a test alert from the page
 *   POST /api/tv/<bot id>                  the TradingView webhook (open to the internet; the secret is the key)
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { saveSettings, type ContextSettingsPublished } from "../../state/store.ts";
import { indicators, timeframes } from "../../domain/indicators.ts";
import { computable } from "../../domain/indicator-math.ts";
import { isLiqIndicator } from "../../domain/liq-rules.ts";
import {
  MAX_STRATEGIES, OPERATORS, prepare, readCondition, sideMet, readyStrategy, strategiesOf, strategyById, strategyId, TF_MINUTES,
  timeframesOf, barsNeeded, usesLiquidations, validateStrategy, type Timeframe,
} from "../../domain/strategy.ts";
import { ALERT } from "../../domain/signal.ts";
import { AVERAGING_DEFAULT, applyAveragingDraft, validateAveraging } from "../../domain/averaging-bot.ts";
import { botStateOf } from "../../domain/lifecycle.ts";
import { bybitBars, type BarSource } from "../../runtime/candles.ts";
import { testStrategy } from "../../runtime/strategy-test.ts";
import { bybitFunding } from "../../runtime/funding.ts";
import { botsHalted } from "../../runtime/bot-safety.ts";
import { receiveAlert, signalStoreFor, startWhenOf } from "../../runtime/start-gate.ts";
import { dealIsOpen, dealStoreFor } from "../../runtime/deal-manager.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

type Body = Record<string, any>;
type Deps = FamilyDeps & { readonly onSettingsPublished?: ContextSettingsPublished };

const NAME_CAP = 48;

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
const barsOf = (deps: Deps): BarSource => deps.bars ?? bybitBars();

function publish(deps: Deps, next: Body): Response | null {
  try {
    saveSettings(deps.config.dataFile, next);
  } catch (error) {
    return json(500, { ok: false, error: `The settings could not be written: ${(error as Error).message}` });
  }
  const previous = deps.settings.contexts;
  for (const key of Object.keys(deps.settings)) delete (deps.settings as Body)[key];
  Object.assign(deps.settings, next);
  deps.onSettingsPublished?.(previous, deps.settings.contexts);
  return null;
}

/** Every averaging bot on the desk, with its market. */
function allBots(settings: Body): { ctx: string; id: string; bot: Body }[] {
  const out: { ctx: string; id: string; bot: Body }[] = [];
  for (const [ctx, context] of Object.entries((settings.contexts ?? {}) as Record<string, Body>)) {
    for (const [id, bot] of Object.entries((context?.averagingBots ?? {}) as Record<string, Body>)) out.push({ ctx, id, bot });
  }
  return out;
}

function usedBy(settings: Body, strategy: string) {
  return allBots(settings)
    .filter(({ bot }) => bot.settings?.startWhen === "rules" && bot.settings?.strategyId === strategy)
    .map(({ ctx, id, bot }) => ({ ctx, id, name: String(bot.name ?? id) }));
}

function pair(raw: unknown): { symbol: string; category: "linear" | "inverse" } | null {
  const symbol = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z0-9]{2,20}(USDT|USD)$/.test(symbol)) return null;
  return { symbol, category: /USD$/.test(symbol) && !/USDT$/.test(symbol) ? "inverse" : "linear" };
}

/* ---------------------------------------------------------------- strategies */

/** The indicators a rule can use, in catalogue order, with what the form needs. */
export function ruleIndicators() {
  return indicators.filter((item) => computable(item.id) || isLiqIndicator(item.id)).map((item: any) => ({
    id: item.id, name: item.name, cat: item.cat, unit: item.unit, defThreshold: item.defThreshold,
    groupLabel: item.groupLabel, event: item.event, params: item.params, what: item.edu?.what ?? "",
    ...(isLiqIndicator(item.id) ? { liq: true } : {}),
  }));
}

function list(_rc: RequestContext, deps: Deps): Response {
  return json(200, {
    ok: true,
    strategies: strategiesOf(deps.settings).map((s) => ({ ...s, usedBy: usedBy(deps.settings, s.id) })),
    indicators: ruleIndicators(),
    timeframes,
    operators: OPERATORS,
    limits: { strategies: MAX_STRATEGIES },
  });
}

function save(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, NAME_CAP);
  if (!name) return json(400, { ok: false, error: "Give the strategy a name.", field: "name" });
  const checked = validateStrategy(body.def);
  if (!checked.ok) return json(400, { ok: false, error: checked.errors[0], errors: checked.errors });
  const saved = strategiesOf(deps.settings);
  let id = typeof body.id === "string" && body.id ? body.id : "";
  if (id && !saved.some((s) => s.id === id)) return json(404, { ok: false, error: "That strategy is not on this desk anymore. Reload the page." });
  if (!id) {
    if (saved.length >= MAX_STRATEGIES) return json(409, { ok: false, error: `The desk keeps up to ${MAX_STRATEGIES} strategies. Delete one first.` });
    id = strategyId(name, saved.map((s) => s.id));
  }
  const next = structuredClone(deps.settings) as Body;
  next.strategies = { ...(next.strategies ?? {}), [id]: { name, def: checked.def, updatedAt: Date.now() } };
  const failed = publish(deps, next);
  if (failed) return failed;
  const strategy = strategyById(deps.settings, id)!;
  return json(200, { ok: true, strategy: { ...strategy, usedBy: usedBy(deps.settings, id) } });
}

function remove(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const id = String(body.id ?? "");
  if (!strategiesOf(deps.settings).some((s) => s.id === id)) return json(404, { ok: false, error: "That strategy is not on this desk anymore. Reload the page." });
  const users = usedBy(deps.settings, id);
  if (users.length) {
    return json(409, { ok: false, error: `${users.map((u) => u.name).join(", ")} ${users.length === 1 ? "uses" : "use"} this strategy. Point ${users.length === 1 ? "it" : "them"} at another strategy first.`, usedBy: users });
  }
  const next = structuredClone(deps.settings) as Body;
  delete next.strategies[id];
  const failed = publish(deps, next);
  if (failed) return failed;
  return json(200, { ok: true, id, deleted: true });
}

/** The draft's rules for one side, or a refusal. */
function sideRules(body: Body) {
  const checked = validateStrategy(body.def);
  if (!checked.ok) return { refusal: json(400, { ok: false, error: checked.errors[0], errors: checked.errors }) };
  const side: "long" | "short" = body.side === "short" ? "short" : "long";
  const groups = checked.def[side];
  if (!groups.length) return { refusal: json(400, { ok: false, error: `There are no ${side} rules to try. Add one, or switch to ${side === "long" ? "short" : "long"}.` }) };
  return { side, groups };
}

/** `POST /api/strategy/check`: each condition on live prices now, and when the rules were met lately. */
async function check(rc: RequestContext, deps: Deps): Promise<Response> {
  const body = parse(rc);
  if (!body) return badBody();
  const where = pair(body.symbol);
  if (!where) return json(400, { ok: false, error: "Choose a pair, such as BTCUSDT." });
  const rules = sideRules(body);
  if (rules.refusal) return rules.refusal;
  const now = Date.now();
  try {
    const frames: Partial<Record<Timeframe, any[]>> = {};
    for (const tf of timeframesOf(rules.groups)) {
      const count = barsNeeded(rules.groups, tf) + 200;
      frames[tf] = await barsOf(deps)(where.symbol, where.category, TF_MINUTES[tf], now - count * TF_MINUTES[tf] * 60_000, now);
    }
    const feed = usesLiquidations(rules.groups) ? deps.liquidations?.() ?? null : null;
    const prepared = prepare(rules.groups, frames, feed ? { prints: feed.recent(), symbol: where.symbol } : null);
    const base = timeframesOf(rules.groups)[0];
    const baseBars = base ? frames[base] ?? [] : [];
    // Judged at each close of the finest timeframe, on each timeframe's own candles.
    const fires = baseBars.map((bar) => sideMet(rules.groups, prepared, bar.t + TF_MINUTES[base] * 60_000));
    const recent = baseBars.slice(-200);
    return json(200, {
      ok: true, symbol: where.symbol, side: rules.side, at: now, base,
      met: sideMet(rules.groups, prepared, now),
      ...(usesLiquidations(rules.groups) && !feed ? { note: "The liquidation feed is switched off on this install, so liquidation rules read nothing." } : {}),
      conditions: rules.groups.flatMap((g, i) => g.conditions.map((c) => ({ group: i + 1, ...readCondition(c, prepared, now) }))),
      chart: recent.map((bar, k) => ({ t: bar.t, c: bar.c, fired: fires[baseBars.length - recent.length + k] })),
    });
  } catch (error) {
    return json(502, { ok: false, error: `Prices for ${where.symbol} could not be read: ${(error as Error).message}` });
  }
}

/** `POST /api/strategy/backtest`: the rules opening an averaging bot's trades on past prices. */
async function backtest(rc: RequestContext, deps: Deps): Promise<Response> {
  const body = parse(rc);
  if (!body) return badBody();
  const rules = sideRules(body);
  if (rules.refusal) return rules.refusal;
  if (usesLiquidations(rules.groups)) {
    return json(400, { ok: false, error: "Rules that read liquidations can't be tested on past prices: forced closes are only known while the feed runs. Use Check now instead." });
  }
  const settings = applyAveragingDraft(AVERAGING_DEFAULT, { ...(body.settings ?? {}), ...(body.symbol ? { symbol: body.symbol } : {}), side: rules.side, startWhen: "now" });
  const problems = validateAveraging(settings);
  if (problems.length) return json(400, { ok: false, error: problems[0].message, problems });
  try {
    const test = await testStrategy(settings, rules.groups, barsOf(deps), Date.now(), { funding: deps.funding ?? bybitFunding() });
    return json(200, { ok: true, settings, ...test });
  } catch (error) {
    return json(502, { ok: false, error: (error as Error).message });
  }
}

/* -------------------------------------------------------------------- alerts */

function findBot(deps: Deps, ctx: string, id: string) {
  const bot = deps.settings.contexts?.[ctx]?.averagingBots?.[id];
  return bot && typeof bot === "object" ? (bot as Body) : null;
}

/** Where TradingView should send alerts, and whether it can get there. */
function address(deps: Deps, id: string) {
  const publicOrigin = deps.config.publicOrigin;
  const origin = publicOrigin?.origin ?? null;
  const reachable = publicOrigin?.protocol === "https:" && !publicOrigin.port;
  return {
    url: `${origin ?? `http://${deps.config.host.includes(":") ? `[${deps.config.host}]` : deps.config.host}:${deps.config.port}`}/api/tv/${encodeURIComponent(id)}`,
    reachable,
    reach: reachable
      ? "Use this address from TradingView if your HTTPS server is publicly reachable."
      : "TradingView setup needs a public HTTPS address on port 443. Use server mode to keep the desk password-protected.",
  };
}

function alertsRead(rc: RequestContext, deps: Deps): Response {
  const ctx = rc.url.searchParams.get("ctx") ?? "";
  const id = rc.url.searchParams.get("id") ?? "";
  const bot = findBot(deps, ctx, id);
  if (!bot) return json(404, { ok: false, error: "There is no averaging bot with that id on this market." });
  const store = signalStoreFor(deps.config.dataFile);
  const secret = store.secret(id);
  const settings = applyAveragingDraft(AVERAGING_DEFAULT, bot.settings);
  const command = (action: string, fields: Body = {}) => JSON.stringify({ secret, action, symbol: settings.symbol, alertId: `{{timenow}}:${action}`, ...fields });
  const twoWay = settings.side === "both" && startWhenOf(settings) === "alert";
  return json(200, {
    ok: true, ctx, id, startWhen: startWhenOf(settings), ...address(deps, id),
    messages: {
      open: twoWay ? command("open", { direction: "long" }) : JSON.stringify({ secret, action: "open" }),
      close: twoWay ? command("close") : JSON.stringify({ secret, action: "close" }),
      strategy: twoWay ? command("{{strategy.order.action}}", { symbol: "{{ticker}}" }) : `{"secret": "${secret}", "action": "{{strategy.order.action}}", "symbol": "{{ticker}}"}`,
    },
    ...(startWhenOf(settings) === "alert" ? { pausedByAlert: store.paused(id), commands: {
      pause: command("pause"), resume: command("resume"), closeAll: command("close-all"),
      ...(settings.orders === 1 ? { sizedOpen: command("open", { firstOrderPct: settings.firstOrderPct, ...(twoWay ? { direction: "long" } : {}) }) } : {}),
      ...(settings.trailingTpPct === 0 && settings.targetMode !== "atr" ? { setTakeProfit: command("set-exits", { tpPct: settings.tpPct }) } : {}),
      ...(twoWay ? { openShort: command("open", { direction: "short", alertId: "{{timenow}}:open-short" }),
        reverseLong: command("reverse", { direction: "long", alertId: "{{timenow}}:reverse-long" }),
        reverseShort: command("reverse", { direction: "short", alertId: "{{timenow}}:reverse-short" }) } : {}),
    } } : {}),
    alerts: store.alerts(id).reverse().map((a) => ({ ...a, words: ALERT.words[a.state] })),
  });
}

function alertsRotate(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const id = String(body.id ?? "");
  if (!findBot(deps, String(body.ctx ?? ""), id)) return json(404, { ok: false, error: "There is no averaging bot with that id on this market." });
  signalStoreFor(deps.config.dataFile).rotate(id);
  return json(200, { ok: true, id, rotated: true });
}

function alertBot(deps: Deps, id: string) {
  const matches = allBots(deps.settings).filter((b) => b.id === id && b.bot && typeof b.bot === "object");
  if (matches.length !== 1) return null;
  const [found] = matches;
  const state = botStateOf({ created: true, enabled: found.bot.enabled, state: found.bot.state });
  const record = dealStoreFor(deps.config.dataFile).get(id);
  return {
    id, account: found.ctx, running: state === "running" && !botsHalted(deps.settings),
    hasTrade: dealIsOpen(record),
    ...(record ? { deal: { seq: record.seq, side: record.side, account: record.account, symbol: record.symbol, leverage: record.leverage,
      earlyTargetPct: Math.max(0, ...(record.splitExits?.levels ?? []).map((level) => level.pct)) } } : {}),
    settings: applyAveragingDraft(AVERAGING_DEFAULT, found.bot.settings),
  };
}

/** `POST /api/bots/averaging/alerts/test`: check alert parsing and local history without queuing a trade. */
function alertsTest(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return badBody();
  const id = String(body.id ?? "");
  if (!findBot(deps, String(body.ctx ?? ""), id)) return json(404, { ok: false, error: "There is no averaging bot with that id on this market." });
  const store = signalStoreFor(deps.config.dataFile);
  const action = body.action === "close" ? "close" : "open";
  const bot = alertBot(deps, id);
  const now = Date.now();
  const direction = body.direction === "short" ? "short" : "long";
  const command = bot?.settings.side === "both" ? { symbol: bot.settings.symbol, alertId: `test:${now}`, direction } : {};
  const answer = receiveAlert(store, bot, id, { secret: store.secret(id), action, ...command }, now, true);
  return json(answer.status, answer.body);
}

/** `POST /api/tv/<bot id>`: TradingView's webhook. */
export function tvWebhook(rc: RequestContext, deps: FamilyDeps): Response {
  const id = decodeURIComponent(rc.url.pathname.slice("/api/tv/".length));
  let body: Body = {};
  try {
    const parsed = JSON.parse(rc.body || "{}");
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    body = {};
  }
  const answer = receiveAlert(signalStoreFor(deps.config.dataFile), alertBot(deps as Deps, id), id, body, Date.now());
  return json(answer.status, answer.body);
}

/** Forget a deleted bot's secret and alerts. */
export function forgetBotAlerts(dataFile: string, id: string): void {
  signalStoreFor(dataFile).forget(id);
}

/** The latest rules check for a bot, from the runner's gate. */
export function startView(deps: FamilyDeps, id: string, settings: Body) {
  const mode = startWhenOf(settings);
  if (mode === "now") return { mode, words: "Straight away" };
  if (mode === "alert") return { mode, words: "When a TradingView alert arrives" };
  if (mode === "liquidation") return { mode, words: "After a burst of forced closes", liquidation: deps.startGate?.liquidationReading?.(id) ?? null };
  if (mode === "bands") return { mode, words: "After a burst of forced closes past the liquidation band", liquidation: deps.startGate?.liquidationReading?.(id) ?? null };
  if (mode === "qfl" || mode === "resistance") return { mode, words: mode === "qfl" ? "When a candle reclaims support" : "When a candle rejects resistance", reading: deps.startGate?.reading(id) ?? null };
  const strategy = strategyById(deps.settings, settings.strategyId);
  return { mode, words: "When the strategy's rules are met", strategy: strategy ? { id: strategy.id, name: strategy.name, ready: readyStrategy(strategy.id) !== null } : null, reading: deps.startGate?.reading(id) ?? null };
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/strategy", handle: (rc, deps) => list(rc, deps as Deps) },
  { method: "POST", path: "/api/strategy/save", handle: (rc, deps) => save(rc, deps as Deps) },
  { method: "POST", path: "/api/strategy/delete", handle: (rc, deps) => remove(rc, deps as Deps) },
  { method: "POST", path: "/api/strategy/check", handle: (rc, deps) => check(rc, deps as Deps) },
  { method: "POST", path: "/api/strategy/backtest", handle: (rc, deps) => backtest(rc, deps as Deps) },
  { method: "GET", path: "/api/bots/averaging/alerts", handle: (rc, deps) => alertsRead(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/alerts/rotate", handle: (rc, deps) => alertsRotate(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/averaging/alerts/test", handle: (rc, deps) => alertsTest(rc, deps as Deps) },
];
