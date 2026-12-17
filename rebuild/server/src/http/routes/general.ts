/**
 * Routes that answer without a trading context: health, session, accounts,
 * the venue registry, static catalogue reads, and the Earn refusal.
 *
 * Each handler carries the section of the spec it was written from. Where the
 * shipped product answers with an empty list on a fresh install, this answers
 * with a computed empty list rather than a constant, so wiring real data later
 * changes one function instead of every caller.
 */

import type { Config } from "../../env.ts";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { extname, resolve, sep } from "node:path";
import { json, type RequestContext, type Response, text } from "../pipeline.ts";
import { sessionAnswer } from "../auth.ts";
import { accounts as accountsOf, primaryContext, type Settings } from "../../state/store.ts";
import { accountsView } from "../../state/account-view.ts";
import { venues } from "../../domain/venues.ts";
import { indicatorCatalogue } from "../../domain/indicators.ts";
import { bandsEnabled } from "../../runtime/bands.ts";

export interface RouteDeps {
  readonly config: Config;
  readonly settings: Settings;
}

export function health(_ctx: RequestContext, deps: RouteDeps): Response {
  // Spec/server.md 3: health short-circuits before every gate but URL parsing,
  // and answers to GET and HEAD only.
  return json(200, { ok: true, version: deps.config.version });
}

/**
 * `GET /api/features`: which parts of the desk work on this install. The page
 * builds its navigation from this, so a screen that cannot work yet is not
 * offered. Each flag turns true when its part is finished, not before.
 */
export function features(_ctx: RequestContext, _deps: RouteDeps): Response {
  return json(200, {
    ok: true,
    features: {
      bands: bandsEnabled(),
      hedge: false,
      grids: false,
      strategyBuilder: false,
      updater: false,
    },
  });
}

export function session(ctx: RequestContext, deps: RouteDeps): Response {
  // A loopback-only install has no login at all, and says so rather than
  // pretending somebody is signed in; a server install answers from its sessions.
  return sessionAnswer(ctx, deps.config);
}

export function loginPage(_ctx: RequestContext, _deps: RouteDeps): Response {
  for (const url of [new URL("../../../../ui/login.html", import.meta.url), new URL("../../../ui/login.html", import.meta.url)]) {
    try {
      return { status: 200, body: readFileSync(url, "utf8"), contentType: "text/html; charset=utf-8" };
    } catch {
      continue;
    }
  }
  return { status: 404, body: "not found", contentType: "" };
}

export function accounts(_ctx: RequestContext, deps: RouteDeps): Response {
  // Spec/accounts.md: the list carries the capacity picture the UI needs to
  // decide whether to disable "add account". With no licence-imposed limit the
  // numbers are null, not zero: null means "no cap", 0 would mean "none left".
  //
  // The rows are `accountsView`, the same decoration module the state document
  // uses, so the header and the Accounts screen cannot disagree about which
  // account is active or why it cannot trade.
  const stored = accountsOf(deps.settings);
  const activeId = stored[0]?.id ?? null;
  // The primary context follows the active account, not the first context in the
  // settings file: a machine that adopted an account earlier still keeps the old
  // env context row, and the product points its view at the account it trades.
  const activeRow = stored.find((account) => account.id === activeId) as Record<string, any> | undefined;
  const primary = activeRow
    ? `${activeRow.id}:${Array.isArray(activeRow.markets) && activeRow.markets.length ? activeRow.markets[0] : "futures"}`
    : primaryContext(deps.settings);
  return json(200, {
    accountCapacity: {
      atLimit: false,
      limit: null,
      remaining: null,
      used: stored.length,
    },
    accounts: accountsView(deps.settings),
    activeId,
    primaryContext: primary,
  });
}

export function connectInfo(_ctx: RequestContext, _deps: RouteDeps): Response {
  // Spec/accounts.md: the answer exists so the UI can show where a phone should
  // point. On a machine with no public interface it says so plainly instead of
  // inventing an address.
  return json(200, {
    ok: true,
    serverAddress: {
      addresses: [],
      note: "This server has no public address on its own network interface (it is probably behind a router or NAT). Find its public IP in your hosting provider's control panel.",
      source: "none",
    },
  });
}

export function venueList(_ctx: RequestContext, _deps: RouteDeps): Response {
  // Spec/venues.md: always all seven, in registry order, whatever is connected.
  return json(200, { ok: true, venues });
}

export function supportFaq(_ctx: RequestContext, _deps: RouteDeps): Response {
  // Spec/support.md: the FAQ is served from the local shelf. A fresh install has
  // an empty shelf, and an empty list is the honest answer, not a 404.
  return json(200, { faqs: [], ok: true });
}

export function strategiesGallery(_ctx: RequestContext, _deps: RouteDeps): Response {
  // Spec/strategy-routes.md: the gallery proxies the community hub. With no hub
  // linked, `source` still names where the (empty) list came from.
  return json(200, { ok: true, source: "hub", strategies: [] });
}

export function earn(_ctx: RequestContext, _deps: RouteDeps): Response {
  // Earn was a paid hub feature. Currents Desk is free and open source with no
  // licence or hub account, so Earn is not part of it.
  return json(404, { error: "Earn is not part of Currents Desk.", ok: false });
}

export function indicators(_ctx: RequestContext, _deps: RouteDeps): Response {
  // Spec/strategy-routes.md: the catalogue is content, generated from the
  // reference server by tools/gen_indicators_ts.py.
  return json(200, indicatorCatalogue());
}

export function uiDocument(_ctx: RequestContext, _deps: RouteDeps): Response {
  // The root document. The rebuild ships its own page by design (compare mode
  // `shape` in the harness), and this is the shell every screen will hang from:
  // it reads health, session, accounts and state, so a broken control plane is
  // visible in the browser instead of only in the harness.
  //
  // Two layouts, because the installer stages the UI beside the server while a
  // checkout keeps it in `rebuild/ui`: a missing page is a 404 like any other,
  // not a crash.
  const candidates = [
    new URL("../../../../ui/index.html", import.meta.url),
    new URL("../../../ui/index.html", import.meta.url),
  ];
  for (const url of candidates) {
    try {
      const body = readFileSync(url, "utf8");
      return { status: 200, body, contentType: "text/html; charset=utf-8" };
    } catch {
      continue;
    }
  }
  return { status: 404, body: "not found", contentType: "" };
}

const ASSET_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Files under `ui/assets/`: the self-hosted fonts and the mark. Only known file
 * types are served, and the resolved path must stay inside the assets folder, so
 * `..` or an encoded separator cannot reach anything else on the machine.
 */
export function uiAsset(ctx: RequestContext, _deps: RouteDeps): Response {
  const notFound: Response = { status: 404, body: "not found", contentType: "" };
  let relative: string;
  try {
    relative = decodeURIComponent(ctx.url.pathname.slice("/assets/".length));
  } catch {
    return notFound;
  }
  const type = ASSET_TYPES[extname(relative).toLowerCase()];
  if (!type || relative.includes("\0")) return notFound;
  const roots = [
    new URL("../../../../ui/assets/", import.meta.url),
    new URL("../../../ui/assets/", import.meta.url),
  ];
  for (const url of roots) {
    const root = fileURLToPath(url);
    const target = resolve(root, relative);
    if (!target.startsWith(root.endsWith(sep) ? root : root + sep)) return notFound;
    try {
      if (!statSync(target).isFile()) continue;
      return {
        status: 200,
        body: readFileSync(target),
        contentType: type,
        // Fonts never change within a version; let the browser keep them.
        headers: { "cache-control": "public, max-age=86400" },
      };
    } catch {
      continue;
    }
  }
  return notFound;
}

export function marketplaceProxy(_ctx: RequestContext, _deps: RouteDeps): Response {
  // Spec/marketplace.md: with no hub linked the local prefix answers first and
  // the canonical spellings fall through to a proxy that is not there. The
  // result is a 404 envelope, not a plain 404, because the UI parses it.
  return json(404, { error: "not found", ok: false });
}

export function qflStatus(rc: RequestContext, _deps: RouteDeps): Response {
  // Spec/misc-routes.md: the branch matches only when the path is followed by a
  // question mark, which is the quirk the shipped bundle has and the reason the
  // route was missed by the first inventory pass.
  if (!rc.request.url.endsWith("?")) return text(404, "not found");
  return json(404, { error: "QFL bot not found on this account and market", ok: false });
}

export function resistanceFadeStatus(rc: RequestContext, _deps: RouteDeps): Response {
  if (!rc.request.url.endsWith("?")) return text(404, "not found");
  return json(404, { error: "Resistance Fade bot not found on this account and market", ok: false });
}

export function botsCreate(_ctx: RequestContext, deps: RouteDeps): Response {
  // Spec/bots.md: creating a bot is refused before any validation when there is
  // no account to trade, because a bot without an account is a bot that cannot
  // act. The sentence names the remedy.
  if (accountsOf(deps.settings).length === 0) {
    return json(400, {
      error:
        "No exchange account is connected, so nothing can be traded yet. Connect your exchange API key under Accounts.",
      ok: false,
    });
  }
  return json(501, { error: "bot creation not implemented", ok: false });
}
