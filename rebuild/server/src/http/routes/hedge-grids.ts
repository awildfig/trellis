/**
 * The Hedge bot's and Grids' routes.
 *
 * Every answer is JSON. A refusal carries `ok: false` and an `error` sentence
 * written for the person reading the screen. The work itself is done by the
 * runners (`runtime/hedge-runner.ts`, `runtime/grid-runner.ts`); these routes
 * read their records, check a command is allowed by the state machines, and
 * write it down for the next round.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";
import { saveSettings } from "../../state/store.ts";
import { allowed } from "../../domain/lifecycle.ts";
import {
  HEDGE, HEDGE_LEG, combinedPct, hedgeConfigOf, hedgeConfigProblems, liveLegs, replayHedge,
  type HedgeConfig, type HedgeLeg, type HedgeRecord,
} from "../../domain/hedge-engine.ts";
import {
  GRID, GRID_CELL, gridTrailLines, gridProblems, readGridSpec, replayGrid, stopLines, suggestGrid,
  type Candle, type GridSpec,
} from "../../domain/grid-engine.ts";
import {
  HedgeCommandRefused, attachHedge, closeHedgeSteps, detachHedge, hedgeKey, hedgeRunnerActive, hedgeStoreFor, tickHedge,
} from "../../runtime/hedge-runner.ts";
import {
  gridRunnerActive, gridStoreFor, heldBySide, newGridRecord, restartGrid, stopGrid, tickGrid, type GridRecord,
} from "../../runtime/grid-runner.ts";
import { botsHalted } from "../../runtime/bot-safety.ts";
import { bybitCandles } from "../../runtime/backfill.ts";
import { dealIsOpen, dealStoreFor } from "../../runtime/deal-manager.ts";
import { cleanSymbol, TradeRefusal, type TradingDesk } from "../../trading/desk.ts";
import type { LegVenue } from "../../runtime/leg-venue.ts";

type Body = Record<string, any>;

class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function bodyOf(rc: RequestContext): Body {
  const raw = rc.body.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new Refused(400, "The request was not readable. Reload the page and try again.");
  }
}

function wrap(handler: (rc: RequestContext, deps: FamilyDeps, body: Body) => Promise<unknown> | unknown) {
  return async (rc: RequestContext, deps: FamilyDeps): Promise<Response> => {
    try {
      const body = rc.method === "POST" ? bodyOf(rc) : {};
      const value = await handler(rc, deps, body);
      return json(200, { ok: true, ...(value as object) });
    } catch (error) {
      if (error instanceof Refused) return json(error.status, { ok: false, error: error.message });
      if (error instanceof HedgeCommandRefused) return json(409, { ok: false, error: error.message });
      if (error instanceof TradeRefusal) return json(error.status, { ok: false, error: error.message });
      return json(502, { ok: false, error: `The exchange could not be reached or refused: ${(error as Error)?.message ?? String(error)}` });
    }
  };
}

function ctxOf(rc: RequestContext, body: Body, deps: FamilyDeps): string {
  const ctx = String(body.ctx ?? rc.url.searchParams.get("ctx") ?? "").trim();
  if (!ctx) throw new Refused(400, "Choose an account and market first.");
  if (!deps.settings.contexts?.[ctx]) throw new Refused(409, "That account or market is not on this desk anymore. Reload the page.");
  return ctx;
}

function symbolOf(value: unknown): string {
  const symbol = cleanSymbol(String(value ?? ""));
  if (!symbol) throw new Refused(400, "Type a pair, for example BTCUSDT.");
  return symbol;
}

function venueOf(deps: FamilyDeps, ctx: string): LegVenue {
  const venue = deps.trading?.legVenue(ctx) ?? null;
  if (!venue) {
    if (deps.trading?.gridVenue(ctx)) throw new Refused(409, "This exchange cannot hold a stop for one hedge step, so hedging here is not switched on.");
    throw new Refused(409, "Connect an exchange account on the Accounts screen first. The Hedge bot and Grids trade on it.");
  }
  return venue;
}

/** Grids also run on the exchanges in preview: they need resting limit orders only. */
function gridVenueOf(deps: FamilyDeps, ctx: string): LegVenue {
  const venue = deps.trading?.gridVenue(ctx) ?? null;
  if (!venue) throw new Refused(409, "Connect an account on the Accounts screen first. Grids trade on it.");
  return venue;
}

function publish(deps: FamilyDeps, next: Body): void {
  saveSettings(deps.config.dataFile, next as any);
  const live = deps.settings as Body;
  for (const key of Object.keys(live)) delete live[key];
  Object.assign(live, next);
}

/* --------------------------------------------------------------- prices */

const candleCache = new Map<string, { at: number; candles: Candle[] }>();

/** 30 days of 15-minute candles from Bybit's public prices, kept for ten minutes. */
async function history(symbol: string): Promise<Candle[]> {
  const hit = candleCache.get(symbol);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.candles;
  let candles: Candle[];
  try {
    candles = await bybitCandles(symbol, "linear", 30, Date.now());
  } catch (error) {
    throw new Refused(503, `Price history for ${symbol} could not be read from Bybit: ${(error as Error).message}`);
  }
  if (candles.length < 96) throw new Refused(503, `Bybit sent only ${candles.length} candles for ${symbol}, too few to test on.`);
  candleCache.set(symbol, { at: Date.now(), candles });
  return candles;
}

/* ---------------------------------------------------------------- hedge */

function hedgeConfig(settings: Body, ctx: string): HedgeConfig {
  return hedgeConfigOf(settings.contexts?.[ctx]?.hedge ?? settings.hedge);
}

function legView(leg: HedgeLeg) {
  return {
    id: leg.id, step: leg.level, state: leg.state, words: HEDGE_LEG.words[leg.state], qty: leg.qty, entry: leg.entry,
    stop: leg.stop, exit: leg.exit, pnl: leg.pnl, openedAt: leg.openedAt, closedAt: leg.closedAt, closedBy: leg.closedBy,
  };
}

async function hedgeView(record: HedgeRecord, cfg: HedgeConfig, venue: LegVenue | null) {
  let live: Record<string, unknown> | null = null;
  if (venue && record.state !== "off") {
    try {
      const [price, legs] = await Promise.all([venue.price(record.symbol), venue.legs(record.symbol)]);
      const main = record.mainSide ? legs.find((l) => l.side === record.mainSide) : null;
      live = {
        price,
        main: main ? { side: main.side, size: main.size, entry: main.avgPrice } : null,
        against: main ? Math.max(0, ((main.side === "long" ? main.avgPrice - price : price - main.avgPrice) / main.avgPrice) * 100) : null,
        togetherPct: main ? combinedPct(record, cfg, { size: main.size, entry: main.avgPrice }, price) : null,
      };
    } catch {
      live = null;
    }
  }
  return {
    symbol: record.symbol, state: record.state, words: HEDGE.words[record.state], mainSide: record.mainSide,
    steps: liveLegs(record).map(legView), closed: record.closed.slice(-10).reverse().map(legView),
    realized: record.realized, cycleRealized: record.cycleRealized, safeZone: record.safeZone, note: record.note,
    attachedAt: record.attachedAt, updatedAt: record.updatedAt, actions: allowed(HEDGE, record.state), live,
  };
}

/** The hedge settings in the words the screen uses. */
function configView(cfg: HedgeConfig) {
  return { ...cfg, problems: hedgeConfigProblems(cfg) };
}

async function hedgeStatus(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const cfg = hedgeConfig(deps.settings, ctx);
  const venue = deps.trading?.legVenue(ctx) ?? null;
  const records = hedgeStoreFor(deps.config.dataFile).all().filter((r) => r.ctx === ctx && (r.state !== "off" || r.closed.length));
  const reason = !hedgeRunnerActive
    ? "Bots are switched off on this install, so nothing would look after a hedge."
    : !venue ? (deps.trading?.gridVenue(ctx)
      ? "This exchange cannot hold a stop for one hedge step, so hedging here is not switched on."
      : "Connect an exchange account on the Accounts screen to start hedging.") : null;
  return {
    ctx, ready: reason === null, reason, config: configView(cfg),
    canTakeProfitOwnership: deps.trading?.botVenue(ctx)?.hedgeExitHandoff === true,
    hedges: await Promise.all(records.map((r) => hedgeView(r, cfg, venue))),
  };
}

function activeGridOn(deps: FamilyDeps, ctx: string, symbol: string): GridRecord | null {
  return gridStoreFor(deps.config.dataFile).all().find((g) => g.ctx === ctx && g.symbol === symbol && g.state !== "stopped" && g.state !== "deleted") ?? null;
}

async function hedgeAttach(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const symbol = symbolOf(body.symbol);
  if (!hedgeRunnerActive) throw new Refused(409, "Bots are switched off on this install, so nothing would look after this hedge.");
  const problems = hedgeConfigProblems(hedgeConfig(deps.settings, ctx));
  if (problems.length) throw new Refused(409, `Fix the hedge settings first: ${problems.join(" ")}`);
  if (activeGridOn(deps, ctx, symbol)) throw new Refused(409, `A grid is trading ${symbol} on this account. A grid needs its pair to itself, so stop the grid first.`);
  const venue = venueOf(deps, ctx);
  const store = hedgeStoreFor(deps.config.dataFile);
  const record = await attachHedge(ctx, symbol, venue, store, Date.now());
  return { hedge: await hedgeView(record, hedgeConfig(deps.settings, ctx), venue) };
}

function recordFor(deps: FamilyDeps, ctx: string, symbol: string): HedgeRecord {
  const record = hedgeStoreFor(deps.config.dataFile).get(hedgeKey(ctx, symbol));
  if (!record || record.state === "off") throw new Refused(404, `${symbol} is not being hedged on this account.`);
  return record;
}

async function hedgeDetach(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const record = recordFor(deps, ctx, symbolOf(body.symbol));
  detachHedge(record, hedgeStoreFor(deps.config.dataFile), Date.now());
  return { hedge: await hedgeView(record, hedgeConfig(deps.settings, ctx), null) };
}

async function hedgeCloseSteps(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const record = recordFor(deps, ctx, symbolOf(body.symbol));
  closeHedgeSteps(record, hedgeStoreFor(deps.config.dataFile), Date.now());
  return { hedge: await hedgeView(record, hedgeConfig(deps.settings, ctx), null) };
}

/** Run one round now: settles anything in flight and puts back any missing stop. */
async function hedgeCheckNow(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const record = recordFor(deps, ctx, symbolOf(body.symbol));
  const venue = venueOf(deps, ctx);
  const cfg = hedgeConfig(deps.settings, ctx);
  const report = await tickHedge(record, cfg, venue, hedgeStoreFor(deps.config.dataFile), Date.now(), () => botsHalted(deps.settings));
  return { done: report.actions, hedge: await hedgeView(record, cfg, venue) };
}

const HEDGE_FIELDS: Record<string, [number, number]> = {
  lockAt: [0.1, 100], lockGap: [0.05, 50], maxWithoutStop: [1, 100], minStep: [0, 100], safeZone: [0, 20],
  sharedTarget: [0, 50], trailAfter: [0, 100], trailStep: [0, 50],
};

/** Save the hedge settings for this market. */
function hedgeSettings(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const input = body.hedge && typeof body.hedge === "object" ? body.hedge : {};
  const current = hedgeConfig(deps.settings, ctx);
  const next: Body = { ...current };
  for (const [key, [lo, hi]] of Object.entries(HEDGE_FIELDS)) {
    if (input[key] === undefined) continue;
    const n = Number(input[key]);
    if (!Number.isFinite(n) || n < lo || n > hi) throw new Refused(400, `${key} must be between ${lo} and ${hi}.`);
    next[key] = n;
  }
  if (input.trail !== undefined) next.trail = Boolean(input.trail);
  if (input.autoAttach !== undefined) next.autoAttach = input.autoAttach === true;
  if (input.autoAttachPairs !== undefined) {
    if (!Array.isArray(input.autoAttachPairs) || input.autoAttachPairs.length > 12 || input.autoAttachPairs.some((pair: unknown) => typeof pair !== "string" || !/^[A-Z0-9]{2,20}USDT$/.test(pair))) {
      throw new Refused(400, "Enter up to 12 USDT perpetual pairs for automatic hedging.");
    }
    next.autoAttachPairs = input.autoAttachPairs;
  }
  if (input.takeProfitOwnership !== undefined) {
    if (input.takeProfitOwnership === true && deps.trading?.botVenue(ctx)?.hedgeExitHandoff !== true) throw new Refused(409, "This exchange cannot hand off the take-profit target.");
    next.takeProfitOwnership = input.takeProfitOwnership === true;
  }
  if (input.sharedTargetOf !== undefined) next.sharedTargetOf = input.sharedTargetOf === "main" ? "main" : "combined";
  if (input.levels !== undefined) {
    if (!Array.isArray(input.levels) || input.levels.length > 12) throw new Refused(400, "Use between 1 and 12 hedge steps.");
    next.levels = input.levels.map((l: any) => ({ distance: Number(l?.distance), size: Number(l?.size) }));
    if (next.levels.some((l: any) => !(l.distance > 0 && l.distance <= 90) || !(l.size > 0 && l.size <= 300))) {
      throw new Refused(400, "Each step needs a distance between 0 and 90% and a size between 0 and 300%.");
    }
  }
  const cfg = hedgeConfigOf(next);
  const problems = hedgeConfigProblems(cfg);
  if (problems.length) throw new Refused(400, problems.join(" "));
  const settings = structuredClone(deps.settings) as Body;
  settings.contexts[ctx] = { ...(settings.contexts[ctx] ?? {}), hedge: { ...cfg } };
  publish(deps, settings);
  return { config: configView(cfg) };
}

async function hedgeSimulate(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const symbol = symbolOf(body.symbol);
  const side = body.side === "short" ? "short" : "long";
  const cfg = hedgeConfig(deps.settings, ctx);
  const candles = await history(symbol);
  return { symbol, result: replayHedge(cfg, candles, side, Number(body.tradeUsdt) > 0 ? Number(body.tradeUsdt) : 1000) };
}

/* ---------------------------------------------------------------- grids */

function gridDefaults(settings: Body): Body {
  return settings.botConfigs?.grid?.defaults ?? {};
}

function gridView(record: GridRecord) {
  const held = heldBySide(record);
  return {
    id: record.id, name: record.name, symbol: record.symbol, state: record.state, words: GRID.words[record.state],
    spec: record.spec, lines: gridTrailLines(record.spec, record.trail), stops: stopLines(record.spec, record.trail), startPrice: record.startPrice,
    trips: record.trips, profit: record.profit, held, note: record.note, createdAt: record.createdAt, updatedAt: record.updatedAt,
    actions: allowed(GRID, record.state),
    cells: record.cells.map((c) => ({
      index: c.index, kind: c.kind, entry: c.entry, exit: c.exit, qty: c.qty, state: c.state, words: GRID_CELL.words[c.state],
      trips: c.trips, profit: c.profit, held: c.held,
    })),
  };
}

function gridList(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const venue = deps.trading?.gridVenue(ctx) ?? null;
  const reason = !gridRunnerActive
    ? "Bots are switched off on this install, so nothing would look after a grid."
    : !venue ? "Connect an exchange account on the Accounts screen to start a grid." : null;
  const grids = gridStoreFor(deps.config.dataFile).all().filter((g) => g.ctx === ctx && g.state !== "deleted")
    .sort((a, b) => b.createdAt - a.createdAt);
  return { ctx, ready: reason === null, reason, defaults: gridDefaults(deps.settings), grids: grids.map(gridView) };
}

async function gridPairs(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const desk: TradingDesk | undefined = deps.trading;
  if (!desk) return { pairs: [] };
  try {
    const rules = await desk.market("real").rules();
    const pairs = [...rules.values()]
      .map((r) => ({ pair: r.symbol, lev: r.maxLeverage, minQty: r.minQty, minNotional: r.minNotionalValue }))
      .sort((a, b) => a.pair.localeCompare(b.pair));
    return { ctx, pairs };
  } catch (error) {
    return { ctx, pairs: [], note: `The list of pairs could not be read from Bybit: ${(error as Error).message}` };
  }
}

function specFrom(body: Body, deps: FamilyDeps): GridSpec {
  const spec = readGridSpec(body.spec && typeof body.spec === "object" ? body.spec : body, gridDefaults(deps.settings));
  const problems = gridProblems(spec);
  if (problems.length) throw new Refused(400, problems.join(" "));
  return spec;
}

async function gridSuggest(rc: RequestContext, deps: FamilyDeps, body: Body) {
  ctxOf(rc, body, deps);
  const symbol = symbolOf(rc.url.searchParams.get("symbol") ?? body.symbol);
  const candles = await history(symbol);
  const spec = suggestGrid(symbol, candles, gridDefaults(deps.settings));
  if (!spec) throw new Refused(409, `Not enough recent prices for ${symbol} to suggest a range.`);
  return { spec, result: replayGrid(spec, candles), problems: gridProblems(spec) };
}

async function gridBacktest(rc: RequestContext, deps: FamilyDeps, body: Body) {
  ctxOf(rc, body, deps);
  const spec = specFrom(body, deps);
  return { spec, result: replayGrid(spec, await history(spec.symbol)) };
}

/** A grid needs its pair to itself: no other grid, hedge or bot deal on it. */
function refuseUnlessFree(deps: FamilyDeps, ctx: string, symbol: string): void {
  if (activeGridOn(deps, ctx, symbol)) throw new Refused(409, `A grid is already trading ${symbol} on this account. Stop it first.`);
  const hedge = hedgeStoreFor(deps.config.dataFile).get(hedgeKey(ctx, symbol));
  if (hedge && hedge.state !== "off") throw new Refused(409, `The Hedge bot is watching ${symbol} on this account. A grid needs its pair to itself, so stop hedging it first.`);
  const botDeal = dealStoreFor(deps.config.dataFile).all()
    .find((d) => dealIsOpen(d) && d.symbol === symbol && (d.account ?? ctx) === ctx);
  if (botDeal) throw new Refused(409, `A bot has a deal open on ${symbol} on this account. A grid needs its pair to itself, so grid another pair or wait for the deal to close.`);
}

/** ...and nothing open or resting on it at the exchange. */
async function refuseUnlessFlat(venue: LegVenue, symbol: string): Promise<void> {
  const [legs, orders] = await Promise.all([venue.legs(symbol), venue.openOrders(symbol)]);
  if (legs.length || orders.length) {
    throw new Refused(409, `${symbol} already has a trade or orders open on this account. A grid needs its pair to itself: close them first, or grid another pair.`);
  }
}

async function gridCreate(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const ctx = ctxOf(rc, body, deps);
  const spec = specFrom(body, deps);
  if (!gridRunnerActive) throw new Refused(409, "Bots are switched off on this install, so nothing would look after this grid.");
  const venue = gridVenueOf(deps, ctx);
  refuseUnlessFree(deps, ctx, spec.symbol);
  const rules = await venue.rules(spec.symbol);
  if (!rules) throw new Refused(400, `${spec.symbol} is not a pair this exchange trades.`);
  if (rules.maxLeverage && spec.leverage > rules.maxLeverage) throw new Refused(400, `${spec.symbol} allows at most ${rules.maxLeverage}x.`);
  await refuseUnlessFlat(venue, spec.symbol);
  // Asked again now that the exchange has answered: a second press may have started one meanwhile.
  refuseUnlessFree(deps, ctx, spec.symbol);
  const store = gridStoreFor(deps.config.dataFile);
  const now = Date.now();
  const record = newGridRecord(ctx, spec, String(body.name ?? "").trim().slice(0, 40), now);
  store.put(record.id, record);
  // The first round runs now so the answer says whether the orders went in.
  await tickGrid(record, venue, store, now, () => botsHalted(deps.settings)).catch(() => undefined);
  return { grid: gridView(record) };
}

function gridOf(rc: RequestContext, deps: FamilyDeps, body: Body): { ctx: string; record: GridRecord } {
  const ctx = ctxOf(rc, body, deps);
  const id = String(body.gridId ?? body.id ?? rc.url.searchParams.get("gridId") ?? "").trim();
  const record = gridStoreFor(deps.config.dataFile).get(id);
  if (!id || !record || record.ctx !== ctx || record.state === "deleted") throw new Refused(404, "That grid is not on this account. Reload the page.");
  return { ctx, record };
}

function refuseUnless(record: GridRecord, event: string, sentence: string): void {
  if (!allowed(GRID, record.state).includes(event as never)) throw new Refused(409, `${sentence} It is ${GRID.words[record.state]}.`);
}

function gridStop(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const { record } = gridOf(rc, deps, body);
  refuseUnless(record, "stop", "This grid cannot be stopped now.");
  stopGrid(record, gridStoreFor(deps.config.dataFile), Date.now(), "You stopped it. Its orders are cancelled and what it held is closed.");
  return { grid: gridView(record) };
}

async function gridRestart(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const { ctx, record } = gridOf(rc, deps, body);
  if (record.state !== "attention") refuseUnless(record, "restart", "This grid cannot be started again now.");
  if (record.state === "stopped") {
    // As strict as creating one: what it could not close last time may still be there.
    refuseUnlessFree(deps, ctx, record.symbol);
    await refuseUnlessFlat(gridVenueOf(deps, ctx), record.symbol);
    refuseUnlessFree(deps, ctx, record.symbol);
    refuseUnless(record, "restart", "This grid cannot be started again now.");
  }
  restartGrid(record, gridStoreFor(deps.config.dataFile), Date.now());
  return { grid: gridView(record) };
}

function gridDelete(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const { record } = gridOf(rc, deps, body);
  refuseUnless(record, "delete", "Stop the grid before deleting it.");
  gridStoreFor(deps.config.dataFile).remove(record.id);
  return { deleted: record.id };
}

/** Change a stopped grid's range or size before starting it again. */
function gridUpdate(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const { record } = gridOf(rc, deps, body);
  if (record.state !== "stopped") throw new Refused(409, `Stop the grid before changing it. It is ${GRID.words[record.state]}.`);
  const spec = specFrom({ ...record.spec, ...(body.spec ?? {}), symbol: record.symbol }, deps);
  record.spec = spec;
  if (typeof body.name === "string" && body.name.trim()) record.name = body.name.trim().slice(0, 40);
  record.updatedAt = Date.now();
  gridStoreFor(deps.config.dataFile).put(record.id, record);
  return { grid: gridView(record) };
}

function gridEditability(rc: RequestContext, deps: FamilyDeps, body: Body) {
  const { record } = gridOf(rc, deps, body);
  const editable = record.state === "stopped";
  return { editable, reason: editable ? "Stopped, so its range and size can be changed." : `Stop it first: it is ${GRID.words[record.state]}.` };
}

/* --------------------------------------------------------------- routes */

export const hedgeGridRoutes: readonly FamilyRoute[] = [
  { method: "GET", path: "/api/hedge-attach/status", handle: wrap(hedgeStatus) },
  { method: "GET", path: "/api/hedge-attach", handle: wrap(hedgeStatus) },
  { method: "POST", path: "/api/hedge-attach/attach", handle: wrap(hedgeAttach) },
  { method: "POST", path: "/api/hedge-attach/detach", handle: wrap(hedgeDetach) },
  { method: "POST", path: "/api/hedge-attach/close-tranches", handle: wrap(hedgeCloseSteps) },
  { method: "POST", path: "/api/hedge-attach/retry-stops", handle: wrap(hedgeCheckNow) },
  { method: "POST", path: "/api/hedge-attach/settings", handle: wrap(hedgeSettings) },
  { method: "POST", path: "/api/hedge/simulate", handle: wrap(hedgeSimulate) },
  { method: "GET", path: "/api/grids", handle: wrap(gridList) },
  { method: "GET", path: "/api/grids/pairs", handle: wrap(gridPairs) },
  { method: "GET", path: "/api/grids/suggest", handle: wrap(gridSuggest) },
  { method: "GET", path: "/api/grids/editability", handle: wrap(gridEditability) },
  { method: "POST", path: "/api/grids/backtest", handle: wrap(gridBacktest) },
  { method: "POST", path: "/api/grids/create", handle: wrap(gridCreate) },
  { method: "POST", path: "/api/grids/stop", handle: wrap(gridStop) },
  { method: "POST", path: "/api/grids/restart", handle: wrap(gridRestart) },
  { method: "POST", path: "/api/grids/delete", handle: wrap(gridDelete) },
  { method: "POST", path: "/api/grids/update", handle: wrap(gridUpdate) },
];
