/**
 * The test for `src/http/routes/terminal-strategy.ts`.
 *
 * One request per corpus case, answered by the family module alone (there is no
 * server, no socket and no dispatch table here: a request reaches a route when
 * its method and pathname match, exactly like `dispatch.ts` decides it).
 *
 * The comparison is the harness's (harness/http_diff.py), because a route that
 * passes here and fails there would be a false green:
 *
 *   - the same status code;
 *   - the same content type, compared without parameters, so
 *     "application/json; charset=utf-8" is "application/json";
 *   - the same JSON tree, with every volatile field as a wildcard: the baseline
 *     stores it as "<volatile>" and any live value is accepted, never a frozen
 *     timestamp.
 *
 * Run from `rebuild/server`:
 *
 *     node --experimental-strip-types test/terminal-strategy.test.mjs
 */

import { readFileSync } from "node:fs";
import { routes } from "../src/http/routes/terminal-strategy.ts";
import { seedSettings } from "../src/state/store.ts";

const BASELINE = new URL("../../../corpus/http-full-baseline.json", import.meta.url);
const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));

/* ------------------------------------------------------------ comparison */

// The harness's volatile names (harness/http_diff.py). A volatile field is not
// compared by value or by type: two fresh copies of the reference disagree on it.
const VOLATILE_KEYS = new Set([
  "at", "ts", "now", "time", "timestamp", "issuedAt", "observedAtMs", "updatedAt",
  "createdAt", "startedAt", "lastSeen", "lastSeenAt", "uptime", "uptimeMs", "pid",
  "nonce", "sessionNonce", "sessionId", "token", "csrf", "csrfToken", "requestId",
  "buildId", "bootId", "path", "cwd", "hostname", "mem", "rss", "heapUsed",
  "latencyMs", "version", "buildVersion", "secret", "lastUniverseRefresh",
  "nextUniverseRefresh", "since", "lastP99Ms", "generatedAtMs",
]);
const VOLATILE_SUFFIXES = ["At", "AtMs", "Ms", "Id"];
const PRESENCE_OPTIONAL = new Set([
  "__retire63", "__retireGate", "__retireHedgeLeverage", "__retireHedgeRetrace",
  "__retireSurfaces", "__tpScaleFix", "__tpTrailingSource", "__hedgeBotName",
  "__hedgeDecisions", "__isolationRetired", "__manualAdoptScope", "__olbOwnFilters",
  "botConfigs",
]);

const isVolatile = (key) =>
  VOLATILE_KEYS.has(key) ||
  VOLATILE_SUFFIXES.some((suffix) => key.endsWith(suffix) && !["valid", "paid", "invalid"].includes(key));

const WILDCARD = "<volatile>";

function normalise(value, key = "") {
  if (isVolatile(key) && value !== WILDCARD) return WILDCARD;
  if (Array.isArray(value)) return value.map((item) => normalise(item, ""));
  if (value && typeof value === "object") {
    const out = {};
    for (const [name, item] of Object.entries(value)) out[name] = normalise(item, name);
    return out;
  }
  return value;
}

/** The first difference between the reference and the answer, or null. */
function firstDifference(ref, got, where = "") {
  if (ref === WILDCARD || got === WILDCARD) return null;
  if (Array.isArray(ref)) {
    if (!Array.isArray(got)) return `${where || "."}: expected a list, got ${typeof got}`;
    if (ref.length !== got.length) return `${where}: list length ${ref.length} != ${got.length}`;
    for (let i = 0; i < ref.length; i += 1) {
      const diff = firstDifference(ref[i], got[i], `${where}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (ref && typeof ref === "object") {
    if (!got || typeof got !== "object" || Array.isArray(got)) {
      return `${where || "."}: expected an object, got ${Array.isArray(got) ? "list" : typeof got}`;
    }
    for (const key of Object.keys(ref)) {
      if (!(key in got)) return `${where}.${key}: missing in the answer`;
      const diff = firstDifference(ref[key], got[key], `${where}.${key}`);
      if (diff) return diff;
    }
    for (const key of Object.keys(got)) {
      if (!(key in ref) && !PRESENCE_OPTIONAL.has(key)) return `${where}.${key}: unexpected in the answer`;
    }
    return null;
  }
  if (got && typeof got === "object") {
    return `${where || "."}: expected a scalar, got ${Array.isArray(got) ? "list" : "object"}`;
  }
  if (typeof ref !== typeof got) return `${where || "."}: type ${typeof ref} != ${typeof got} (${JSON.stringify(ref)} vs ${JSON.stringify(got)})`;
  return ref === got ? null : `${where || "."}: ${JSON.stringify(ref)} != ${JSON.stringify(got)}`;
}

const contentType = (value) => (value ?? "").split(";")[0].trim() || null;

/* --------------------------------------------------------------- the run */

const settings = seedSettings();
const deps = { settings, config: { version: "0.1.0", mode: "loopback" } };

function answer(url, method, body) {
  const target = new URL(url);
  const route = routes.find((candidate) => candidate.method === method && candidate.path === target.pathname);
  if (!route) return { status: 404, body: "not found", contentType: "" };
  const request = new Request(url, { method, body: method === "GET" || method === "HEAD" ? undefined : body });
  return route.handle({ request, url: target, method, body: body ?? "" }, deps);
}

function compare(entry) {
  const { case: testCase, answer: reference } = entry;
  const method = testCase.method;
  const body = "body" in testCase ? JSON.stringify(testCase.body) : "";
  const url = `http://127.0.0.1:8792${testCase.path}`;
  const got = answer(url, method, body);

  if (got.status !== reference.status) return `status ${reference.status} != ${got.status}`;
  if (contentType(got.contentType) !== (reference.type ?? null)) {
    return `content-type ${reference.type} != ${contentType(got.contentType)}`;
  }
  if (reference.json !== null) {
    let parsed;
    try {
      parsed = JSON.parse(got.body);
    } catch {
      return `expected JSON, got ${JSON.stringify(got.body.slice(0, 120))}`;
    }
    return firstDifference(normalise(reference.json), normalise(parsed));
  }
  return got.body === reference.text ? null : `text ${JSON.stringify(reference.text)} != ${JSON.stringify(got.body.slice(0, 120))}`;
}

/* What this module is and is not responsible for, named one case at a time. */

const SKIP = {
  "strategies-gallery-GET": "already answered by general.ts (source \"hub\", empty list)",
  "strategy-root-GET": "already answered by market.ts (stored document over the seed)",
  "strategy-indicators-GET": "out of scope: implemented as general.ts (the catalogue)",
  "terminal-deal-POST": "the reference is the unknown-route tail: POST on a GET-only route, no route needed",
  "terminal-exchange-position-POST": "the reference is the unknown-route tail: POST on a GET-only route, no route needed",
  "terminal-hedge-position-POST": "the reference is the unknown-route tail: POST on a GET-only route, no route needed",
  "terminal-order-owners-POST": "the reference is the unknown-route tail: POST on a GET-only route, no route needed",
  "webhooks-root-GET": "the reference is the unknown-route tail: /api/webhooks is a string in the UI bundle (\"UI witness\"), and the server has no branch for it",
};

const FAMILY = /^(terminal-|strategies-|strategy-|qfl-|resistance-|webhooks-)/;
const inScope = Object.keys(baseline).filter((name) => FAMILY.test(name)).sort();

let passed = 0;
let skipped = 0;
const failures = [];

for (const name of inScope) {
  if (name in SKIP) {
    skipped += 1;
    console.log(`SKIP ${name} — ${SKIP[name]}`);
    continue;
  }
  let reason;
  try {
    reason = compare(baseline[name]);
  } catch (error) {
    reason = `threw ${error.message}`;
  }
  if (reason) {
    failures.push(`${name}: ${reason}`);
    console.log(`FAIL ${name} — ${reason}`);
  } else {
    passed += 1;
    console.log(`PASS ${name}`);
  }
}

const undecided = inScope.filter((name) => !(name in SKIP)).length === passed + failures.length ? [] : ["a case was neither run nor skipped"];

console.log("");
console.log(`${passed} passed, ${failures.length} failed, ${skipped} skipped, ${inScope.length} in scope`);
if (undecided.length) console.log(`undecided: ${undecided.join(", ")}`);
if (failures.length || undecided.length) process.exitCode = 1;
