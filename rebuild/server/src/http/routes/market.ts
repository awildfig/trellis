/**
 * Context-bound reads: the liquidation family, P&L, grids, hedge attach,
 * the optimized-band family, the diagnostics socket, and pair info.
 *
 * Every one of these starts with the same question, and the answer decides the
 * response: is there an exact context? A missing or unknown context is refused
 * with a route-specific sentence, because the UI shows that sentence next to
 * the panel that failed to load. Sharing one generic "ctx required" message
 * would be tidier and wrong.
 */

import { dirname, join } from "node:path";
import { json, type RequestContext, type Response, text } from "../pipeline.ts";
import {
  accounts, botNamespace, botSlot, CONTEXT_BOT_SLOTS, type ContextSettings,
  exactContext, marketLabel, resolveContext, type Settings,
} from "../../state/store.ts";
import { buildStateDocument, type CoreFacts } from "../../state/document.ts";
import { liveUniverseFacts } from "../../state/runtime.ts";
import { ensureLiqFeed, liqFeedFacts, liqSourceStatus, tapeFor } from "../../feed/liq.ts";
import { ExecutionService } from "../../execution/service.ts";
import { selectedLiqSources } from "../../runtime/liq-overlay.ts";
import { contextMarket } from "../../runtime/tick.ts";
import { accountForContext } from "../../state/account-view.ts";
import { closedDeals } from "../../state/deals.ts";
import { dailyRows, perPairRows } from "../../state/deal-view.ts";
import { venueOrNull } from "../../domain/venues.ts";
import { strategySeed } from "../../domain/strategy-seed.ts";
import { recordedEpisode } from "../../state/episodes.ts";
import { contextSlug, readJsonObject } from "../../state/files.ts";
import type { FamilyDeps } from "./family.ts";

type RefusalKey = "error" | "reason";

interface Gated {
  readonly ctx: ContextSettings;
  readonly settings: Settings;
}

function gate(
  requestContext: RequestContext,
  settings: Settings,
  message: string,
  key: RefusalKey = "error",
): Gated | Response {
  const raw = requestContext.url.searchParams.get("ctx");
  const ctx = resolveContext(settings, raw);
  if (!ctx) {
    return json(400, { ctx: raw, [key]: message, ok: false });
  }
  return { ctx, settings };
}

function answered(value: Gated | Response): value is Gated {
  return (value as Gated).ctx !== undefined;
}

function exactRead(rc: RequestContext, settings: Settings, label: string): ContextSettings | Response {
  const raw = rc.url.searchParams.get("ctx");
  const scope = exactContext(settings, raw, label);
  return scope.ok ? scope.ctx : json(scope.status, { ok: false, error: scope.error, ctx: raw });
}

/** The venue the context trades on, or null when no account is connected. */
function tradedVenue(settings: Settings, ctx: ContextSettings): string | null {
  const account = accounts(settings).find((candidate) => candidate.contextId === ctx.id);
  return account ? account.venue : null;
}

function venueLabel(id: string | null): string {
  if (!id) return "";
  const venue = venueOrNull(id);
  return venue ? venue.label : id;
}

function liquidationReadSources({ ctx, settings }: Gated, { accountStore, settingsAvailableAtBoot }: FamilyDeps): readonly string[] {
  if (ctx.id !== "env:futures" || !settingsAvailableAtBoot) return ctx.liqSources;
  const document = settings.contexts[ctx.id];
  if (typeof document !== "object" || Array.isArray(document)) return ctx.liqSources;
  const { entry } = document;
  // The context projection makes absence and an explicit empty array look alike.
  if (entry !== undefined && (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.hasOwn(entry, "liqSources"))) {
    return ctx.liqSources;
  }
  const accountId = ExecutionService.accountOfContext(ctx.id);
  const legacy = settings.accounts;
  if (legacy !== undefined && (!Array.isArray(legacy) || legacy.some(
    (account) => typeof account?.id !== "string" || !account.id.trim() || account.id === accountId || account.contextId === ctx.id,
  ))) return ctx.liqSources;
  // The runtime looks up this exact account ID. Default only when no override can exist.
  if (!accountStore?.isAccountAbsent(accountId)) return ctx.liqSources;
  return selectedLiqSources(undefined, contextMarket(ctx.id));
}

export function liqSources(rc: RequestContext, deps: FamilyDeps): Response {
  const gated = gate(rc, deps.settings, "Liquidation source read requires an exact ctx.");
  if (!answered(gated)) return gated;
  const selected = liquidationReadSources(gated, deps);
  const feed = ensureLiqFeed();
  return json(200, {
    ctx: gated.ctx.id,
    market: gated.ctx.market,
    ok: true,
    selected,
    sources: feed ? liqSourceStatus(feed, selected) : [],
  });
}

export function liqScreener(rc: RequestContext, deps: FamilyDeps): Response {
  const gated = gate(rc, deps.settings, "Screener read requires an exact ctx.");
  if (!answered(gated)) return gated;
  // Spec/liq-feeds.md: `?all=1` is the unscoped read, and the shipped build
  // cannot reach it, because the admin gate answers first. Probed: 404 with no
  // content-type, which is the dispatcher tail rather than a written refusal.
  if (rc.url.searchParams.has("all")) return { status: 404, body: "not found", contentType: "" };
  const selected = liquidationReadSources(gated, deps);
  // Spec/liq-feeds.md: `rows` are the ring filtered by the source set, then
  // `slice(-250).reverse()` (`:263273`), and `agg5m` is the fixed five minutes
  // before now (`:263252`). A ring with no row for this context's sources answers
  // the literal below: zeroed aggregate, no rows.
  const feed = ensureLiqFeed();
  const rows = tapeFor(feed, selected);
  if (feed && rows.length > 0) {
    return json(200, {
      agg5m: feed.ring.aggregate(selected, Date.now()),
      ctx: gated.ctx.id,
      ok: true,
      rows,
      scoped: true,
      sources: selected,
      watched: [],
      watchedBases: [],
      watchedContexts: 1,
    });
  }
  // Spec/liq-feeds.md: the five-minute aggregate is always present, zeroed when
  // nothing has printed. `watchedContexts` counts contexts in the screener, not
  // pairs, which is why it is 1 on a single-context install.
  return json(200, {
    agg5m: { biggest: null, count: 0, longUsd: 0, shortUsd: 0 },
    ctx: gated.ctx.id,
    ok: true,
    rows: [],
    scoped: true,
    sources: selected,
    watched: [],
    watchedBases: [],
    watchedContexts: 1,
  });
}

export function liqPercentiles(rc: RequestContext, deps: FamilyDeps): Response {
  const gated = gate(rc, deps.settings, "Liquidation size percentile read requires an exact ctx.");
  if (!answered(gated)) return gated;
  const selected = liquidationReadSources(gated, deps);
  const labels: Record<string, string> = {};
  for (const source of selected) {
    labels[source] = source === "bybit-usdt" ? "Bybit USDT Perps" : source;
  }
  return json(200, {
    ctx: gated.ctx.id,
    generatedAtMs: Date.now(),
    ok: true,
    rows: [],
    source: "local",
    sourceLabels: labels,
    sources: selected,
    stops: [20, 40, 50, 60, 75, 80, 90, 95, 99],
    targetPrints: 1000,
    windowDays: 30,
  });
}

export function pnlSummary(rc: RequestContext, settings: Settings, dataFile: string): Response {
  const gated = gate(rc, settings, "P&L summary read requires an exact ctx.");
  if (!answered(gated)) return gated;
  // Spec/pnl.md: the market query is checked before anything is read, and a
  // mismatch answers with the true market so the caller can correct itself.
  const requested = rc.url.searchParams.get("mkt");
  if (requested && requested !== gated.ctx.market) {
    return json(409, {
      ok: false,
      ctx: gated.ctx.id,
      market: gated.ctx.market,
      error: `P&L summary refused: market ${requested} does not match context ${gated.ctx.id}.`,
    });
  }

  // The closed rows are this context's own books (spec/pnl.md step 3). The DCA
  // histogram and the hold time come from the episode log, which this build
  // does not keep, so they stay zero and null rather than being guessed from the
  // trade rows.
  const closed = closedDeals(dataFile, gated.ctx.id);
  const readStatus = null;
  const account = accountForContext(settings, gated.ctx.id);
  const source = closed.length > 0 || readStatus ? (account?.venue ?? "local") : "local";
  return json(200, {
    avgHoldMs: null,
    ctx: gated.ctx.id,
    daily: dailyRows(closed),
    dcaHisto: { "0": 0, "1": 0, "2": 0, "3+": 0 },
    episodes: 0,
    gridQuotes: [],
    market: gated.ctx.market,
    ok: true,
    perPair: perPairRows(closed),
    readStatus,
    source,
    // Every row here is quoted in USDT, which converts one for one, so nothing
    // is left unpriced (spec/pnl.md, "Money and units").
    unpricedTrades: 0,
  });
}

export function diagWs(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "WebSocket diagnostic read requires an exact ctx.");
  if (!answered(gated)) return gated;
  // Spec/diagnostics.md: `max` is the ring buffer size the diagnostic keeps.
  return json(200, {
    ctx: gated.ctx.id,
    dropped: 0,
    max: 800,
    ok: true,
    on: true,
    rows: [],
  });
}

export function gridsPairs(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Grid pair load requires an exact ctx.");
  if (!answered(gated)) return gated;
  // Spec/grids.md: leverage per pair comes from the venue's instrument table. The
  // note is not an error message, it is the explanation the UI prints instead of
  // a guessed number, so a rebuild must keep it word for word.
  return json(200, {
    lev: {},
    levNote:
      "Bybit's instrument table has not loaded yet, so no maximum-leverage figure is shown for any pair — the app will not guess one.",
    ok: true,
    pairs: [],
    strictCatalogue: false,
    tradedExchange: venueLabel(tradedVenue(settings, gated.ctx)) || "Bybit",
  });
}

export function gridEditability(rc: RequestContext, settings: Settings): Response {
  const gateOr = gate(rc, settings, "Grid editability load requires an exact ctx.", "reason");
  if (!answered(gateOr)) return gateOr;
  const gridId = rc.url.searchParams.get("gridId") ?? "";
  // Spec/grids.md: an unknown grid is a 404 with the id and the context in the
  // sentence, which is how the UI tells "not here" from "not anywhere".
  return json(404, {
    ok: false,
    reason: `grid ${gridId} is not in context ${gateOr.ctx.id}`,
  });
}

export function gridList(rc: RequestContext, { settings, execution, config }: FamilyDeps): Response {
  const scope = exactRead(rc, settings, "Grid list");
  if ("status" in scope) return scope;
  const ctx = scope.id;
  const saved = readJsonObject(join(dirname(config.dataFile), "ctx", contextSlug(ctx), "grids.json"));
  if (saved.problem || (saved.exists && !Array.isArray(saved.value?.grids))) {
    return json(503, { ok: false, ctx, error: "Saved grids could not be read." });
  }
  if (execution?.hasStoredAccountKeysForContext(ctx) || saved.value?.grids?.length) {
    return json(501, { ok: false, ctx, error: "Grid list requires the grid restore and reconciliation service." });
  }
  const gridBot = Array.isArray(settings.bots) ? settings.bots.find((bot) => bot?.id === "bot5") : null;
  return json(200, {
    ok: true, ctx, enabled: gridBot?.enabled ?? false, live: false,
    defaults: botNamespace(settings, ctx, "grid").defaults ?? {}, grids: [], quarantined: [],
  });
}

export async function positionModeRead(rc: RequestContext, { settings, execution }: FamilyDeps): Promise<Response> {
  const scope = exactRead(rc, settings, "Position mode read");
  if ("status" in scope) return scope;
  const ctx = scope.id;
  const result = await execution?.readPositionMode(ctx);
  if (result?.kind === "unsupported") {
    return json(501, { ok: false, ctx, error: "The account position-mode reader is unavailable in this build." });
  }
  if (result?.kind === "binance") {
    const { mode, changed } = result;
    const refusal = mode === "hedge" ? null : mode === "one-way"
      ? "Binance is in One-Way Mode. Currents Desk requires Hedge Mode before sending orders."
      : "Binance did not report a recognisable position mode for this account. Binance must confirm Hedge Mode before Currents Desk can send orders.";
    return json(200, {
      ok: true, ctx, venue: "Binance", supported: true, mode, changed, refusal,
      note: "Changing the position mode is refused by the venue while any position or pending order is open, and it applies to every USDT-M pair on the account.",
    });
  }
  const venue = "Bybit";
  return json(200, {
    ok: true, ctx, venue, supported: false, mode: null, refusal: null,
    note: `${venue} publishes no account-level position-mode read; this app can only learn the mode from an open position here.`,
  });
}

function hedgePairs(config: Settings): string[] {
  return (Array.isArray(config.pairs) ? config.pairs : []).map((pair) => String(pair).trim().toUpperCase()).filter(Boolean);
}

const DCA_BOT_TYPES = new Set(["liq-scalper", "opt-liq", "tv-signal", "strategy-builder", "manual"]);
const HEDGE_UNAVAILABLE = "Hedge Bot is not available in this trading context.";

export function hedgeAttachRead(rc: RequestContext, { settings }: FamilyDeps): Response {
  const scope = exactRead(rc, settings, "Hedge Bot load");
  if ("status" in scope) return scope;
  const ctx = scope.id;
  const id = rc.url.searchParams.get("bot") || "bot3";
  const registered: Settings[] = (Array.isArray(settings.bots) ? settings.bots : []).filter(Boolean);
  const slot = botSlot(settings, ctx, "bot3");
  const roster = registered.filter((bot) =>
    bot.type === "hedge-attach" && bot.created === true && (bot.ctx ?? ctx) === ctx,
  );
  const base = registered.find((bot) => bot.id === "bot3" && bot.type === "hedge-attach");
  if (base && slot?.created === true && !roster.some((bot) => bot.id === "bot3")) {
    roster.unshift({ ...base, name: slot.name ?? base.name ?? "Hedge Bot" });
  }
  const selected = roster.find((bot) => bot.id === id);
  if (id !== "bot3" && !selected) {
    return json(404, { ok: false, error: `no Hedge Bot ${id} on ${marketLabel(ctx)}` });
  }
  const configFor = (bot: string) => botNamespace(settings, ctx, bot === "bot3" ? "hedgeAttach" : `hedgeAttach_${bot}`);
  const config = configFor(id);
  const minimumDcaBots = registered.filter((bot) => DCA_BOT_TYPES.has(bot.type) &&
    (CONTEXT_BOT_SLOTS.has(bot.id)
      ? botSlot(settings, ctx, bot.id)?.created === true
      : bot.created && !bot.retired && bot.ctx === ctx),
  ).map((bot) => ({
    id: bot.id, name: botSlot(settings, ctx, bot.id)?.name || bot.name || bot.id,
    type: bot.type, ctx, created: true,
  }));
  const excludeBots = Array.isArray(config.excludeBots) ? config.excludeBots.filter(
    (value) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,96}$/.test(value),
  ) : [];
  return json(200, {
    ok: true, ctx, live: false, bot: id,
    bots: roster.map(({ id: bot, name }) => {
      const saved = configFor(bot);
      const mode = saved.pairMode === "list" ? "list" : "all";
      return { id: bot, name, mode, pairs: mode === "list" ? [...new Set(hedgePairs(saved))] : [] };
    }),
    minimumDcaBots, pairMode: config.pairMode === "list" ? "list" : "all", pairs: hedgePairs(config),
    enabled: id === "bot3" ? slot?.created === true && slot.enabled === true : Boolean(selected?.enabled),
    autoAttach: Boolean(config.autoAttach), blacklist: config.blacklist ?? [],
    excludeBots: [...new Set(excludeBots)], excludeManual: config.excludeManual === true, groupStop: config.groupStop ?? null,
    attached: [], releasedLegs: [], attachable: [], attachedAll: [], orphaned: [], pnlUnresolved: [], stopOutcomes: [],
    note: HEDGE_UNAVAILABLE,
  });
}

export function diagnoseEpisode(rc: RequestContext, { settings, config, execution }: FamilyDeps): Response {
  const scope = exactRead(rc, settings, "Episode diagnosis");
  if ("status" in scope) return scope;
  const ctx = scope.id;
  const venue = tradedVenue(settings, scope);
  if (venue && venue !== "bybit" && execution?.hasStoredAccountKeysForContext(ctx)) {
    return json(409, {
      ok: false, ctx,
      error: `Episode diagnosis is not wired to ${venueLabel(venue)} candles; Bybit replay data is never substituted for this account.`,
    });
  }
  const query = rc.url.searchParams;
  const symbol = (query.get("symbol") ?? "").toUpperCase();
  if (!symbol) return json(400, { ok: false, error: "symbol required" });
  const windowDays = Math.max(1, Math.min(90, Number(query.get("days")) || 30));
  try {
    const facts = recordedEpisode(config.dataFile, ctx, symbol, Number(query.get("openedAt")) || 0);
    if (!facts) return json(404, { ok: false, error: `no recorded episode for ${symbol}` });
    return json(200, {
      ok: true, ctx, facts, windowDays,
      entry: { reproducible: false, note: "Entry replay is unavailable in this build." },
      position: { note: "Historical candle replay is unavailable in this build." },
      robustness: null,
    });
  } catch {
    return json(500, { ok: false, error: "The episode ledger could not be read." });
  }
}

export function hedgeAttachTpOwners(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Hedge Bot TP owners requires an exact ctx.");
  if (!answered(gated)) return gated;
  return json(200, {
    ctx: gated.ctx.id,
    live: false,
    ok: true,
    owners: [],
  });
}

export function hedgeAttachStatus(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Hedge Bot status requires an exact ctx.");
  if (!answered(gated)) return gated;
  // Spec/hedge-attach-routes.md: the Hedge Bot is a compiled service that this
  // build does not run, and the status route is where the UI learns that. It is
  // a 503 with the sentence, not an empty status object that would render as
  // "available, nothing attached".
  return json(503, { error: "Hedge Bot is not available in this trading context", ok: false });
}

export function olbScope(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Optimized pair scope requires an exact ctx.");
  if (!answered(gated)) return gated;
  return json(200, {
    cold: false,
    ctx: gated.ctx.id,
    id: "",
    ok: true,
    rejected: [],
    running: false,
    watched: [],
  });
}

export function olbValues(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Optimized values requires an exact ctx.");
  if (!answered(gated)) return gated;
  return json(200, { ctx: gated.ctx.id, instances: [], ok: true });
}

export function olbChart(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Optimized chart requires an exact ctx.");
  if (!answered(gated)) return gated;
  // Spec/bands.md: the chart belongs to an Optimized Liquidation bot, and a
  // context without one says exactly that instead of drawing an empty chart.
  if (!rc.url.searchParams.get("pair")) {
    return json(400, { error: "name a pair", ok: false });
  }
  return json(404, { error: `no Optimized Liquidation bot on ${gated.ctx.id}`, ok: false });
}

export function pairInfo(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Pair info load requires an exact ctx.");
  if (!answered(gated)) return gated;
  const symbol = (rc.url.searchParams.get("symbol") ?? "").toUpperCase();
  // Spec/misc-routes.md: the answer names the symbol and the market, so the UI
  // can tell the user which universe is missing rather than showing a blank.
  const venue = tradedVenue(settings, gated.ctx);
  if (!venue) {
    return json(404, {
      error: `no Futures USDT venue data for ${symbol}, or that market's universe has not been built yet`,
      ok: false,
    });
  }
  return json(404, { error: `no universe entry for ${symbol}`, ok: false });
}

export function strategyLoad(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Strategy Builder load requires an exact ctx.");
  if (!answered(gated)) return gated;
  // Spec/bot-config.md: the slot answers its stored configuration, or the seed
  // while nothing has been saved. The double underscore is the original's
  // marker for "never saved", and the UI tests it literally.
  return json(200, { ...strategySeed, ctx: gated.ctx.id, ok: true });
}

export function state(
  rc: RequestContext,
  settings: Settings,
  version: string,
  dataFile: string,
  core?: CoreFacts | null,
): Response {
  // Spec/state.md: the two refusals are different statuses, because "you did
  // not name a context" and "that context is gone" are different problems for
  // the UI. The envelope is fixed and ordered; there is no partial document.
  const raw = rc.url.searchParams.get("ctx");
  if (!raw || !raw.trim()) {
    return json(400, { ok: false, error: "State read requires an exact ctx.", ctx: raw });
  }
  const ctx = resolveContext(settings, raw);
  if (!ctx) {
    return json(409, {
      ok: false,
      error: `State read refused: context ${raw} is not available anymore.`,
      ctx: raw,
    });
  }
  // The feed is opt-in (`CURRENTS_LIQ_FEED=1`). Asking here is what starts it, and the
  // facts are handed to the document the same way the universe's are, so the
  // document stays a pure function of its arguments.
  ensureLiqFeed();
  return json(
    200,
    buildStateDocument(
      settings,
      ctx,
      version,
      dataFile,
      core,
      liveUniverseFacts(ctx.id),
      liqFeedFacts(),
    ),
  );
}
