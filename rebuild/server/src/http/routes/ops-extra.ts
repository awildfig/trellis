/**
 * The operational routes that do not belong to a bot family: grids, the Hedge
 * Bot's command surface, context planning, the DCA preview, universe refresh
 * and position mode.
 *
 * Written from the recorded answers in `corpus/http-full-baseline.json` and the
 * specs named per handler. On a credential-free install most of these are
 * refusals, and the refusal sentence is the behaviour: it is what the UI shows
 * next to the button that failed.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import type { Config } from "../../env.ts";
import {
  accounts as accountsOf,
  contextIds,
  primaryContext,
  resolveContext,
  saveSettings,
  soleContext,
  type Settings,
} from "../../state/store.ts";
import type { FamilyRoute } from "./family.ts";

/** The Hedge Bot's two refusals: one names the context, one names the account. */
const HEDGE_CONTEXT = "Hedge Bot is not available in this trading context";
const HEDGE_ACCOUNT = "Hedge Bot is not available in this account";

/**
 * `Jq`'s two sentences (spec/grids.md step 3). Which one a caller sees depends
 * on whether any account is stored at all, not on the context: with one
 * connected the UI is told to pick it in the header, with none to go and add one.
 */
const NO_ACCOUNT =
  "No exchange account is connected, so nothing can be traded yet. Connect your exchange API key under Accounts.";
const NO_CREDENTIALS =
  "No exchange credentials are bound here, so this market cannot place, read or close an order." +
  " Select a connected account in the header, or reconnect its API key under Accounts.";

function ctxOrSole(rc: RequestContext, settings: Record<string, any>): string {
  return rc.url.searchParams.get("ctx") ?? soleContext(settings)?.id ?? "";
}

/**
 * The body reader every grid POST uses: `E0(r)` with exceptions disabled, so
 * malformed JSON becomes `{}` and the handler's own validation produces the
 * 400 (spec/grids.md, "Context resolution"). There is no invalid-JSON path on
 * these routes, and a rebuild that added one would answer a status the shipped
 * build never sends.
 */
function bodyOf(rc: RequestContext): Record<string, any> {
  if (!rc.body.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(rc.body);
  } catch {
    return {};
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, any>)
    : {};
}

/**
 * `ps(body.ctx, label, u)` (spec/grids.md, "Context resolution").
 *
 * `u` is the single live context key captured once per request, or null when
 * the install did not have exactly one — which is why the two `u`-shaped
 * refusals exist and why they are worded differently from the named-context
 * one. The order is the point: a named context is resolved by name only, and
 * an unnamed request falls back to `u` before the live registry is consulted.
 */
function ps(
  body: Record<string, any>,
  label: string,
  u: string | null,
  settings: Settings,
): { readonly ok: true; readonly key: string } | { readonly ok: false; readonly error: string } {
  const named = typeof body.ctx === "string" ? body.ctx.trim() : "";

  if (!named && u !== null) {
    if (!resolveContext(settings, u)) {
      return { ok: false, error: `${label} refused: context ${u} stopped after this request began.` };
    }
    return { ok: true, key: u };
  }

  if (!named && u === null) {
    return {
      ok: false,
      error:
        `${label} refused: this request did not name a context and there was not exactly one` +
        " live context when it began. Reload the page before trying again.",
    };
  }

  if (!resolveContext(settings, named)) {
    return {
      ok: false,
      error: `${label} refused: context ${named} is not running anymore. Reload the page before trying again.`,
    };
  }
  return { ok: true, key: named };
}

/**
 * `POST /api/grids/create` (spec/grids.md, "Create").
 *
 * The gate runs before the context is even resolved, so a flag-off install
 * refuses identically for every body. Everything after the gate is implemented
 * up to the first branch that needs a live venue: context resolution, then
 * `Jq`'s credentials refusal, then the missing grid service. On a
 * credential-free install that is the whole reachable surface — the grid engine
 * itself has nothing to place an order on.
 */
function gridCreate(rc: RequestContext, settings: Settings, config: Config): Response {
  if (!config.gridCreateEnabled) {
    return json(400, { error: "Grid bots are not offered in this release.", ok: false });
  }

  const body = bodyOf(rc);
  const u = soleContext(settings)?.id ?? null;
  const resolved = ps(body, "Grid create", u, settings);
  if (!resolved.ok) return json(409, { error: resolved.error, ok: false });

  // `Jq({hasCredentials: !ctx.noTrade, sim: ctx.mode === "sim", accountsConnected})`.
  // A context holds keys only through a stored account, so on this slice the
  // context has credentials exactly when an account exists. `sim` is a context
  // mode the document does not carry here, so it is false — the shipped seed
  // has no demo workspace either.
  const connected = accountsOf(settings).length;
  const hasCredentials = connected > 0;
  const sim = false;
  if (!hasCredentials && !sim) {
    return json(409, { error: connected > 0 ? NO_CREDENTIALS : NO_ACCOUNT, ok: false });
  }

  // Past the credential refusal the context must own a grid service. This
  // rebuild has no engine, so it says so with the shipped sentence rather than
  // pretending a grid was priced.
  return json(503, { error: "grid service not ready", ok: false });
}

function gridId(rc: RequestContext): string {
  if (!rc.body.trim()) return "";
  try {
    const body = JSON.parse(rc.body) as Record<string, unknown>;
    const value = body.gridId ?? body.id ?? body.grid ?? "";
    return typeof value === "string" ? value : String(value ?? "");
  } catch {
    return "";
  }
}

function gridRefusal(rc: RequestContext, settings: Record<string, any>): Response {
  const ctx = ctxOrSole(rc, settings);
  const id = gridId(rc);
  // Two spaces after "grid" are the product's own: the id is interpolated into
  // the sentence and the shipped string does not trim it.
  return json(404, { error: `grid ${id} is not in context ${ctx}`, grids: [], ok: false });
}

/** `POST /api/grids/backtest` (spec/grids.md: the symbol gate precedes the run). */
function gridBacktest(rc: RequestContext): Response {
  let symbol = "";
  try {
    symbol = String((JSON.parse(rc.body) as Record<string, unknown>)?.symbol ?? "");
  } catch {
    symbol = "";
  }
  if (!symbol) return json(400, { error: "symbol required", ok: false });
  return json(501, { error: "grid backtest not implemented", ok: false });
}

function gridUpdate(rc: RequestContext, settings: Record<string, any>): Response {
  return json(404, {
    applied: [],
    grids: [],
    ok: false,
    reason: "unknown grid",
    refused: [],
  });
}

function gridEditability(rc: RequestContext, settings: Record<string, any>): Response {
  const ctx = ctxOrSole(rc, settings);
  const id = rc.url.searchParams.get("gridId") ?? rc.url.searchParams.get("id") ?? "";
  return json(404, { ok: false, reason: `grid ${id} is not in context ${ctx}` });
}

/**
 * `POST /api/contexts/run-markets`.
 *
 * The plan is the settings document's own contexts, in document order: with one
 * context there is nothing to start or stop, which is what the note says.
 *
 * The write is part of the contract, not a side effect: the shipped handler
 * stores `settings.runMarkets` (account id to the markets that validated) on the
 * settings document, and every later `GET /api/state` reports it. Measured on a
 * fresh reference copy: the key is absent before the first call and `{}` after
 * it, and a second call is idempotent. With no connected account no market can
 * validate, so the map stays empty — but it exists from then on, which is why
 * the sweep used to skip this case rather than compare it.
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
 * `GET /api/dca/atr-preview` (spec/bot-config.md, the DCA ladder section).
 *
 * A static ladder is the same on every pair, so the per-pair table is empty and
 * the note says so. `counts` is null for the same reason: there is no ATR to
 * count candles from.
 */
function atrPreview(rc: RequestContext, settings: Record<string, any>): Response {
  const ctx = ctxOrSole(rc, settings);
  if (!ctx) {
    return json(400, { ok: false, error: "DCA preview requires an exact ctx." });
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
  // Not observed on a credential-free install: the recorded case never sends a
  // valid mode. Refuse rather than guess what the venue would answer.
  return json(501, { error: "position mode change not implemented", ok: false });
}

export const routes: FamilyRoute[] = [
  { method: "POST", path: "/api/grids/create", handle: (rc, deps) => gridCreate(rc, deps.settings, deps.config) },
  { method: "POST", path: "/api/grids/backtest", handle: (rc) => gridBacktest(rc) },
  { method: "POST", path: "/api/grids/delete", handle: (rc, deps) => gridRefusal(rc, deps.settings) },
  { method: "POST", path: "/api/grids/restart", handle: (rc, deps) => gridRefusal(rc, deps.settings) },
  { method: "POST", path: "/api/grids/stop", handle: (rc, deps) => gridRefusal(rc, deps.settings) },
  { method: "POST", path: "/api/grids/update", handle: (rc, deps) => gridUpdate(rc, deps.settings) },

  { method: "POST", path: "/api/hedge-attach/attach", handle: () => json(503, { error: HEDGE_CONTEXT, ok: false }) },
  { method: "POST", path: "/api/hedge-attach/detach", handle: () => json(503, { error: HEDGE_CONTEXT, ok: false }) },
  { method: "POST", path: "/api/hedge-attach/close-tranches", handle: () => json(503, { error: HEDGE_CONTEXT, ok: false }) },
  { method: "POST", path: "/api/hedge-attach/retry-stops", handle: () => json(503, { error: HEDGE_CONTEXT, ok: false }) },
  { method: "POST", path: "/api/hedge-attach/resolve-close-accounting", handle: () => json(503, { error: HEDGE_ACCOUNT, ok: false }) },

  { method: "POST", path: "/api/hedge/simulate", handle: (rc) => hedgeSimulate(rc) },

  { method: "POST", path: "/api/contexts/run-markets", handle: (rc, deps) => runMarkets(rc, deps.settings, deps.config) },
  { method: "GET", path: "/api/dca/atr-preview", handle: (rc, deps) => atrPreview(rc, deps.settings) },
  { method: "POST", path: "/api/refresh-universe", handle: (rc, deps) => refreshUniverse(rc, deps.settings) },
  { method: "POST", path: "/api/universe/preview", handle: () => json(400, { error: "Pair preview needs the exact selected account and market", ok: false }) },
  { method: "POST", path: "/api/venue/position-mode", handle: (rc) => positionMode(rc) },
];

/** `POST /api/hedge/simulate`: an exact ctx is required before any simulation. */
function hedgeSimulate(rc: RequestContext): Response {
  const ctx = rc.url.searchParams.get("ctx");
  if (!ctx || !ctx.trim()) {
    return json(400, { ctx: null, error: "Hedge Bot simulator requires an exact ctx.", ok: false });
  }
  return json(404, { ctx, error: "Hedge Bot simulator not implemented", ok: false });
}
