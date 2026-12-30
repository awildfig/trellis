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

import { bandEdges, botBands } from "../../runtime/bot-bands.ts";
import { dirname, join } from "node:path";
import { json, type RequestContext, type Response, text } from "../pipeline.ts";
import {
  accounts, botNamespace, botSlot, CONTEXT_BOT_SLOTS, type ContextSettings,
  exactContext, marketLabel, resolveContext, type Settings,
} from "../../state/store.ts";
import { buildStateDocument, type CoreFacts } from "../../state/document.ts";
import { deskBook, overlayBook, type BookAccount } from "../../state/desk-book.ts";
import { hedgeRunnerActive } from "../../runtime/hedge-runner.ts";
import { liveUniverseFacts } from "../../state/runtime.ts";
import { ensureLiqFeed, liqFeedFacts, liqSourceStatus, tapeFor } from "../../feed/liq.ts";
import { SIZE_MIN_SAMPLES, SIZE_PERCENTILES, SIZE_SAMPLES_PER_GROUP, SIZE_WINDOW_DAYS } from "../../feed/liquidation-sizes.ts";
import { ExecutionService } from "../../execution/service.ts";
import { selectedLiqSources } from "../../runtime/liq-overlay.ts";
import { contextMarket } from "../../runtime/tick.ts";
import { accountForContext } from "../../state/account-view.ts";
import { closedDeals } from "../../state/deals.ts";
import { dailyRows, perPairRows } from "../../state/deal-view.ts";
import { venueOrNull } from "../../domain/venues.ts";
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
  // `?all=1` is the unscoped read, and it is not reachable here, because the
  // admin gate answers first: 404 with no content-type, which is the dispatcher
  // tail rather than a written refusal.
  if (rc.url.searchParams.has("all")) return { status: 404, body: "not found", contentType: "" };
  const selected = liquidationReadSources(gated, deps);
  // `rows` are the ring filtered by the source set, then
  // `slice(-250).reverse()`, and `agg5m` is the fixed five minutes
  // before now. A ring with no row for this context's sources answers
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
  // The five-minute aggregate is always present, zeroed when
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
  const now = Date.now();
  return json(200, {
    ctx: gated.ctx.id,
    generatedAtMs: now,
    ok: true,
    rows: ensureLiqFeed()?.ring.sizes.rows(selected, now) ?? [],
    source: "local",
    sourceLabels: labels,
    sources: selected,
    stops: SIZE_PERCENTILES,
    minSamples: SIZE_MIN_SAMPLES,
    targetPrints: SIZE_SAMPLES_PER_GROUP,
    windowDays: SIZE_WINDOW_DAYS,
  });
}

export function pnlSummary(rc: RequestContext, settings: Settings, dataFile: string): Response {
  const gated = gate(rc, settings, "P&L summary read requires an exact ctx.");
  if (!answered(gated)) return gated;
  // The market query is checked before anything is read, and a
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

  // The closed rows are this context's own books. The DCA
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
    // is left unpriced.
    unpricedTrades: 0,
  });
}

export function diagWs(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "WebSocket diagnostic read requires an exact ctx.");
  if (!answered(gated)) return gated;
  // `max` is the ring buffer size the diagnostic keeps.
  return json(200, {
    ctx: gated.ctx.id,
    dropped: 0,
    max: 800,
    ok: true,
    on: true,
    rows: [],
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
      ? "Binance is in One-Way Mode. Trellis requires Hedge Mode before sending orders."
      : "Binance did not report a recognisable position mode for this account. Binance must confirm Hedge Mode before Trellis can send orders.";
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



/** The band bots on this context that have a band worker, with their band now. */
function bandRows(settings: Settings, ctx: string) {
  const bots = ((settings as any)?.contexts?.[ctx]?.averagingBots ?? {}) as Record<string, any>;
  const source = botBands();
  const rows = source ? source.list().filter((row) => bots[row.botId]) : [];
  return { source, bots, rows };
}

/** `GET /api/olb/scope`: the pairs this context's band bots watch. */
export function olbScope(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Optimized pair scope requires an exact ctx.");
  if (!answered(gated)) return gated;
  const { source, bots, rows } = bandRows(settings, gated.ctx.id);
  const waiting = Object.entries(bots)
    .filter(([id, bot]) => bot?.settings?.startWhen === "bands" && !rows.some((row) => row.botId === id))
    .map(([, bot]) => ({ pair: String(bot.settings.symbol), reason: bot.enabled ? "Starts warming on the bot's next check." : "The bot is switched off, so its band is not worked out." }));
  return json(200, {
    cold: rows.some((row) => row.band.state === "warming"),
    ctx: gated.ctx.id,
    id: "",
    ok: true,
    enabled: source?.enabled === true,
    rejected: waiting,
    running: rows.length > 0,
    watched: rows.map((row) => ({ pair: row.symbol, bands: row.band.state === "ready" ? 1 : 0 })),
  });
}

/** `GET /api/olb/values`: each band bot's band now: VWAP, edges, width and age. */
export function olbValues(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Optimized values requires an exact ctx.");
  if (!answered(gated)) return gated;
  const { bots, rows } = bandRows(settings, gated.ctx.id);
  return json(200, {
    ctx: gated.ctx.id,
    ok: true,
    instances: rows.map((row) => {
      const record = row.band.record;
      const edges = record && row.band.state === "ready" ? bandEdges(record) : null;
      return {
        id: row.botId,
        name: bots[row.botId]?.name ?? row.botId,
        pair: row.symbol,
        side: row.settings.side,
        state: row.band.state,
        note: row.band.note,
        vwap: row.band.state === "ready" ? record?.vwap ?? null : null,
        lower: edges?.lower ?? null,
        upper: edges?.upper ?? null,
        longPct: record ? record.long * 100 : null,
        shortPct: record ? record.short * 100 : null,
        candles: record?.candles ?? 0,
        updatedAt: record?.computedAt || null,
      };
    }),
  });
}

/** `GET /api/olb/chart`: kept for older pages; the Bands screen reads values instead. */
export function olbChart(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Optimized chart requires an exact ctx.");
  if (!answered(gated)) return gated;
  const pair = (rc.url.searchParams.get("pair") ?? "").toUpperCase();
  if (!pair) return json(400, { error: "name a pair", ok: false });
  const { rows } = bandRows(settings, gated.ctx.id);
  const row = rows.find((item) => item.symbol === pair);
  if (!row) return json(404, { error: `No band bot watches ${pair} on this account.`, ok: false });
  return json(200, { ok: true, pair, state: row.band.state, note: row.band.note, band: row.band.record });
}

export function pairInfo(rc: RequestContext, settings: Settings): Response {
  const gated = gate(rc, settings, "Pair info load requires an exact ctx.");
  if (!answered(gated)) return gated;
  const symbol = (rc.url.searchParams.get("symbol") ?? "").toUpperCase();
  // The answer names the symbol and the market, so the UI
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

export function state(
  rc: RequestContext,
  settings: Settings,
  version: string,
  dataFile: string,
  core?: CoreFacts | null,
): Response {
  // The two refusals are different statuses, because "you did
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
  // The feed is opt-in (`TRELLIS_LIQ_FEED=1`). Asking here is what starts it, and the
  // facts are handed to the document the same way the universe's are, so the
  // document stays a pure function of its arguments.
  ensureLiqFeed();
  return json(200, stateDocumentFor(settings, ctx, version, dataFile, core));
}

/** The state document for a context that has already been resolved. */
export function stateDocumentFor(
  settings: Settings,
  ctx: NonNullable<ReturnType<typeof resolveContext>>,
  version: string,
  dataFile: string,
  core?: CoreFacts | null,
): Record<string, unknown> {
  return buildStateDocument(settings, ctx, version, dataFile, core, liveUniverseFacts(ctx.id), liqFeedFacts());
}

/**
 * `GET /api/state` on a running desk: the document, with every bot's trades
 * and the live account laid over it (see `state/desk-book.ts`). The account
 * read is the same cached snapshot Positions uses; when it fails the book is
 * still shown, with the reason.
 */
export async function stateWithBook(
  rc: RequestContext,
  deps: { settings: Settings; config: { version: string; dataFile: string }; trading?: { snapshot(ctx: string): Promise<any>; ownsContext(ctx: string): boolean } },
  core?: CoreFacts | null,
): Promise<Response> {
  const first = state(rc, deps.settings, deps.config.version, deps.config.dataFile, core);
  if (first.status !== 200) return first;
  const ctx = resolveContext(deps.settings, rc.url.searchParams.get("ctx") ?? "");
  if (!ctx) return first;
  const document = stateDocumentFor(deps.settings, ctx, deps.config.version, deps.config.dataFile, core) as Record<string, any>;
  const keyStored = Boolean(deps.trading?.ownsContext(ctx.id));
  let account: BookAccount | null = null;
  let accountError: string | null = null;
  if (keyStored && deps.trading) {
    try {
      const snap = await deps.trading.snapshot(ctx.id);
      account = {
        label: snap.label, exchange: snap.exchange, kind: snap.kind, readAt: snap.readAt, marginMode: snap.marginMode,
        equity: snap.wallet?.usdt?.equity ?? snap.wallet?.equity ?? null,
        usdtEquity: snap.wallet?.usdt?.equity ?? null,
        walletBalance: snap.wallet?.usdt?.walletBalance ?? snap.wallet?.walletBalance ?? null,
        positions: snap.positions,
      };
    } catch (error) {
      accountError = (error as Error).message;
    }
  }
  overlayBook(document, deskBook(deps.config.dataFile, deps.settings as any, ctx.id, account), account, { keyStored, hedgeRunning: hedgeRunnerActive, accountError });
  return json(200, document);
}
