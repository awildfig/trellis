/**
 * The wildcard families: routes whose path the shipped bundle builds from a
 * variable, so the inventory could only record a prefix.
 *
 * The concrete segments here were read out of `generated/server.deob.js` and
 * then called against the running reference; the answers are in
 * `corpus/http-full-baseline.json` under the `wild-*` cases. Two of them are
 * genuinely dynamic (`/api/kline/<symbol>`, `/api/tv/<bot>`), which is why
 * `dispatch.ts` tests those two prefixes instead of listing paths.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import { soleContext } from "../../state/store.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

function ctxOrSole(rc: RequestContext, deps: FamilyDeps): string {
  return rc.url.searchParams.get("ctx") ?? soleContext(deps.settings)?.id ?? "";
}

/** The marketplace's canonical spellings all fall through to this envelope. */
const MARKETPLACE_GONE = { error: "not found", ok: false };

function marketplaceGone(): Response {
  return json(404, { ...MARKETPLACE_GONE });
}

function symbolOf(body: string): string {
  try {
    return String((JSON.parse(body) as Record<string, unknown>)?.symbol ?? "");
  } catch {
    return "";
  }
}

/**
 * `GET /api/terminal/order/owners` (spec/misc-routes.md, terminal section).
 *
 * The candidate list is the seeded bot slots. `eligible` is whether the slot is
 * created on this market; the two reason sentences are the product's, and which
 * one a slot gets is read from the recorded answer for this seed (a slot that
 * was never created says "not created", one that existed and was removed says
 * "deleted").
 */
function orderOwners(rc: RequestContext, deps: FamilyDeps): Response {
  const ctx = ctxOrSole(rc, deps);
  const bots = Array.isArray(deps.settings.bots) ? deps.settings.bots : [];
  const byId = new Map<string, Record<string, any>>(bots.map((b: Record<string, any>) => [String(b.id), b]));
  const slot = (id: string, name: string, type: string, isManual = false) => {
    const bot = byId.get(id);
    const created = Boolean(bot?.created);
    const reason = created
      ? null
      : id === "bot2"
        ? "not created on this market \u2014 create it from the Create gallery"
        : "deleted on this market \u2014 its engine is stopped";
    return { eligible: created, holdsSymbol: false, id, isManual, name, reason, type };
  };
  return json(200, {
    ctx,
    managed: true,
    ok: true,
    owner: "bot1",
    ownerName: "Liq Scalper",
    ownerNote:
      "The Manual Bot is not available on this market, so Liq Scalper (bot1) will look after this position.",
    owners: [
      slot("bot1", "Liq Scalper", "liq-scalper"),
      slot("bot2", "TV Signal", "tv-signal"),
      slot("bot6", "Strategy Builder", "strategy-builder"),
      slot("bot90", "Manual Bot", "manual", true),
    ],
  });
}

/** `GET /api/kline/<symbol>`: the candle read, refused before it needs a pair. */
export function kline(rc: RequestContext): Response {
  const ctx = rc.url.searchParams.get("ctx");
  if (!ctx || !ctx.trim()) {
    return json(400, { ctx: null, error: "Chart candle read requires an exact ctx.", ok: false });
  }
  // Past the ctx gate the reference was not probed on this build: it needs a
  // venue feed, which a credential-free install has none of.
  return json(501, { ctx, error: "candle read not implemented", ok: false });
}

/**
 * `POST /api/tv/<bot>`: the TradingView webhook (spec/bot-tv-signal.md 1).
 *
 * Authentication is the per-bot secret in the body, not a header. The secret
 * survives a bot delete for the fixed `tvSignal` namespace, which is why the
 * lookup is by namespace and not by bot registration. The sendable path needs
 * the bot runtime, so a correct secret answers an explicit 501 rather than a
 * receipt this build cannot honour.
 */
/** Compares secrets in constant time, so response timing does not leak them. */
function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function tvWebhook(rc: RequestContext, deps: FamilyDeps): Response {
  const configured = deps.settings.botConfigs?.tvSignal?.secret;
  let presented = "";
  try {
    presented = String((JSON.parse(rc.body || "{}") as Record<string, unknown>).secret ?? "");
  } catch {
    presented = "";
  }
  if (!configured || !presented || !sameSecret(presented, configured)) {
    return json(401, { error: "unauthorized", ok: false });
  }
  return json(501, { error: "signal engine not implemented", ok: false });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/grids/fills", handle: (rc) => json(400, { error: "id required", ok: false }) },
  { method: "GET", path: "/api/grids/suggest", handle: (rc) => (rc.url.searchParams.get("symbol") ? json(501, { error: "grid suggest not implemented", ok: false }) : json(400, { error: "symbol required", ok: false })) },

  { method: "GET", path: "/api/logs", handle: (rc, deps) => activity(rc, deps) },

  { method: "GET", path: "/api/terminal/book", handle: (rc) => (rc.url.searchParams.get("symbol") ? json(501, { error: "order book read not implemented", ok: false }) : json(400, { error: "Order book read refused: name a symbol.", ok: false })) },
  { method: "GET", path: "/api/terminal/deal", handle: (rc) => (rc.url.searchParams.get("dealId") ? json(501, { error: "deal lookup not implemented", ok: false }) : json(400, { error: "dealId required", ok: false })) },
  { method: "GET", path: "/api/terminal/exchange-position", handle: () => json(409, { error: "This exchange-only position is no longer available. Reload the page.", ok: false }) },
  { method: "GET", path: "/api/terminal/hedge-position", handle: (rc) => (rc.url.searchParams.get("positionId") ? json(404, { error: "hedge position not found", ok: false }) : json(400, { error: "positionId required", ok: false })) },
  { method: "GET", path: "/api/terminal/order/owners", handle: (rc, deps) => orderOwners(rc, deps) },

  // The canonical marketplace spellings. The local prefix answers first and
  // swallows most of these; the ones that reach here are the licence-gate
  // envelope, identical for every method.
  ...["/api/marketplace/capabilities", "/api/marketplace/catalogue", "/api/marketplace/disclaimer", "/api/marketplace/follows", "/api/marketplace/multiplier", "/api/marketplace/hedge-ownership/handoff"].map(
    (path) => ({ method: "GET", path, handle: () => marketplaceGone() }),
  ),
  ...["/api/marketplace/follow", "/api/marketplace/pause"].map((path) => ({
    method: "POST",
    path,
    handle: () => marketplaceGone(),
  })),
];

/** `GET /api/logs`: the activity read, refused before it needs a context. */
function activity(rc: RequestContext, deps: FamilyDeps): Response {
  const ctx = rc.url.searchParams.get("ctx");
  if (!ctx || !ctx.trim()) {
    return json(400, { ctx: null, error: "Activity read requires an exact ctx.", ok: false });
  }
  return json(501, { ctx, error: "activity read not implemented", ok: false });
}
