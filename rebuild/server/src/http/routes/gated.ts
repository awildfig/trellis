/**
 * The gated rows.
 *
 * Four routes in the inventory do not behave like their family: their answer is
 * decided by a build flag or by a branch that is compiled dead, so neither
 * `spec/accounts.md` nor `spec/marketplace.md` can describe them as one more
 * handler. They live here, together, because what they have in common is the
 * gate rather than the family — and because the sweep's ledger names them as a
 * group.
 *
 *   `GET|POST /api/accounts`            spot is dropped unless LIQHUNTER_SPOT_OFFER_TEST=1
 *   `GET|POST /api/marketplace/local/catalogue`
 *                                       the local caller's licence gate answers first
 *   `POST /api/weex/canary`             the handler's first statement is a hard 404
 *
 * Every sentence and every status here was measured against a reference copy in
 * both flag states (`harness/http-gated.json`), or read out of the shipped
 * bundle where the branch needs a connected account, which is named per handler.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { accounts as accountsOf, type Settings } from "../../state/store.ts";
import { venues, venueOrNull } from "../../domain/venues.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

/**
 * The markets each venue declares **before** the spot switch is applied.
 *
 * `domain/venues.ts` is generated from the catalogue the route serves, which is
 * the post-filter answer on this install (spot dropped), so the pre-filter set
 * cannot be derived from it: bybit's row would read `futures` only. The one
 * venue that declares spot is bybit (spec/accounts.md, "The venue registry"),
 * and this table exists so that the gate can be computed instead of the spot
 * entry being hard-coded into a sentence.
 */
const DECLARED_MARKETS: Readonly<Record<string, readonly string[]>> = {
  bybit: ["futures", "spot"],
  bitunix: ["futures"],
  bitget: ["futures"],
  binance: ["futures"],
  aster: ["futures"],
  weex: ["futures"],
  blofin: ["futures"],
};

/**
 * `wN(venue, markets)`: intersect the requested list with the venue's declared
 * markets, then drop `spot` unless the build flag is set. Read at call time, not
 * at import time, so the gate is the same one the process booted with.
 */
function offeredMarkets(venueId: string): string[] {
  const declared = DECLARED_MARKETS[venueId] ?? [];
  return process.env.LIQHUNTER_SPOT_OFFER_TEST === "1"
    ? [...declared]
    : declared.filter((market) => market !== "spot");
}

type BodyRead =
  | { readonly kind: "body"; readonly value: Record<string, any> }
  | { readonly kind: "refused"; readonly response: Response };

/**
 * `E0(r, true)` as the accounts route reads it (spec/accounts.md: every
 * mutating route here is wrapped in the same envelope).
 *
 * Both refusals are the reference's own, measured: malformed JSON answers the
 * parser's message without the `SyntaxError:` prefix, and a body that parses to
 * anything but an object answers one sentence. They are not interchangeable with
 * an empty body — `{}` is a body, and it walks the route's chain.
 */
function readObjectBody(rc: RequestContext): BodyRead {
  const raw = rc.body.trim();
  if (!raw) return { kind: "body", value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      kind: "refused",
      response: json(400, { error: message.replace(/^SyntaxError:\s*/, ""), ok: false }),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      kind: "refused",
      response: json(400, { error: "request body must be a JSON object", ok: false }),
    };
  }
  return { kind: "body", value: parsed as Record<string, any> };
}

/** `o20()`: the hosted account limit, null when the env var is unset. */
function hostedAccountLimit(): number | null {
  const raw = (process.env.LIQHUNTER_HOSTED_MAX_ACCOUNTS ?? "").trim();
  if (!raw) return null;
  const limit = Number(raw);
  return Number.isFinite(limit) ? limit : null;
}

/** The reference's registry note for the one venue that is not live. */
const BLOFIN_NOTE = "Not offered in this release; no new BloFin accounts are accepted.";

/**
 * Aster's credential table, transcribed from the bundle (`aue`, `:209302`).
 *
 * It is *not* `domain/venues.ts`'s `credentialFields`: that copy is the form's
 * help text ("Open … choose the Pro API tab, and copy …"), while the refusal
 * this route sends interpolates the validator's own shorter `where`. Measured
 * against the reference, the two differ in wording, so a rebuild that reused the
 * form's copy would answer a sentence the product never sends.
 */
const ASTER_WALLET_PAGE = "https://www.asterdex.com/en/api-wallet";

const ASTER_FIELDS = [
  {
    label: "API wallet address",
    slot: "apiKey",
    where: `${ASTER_WALLET_PAGE} \u2192 the "Pro API" tab \u2192 the API wallet's own address`,
  },
  {
    label: "API wallet private key",
    slot: "apiSecret",
    where: `${ASTER_WALLET_PAGE} \u2192 the "Pro API" tab \u2192 shown ONCE when the API wallet is created`,
  },
  {
    label: "Master account wallet address",
    slot: "passphrase",
    where:
      "the wallet address you connect to Aster with \u2014 shown top-right in the app, and beside the API wallet on the same page",
  },
] as const;

const ASTER_FIELD_LIST = ASTER_FIELDS.map((field) => field.label).join(", ");

/** `_P`: lowercase, trim, and drop the `0x` prefix before a shape test. */
function hexBody(value: unknown): string {
  const text = String(value ?? "").trim().toLowerCase();
  return text.startsWith("0x") ? text.slice(2) : text;
}

/** `Yvt`: a 40-character hex wallet address, with or without `0x`. */
function isWalletAddress(value: unknown): boolean {
  return /^[0-9a-f]{40}$/.test(hexBody(value));
}

interface CredentialRefusal {
  readonly field: string;
  readonly error: string;
}

/**
 * `GIe` (`:209371`): the wallet trio Aster needs, checked before any network
 * call. All five refusals are local and were measured against the reference, so
 * they are implemented rather than guessed — the branch behind them (the venue
 * key check) is where this route stops.
 */
function asterCredentials(body: Record<string, any>): CredentialRefusal | null {
  for (const field of ASTER_FIELDS) {
    if (String(body[field.slot] ?? "").trim()) continue;
    return {
      field: field.slot,
      error:
        `Aster needs the ${field.label} and it was left empty. Find it at ${field.where}.` +
        ` All three of Aster's credentials are required: ${ASTER_FIELD_LIST}.`,
    };
  }

  const address = body.apiKey;
  const secret = body.apiSecret;
  const master = body.passphrase;

  if (!isWalletAddress(address)) {
    return {
      field: "apiKey",
      error:
        `The ${ASTER_FIELDS[0].label} must be a 40-character hex wallet address (0x\u2026); this one is` +
        ` ${hexBody(address).length} character(s). \u26a0 If you pasted an Aster API KEY here, that is the` +
        " V1 credential and Currents Desk no longer speaks V1 \u2014 Aster stopped issuing V1 keys on 25 March" +
        ` 2026. Create an API wallet at ${ASTER_WALLET_PAGE} (the "Pro API" tab) and use its address.`,
    };
  }
  if (!/^[0-9a-f]{64}$/.test(hexBody(secret))) {
    return {
      field: "apiSecret",
      error:
        `The ${ASTER_FIELDS[1].label} must be 64 hex characters (0x\u2026); this one is` +
        ` ${hexBody(secret).length} character(s). It is shown ONCE, when the API wallet is created at` +
        ` ${ASTER_WALLET_PAGE}. If it was not saved, create a new API wallet \u2014 the key cannot be re-read.`,
    };
  }
  if (master && !isWalletAddress(master)) {
    return {
      field: "passphrase",
      error:
        `The ${ASTER_FIELDS[2].label} must be a 40-character hex wallet address (0x\u2026); this one is` +
        ` ${hexBody(master).length} character(s). This is ${ASTER_FIELDS[2].where}.`,
    };
  }
  if (master && hexBody(address) === hexBody(master)) {
    return {
      field: "passphrase",
      error:
        `The ${ASTER_FIELDS[2].label} and the ${ASTER_FIELDS[0].label} are the same address. They are two` +
        " different wallets: the API wallet SIGNS, and the master account wallet OWNS it. Aster counts its" +
        " order limit per ACCOUNT, so Currents Desk paces every API wallet of one account together \u2014 and" +
        " it can only do that if it knows which account this wallet belongs to. The master wallet is" +
        ` ${ASTER_FIELDS[2].where}.`,
    };
  }
  return null;
}

/**
 * `POST /api/accounts` (spec/accounts.md, "Adding an account").
 *
 * The chain is the specification and every step exists to stop the next one from
 * wasting an exchange call, so the order is implemented literally: capacity,
 * venue known, venue live, market scope, environment, the Bitunix gate, the
 * credential-generation gate, Aster's wallet trio — and then the venue
 * validation, which needs a real exchange and is where this rebuild stops.
 *
 * The market-scope step is the one this route is gated on. Measured against two
 * reference copies of the same build:
 *
 *   flag unset, `markets: ["spot"]`         400 "spot is outside the first-release Bybit scope. Available markets: futures."
 *   flag unset, `markets: ["spot","inverse"]`
 *                                           400 "spot, inverse are outside the first-release Bybit scope. Available markets: futures."
 *   flag set,   `markets: ["spot","inverse"]`
 *                                           400 "inverse is outside the first-release Bybit scope. Available markets: futures, spot."
 *
 * so the flag does not only stop the refusal: it changes the "Available
 * markets" tail of the next one, which is why the corpus keeps both states.
 *
 * Not implemented: the credential validation (step 11 onward). On a reference
 * copy with an empty key pair it is not even answerable without the install's
 * secret — it throws at the encrypt step, `{"error":"Error: LIQHUNTER_SECRET not
 * set — cannot decrypt…"}` or a `TypeError` about a missing `data` argument
 * depending on whether the secret is set — and with keys present it asks the
 * venue (`Bybit rejected these API credentials.`, `errorKind: credentials`).
 * Reproducing either would mean reproducing another install's environment, so
 * this answers the not-implemented envelope instead. The probes that settle it
 * are in `coverage-sweep.md`.
 */
function accountsCreate(rc: RequestContext, settings: Settings): Response {
  const read = readObjectBody(rc);
  if (read.kind === "refused") return read.response;
  const body = read.value;

  const used = accountsOf(settings).length;
  const limit = hostedAccountLimit();
  const capacity = {
    atLimit: limit !== null && used >= limit,
    limit,
    remaining: limit === null ? null : Math.max(0, limit - used),
    used,
  };
  if (capacity.atLimit) {
    return json(409, {
      accountCapacity: capacity,
      error: `This hosted plan supports up to ${limit} connected exchange accounts. Remove an account before adding another.`,
      ok: false,
    });
  }

  // `typeof m.exchange === "string" && m.exchange ? m.exchange.toLowerCase() : "bybit"`.
  // The field is `exchange`; `venue` is not read by this route, so a body that
  // sends only `venue` is a bybit request. No trimming: the original does not
  // trim, and an unknown id is reported with the raw string.
  const rawVenue = body.exchange;
  const venueId = typeof rawVenue === "string" && rawVenue ? rawVenue.toLowerCase() : "bybit";
  const supported = venues.map((venue) => venue.id).join(", ");
  const venue = venueOrNull(venueId);
  if (!venue) {
    return json(400, { error: `unknown exchange "${String(rawVenue)}" \u2014 supported: ${supported}`, ok: false });
  }

  // `ewe()` is every key of the registry, so the "not offered in this build"
  // step cannot fire for any of the seven; it is kept in spec/accounts.md's
  // order table, and there is no branch here to reproduce.

  if (!venue.live) {
    // The route interpolates the registry's own `note`. `domain/venues.ts` is
    // the generated catalogue and its blofin note is a paraphrase of the
    // product's ("this build does not offer it, so no new BloFin account can be
    // added" against "Not offered in this release; no new BloFin accounts are
    // accepted."), so the sentence is taken from the reference answer here
    // rather than from the catalogue. Whoever regenerates that file can delete
    // this override.
    const note = venue.id === "blofin" ? BLOFIN_NOTE : venue.note;
    return json(400, { error: `${venue.label} isn't live yet \u2014 ${note}`, ok: false });
  }

  const requested: string[] = Array.isArray(body.markets) && body.markets.length
    ? (body.markets as unknown[]).map(String)
    : ["futures"];
  const offered = offeredMarkets(venue.id);
  const outside = requested.filter((market) => !offered.includes(market));
  if (outside.length) {
    return json(400, {
      error:
        `${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} outside the first-release` +
        ` ${venue.label} scope. Available markets: ${offered.join(", ")}.`,
      ok: false,
    });
  }

  // `xce(venue, env, testnet, {offerDemo})`. `offerDemo` is the licence plan's
  // demo-only flag, which this install does not have, so demo is refused for
  // every venue that has one — and the sentence names the venue either way.
  const environment = typeof body.env === "string" && body.env.trim()
    ? body.env.trim().toLowerCase()
    : body.testnet === true
      ? "testnet"
      : "mainnet";
  if (environment === "demo") {
    if (!venue.hasDemo || !venue.live) {
      return json(400, {
        error: `${venue.label} has no demo environment in this app. Connect a key created in your live ${venue.label} account.`,
        ok: false,
      });
    }
    return json(400, {
      error: `Demo accounts are not offered in this release yet. Connect a key created in your live ${venue.label} account.`,
      ok: false,
    });
  }
  if (environment !== "mainnet") {
    const prefix = environment === "testnet" ? "Testnet" : `Environment ${JSON.stringify(environment)}`;
    return json(400, {
      error:
        `${prefix} accounts are not supported \u2014 Currents Desk trades real or venue-demo accounts only.` +
        ` Connect a key created in your live ${venue.label} account.`,
      ok: false,
    });
  }

  // `ZIe`: Bitunix needs Multi-Trade turned off, either acknowledged in the body
  // or confirmed on a stored account. A credential-free install has neither.
  if (venue.id === "bitunix" && body.multiTradeOff !== true) {
    return json(400, {
      error:
        "Bitunix accounts need Multi-Trade turned off first: Bitunix \u2192 Futures \u2192 Settings (Margin Mode)" +
        " \u2192 Multi-Trade: Off, with 'Apply to all pairs' ticked. Then tick \"I've turned Multi-Trade off\"" +
        " and save again. Nothing was saved.",
      field: "multiTradeOff",
      ok: false,
    });
  }

  const credentialGeneration = String(body.credGen ?? "").trim().toLowerCase();
  if (credentialGeneration && credentialGeneration !== "v3") {
    return json(400, {
      error:
        `unknown credential type "${credentialGeneration}" \u2014 Aster's API wallet ("v3") is the only` +
        " credential scheme this build speaks; V1 API keys were removed in v0.88.7 and Aster stopped" +
        " issuing them on 25 March 2026.",
      ok: false,
    });
  }
  if (credentialGeneration === "v3" && venue.id !== "aster") {
    return json(400, {
      error: `${venue.label} has no API-wallet credential \u2014 that scheme is Aster's.`,
      ok: false,
    });
  }

  if (venue.id === "aster") {
    const refusal = asterCredentials(body);
    if (refusal) {
      return json(400, { error: refusal.error, field: refusal.field, ok: false });
    }
  }

  // Step 11: the venue key check. It asks the exchange; this build has no
  // exchange client and must not answer as if a key had been accepted.
  return json(501, { error: "account creation not implemented", ok: false });
}

/**
 * `GET|POST /api/marketplace/local/catalogue` (spec/marketplace.md, "The read
 * side").
 *
 * The shelf's port is hard-wired to a refusal, but that refusal is not what a
 * fresh install sees: the pipeline's `/api/marketplace/local/` branch requires
 * the licence feature `marketplace` and `MARKETPLACE_ENABLED=1` *before* the
 * local dispatcher, and this install has neither. Measured on two reference
 * copies, GET and POST both answer the caller's envelope — the same one every
 * other local path gets.
 *
 * The 503 shelf sentence is therefore unreachable here and recorded as open:
 * `this install has no marketplace hub connection configured, so the strategy
 * catalogue cannot be read; follows already recorded on this install keep being
 * managed`. Settling it needs a licensed install with MARKETPLACE_ENABLED=1.
 */
function localMarketplaceGated(): Response {
  return json(404, { error: "not found", ok: false });
}

/**
 * `POST /api/weex/canary` (spec/hedge-attach-routes.md 8).
 *
 * Dead twice in 0.92.8: the handler's first statement is `if (!0) { 404 }`, and
 * the worker behind it is a stub that answers `not available in this build`
 * anyway. The measured answer is byte-for-byte the dispatcher tail — 404, plain
 * `not found`, and no content-type header at all — so this handler returns the
 * same shape on purpose. It is registered rather than left to fall through so
 * that a later rewrite of the tail cannot start answering the path with a JSON
 * envelope.
 */
function weexCanary(): Response {
  return { body: "not found", contentType: "", status: 404 };
}

export const routes: FamilyRoute[] = [
  // `GET /api/accounts` is not registered here: the flag reaches the market
  // scope of a creation, not the list, and on an install with no accounts the
  // list is identical in both states (compared, `gated-06`/`gated-17`). Its GET
  // row stays with the rest of the credential plane in `general.ts`.
  { method: "POST", path: "/api/accounts", handle: (rc, deps: FamilyDeps) => accountsCreate(rc, deps.settings) },

  { method: "GET", path: "/api/marketplace/local/catalogue", handle: () => localMarketplaceGated() },
  { method: "POST", path: "/api/marketplace/local/catalogue", handle: () => localMarketplaceGated() },

  { method: "GET", path: "/api/weex/canary", handle: () => weexCanary() },
  { method: "POST", path: "/api/weex/canary", handle: () => weexCanary() },
];
