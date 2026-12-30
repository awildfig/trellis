/**
 * The operational routes that do not belong to a bot family: context
 * planning, the DCA preview, universe refresh and position mode. (Grids and
 * the Hedge bot live in `hedge-grids.ts`.)
 *
 * On a credential-free install most of these are
 * refusals, and the refusal sentence is the behaviour: it is what the UI shows
 * next to the button that failed.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import type { Config } from "../../env.ts";
import {
  contextIds,
  primaryContext,
  saveSettings,
  soleContext,
  type Settings,
} from "../../state/store.ts";
import type { FamilyRoute } from "./family.ts";
import type { FamilyDeps } from "./family.ts";
import { AVERAGING_ATR_MINUTES, AVERAGING_DEFAULT, applyAveragingDraft, averagingAtrPct, averagingNeedsAtr, averagingTargetPct, ladder, validateAveraging } from "../../domain/averaging-bot.ts";

function ctxOrSole(rc: RequestContext, settings: Record<string, any>): string {
  return rc.url.searchParams.get("ctx") ?? soleContext(settings)?.id ?? "";
}









/**
 * `POST /api/contexts/run-markets`.
 *
 * The plan is the settings document's own contexts, in document order: with one
 * context there is nothing to start or stop, which is what the note says.
 *
 * The write is part of the contract, not a side effect: the handler stores
 * `settings.runMarkets` (account id to the markets that validated) on the
 * settings document, and every later `GET /api/state` reports it. On a fresh
 * install the key is absent before the first call and `{}` after it, and a
 * second call is idempotent. With no connected account no market can validate,
 * so the map stays empty — but it exists from then on.
 */
function runMarkets(rc: RequestContext, settings: Settings, config: Config): Response {
  const ids = contextIds(settings);
  const primary = primaryContext(settings);
  const account = primary.slice(0, Math.max(0, primary.indexOf(":"))) || primary;
  const validated: string[] = [];
  const written: Record<string, string[]> = { ...(settings.runMarkets ?? {}) };
  if (validated.length) written[account] = validated;
  // Readers share the live settings object. Publish the map only after its save.
  try {
    saveSettings(config.dataFile, { ...settings, runMarkets: written });
  } catch {
    return json(500, { ok: false, error: "The run-markets plan could not be saved." });
  }
  settings.runMarkets = written;
  return json(200, {
    accountId: account,
    alsoWrote: null,
    applying: [],
    keeping: [],
    live: true,
    maxContexts: 8,
    multiAccount: true,
    multiAccountVerified: false,
    note: "saved \u2014 nothing to start or stop, this is already what is running",
    ok: true,
    plan: ids,
    planAccountRefused: null,
    planAccounts: [account],
    planCrossAccount: false,
    planForeignAccounts: [],
    planOrphans: [],
    planPending: [],
    planRefused: null,
    planUnknownAccounts: [],
    runMarkets: [],
    stopping: [],
    viewCtx: primary,
    viewMoved: null,
  });
}

/**
 * `GET /api/dca/atr-preview`.
 *
 * A static ladder is the same on every pair, so the per-pair table is empty and
 * the note says so. `counts` is null for the same reason: there is no ATR to
 * count candles from.
 */
async function atrPreview(rc: RequestContext, deps: FamilyDeps): Promise<Response> {
  const settings = deps.settings;
  const ctx = ctxOrSole(rc, settings);
  if (!ctx) {
    return json(400, { ok: false, error: "DCA preview requires an exact ctx." });
  }
  const id = rc.url.searchParams.get("id");
  if (id) {
    const bot = settings.contexts?.[ctx]?.averagingBots?.[id];
    if (!bot) return json(404, { ok: false, error: "This bot is no longer on this account." });
    const draft = applyAveragingDraft(AVERAGING_DEFAULT, bot.settings);
    const problems = validateAveraging(draft);
    if (problems.length || !averagingNeedsAtr(draft) || draft.category !== "linear") return json(400, { ok: false, error: problems[0]?.message ?? "Choose an ATR mode on a USDT perpetual bot." });
    if (!deps.bars) return json(503, { ok: false, error: "The candle feed is unavailable." });
    const length = draft.atrLength ?? 14;
    const now = Date.now();
    try {
      const bars = await deps.bars(draft.symbol, "linear", AVERAGING_ATR_MINUTES, now - (length + 2) * 3_600_000, now);
      const atrPct = averagingAtrPct(bars, length, now);
      if (atrPct === null) return json(409, { ok: false, error: `Waiting for ${length} continuous closed hourly candles.` });
      return json(200, { ok: true, symbol: draft.symbol, atrPct, targetPct: averagingTargetPct(draft, atrPct),
        steps: draft.averagingMode === "timed" ? [] : ladder(draft, atrPct).slice(1) });
    } catch {
      return json(502, { ok: false, error: "Could not read closed hourly candles. Try again." });
    }
  }
  const strategy = settings.strategy ?? {};
  const entry = settings.entry ?? {};
  return json(200, {
    bot: "bot1",
    counts: null,
    ctx,
    length: 14,
    maxPct: 0,
    minPct: 0,
    mult: 1,
    name: "bot1",
    nativeTimeframeMin: 1,
    note:
      "This bot is on the static DCA ladder \u2014 its levels are the same on every pair, and the table below only means anything for Scaled ATR.",
    ok: true,
    orders: Number(strategy.dcaNumOrders ?? 4),
    pairsFromId: `${ctx}:bot1`,
    pairsFromName: "bot1",
    rows: [],
    side: String(entry.side ?? "both"),
    source: "bybit",
    stepScale: Number(strategy.dcaStepScale ?? 1.9),
    style: String(strategy.dcaMode ?? "static"),
    timeframe: "5m",
    unsaved: true,
  });
}

/** `POST /api/refresh-universe` with no account: a skip, not an error. */
function refreshUniverse(rc: RequestContext, settings: Record<string, any>): Response {
  return json(200, {
    added: [],
    ctx: ctxOrSole(rc, settings),
    dropped: [],
    ok: true,
    reason: "no exchange account configured",
    skipped: true,
  });
}

function positionMode(rc: RequestContext): Response {
  let mode = "";
  try {
    mode = String((JSON.parse(rc.body) as Record<string, unknown>)?.mode ?? "");
  } catch {
    mode = "";
  }
  if (mode !== "HEDGE" && mode !== "ONE_WAY") {
    return json(400, { error: 'mode must be "HEDGE" or "ONE_WAY"', ok: false });
  }
  // A valid mode needs a live venue to change it.
  // Refuse rather than guess what the venue would answer.
  return json(501, { error: "position mode change not implemented", ok: false });
}

export const routes: FamilyRoute[] = [



  { method: "POST", path: "/api/contexts/run-markets", handle: (rc, deps) => runMarkets(rc, deps.settings, deps.config) },
  { method: "GET", path: "/api/dca/atr-preview", handle: atrPreview },
  { method: "POST", path: "/api/refresh-universe", handle: (rc, deps) => refreshUniverse(rc, deps.settings) },
  { method: "POST", path: "/api/universe/preview", handle: () => json(400, { error: "Pair preview needs the exact selected account and market", ok: false }) },
  { method: "POST", path: "/api/venue/position-mode", handle: (rc) => positionMode(rc) },
];

