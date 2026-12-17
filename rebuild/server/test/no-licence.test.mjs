/**
 * Currents Desk is free and open source: no route asks for a licence, no
 * answer mentions one, and nothing is held in "exit-only" mode.
 *
 * Run from `rebuild/server`:
 *   node --experimental-strip-types --test test/no-licence.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routes as accountRoutes } from "../src/http/routes/accounts-auth.ts";
import { routes as allRoutes } from "../src/http/dispatch.ts";
import { seedSettings } from "../src/state/store.ts";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "currents-no-licence-")));
const config = {
  dataFile: join(dir, "desk.json"), host: "127.0.0.1", port: 8792, publicOrigin: null,
  mode: "loopback", version: "0.1.0", hasCredential: false, allowInsecureHttp: false, gridCreateEnabled: false,
};
const deps = { settings: seedSettings(), config };

function rc(method, path, body) {
  const url = new URL(path, "http://127.0.0.1:8790");
  return { request: new Request(url, { method }), url, method, body: body === undefined ? "" : JSON.stringify(body) };
}

function find(routes, method, path) {
  return routes.find((route) => route.method === method && route.path === path);
}

async function answer(response) {
  return { status: response.status, json: JSON.parse(response.body) };
}

test("there is no licence route", () => {
  for (const method of ["GET", "POST"]) {
    assert.equal(find(accountRoutes, method, "/api/license"), undefined);
  }
  assert.equal(find(accountRoutes, "POST", "/api/license/portal"), undefined);
});

test("the seed opens new trades with no licence reason", () => {
  const seed = JSON.parse(readFileSync(new URL("../src/state/seed-state.json", import.meta.url), "utf8"));
  assert.equal(seed.license, undefined);
  assert.equal(seed.entryGate.state, "open");
  assert.deepEqual(seed.entryGate.reasons, []);
});

test("no paid-hub, updater or licence route is served", () => {
  const gone = /^\/(api\/)?(earn|credits|ai\/|marketplace|license|licence|support\/(chat|release-channel|revert|self-update)|strategies\/gallery)/;
  const left = allRoutes.filter((route) => gone.test(route.path)).map((route) => `${route.method} ${route.path}`);
  assert.deepEqual(left, []);
});
