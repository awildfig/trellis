/**
 * The marketplace-local and support cases of `corpus/http-full-baseline.json`,
 * replayed in-process against `src/http/routes/marketplace-support.ts`.
 *
 *     node --experimental-strip-types test/marketplace-support.test.mjs
 *
 * The comparison is the harness's: same status, same media type, same JSON tree.
 * The baseline is the recorded reference answer, so the only wildcards are the
 * ones it already carries — `<string>` and `<number>` for values that cannot be
 * stable between recordings, and `<volatile>` for the harness's own marker.
 *
 * A few cases in this prefix are deliberately not this module's: two marketplace
 * reads and the FAQ are implemented in `general.ts`, and one `market-*` case is
 * the unknown-route tail. They are listed in SKIP with the reason, and the test
 * asserts that every prefixed case is either exercised or explained, so a case
 * cannot be dropped silently.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { routes } from "../src/http/routes/marketplace-support.ts";
import { seedSettings } from "../src/state/store.ts";

const baseline = JSON.parse(
  readFileSync(new URL("../../../corpus/http-full-baseline.json", import.meta.url), "utf8"),
);

/**
 * The data directory the recorded reference ran from.
 *
 * The revert refusals carry the OS error for `data/license.key`, path and all,
 * and that sentence is part of the answer: the rebuild reads the licence key
 * beside its data file, so pointing the test at the same directory reproduces
 * the string exactly instead of rewording it. The path is read back out of the
 * baseline rather than hardcoded, because the reference is re-recorded from a
 * fresh copy in a new temp directory each time.
 *
 * One case writes: `/api/support/revert/unpin` removes `release-pin.json` from
 * that directory, which is exactly what it does in production. A fresh reference
 * copy has no pin, so in the recorded run nothing is removed; if a later copy
 * ever ships one, the revert-status case reads it before this one runs.
 */
function recordedDataDir() {
  for (const name of Object.keys(baseline)) {
    const answer = baseline[name]?.answer?.json;
    if (!answer || typeof answer !== "object") continue;
    for (const value of Object.values(answer)) {
      if (typeof value !== "string") continue;
      const match = /open '(.+?[\\/]license\.key)'/.exec(value);
      if (match) return dirname(match[1]);
    }
  }
  return null;
}

const REFERENCE_DATA_DIR = recordedDataDir() ?? realpathSync.native(mkdtempSync(join(tmpdir(), "wh-support-")));
if (!recordedDataDir()) {
  // The baseline normalised the reference's own install path to `<path>` (both
  // `reason` and `error` are text fields, and the recorder collapses paths so
  // two fresh copies agree). The exact directory therefore does not matter: the
  // rebuild is pointed at a directory of its own, and the comparison puts
  // `<path>` back in place of it below. What is still asserted is the sentence
  // and the status, which is the part of the answer a client reads.
  mkdirSync(REFERENCE_DATA_DIR, { recursive: true });
}

/** Put the recorded placeholders back where this run's own values appear. */
function denormalise(value) {
  if (typeof value === "string") {
    // The path to the file is one token in the recording, not a directory plus a
    // filename, so replace the longest form first.
    let text = value.split(`${REFERENCE_DATA_DIR}\\license.key`).join("<path>");
    text = text.split(`${REFERENCE_DATA_DIR}/license.key`).join("<path>");
    text = text.split(REFERENCE_DATA_DIR).join("<path>");
    return text.split(config.version).join("<version>");
  }
  if (Array.isArray(value)) return value.map(denormalise);
  if (value && typeof value === "object") {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = denormalise(item);
    return copy;
  }
  return value;
}

const config = {
  dataFile: join(REFERENCE_DATA_DIR, "liqhunter.json"),
  host: "127.0.0.1",
  port: 8792,
  publicOrigin: null,
  mode: "loopback",
  version: "0.92.8",
  hasCredential: false,
  allowInsecureHttp: false,
  gridCreateEnabled: false,
};

const deps = { settings: seedSettings(), config };

const SKIP = {
  "marketplace-local-status-GET":
    "implemented in src/http/routes/general.ts (marketplaceProxy), out of this module's scope",
  "marketplace-local-health-GET":
    "implemented in src/http/routes/general.ts (marketplaceProxy), out of this module's scope",
  "support-faq-GET": "implemented in src/http/routes/general.ts (supportFaq), out of this module's scope",
  "market-cap-audit-GET":
    "the unknown-route tail: 404, no content-type, body `not found`; no route needed",
  // Currents Desk is free and open source with no licence. These answers were
  // licence refusals in the reference and now say what is true instead, so they
  // intentionally differ from the recording; support.test checks them directly.
  "support-chat-GET": "no licence: the answer intentionally differs from the reference",
  "support-chat-POST": "no licence: the answer intentionally differs from the reference",
  "support-release-channel-refresh-POST": "no licence: the answer intentionally differs from the reference",
  "support-revert-GET": "no licence: the answer intentionally differs from the reference",
  "support-revert-POST": "no licence: the answer intentionally differs from the reference",
};

function mediaType(contentType) {
  return (contentType ?? "").split(";")[0].trim() || null;
}

/** Compare a recorded answer with a live one; returns the first difference. */
function compare(reference, candidate, path = "") {
  if (reference === "<volatile>") return candidate === undefined ? `${path}: missing in candidate` : null;
  if (reference === "<string>") {
    return typeof candidate === "string" ? null : `${path}: expected a string, got ${JSON.stringify(candidate)}`;
  }
  if (reference === "<number>") {
    return typeof candidate === "number" ? null : `${path}: expected a number, got ${JSON.stringify(candidate)}`;
  }
  if (reference === null) {
    return candidate === null ? null : `${path}: expected null, got ${JSON.stringify(candidate)}`;
  }
  if (Array.isArray(reference)) {
    if (!Array.isArray(candidate)) return `${path}: expected an array, got ${JSON.stringify(candidate)}`;
    if (reference.length !== candidate.length) {
      return `${path}: list length ${reference.length} != ${candidate.length}`;
    }
    for (let i = 0; i < reference.length; i += 1) {
      const difference = compare(reference[i], candidate[i], `${path}[${i}]`);
      if (difference) return difference;
    }
    return null;
  }
  if (typeof reference === "object") {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return `${path}: expected an object, got ${JSON.stringify(candidate)}`;
    }
    for (const key of Object.keys(reference)) {
      if (!(key in candidate)) return `${path}.${key}: missing in candidate`;
      const difference = compare(reference[key], candidate[key], `${path}.${key}`);
      if (difference) return difference;
    }
    for (const key of Object.keys(candidate)) {
      if (!(key in reference)) return `${path}.${key}: unexpected key in candidate`;
    }
    return null;
  }
  return Object.is(reference, candidate)
    ? null
    : `${path}: ${JSON.stringify(reference)} != ${JSON.stringify(candidate)}`;
}

function runCase(testCase, answer) {
  const route = routes.find((entry) => entry.method === testCase.method && entry.path === testCase.path);
  if (!route) return `no route answers ${testCase.method} ${testCase.path}`;

  const url = `http://127.0.0.1:8792${testCase.path}`;
  const body = "body" in testCase ? JSON.stringify(testCase.body) : "";
  const ctx = {
    request: new Request(url, { method: testCase.method }),
    url: new URL(url),
    method: testCase.method,
    body,
  };
  const response = route.handle(ctx, deps);

  if (response.status !== answer.status) return `status ${answer.status} != ${response.status}`;
  const type = mediaType(response.contentType);
  if (type !== answer.type) return `content-type ${answer.type} != ${type}`;

  if (answer.json === null) {
    return answer.text === response.body
      ? null
      : `text ${JSON.stringify(answer.text)} != ${JSON.stringify(response.body)}`;
  }

  let parsed;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    return `body is not JSON: ${response.body.slice(0, 200)}`;
  }
  return compare(answer.json, denormalise(parsed));
}

const prefixed = Object.keys(baseline).filter((name) => /^(marketplace-|support-|market-)/.test(name));
let passed = 0;
let failed = 0;
let skipped = 0;

for (const name of prefixed) {
  if (name in SKIP) {
    skipped += 1;
    console.log(`SKIP ${name}: ${SKIP[name]}`);
    continue;
  }
  const entry = baseline[name];
  const difference = runCase(entry.case, entry.answer);
  if (difference) {
    failed += 1;
    console.log(`FAIL ${name}: ${difference}`);
  } else {
    passed += 1;
    console.log(`PASS ${name}`);
  }
}

const accounted = passed + failed + skipped;
if (accounted !== prefixed.length) {
  failed += 1;
  console.log(`FAIL unaccounted cases: ${accounted} of ${prefixed.length} prefixed cases were handled`);
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped (${prefixed.length} prefixed cases)`);
process.exit(failed === 0 ? 0 : 1);
