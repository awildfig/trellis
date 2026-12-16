/**
 * Table test for the accounts / auth / licence / settings family.
 *
 * Each in-scope case is the recorded corpus case replayed against a fresh
 * settings document, with the answer compared to `corpus/http-full-baseline.json`
 * on status, content type and the JSON tree. The comparison is the harness's
 * (`harness/http_diff.py`): a field recorded as `<volatile>` may be anything,
 * because two fresh copies of the reference disagree on it, and a field recorded
 * as `<string>` / `<number>` / `<object>` is checked by type, which is how the
 * recorder marks a name it treats as per-install (any key ending in `Id`, `At`
 * or `Ms`).
 *
 * Run from `rebuild/server`:
 *   node --experimental-strip-types test/accounts-auth.test.mjs
 */

import { readFileSync } from "node:fs";
import { routes } from "../src/http/routes/accounts-auth.ts";
import { session } from "../src/http/routes/general.ts";
import { seedSettings } from "../src/state/store.ts";

const BASELINE = new URL("../../../corpus/http-full-baseline.json", import.meta.url);
const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));

/** The cases this family answers, in the order the specs present them. */
const IN_SCOPE = [
  "accounts-active-PATCH",
  "accounts-adopt-POST",
  "accounts-bitunix-single-trade-POST",
  "accounts-remove-POST",
  "accounts-trade-mode-POST",
  "accounts-update-POST",
  "auth-password-POST",
  // Implemented in general.ts, not duplicated here: checked through that
  // handler so the case is still measured.
  "auth-session-GET",
  "license-portal-POST",
  "license-root-GET",
  "license-root-POST",
  "settings-import-bundle-POST",
];

/**
 * Cases whose recorded answer is the dispatcher's tail: `404`, no content type,
 * the body `not found`. They need no route, and the assertion is that this
 * family does not claim them — the shipped branches are POST-only (auth) or
 * GET-only (export-bundle), so the request falls through, and a rebuild that
 * answered here would be adding a route the product does not have.
 */
const TAIL_ONLY = ["auth-login-GET", "auth-logout-GET", "settings-export-bundle-POST"];

/**
 * The two names the work list gives for the settings family do not exist in the
 * corpus: `corpus/http-full.json` has exactly two `settings` cases, and neither
 * is a bare `/api/settings`. The nearest real cases are
 * `settings-export-bundle-POST` (a tail, above) and `settings-import-bundle-POST`
 * (implemented, above). If a `/api/settings` GET/PUT case is added to the corpus
 * later, it belongs here and in that case only.
 */
const NOT_IN_CORPUS = ["settings-get-GET", "settings-put-PUT"];

const WILDCARDS = {
  "<volatile>": () => true,
  "<string>": (value) => typeof value === "string",
  "<number>": (value) => typeof value === "number",
  "<object>": (value) => value !== null && typeof value === "object",
};

function ctxFor(method, path, body) {
  const url = new URL(path, "http://127.0.0.1:8790");
  return {
    request: new Request(url, { method }),
    url,
    method,
    body: body === undefined ? "" : JSON.stringify(body),
  };
}

function deps() {
  // A fresh document per case: a handler that writes cannot leak into the next
  // case's expectations, and the seed is what the reference boots with.
  return { config: { mode: "loopback", version: "0.1.0" }, settings: seedSettings() };
}

function handlerFor(name) {
  if (name === "auth-session-GET") return session;
  const entry = baseline[name];
  const route = routes.find((candidate) => candidate.method === entry.case.method && candidate.path === entry.case.route);
  return route ? route.handle : null;
}

function compare(actual, expected, where, out) {
  if (typeof expected === "string" && Object.hasOwn(WILDCARDS, expected)) {
    if (!WILDCARDS[expected](actual)) out.push(`${where}: expected ${expected}, got ${JSON.stringify(actual)}`);
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      out.push(`${where}: expected an array, got ${JSON.stringify(actual)}`);
      return;
    }
    if (actual.length !== expected.length) {
      out.push(`${where}: expected ${expected.length} entries, got ${actual.length}`);
      return;
    }
    expected.forEach((item, index) => compare(actual[index], item, `${where}[${index}]`, out));
    return;
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
      out.push(`${where}: expected an object, got ${JSON.stringify(actual)}`);
      return;
    }
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual).sort();
    for (const key of expectedKeys) {
      if (!Object.hasOwn(actual, key)) out.push(`${where}.${key}: missing`);
    }
    for (const key of actualKeys) {
      if (!Object.hasOwn(expected, key)) out.push(`${where}.${key}: not in the reference`);
    }
    for (const key of expectedKeys) {
      if (Object.hasOwn(actual, key)) compare(actual[key], expected[key], `${where}.${key}`, out);
    }
    return;
  }
  if (actual !== expected) out.push(`${where}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function checkCase(name) {
  const entry = baseline[name];
  const answer = entry.answer;
  const handle = handlerFor(name);
  if (!handle) return [`no route registered for ${entry.case.method} ${entry.case.route}`];

  const response = handle(ctxFor(entry.case.method, entry.case.path, entry.case.body), deps());
  const problems = [];

  if (response.status !== answer.status) problems.push(`status: expected ${answer.status}, got ${response.status}`);

  const typeOk = answer.type
    ? response.contentType === answer.type || response.contentType.startsWith(`${answer.type};`)
    : response.contentType === "";
  if (!typeOk) problems.push(`content type: expected ${answer.type ?? "(none)"}, got ${response.contentType || "(none)"}`);

  if (answer.json === null) {
    if (answer.text !== response.body) {
      problems.push(`body text: expected ${JSON.stringify(answer.text)}, got ${JSON.stringify(response.body)}`);
    }
    return problems;
  }

  let actual;
  try {
    actual = JSON.parse(response.body);
  } catch {
    return [...problems, `body: not JSON (${JSON.stringify(response.body.slice(0, 120))})`];
  }
  compare(actual, answer.json, "", problems);
  return problems;
}

function checkTail(name) {
  const entry = baseline[name];
  const problems = [];
  const answer = entry.answer;
  // The reference answer has to be the tail before "no route" is the right
  // answer to it.
  if (answer.status !== 404 || answer.type !== null || answer.text !== "not found" || answer.json !== null) {
    problems.push(`reference is not the 404 tail: ${JSON.stringify(answer)}`);
  }
  const claimed = routes.some(
    (candidate) => candidate.method === entry.case.method && candidate.path === entry.case.route,
  );
  if (claimed) problems.push(`this family claims ${entry.case.method} ${entry.case.route}, which must fall through`);
  return problems;
}

let passed = 0;
let failed = 0;
let skipped = 0;

for (const name of IN_SCOPE) {
  const problems = checkCase(name);
  if (problems.length === 0) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}`);
    for (const problem of problems) console.log(`     ${problem}`);
  }
}

for (const name of TAIL_ONLY) {
  const problems = checkTail(name);
  if (problems.length === 0) {
    passed += 1;
    console.log(`PASS ${name} (404 tail, no route needed)`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}`);
    for (const problem of problems) console.log(`     ${problem}`);
  }
}

for (const name of NOT_IN_CORPUS) {
  if (baseline[name]) {
    failed += 1;
    console.log(`FAIL ${name}: present in the corpus but not in this test's table`);
  } else {
    skipped += 1;
    console.log(`SKIP ${name}: no such case in corpus/http-full-baseline.json`);
  }
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exitCode = 1;
