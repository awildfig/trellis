/**
 * Route dispatch.
 *
 * One ordered table, because order is part of the contract in the shipped
 * control plane (spec/server.md 3): an earlier branch that matches wins, and a
 * route that is shadowed must stay shadowed. A rebuild that "fixes" the order
 * changes the product.
 *
 * Only implemented routes appear here. An unimplemented one answers exactly
 * what an unknown one does, so the differential harness shows what is missing
 * instead of what is guessed.
 */

import type { RequestContext, Response } from "./pipeline.ts";
import { json, text } from "./pipeline.ts";
import type { CoreFacts } from "../../state/document.ts";
import type { EngineStatus } from "../engine/client.ts";
import type { ContextSettingsPublished } from "../state/store.ts";
import type { FamilyDeps } from "./routes/family.ts";
import * as general from "./routes/general.ts";
import * as market from "./routes/market.ts";
import * as pnl from "./routes/pnl.ts";
import * as config from "./routes/config.ts";
import * as opsExtra from "./routes/ops-extra.ts";
import * as marketplaceSupport from "./routes/marketplace-support.ts";
import * as terminalStrategy from "./routes/terminal-strategy.ts";
import * as accountsAuth from "./routes/accounts-auth.ts";
import * as auth from "./auth.ts";
import * as botsDeals from "./routes/bots-deals.ts";
import * as gated from "./routes/gated.ts";
import * as wildcards from "./routes/wildcards.ts";

export interface Deps extends FamilyDeps {
  readonly onSettingsPublished?: ContextSettingsPublished;
  /**
   * The decision core, when this process started one. `GET /api/state` reports
   * its live verdict instead of the captured one; a server built without a core
   * (the tests, and any embedder) keeps the literal.
   */
  readonly engine?: { status(): EngineStatus };
}

/** The state document's view of the core, from the client's own status. */
function coreFacts(deps: Deps): CoreFacts | null {
  if (!deps.engine) return null;
  const status = deps.engine.status();
  return {
    build: status.build,
    protocolVersion: status.protocolVersion,
    ready: status.state === "ready",
    reason: status.state === "ready" ? null : (status.lastError ?? null),
    restarts: status.restarts,
    transport: status.transport,
  };
}

type Handler = (ctx: RequestContext, deps: Deps) => Response | Promise<Response>;

interface Route {
  readonly method: string;
  readonly path: string;
  readonly handle: Handler;
}

function bind(handler: Handler): Handler {
  return handler;
}

export const routes: Route[] = [
  { method: "GET", path: "/api/health", handle: bind(general.health) },
  { method: "GET", path: "/api/features", handle: bind(general.features) },
  { method: "GET", path: "/api/auth/session", handle: bind(general.session) },
  { method: "GET", path: "/api/accounts", handle: bind(general.accounts) },
  { method: "GET", path: "/api/accounts/connect-info", handle: bind(general.connectInfo) },
  { method: "GET", path: "/api/venues", handle: bind(general.venueList) },
  { method: "GET", path: "/api/support/faq", handle: bind(general.supportFaq) },
  { method: "GET", path: "/api/strategies/gallery", handle: bind(general.strategiesGallery) },
  { method: "GET", path: "/api/earn", handle: bind(general.earn) },
  { method: "GET", path: "/earn", handle: bind(general.earn) },
  { method: "GET", path: "/api/strategy/indicators", handle: bind(general.indicators) },
  { method: "GET", path: "/api/marketplace/status", handle: bind(general.marketplaceProxy) },
  { method: "GET", path: "/api/marketplace/health", handle: bind(general.marketplaceProxy) },
  { method: "GET", path: "/api/qfl/status", handle: bind(general.qflStatus) },
  { method: "GET", path: "/api/resistance-fade/status", handle: bind(general.resistanceFadeStatus) },
  { method: "POST", path: "/api/bots/create", handle: bind(general.botsCreate) },

  { method: "GET", path: "/api/state", handle: (ctx, deps) => market.state(ctx, deps.settings, deps.config.version, deps.config.dataFile, coreFacts(deps)) },
  { method: "GET", path: "/api/strategy", handle: (ctx, deps) => market.strategyLoad(ctx, deps.settings) },
  { method: "GET", path: "/api/liq/sources", handle: market.liqSources },
  { method: "GET", path: "/api/liq/screener", handle: market.liqScreener },
  { method: "GET", path: "/api/liq/percentiles", handle: market.liqPercentiles },
  { method: "GET", path: "/api/pnl/summary", handle: (ctx, deps) => market.pnlSummary(ctx, deps.settings, deps.config.dataFile) },
  { method: "GET", path: "/api/pnl/trades", handle: (ctx, deps) => pnl.pnlTrades(ctx, deps.settings, deps.config.version, deps.config.dataFile) },
  { method: "GET", path: "/api/diag/ws", handle: (ctx, deps) => market.diagWs(ctx, deps.settings) },
  { method: "GET", path: "/api/grids", handle: market.gridList },
  { method: "GET", path: "/api/grids/pairs", handle: (ctx, deps) => market.gridsPairs(ctx, deps.settings) },
  { method: "GET", path: "/api/grids/editability", handle: (ctx, deps) => market.gridEditability(ctx, deps.settings) },
  { method: "GET", path: "/api/hedge-attach", handle: market.hedgeAttachRead },
  { method: "GET", path: "/api/hedge-attach/status", handle: (ctx, deps) => market.hedgeAttachStatus(ctx, deps.settings) },
  { method: "GET", path: "/api/hedge-attach/tp-owners", handle: (ctx, deps) => market.hedgeAttachTpOwners(ctx, deps.settings) },
  { method: "GET", path: "/api/venue/position-mode", handle: market.positionModeRead },
  { method: "GET", path: "/api/olb/scope", handle: (ctx, deps) => market.olbScope(ctx, deps.settings) },
  { method: "GET", path: "/api/olb/values", handle: (ctx, deps) => market.olbValues(ctx, deps.settings) },
  { method: "GET", path: "/api/olb/chart", handle: (ctx, deps) => market.olbChart(ctx, deps.settings) },
  { method: "GET", path: "/api/pair-info", handle: (ctx, deps) => market.pairInfo(ctx, deps.settings) },
  { method: "GET", path: "/api/config", handle: (ctx, deps) => config.configLoad(ctx, deps.settings) },
  { method: "GET", path: "/api/config/export", handle: (ctx, deps) => config.configExport(ctx, deps.settings, deps.config.version) },
  { method: "PATCH", path: "/api/config", handle: (ctx, deps) =>
    config.configPatch(ctx, deps.settings, deps.config, deps.onSettingsPublished) },
  { method: "GET", path: "/", handle: (ctx, deps) => general.uiDocument(ctx, deps) },
  { method: "GET", path: "/login", handle: (ctx, deps) => general.loginPage(ctx, deps) },
  { method: "POST", path: "/api/auth/login", handle: (ctx, deps) => auth.login(ctx, deps.config, ctx.remote ?? "") },
  { method: "POST", path: "/api/auth/logout", handle: (ctx, deps) => auth.logout(ctx, deps.config) },

  // Operational families. Exact method and path each, so their internal order
  // does not matter; they sit before the deny branch and the tail.
  ...opsExtra.routes,
  ...marketplaceSupport.routes,
  ...terminalStrategy.routes,
  ...accountsAuth.routes,
  ...botsDeals.routes,

  // The gated rows: a build flag or a compiled-dead branch decides their answer,
  // so they are registered explicitly instead of being left to the tail
  // (`routes/gated.ts`). `GET /api/accounts` is not here — the flag does not
  // change it on an install with no accounts — but `POST /api/accounts` is.
  ...gated.routes,

  ...wildcards.routes,

  // The deny branch and the unbuilt families. They are listed rather than left
  // to fall through so that a later rewrite of the tail cannot silently start
  // answering them: spec/server.md records 45 routes that the shipped build
  // cannot reach, and this is the smallest of those decisions.
  { method: "GET", path: "/api/ai/status", handle: () => text(404, "not found") },
  { method: "GET", path: "/api/credits", handle: () => text(404, "not found") },];

/**
 * The tail.
 *
 * The shipped dispatcher's final branch writes "not found" with no content-type
 * header at all, while the deny branch that shadows /api/ai and /api/credits
 * writes the same sentence as text/plain. Two branches, same four words,
 * different headers: a rebuild has to keep both, because the harness and any
 * client that sniffs will notice.
 */
function tailNotFound(): Response {
  return { status: 404, body: "not found", contentType: "" };
}

export async function dispatch(ctx: RequestContext, deps: Deps): Promise<Response> {
  for (const route of routes) {
    if (route.method === ctx.method && route.path === ctx.url.pathname) {
      // Most handlers answer synchronously; the few that read or write a venue
      // return a promise, and dispatch is the one place that awaits them so the
      // pipeline below stays a single synchronous shape.
      return await route.handle(ctx, deps);
    }
  }
  // Two families carry a variable segment in the shipped bundle, so they cannot
  // be an exact row: the candle read names a symbol, the webhook names a bot.
  if (ctx.method === "GET" && ctx.url.pathname.startsWith("/api/kline/")) {
    return wildcards.kline(ctx);
  }
  if (ctx.method === "GET" && ctx.url.pathname.startsWith("/api/diagnose/episode")) {
    return market.diagnoseEpisode(ctx, deps);
  }
  if (ctx.method === "POST" && ctx.url.pathname.startsWith("/api/tv/")) {
    return wildcards.tvWebhook(ctx, deps);
  }
  // Fonts and the mark are served from this machine so the page makes no
  // outside requests and the Content-Security-Policy can stay 'self'.
  if ((ctx.method === "GET" || ctx.method === "HEAD") && ctx.url.pathname.startsWith("/assets/")) {
    return general.uiAsset(ctx, deps);
  }
  return tailNotFound();
}

export { json };
