/**
 * Stop all bots, resume them, and the check of each account against the deal
 * book. See `runtime/bot-safety.ts`.
 *
 *   GET  /api/bots/safety          halted or not, open trades, positions no bot owns
 *   POST /api/bots/stop-all        { close?: boolean } no bot opens a new trade; with
 *                                  close, every open bot trade is closed at the market
 *   POST /api/bots/resume          bots go back to what each was doing
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { accounts, saveSettings, type ContextSettingsPublished } from "../../state/store.ts";
import { botsHalted, lastReconciliation, legBotTrades, scalperTrades } from "../../runtime/bot-safety.ts";
import { gridStoreFor, stopGrid } from "../../runtime/grid-runner.ts";
import { closeHedgeSteps, hedgeStoreFor } from "../../runtime/hedge-runner.ts";
import { closeDeal, dealIsOpen, dealStoreFor } from "../../runtime/deal-manager.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";
import { activityFor } from "../../runtime/activity.ts";
import { notifierFor } from "../../runtime/notifier.ts";

type Body = Record<string, any>;
type Deps = FamilyDeps & { readonly onSettingsPublished?: ContextSettingsPublished };

function parse(rc: RequestContext): Body {
  if (!rc.body) return {};
  try {
    const body = JSON.parse(rc.body);
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

function setHalted(deps: Deps, halted: boolean, now: number): Response | null {
  const next = structuredClone(deps.settings);
  if (halted) { next.botsHalted = true; next.botsHaltedAt = now; }
  else { delete next.botsHalted; delete next.botsHaltedAt; }
  try {
    saveSettings(deps.config.dataFile, next);
  } catch (error) {
    return json(500, { ok: false, error: `The settings could not be written: ${(error as Error).message}` });
  }
  for (const key of Object.keys(deps.settings)) delete deps.settings[key];
  Object.assign(deps.settings, next);
  return null;
}

function view(deps: Deps) {
  const store = dealStoreFor(deps.config.dataFile);
  const open = store.all().filter(dealIsOpen);
  const labels = new Map(accounts(deps.settings).map((row) => [row.contextId, row.label || row.id]));
  const check = lastReconciliation();
  return {
    halted: botsHalted(deps.settings),
    haltedAt: botsHalted(deps.settings) ? (deps.settings.botsHaltedAt ?? null) : null,
    openTrades: [
      ...open.map((deal) => ({ botId: deal.botId, ctx: deal.account ?? null, symbol: deal.symbol, side: deal.side, state: deal.state, kind: "averaging", closable: true })),
      // Grids' filled steps and the Hedge bot's open steps.
      ...legBotTrades(deps.config.dataFile).map((row) => ({ ...row, closable: true })),
      // The liquidation scalper's trades live in its own books; Stop all bots
      // halts it but cannot close them from here yet.
      ...Object.keys(deps.settings.contexts ?? {}).flatMap((ctx) => scalperTrades(deps.config.dataFile, ctx)
        .map((row) => ({ ...row, ctx, state: "open", kind: "liq-scalper", closable: false }))),
    ],
    unmanaged: check.unmanaged.map((row) => ({ ...row, account: labels.get(row.ctx) ?? row.ctx })),
    checkedAt: Object.values(check.checkedAt).reduce((a, b) => Math.max(a, b), 0) || null,
    failed: Object.entries(check.failed).map(([ctx, reason]) => ({ ctx, account: labels.get(ctx) ?? ctx, reason })),
  };
}

function read(_rc: RequestContext, deps: Deps): Response {
  return json(200, { ok: true, ...view(deps) });
}

async function stopAll(rc: RequestContext, deps: Deps): Promise<Response> {
  const body = parse(rc);
  const now = Date.now();
  const failed = setHalted(deps, true, now);
  if (failed) return failed;
  let closing = 0;
  if (body.close === true) {
    const store = dealStoreFor(deps.config.dataFile);
    for (const deal of store.all()) if (await closeDeal(deal.botId, store, now)) closing += 1;
    // A grid that holds anything stops and closes it; a hedge closes its steps
    // (never the trade it protects).
    const held = legBotTrades(deps.config.dataFile);
    const grids = gridStoreFor(deps.config.dataFile);
    for (const grid of grids.all()) {
      if (!["starting", "running", "attention"].includes(grid.state)) continue;
      // Holding something, or an entry still in flight that may fill: either way it stops and closes.
      const inFlight = (grid.seed && !grid.seed.done && !!grid.seed.clientId) || grid.cells.some((cell) => cell.state === "entering");
      if (!inFlight && !held.some((row) => row.kind === "grid" && row.botId === grid.id)) continue;
      stopGrid(grid, grids, now, "Stop all bots closed it.");
      closing += 1;
    }
    const hedges = hedgeStoreFor(deps.config.dataFile);
    for (const hedge of hedges.all()) {
      if (hedge.state !== "hedging") continue;
      closeHedgeSteps(hedge, hedges, now);
      closing += 1;
    }
  }
  const state = view(deps);
  // Trades this button cannot close are named, never counted as closed.
  const notClosed = body.close === true ? state.openTrades.filter((row) => !row.closable).length : 0;
  const said = body.close === true ? `Stop all bots was pressed. ${closing} trade${closing === 1 ? "" : "s"} closing.` : "Stop all bots was pressed. Open trades were left as they are.";
  activityFor(deps.config.dataFile).record("warn", said, now);
  void notifierFor(deps.config.dataFile).send(said).catch(() => {});
  return json(200, { ok: true, closing, notClosed, ...state });
}

function resume(_rc: RequestContext, deps: Deps): Response {
  const failed = setHalted(deps, false, Date.now());
  if (failed) return failed;
  activityFor(deps.config.dataFile).record("info", "Bots were allowed to trade again.");
  return json(200, { ok: true, ...view(deps) });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/bots/safety", handle: (rc, deps) => read(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/stop-all", handle: (rc, deps) => stopAll(rc, deps as Deps) },
  { method: "POST", path: "/api/bots/resume", handle: (rc, deps) => resume(rc, deps as Deps) },
];
