/**
 * The bots / deals / feedback / notify routes, checked against the recorded
 * answers in `corpus/http-full-baseline.json`.
 *
 * Each case is served the way the pipeline serves it: a real `Request`, a parsed
 * `URL`, the body as a string, a fresh `seedSettings()` per case (a handler that
 * writes settings must not leak into the next one), and the boot config.
 *
 * The comparison is the harness's, not a string diff (harness/http_diff.py):
 * status, media type, and the JSON tree key by key, where `"<volatile>"` in the
 * reference accepts any live value. Extra keys fail, missing keys fail, and a
 * frozen timestamp is not a pass.
 *
 * `node --experimental-strip-types test/bots-deals.test.mjs` from `rebuild/server`.
 */

import { deepStrictEqual } from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { routes } from "../src/http/routes/bots-deals.ts";
import { seedSettings } from "../src/state/store.ts";
import { loadConfig } from "../src/env.ts";

const here = dirname(fileURLToPath(import.meta.url));
const corpusPath = join(here, "..", "..", "..", "corpus", "http-full-baseline.json");
const baseline = JSON.parse(readFileSync(corpusPath, "utf8"));

/**
 * In scope for this family. `bots-create` and `deals-close` are implemented in
 * `routes/general.ts` already; they are listed here so the gap is visible and
 * skipped rather than silently forgotten.
 */
const IN_SCOPE = [
  "bots-command-webhook-POST",
  "bots-delete-POST",
  "bots-order-POST",
  "bots-preflight-POST",
  "bots-retire-POST",
  "bots-tv-secret-rotate-POST",
  "bots-update-POST",
  "deals-add-funds-POST",
  "deals-close-POST",
  "deals-dca-now-POST",
  "deals-dca-retry-POST",
  "deals-override-POST",
  "feedback-root-POST",
  "notify-routing-GET",
  "notify-routing-PATCH",
  "notify-test-POST",
];

const ELSEWHERE = ["bots-create-POST"];

/** `is_volatile` from the harness, applied to keys the reference kept. */
const VOLATILE_SUFFIXES = ["At", "AtMs", "Ms", "Id"];

function isVolatile(key) {
  if (!key) return false;
  if (key === "valid" || key === "paid" || key === "invalid") return false;
  return VOLATILE_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

function describe(value) {
  return JSON.stringify(value);
}

/** First structural difference between the reference and the answer. */
function firstDifference(ref, got, path = "") {
  if (ref === "<volatile>") return null;
  if (ref === null) return got === null ? null : `${path || "."}: expected null, got ${describe(got)}`;
  if (Array.isArray(ref)) {
    if (!Array.isArray(got)) return `${path || "."}: expected a list, got ${describe(got)}`;
    if (ref.length !== got.length) return `${path}: list length ${ref.length} != ${got.length}`;
    for (let i = 0; i < ref.length; i += 1) {
      const diff = firstDifference(ref[i], got[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof ref === "object") {
    if (!got || typeof got !== "object" || Array.isArray(got)) {
      return `${path || "."}: expected an object, got ${describe(got)}`;
    }
    for (const key of Object.keys(ref)) {
      if (isVolatile(key)) {
        // Presence only: the value moves between two fresh copies.
        if (!(key in got)) return `${path}.${key}: missing in the answer`;
        continue;
      }
      if (!(key in got)) return `${path}.${key}: missing in the answer`;
      const diff = firstDifference(ref[key], got[key], `${path}.${key}`);
      if (diff) return diff;
    }
    for (const key of Object.keys(got)) {
      if (!(key in ref)) return `${path}.${key}: unexpected key in the answer`;
    }
    return null;
  }
  if (ref !== got) return `${path || "."}: ${describe(ref)} != ${describe(got)}`;
  return null;
}

function answerOf(entry, config) {
  const name = entry.case.name;
  const method = entry.case.method;
  const path = entry.case.path;
  const route = routes.find((candidate) => candidate.method === method && candidate.path === path);
  if (!route) return { failure: `no route answers ${method} ${path} (${name})` };

  const origin = "http://127.0.0.1:8790";
  const url = new URL(path, origin);
  const hasBody = entry.case.body !== undefined;

  /** One fresh document per case: these handlers may write to it. */
  const settings = seedSettings();
  const deps = { config, settings };

  const ctx = {
    request: new Request(url, hasBody ? { method, body: JSON.stringify(entry.case.body) } : { method }),
    url,
    method,
    body: hasBody ? JSON.stringify(entry.case.body) : "",
  };

  let response;
  try {
    response = route.handle(ctx, deps);
  } catch (error) {
    return { failure: `handler threw: ${error && error.stack ? error.stack : error}` };
  }

  const body = response.body ?? "";
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }

  return {
    answer: {
      status: response.status,
      type: (response.contentType ?? "").split(";")[0].trim() || null,
      json: parsed,
      text: parsed === null ? body.slice(0, 2000) : null,
    },
  };
}

const config = loadConfig();
let passed = 0;
let failed = 0;

for (const name of IN_SCOPE) {
  const entry = baseline[name];
  if (!entry) {
    failed += 1;
    console.log(`FAIL ${name}: not in the corpus`);
    continue;
  }
  const reference = entry.answer;

  const served = answerOf(entry, config);
  if (served.failure) {
    failed += 1;
    console.log(`FAIL ${name}: ${served.failure}`);
    continue;
  }
  const got = served.answer;

  const why = [];
  if (reference.status !== got.status) why.push(`status ${reference.status} != ${got.status}`);
  if ((reference.type ?? null) !== (got.type ?? null)) {
    why.push(`content-type ${reference.type} != ${got.type}`);
  }
  if (reference.json !== null || got.json !== null) {
    const diff = firstDifference(reference.json, got.json);
    if (diff) why.push(diff);
  } else if (reference.text !== got.text) {
    why.push(`text ${describe(reference.text)} != ${describe(got.text)}`);
  }

  if (why.length) {
    failed += 1;
    console.log(`FAIL ${name}: ${why.join("; ")}`);
    console.log(`     reference ${describe({ ...reference, text: undefined })}`);
    console.log(`     answer    ${describe({ ...got, text: undefined })}`);
  } else {
    passed += 1;
    console.log(`PASS ${name}`);
  }
}

for (const name of ELSEWHERE) {
  console.log(`SKIP ${name}: implemented in routes/general.ts`);
}

console.log(`\n${passed}/${IN_SCOPE.length} passed, ${failed} failed`);

const orderRoute = routes.find((route) => route.method === "GET" && route.path === "/api/bots/order");
const orderSettings = seedSettings();
orderSettings.contexts["second:futures"] = structuredClone(orderSettings.contexts["env:futures"]);
orderSettings.botOrder = { "env:futures": ["bot6", "bot1"], "second:futures": null };
function readOrder(query) {
  const url = new URL("/api/bots/order" + query, "http://127.0.0.1:8790");
  const response = orderRoute.handle(
    { request: new Request(url), url, method: "GET", body: "" },
    { config, settings: orderSettings },
  );
  return [response.status, JSON.parse(response.body)];
}
deepStrictEqual(readOrder(""), [400, { ok: false, error: "Bot order requires an exact ctx." }]);
deepStrictEqual(readOrder("?ctx=missing"), [
  409, { ok: false, error: "Bot order refused: context missing is not available anymore." },
]);
deepStrictEqual(readOrder("?ctx=env:futures"), [200, { ok: true, ctx: "env:futures", order: ["bot6", "bot1"] }]);
deepStrictEqual(readOrder("?ctx=second:futures"), [200, { ok: true, ctx: "second:futures", order: [] }]);
console.log("PASS bot order read: exact context, saved order and empty fallback");

/* ------------------------------------------------------------------------ */
/* The close lifecycle                                                       */
/* ------------------------------------------------------------------------ */

/**
 * The corpus only asks the close route for an empty body. These cases drive the
 * whole step the seeded fixture drives: a saved open deal, one close, and the
 * refusals that must not be mistaken for it.
 *
 * The row is the fixture's own (`harness/state_fixture.py:DEAL`), and the
 * expected P&L is the product's paper arithmetic: no venue read means the close
 * receives no quote, so a long books its whole 65 USDT basis as a loss while
 * the row records the entry price. The reference made exactly this row on
 * 10 December 2026 (`harness/fixtures-state/deal-after-close-ref.json`).
 */
const closeRow = {
  dealId: "BTCUSDT",
  symbol: "BTCUSDT",
  openedAt: 1778000000000,
  enteredOnPct: 100,
  leverage: 12,
  adoptedFromVenue: false,
  state: {
    side: "long",
    isOpen: true,
    baseSize: 0.001,
    quoteSpent: 65,
    avgEntry: 65000,
    filledSos: 0,
    nextLevelIndex: 0,
    levelArmed: false,
    extreme: 65000,
    realizedPnl: 0,
    tpArmed: false,
    tpPeak: 0,
    openedWith: { takerFeePct: 0, tpPct: 0.5, levels: [12, 26, 45, 70] },
  },
};

const closeRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "wh-deals-")));
const closeData = join(closeRoot, "data", "liqhunter.json");
const closeBook = join(closeRoot, "data", "ctx", "env_futures", "positions-bot1.json");
const closeConfig = { ...config, dataFile: closeData };

function seedBook() {
  mkdirSync(dirname(closeBook), { recursive: true });
  writeFileSync(
    closeBook,
    JSON.stringify({
      realizedTotal: 0,
      closed: [],
      open: [structuredClone(closeRow)],
      pendingCloseNotices: [],
      pendingDropCleanup: [],
      retiredCleanupReceipts: [],
      cleanupReceiptTransfers: [],
    }),
    "utf8",
  );
}

function closeAnswer(raw) {
  const method = "POST";
  const path = "/api/deals/close";
  const route = routes.find((candidate) => candidate.method === method && candidate.path === path);
  const url = new URL(path, "http://127.0.0.1:8790");
  const body = typeof raw === "string" ? raw : JSON.stringify(raw);
  const ctx = {
    request: new Request(url, { method, body }),
    url,
    method,
    body,
  };
  const response = route.handle(ctx, { settings: seedSettings(), config: closeConfig });
  return { status: response.status, json: JSON.parse(response.body ?? "{}") };
}

let closePassed = 0;
let closeFailed = 0;

function closeCheck(name, ok, detail) {
  if (ok) {
    closePassed += 1;
    console.log(`PASS close/${name}`);
  } else {
    closeFailed += 1;
    console.log(`FAIL close/${name}: ${detail}`);
  }
}

seedBook();
const closed = closeAnswer({ symbol: "BTCUSDT" });
closeCheck(
  "settles",
  closed.status === 200 && closed.json.ok === true && closed.json.pnl === -65 && closed.json.ctx === "env:futures",
  describe(closed),
);

const book = JSON.parse(readFileSync(closeBook, "utf8"));
const row = book.closed?.[0] ?? {};
closeCheck("row leaves the open list", book.open.length === 0 && book.closed.length === 1, describe(book.open));
closeCheck(
  "row is the product's",
  row.symbol === "BTCUSDT" &&
    row.side === "long" &&
    row.qty === 0.001 &&
    row.entry === 65000 &&
    row.exit === 65000 &&
    row.closedPnl === -65 &&
    row.cycleId === "BTCUSDT@1778000000000" &&
    row.dealId === "BTCUSDT" &&
    !("providerLifecycleId" in row) &&
    !("closeKind" in row),
  describe(row),
);
closeCheck("realized total moves by the close", book.realizedTotal === -65, describe(book.realizedTotal));

const again = closeAnswer({ symbol: "BTCUSDT" });
closeCheck(
  "a second close has no deal to close",
  again.status === 409 &&
    again.json.error ===
      "Deal close refused: no open deal BTCUSDT belongs to context env:futures. Reload the page before trying again.",
  describe(again),
);

const unknown = closeAnswer({ dealId: "ETHUSDT" });
closeCheck(
  "an unknown deal names the context",
  unknown.status === 409 &&
    unknown.json.error ===
      "Deal close refused: no open deal ETHUSDT belongs to context env:futures. Reload the page before trying again.",
  describe(unknown),
);

const readOnly = closeAnswer({ dealId: "BTCUSDT#exchange-only:long" });
closeCheck(
  "an exchange-only row is not a target",
  readOnly.status === 409 &&
    readOnly.json.error ===
      "Deal close refused: this exchange position is a read-only view, not a deal action target.",
  describe(readOnly),
);

const malformed = closeAnswer("{not json");
closeCheck(
  "a malformed body answers the identifier refusal",
  malformed.status === 400 && malformed.json.error === "symbol or dealId required",
  describe(malformed),
);

seedBook();
const withAccount = {
  ...seedSettings(),
  accounts: [{ id: "seedacct", venue: "bybit", contextId: "env:futures", label: "Seed Account" }],
};
const url = new URL("/api/deals/close", "http://127.0.0.1:8790");
const connectedRoute = routes.find((candidate) => candidate.path === "/api/deals/close");
const connected = connectedRoute.handle(
  { request: new Request(url, { method: "POST", body: '{"symbol":"BTCUSDT"}' }), url, method: "POST", body: '{"symbol":"BTCUSDT"}' },
  { settings: withAccount, config: closeConfig },
);
closeCheck(
  "a connected account is not paper-closed",
  connected.status === 501 && JSON.parse(connected.body).error === "deal close on a connected account is not implemented",
  connected.body,
);
closeCheck(
  "the connected refusal wrote nothing",
  JSON.parse(readFileSync(closeBook, "utf8")).open.length === 1,
  readFileSync(closeBook, "utf8"),
);

rmSync(closeRoot, { recursive: true, force: true });

console.log(`\n${closePassed}/${closePassed + closeFailed} close lifecycle checks passed, ${closeFailed} failed`);
process.exitCode = failed + closeFailed === 0 ? 0 : 1;
