/**
 * Routes that answer without a trading context: health, session, accounts,
 * the venue registry, static catalogue reads, and the Earn refusal.
 *
 * Where a fresh install has an empty list to report, this answers with a
 * computed empty list rather than a constant, so wiring real data later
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
import { botBands } from "../../runtime/bot-bands.ts";
import { hedgeRunnerActive } from "../../runtime/hedge-runner.ts";
import { gridRunnerActive } from "../../runtime/grid-runner.ts";

export interface RouteDeps {
  readonly config: Config;
  readonly settings: Settings;
}

export function health(_ctx: RequestContext, deps: RouteDeps): Response {
  // Health short-circuits before every gate but URL parsing,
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
      bands: botBands()?.enabled === true,
      manualTrading: true,
      hedge: hedgeRunnerActive,
      grids: gridRunnerActive,
      strategyBuilder: true,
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
  // The list carries the capacity picture the UI needs to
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
  // env context row, and the view points at the account it trades.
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
  // The answer exists so the UI can show where a phone should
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
  // Always all seven, in registry order, whatever is connected.
  return json(200, { ok: true, venues });
}

/** The questions people ask first, answered in plain words. Shown on the Help screen. */
const FAQS: readonly { question: string; answer: string }[] = [
  { question: "Is Trellis really free?",
    answer: "Yes. It is open source under the MIT licence, with no paid tier, licence key or account. Orders Trellis sends to Bybit carry the project's Bybit broker ID, which is how the project is supported." },
  { question: "Can Trellis withdraw my money?",
    answer: "No. It never asks for a key that can withdraw, and it refuses one wherever the exchange says what a key may do (Bitunix, BloFin and Aster do not say). Make your key with read and trade permissions only." },
  { question: "Where are my exchange keys kept?",
    answer: "On this computer only, locked with a key that only this install has. They are sent to the exchange you connected and nowhere else." },
  { question: "How do I try it without real money?",
    answer: "Connect a Bybit Demo account on the Accounts screen. Every screen works the same way, with practice money." },
  { question: "What happens when Trellis is closed or my computer sleeps?",
    answer: "Bots only work while Trellis is running. A stop, a target and any waiting orders already on the exchange stay there. When Trellis starts again it picks up every open trade and carries on. For bots that should run all day, run Trellis on a server." },
  { question: "How do I stop everything at once?",
    answer: "Press Stop all bots on My bots. It stops every bot opening new trades and asks whether to close the open ones too." },
  { question: "How do the ready-made bots work?",
    answer: "They follow the trend. When a coin is above its 50-day average and near its recent high they buy; when it is below and near its recent low they sell short. Each trade uses half your balance at 1x and has a 4% stop, so at most two of them can have a trade open at once. They do best when prices move a long way in one direction, and lose small amounts when prices go sideways." },
  { question: "My averaging bot says No stop. What does that mean?",
    answer: "It waits for the price to come back instead of closing at a loss, so a trade can stay open and hold its margin for a long time. If the price keeps falling the loss keeps growing. You can add a stop under Profit and stop before switching it on." },
  { question: "My bot says it trades with cross margin. Why?",
    answer: "Bybit sets margin for the whole account, not for each bot, so a bot uses whatever your account uses. With cross margin a losing trade can draw on the whole balance. You can change the account's margin mode on Bybit while nothing is open." },
  { question: "How do I get an alert when a bot trades?",
    answer: "On Settings, paste a Discord webhook address under Alerts. Trellis then posts when a bot opens or closes a trade." },
  { question: "Which exchanges work?",
    answer: "Bybit, real and Demo. The Accounts screen lists the others; each is switched on once it passes the same checks." },
  { question: "How do I update?",
    answer: "Download the new version from the project page and run the installer again. Your accounts, bots and settings stay." },
];

export function supportFaq(_ctx: RequestContext, _deps: RouteDeps): Response {
  return json(200, { faqs: FAQS, ok: true });
}

export function indicators(_ctx: RequestContext, _deps: RouteDeps): Response {
  // The catalogue is content, generated from the
  // reference server by tools/gen_indicators_ts.py.
  return json(200, indicatorCatalogue());
}

export function uiDocument(_ctx: RequestContext, _deps: RouteDeps): Response {
  // The root document: the shell every screen hangs from. It reads health,
  // session, accounts and state, so a broken control plane is visible in the
  // browser instead of only in a log.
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

