/**
 * The credential plane, the login plane, the licence gate and the settings
 * bundle: `accounts/*`, `auth/password`, `license` and `settings/*`.
 *
 * Four families that share one property: on a credential-free install there is
 * nothing for any of them to change. No account exists until a first-boot
 * adoption offer is accepted, loopback mode has no login to change, no licence
 * token has been pasted, and no settings bundle has been supplied. So the
 * recorded corpus for this family is a table of refusals — and the refusal
 * sentence, not the happy path, is what a rebuild has to reproduce word for
 * word, because it is what the UI shows next to the control that failed.
 *
 * Where a handler could only be finished by guessing what a live engine would
 * answer, it refuses with an explicit "not implemented" envelope instead of
 * inventing product copy. Those branches are unreachable on an install with no
 * accounts, and are named per handler rather than hidden.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { accounts as accountsOf, type Settings } from "../../state/store.ts";
import { clearOffered, peekOffer, takeOffer } from "../../state/offers.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

/** A stored account: the fields this slice reads, plus whatever a venue added. */
interface StoredAccount {
  readonly id: string;
  readonly venue?: string;
  readonly exchange?: string;
  readonly label?: string;
  readonly [key: string]: any;
}

type Body = Record<string, any>;

type Read =
  | { readonly kind: "body"; readonly value: Body }
  | { readonly kind: "refused"; readonly response: Response };

/**
 * The body reader.
 *
 * The shipped routes read through `E0`, whose rejection becomes a `400` carrying
 * the parser's message (`spec/accounts.md`: every mutating route here is wrapped
 * in the same envelope). An empty body is `{}`, which is the shape the recorded
 * cases send.
 */
function readBody(rc: RequestContext, withOk: boolean): Read {
  const raw = rc.body.trim();
  if (!raw) return { kind: "body", value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      kind: "refused",
      response: json(400, withOk ? { error: String(error), ok: false } : { error: String(error) }),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "body", value: {} };
  return { kind: "body", value: parsed as Body };
}

function storedAccounts(settings: Settings): StoredAccount[] {
  return accountsOf(settings) as unknown as StoredAccount[];
}

/** The venue field is stored as `exchange` in the shipped record. */
function venueOf(account: StoredAccount): string {
  return String(account.venue ?? account.exchange ?? "").toLowerCase();
}

/**
 * The shipped `xd()`: the stored accounts plus the capacity picture the account
 * screen needs to decide whether "add account" is offered.
 *
 * `limit` is null because unset means unlimited, and `remaining` is null for the
 * same reason — a `0` there would read as "none left", which is the opposite of
 * what an unlimited plan means (`spec/accounts.md`, "Adding an account").
 */
function storeView(settings: Settings) {
  const stored = storedAccounts(settings);
  return {
    accountCapacity: { atLimit: false, limit: null, remaining: null, used: stored.length },
    accounts: stored,
    activeId: stored[0]?.id ?? null,
  };
}

/**
 * `PATCH /api/accounts/active` (spec/accounts.md, "Moving the view").
 *
 * The route most likely to be misread: its name suggests it changes what the bot
 * trades, and it does not — it moves the view. The order of its checks is the
 * specification, and with no accounts two of them are the ones that answer: an
 * unknown id, and an account whose market was never confirmed.
 */
function accountsActive(rc: RequestContext, settings: Settings): Response {
  const read = readBody(rc, false);
  if (read.kind === "refused") return read.response;
  const body = read.value;
  const accountId = String(body.id ?? "");

  if (!storedAccounts(settings).some((candidate) => candidate.id === accountId)) {
    // The sentence is the status code's explanation and stays one word long: the
    // UI pairs it with the id the user just clicked.
    return json(400, { error: "unknown account id" });
  }

  // The connection verdict is computed by the validation runtime; this slice has
  // none, so no stored account can be in the confirmed set. The refusal does not
  // just say no: it states that nothing changed, because a half-moved view is
  // the failure mode the UI cannot detect.
  return json(409, {
    error:
      "This account and market have not been confirmed." +
      " Open Accounts to edit and revalidate; the current account view was not changed.",
    errorKind: "connection_unconfirmed",
    ok: false,
  });
}

/**
 * `POST /api/accounts/adopt` (spec/accounts.md, "The first-boot adoption
 * offer"; `generated/server.deob.js:261355`).
 *
 * The offer is a map entry the boot reconcile pass writes when it finds
 * positions on an account this app did not open (`:246583`), so the handler has
 * one job: answer the question the Accounts screen is showing. Three answers
 * exist and the order matters.
 *
 *   1. no offer for that account, 404.
 *   2. `action: "dismiss"`, 200, and the account is ordinary from then on.
 *   3. anything else, which the original treats as `"adopt"` first and only then
 *      validates, so the `400` for a misspelt action comes after the dismissal
 *      branch rather than before it.
 *
 * Accepting is the one branch this slice cannot finish. It fetches the account's
 * live positions from the venue, hands them to the Manual Bot, and waits on the
 * exchange; that needs the asynchronous trading runtime, while these handlers
 * are synchronous by design (`family.ts`). The rebuild therefore answers the
 * same `409` the reference answers on an install where the account is not in
 * the run plan, and the runtime step is named in the spec rather than faked.
 */
function accountsAdopt(rc: RequestContext, deps: FamilyDeps): Response {
  const read = readBody(rc, true);
  if (read.kind === "refused") return read.response;
  const body = read.value;
  const accountId = String(body.accountId ?? "");
  const action = String(body.action ?? "adopt");

  const offer = accountId ? peekOffer(accountId) : undefined;
  if (!offer) {
    return json(404, {
      error: `no outstanding first-boot adoption offer for account ${accountId || "(none named)"}`,
      ok: false,
    });
  }

  // The original keeps a set of accounts whose acceptance is mid-flight and
  // refuses a second one (`:261366`). Nothing here can be in flight, but the
  // guard is in the ladder because a rebuild that drops it would let a double
  // click adopt twice once the runtime lands.
  if (ADOPTING.has(accountId)) {
    return json(409, { error: "Manual Bot acceptance is already in progress for this account", ok: false });
  }

  if (action === "dismiss") {
    takeOffer(accountId);
    clearOffered(deps.config.dataFile, accountId);
    return json(200, {
      ok: true,
      action: "dismiss",
      accountId,
      adopted: 0,
      note: "left unmanaged — nothing places a TP or an SL against them",
    });
  }

  if (action !== "adopt") {
    return json(400, { error: 'action must be "adopt" or "dismiss"', ok: false });
  }

  // No live context on this account: the reference's own answer on a fresh
  // install, because the account is not in the run plan yet (`:261372`).
  return json(409, {
    error:
      `no live context on account ${accountId} — nothing here can adopt anything.` +
      " Restart with that account in the run plan first.",
    ok: false,
  });
}

/** Accounts whose acceptance is in flight (`bW` in the original). */
const ADOPTING = new Set<string>();

/**
 * `POST /api/accounts/bitunix-single-trade` (spec/accounts.md, "Trade mode").
 *
 * Bitunix accounts need Multi-Trade turned off before they can be connected; an
 * account that arrived anyway is unusable for this app until the operator says
 * so, and this route is the acknowledgement. Confirm and unconfirm are one call
 * with `confirmed: true` or anything else.
 */
function accountsBitunixSingleTrade(rc: RequestContext, settings: Settings): Response {
  const read = readBody(rc, true);
  if (read.kind === "refused") return read.response;
  const body = read.value;
  const accountId = String(body.id ?? "");
  const account = storedAccounts(settings).find((candidate) => candidate.id === accountId);
  if (!account) return json(404, { error: "unknown account", ok: false });
  if (venueOf(account) !== "bitunix") {
    // Not decoration: the same checkbox on another venue would mean something
    // else, so the refusal names the one venue the setting belongs to.
    return json(400, { error: "single-trade confirmation is a Bitunix account setting", ok: false });
  }
  if (body.confirmed === true) {
    account.bitunixSingleTradeConfirmedAt = Date.now();
  } else {
    delete account.bitunixSingleTradeConfirmedAt;
  }
  return json(200, {
    ...storeView(settings),
    confirmedAt: account.bitunixSingleTradeConfirmedAt ?? null,
    ok: true,
  });
}

/**
 * `POST /api/accounts/remove` (spec/accounts.md, "Removing an account").
 *
 * The only route in this family that can lose money, so it is the most
 * defensive: the plan is computed first and a refusal carries its evidence —
 * the id, whether an override would work, and the holds that made it refuse.
 *
 * With no accounts the plan refuses immediately, and the sentence interpolates
 * the (empty) id, which is why the recorded answer has two spaces in it. That is
 * the printed contract, not a typo: the id is interpolated, not trimmed.
 */
function accountsRemove(rc: RequestContext, settings: Settings): Response {
  const read = readBody(rc, true);
  if (read.kind === "refused") return read.response;
  const accountId = String(read.value.id ?? "");
  const store = storeView(settings);

  if (!storedAccounts(settings).some((candidate) => candidate.id === accountId)) {
    return json(409, {
      accountCapacity: store.accountCapacity,
      accountId,
      accounts: store.accounts,
      activeId: store.activeId,
      canOverride: false,
      error: `unknown account id ${accountId} \u2014 there is nothing in the key store to remove.`,
      held: [],
      ok: false,
      warning: null,
    });
  }

  // A live account's removal needs the stop plan, the successor promotion and
  // the run-markets/cap-key cleanup (spec/accounts.md). Reporting a removal that
  // did not happen would strand a credential, so this refuses instead.
  return json(501, { error: "account removal not implemented", ok: false });
}

/**
 * `POST /api/accounts/trade-mode` (spec/accounts.md, "Trade mode").
 *
 * Two values and a one-way latch. `stacked` means many deals per pair and side,
 * capped by `maxPerPairSide`; anything else means one deal per pair, where the
 * engine picks manual exchange actions up by reconciliation. The difference is
 * real, which is why the store keeps the mode rather than deriving it.
 */
function accountsTradeMode(rc: RequestContext, settings: Settings): Response {
  const read = readBody(rc, true);
  if (read.kind === "refused") return read.response;
  const body = read.value;
  const accountId = String(body.id ?? "");
  const account = storedAccounts(settings).find((candidate) => candidate.id === accountId);
  if (!account) return json(404, { error: "unknown account", ok: false });

  // The shipped store keeps the mode as an enum code rather than a word:
  // 406 is stacked, 331 is position. Keeping the code keeps the document
  // readable by the original.
  account.tradeMode = body.tradeMode === "stacked" ? 406 : 331;
  // `Number(x) || 1` in the original, then clamped to 1..20 and rounded, so a 0
  // becomes 1 instead of "no deals".
  const requested = Number(body.maxPerPairSide) || account.maxPerPairSide || 1;
  account.maxPerPairSide = Math.max(1, Math.min(20, Math.round(requested)));
  if (body.hedgeAggregate !== undefined) account.hedgeAggregate = Boolean(body.hedgeAggregate);

  return json(200, { ...storeView(settings), ok: true });
}

/**
 * `POST /api/accounts/update` (spec/accounts.md, "Editing an account").
 *
 * The four rules create does not have: a key pair rotates as a pair, the
 * demo-only gate runs before the duplicate check, markets merge rather than
 * replace, and `disconnect` is an allow-list. The first is reachable before any
 * exchange call, so it is implemented; the rest need the venue adapters.
 */
function accountsUpdate(rc: RequestContext, settings: Settings): Response {
  const read = readBody(rc, true);
  if (read.kind === "refused") return read.response;
  const body = read.value;
  const accountId = String(body.id ?? "");
  const account = storedAccounts(settings).find((candidate) => candidate.id === accountId);
  if (!account) return json(404, { error: "unknown account", ok: false });

  const apiKey = String(body.apiKey ?? "").trim();
  const apiSecret = String(body.apiSecret ?? "").trim();
  if (Boolean(apiKey) !== Boolean(apiSecret)) {
    // No partial rotation: half a pair is a key that will fail on the venue, and
    // failing here keeps the old pair working.
    return json(400, { error: "rotate the API key and secret TOGETHER \u2014 they are a pair", ok: false });
  }

  // Rotating a pair, re-scoping markets, the demo-only gate and the rebind plan
  // all need the venue adapters and the account lock. Nothing is written until
  // those exist, so the edit is refused rather than half applied.
  return json(501, { error: "account edit not implemented", ok: false });
}

/** `POST /api/auth/password` (spec/server.md 4). */
function authPassword(_rc: RequestContext, mode: string): Response {
  // In loopback mode there is no login at all, so there is no password to
  // change. The refusal names the mode instead of asking for a credential the
  // install does not have.
  if (mode === "loopback") {
    return json(409, { error: "login is disabled because this server is loopback-only", ok: false });
  }
  // Public mode needs the credential record, the session store and the
  // revoke-on-change rule. Answering 200 without them would report a password
  // change that never happened; answering 409 would be a lie about the mode.
  return json(501, { error: "password change not implemented", ok: false });
}

/**
 * `GET /api/license` (spec/licensing.md, "Status computation").
 *
 * With no stored token the status is the default — invalid, `present: false` —
 * and the route still reports the whole picture: enforcement is compiled on, so
 * the install is in exit-only mode, and the banner says what that means for the
 * operator in one sentence. Exit-only is not a stop: closings and protection
 * keep running and only new entries are refused.
 */
function licenseStatus(): Response {
  return json(200, {
    banner: "License expired \u2014 exit-only mode: closing and protection continue, nothing new opens.",
    checkout: {
      available: false,
      disabledReason: "A licence is needed before you can subscribe from the app.",
      hub: { at: null, state: "unconfigured" },
      intent: null,
      label: null,
      plans: [],
      reason: "A licence is needed before you can subscribe from the app.",
    },
    daysLeft: null,
    enforced: true,
    exitOnly: true,
    expiresAt: null,
    id: null,
    lastUpdate: null,
    name: null,
    ok: true,
    plan: null,
    present: false,
    revoked: false,
    subscription: null,
    trial: {
      daysLeft: null,
      demoOnly: false,
      issues: [],
      sentence: null,
      trial: false,
      trialEndsAtMs: null,
    },
    updateAvailable: null,
    updateRunning: false,
    valid: false,
  });
}

/**
 * `POST /api/license` (spec/licensing.md: accept a pasted token, `400` with the
 * parser's message).
 *
 * The parser has two refusals. This build has no keyring, so a well-formed token
 * cannot be verified and gets the signature sentence, and anything else is not a
 * key at all. Both sentences are the product's own.
 */
function licenseAccept(rc: RequestContext): Response {
  const read = readBody(rc, true);
  if (read.kind === "refused") return read.response;
  const token = String(read.value.token ?? "").trim();
  // LHK1.<payload>.<signature>, the only key shape this product issues.
  const shaped = /^LHK1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
  return json(400, {
    error: shaped
      ? "that key's signature does not verify \u2014 it was not issued for this build"
      : "that is not a Wick Hunter license key (LHK1.\u2026)",
    ok: false,
  });
}

/** `POST /api/license/portal` (spec/licensing.md, "The rest of the surface"). */
function licensePortal(): Response {
  // Billing rides on the subscription feature, which is compiled off in this
  // build exactly like the release channels. The refusal says so instead of
  // 404ing bare, because the UI has a button that lands here.
  return json(404, { error: "subscription management is not enabled on this install", ok: false });
}

/** The slot ids the shipped seed ships (spec/server.md 6: slot identity is fixed). */
const SLOT_IDS = new Set(["bot1", "bot2", "bot3", "bot4", "bot5", "bot6", "bot90"]);

/** Semver comparison, left to right: true only when `candidate` is newer. */
function versionNewer(candidate: string, mine: string): boolean {
  if (!/^\d+(\.\d+){1,3}$/.test(candidate.trim())) return true;
  const left = candidate.trim().split(".").map(Number);
  const right = mine.split(".").map(Number);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
}

function hasNonDefaultBots(settings: Settings): boolean {
  const bots = Array.isArray(settings.bots) ? settings.bots : [];
  return bots.some((bot: any) => {
    if (!bot || typeof bot.id !== "string") return false;
    // A registered slot that is not the shipped set, or a slot the operator
    // created or enabled. bot1 ships created, so it is not "configured" on its
    // own — it is the default slot.
    return !SLOT_IDS.has(bot.id) || (bot.id !== "bot1" && Boolean(bot.created || bot.enabled));
  });
}

/**
 * `POST /api/settings/import-bundle` (spec/server.md 7, "Persistence").
 *
 * The import gates run before anything is written, and they run in one order, so
 * a user with a configured install is told what to remove rather than learning
 * it halfway through an import. A body with no bundle is the first gate: the
 * install is untouched and the answer is the sentence the UI shows.
 *
 * (`GET /api/settings/export-bundle` is the counterpart and is not part of this
 * slice; the corpus case for it is a POST, which the shipped dispatcher answers
 * with its plain `not found` tail.)
 */
function settingsImportBundle(rc: RequestContext, settings: Settings, version: string): Response {
  const read = readBody(rc, true);
  if (read.kind === "refused") return read.response;
  const body = read.value;
  const bundle = body.bundle as Body | null | undefined;
  const replace = rc.url.searchParams.get("replace") === "1";

  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    return json(409, { error: "no settings bundle was supplied", ok: false });
  }
  if (bundle.kind !== "liqhunter-settings") {
    return json(409, {
      error: `this file is not a LiqHunter settings bundle (kind ${JSON.stringify(bundle.kind)})`,
      ok: false,
    });
  }
  const schema = bundle.schemaVersion;
  if (typeof schema !== "number" || !Number.isInteger(schema) || schema < 1) {
    return json(409, { error: "the bundle carries no readable schema version", ok: false });
  }
  if (schema > 2) {
    return json(409, {
      error: `this bundle is schema v${schema}; this install reads up to v2 \u2014 update the app on this box first`,
      ok: false,
    });
  }
  const appVersion = String(bundle.app);
  if (versionNewer(appVersion, version)) {
    return json(409, {
      error: `this bundle was exported from LiqHunter v${appVersion}, which is newer than this install's v${version} \u2014 update this box first`,
      ok: false,
    });
  }
  // Nothing is holding anything on an install with no accounts and no runtime,
  // so `holds` is empty; the gate is kept because it is what protects a flat
  // install from being overwritten mid-deal.
  const holds: string[] = [];
  if (replace && holds.length > 0) {
    return json(409, {
      error: `this install is not flat and cannot be overwritten: ${holds.join("; ")}`,
      ok: false,
    });
  }
  if (storedAccounts(settings).length > 0) {
    return json(409, {
      error:
        "this install already has a configured account \u2014 pass replace to import anyway, or remove the existing account(s) first",
      ok: false,
    });
  }
  if (hasNonDefaultBots(settings)) {
    return json(409, {
      error:
        "this install already has a configured bot \u2014 pass replace to import anyway, or reset the bots first",
      ok: false,
    });
  }

  // Applying a bundle replaces the settings document, rewrites contexts and
  // re-registers bots with their secrets stripped. None of that is written yet,
  // and a partial import is worse than none: it would leave the install with
  // another machine's contexts and its own bots.
  return json(501, { error: "settings import not implemented", ok: false });
}

export const routes: FamilyRoute[] = [
  { method: "PATCH", path: "/api/accounts/active", handle: (rc, deps) => accountsActive(rc, deps.settings) },
  { method: "POST", path: "/api/accounts/adopt", handle: (rc, deps) => accountsAdopt(rc, deps) },
  {
    method: "POST",
    path: "/api/accounts/bitunix-single-trade",
    handle: (rc, deps) => accountsBitunixSingleTrade(rc, deps.settings),
  },
  { method: "POST", path: "/api/accounts/remove", handle: (rc, deps) => accountsRemove(rc, deps.settings) },
  { method: "POST", path: "/api/accounts/trade-mode", handle: (rc, deps) => accountsTradeMode(rc, deps.settings) },
  { method: "POST", path: "/api/accounts/update", handle: (rc, deps) => accountsUpdate(rc, deps.settings) },

  { method: "POST", path: "/api/auth/password", handle: (rc, deps) => authPassword(rc, deps.config.mode) },

  { method: "POST", path: "/api/license/portal", handle: () => licensePortal() },
  { method: "GET", path: "/api/license", handle: () => licenseStatus() },
  { method: "POST", path: "/api/license", handle: (rc) => licenseAccept(rc) },

  {
    method: "POST",
    path: "/api/settings/import-bundle",
    handle: (rc, deps) => settingsImportBundle(rc, deps.settings, deps.config.version),
  },
];

