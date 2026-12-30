import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../src/http/dispatch.ts";
import { dealBookPath } from "../src/state/deals.ts";
import { seedSettings } from "../src/state/store.ts";
import { loadAccountStore } from "../src/state/account-store.ts";
import { TradingDesk } from "../src/trading/desk.ts";
import { startFakeBybit } from "./fake-bybit/server.mjs";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "trellis-audit-followup-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dataFile = join(directory, "trellis.json");
  const settings = seedSettings();
  const ctx = Object.keys(settings.contexts)[0];
  const deps = { settings, config: { dataFile, version: "1.3.0" } };
  const call = async (method, path, data) => {
    const response = await dispatch({ method, url: new URL(path, "http://127.0.0.1"), body: JSON.stringify(data ?? {}) }, deps);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  return { call, ctx, dataFile, deps, settings };
}

test("invalid pair filters are rejected atomically on save and import", async (t) => {
  const { call, ctx, dataFile, settings } = fixture(t);
  const route = `/api/config?ctx=${encodeURIComponent(ctx)}`;
  const saved = await call("PATCH", route, { filters: { minRolling24hVolumeUsdt: 12 } });
  assert.equal(saved.status, 200);
  const before = readFileSync(dataFile, "utf8");
  for (const filters of [{ minRolling24hVolumeUsdt: -1 }, { maxRolling24hVolumeUsdt: 11 }, { refreshMin: 5 }, { blacklist: "BTCUSDT" }]) {
    const result = await call("PATCH", route, { filters });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.match(result.body.problems[0].path, /^filters\./);
  }
  const scoped = await call("PATCH", route, { contexts: { [ctx]: { filters: { excludeDelisting: "false" } } } });
  assert.equal(scoped.status, 400);
  const imported = await call("POST", "/api/settings/import-bundle", {
    bundle: { kind: "trellis-settings", schemaVersion: 3, defaults: { filters: { minRolling24hVolumeUsdt: -1 } } },
  });
  assert.equal(imported.status, 400);
  assert.equal(settings.filters.minRolling24hVolumeUsdt, 12);
  assert.equal(readFileSync(dataFile, "utf8"), before);
  assert.equal((await call("PATCH", route, { filters: { refreshMin: 0, minRolling24hVolumeUsdt: null } })).status, 200);
});

test("Manual settings round-trip to the selected Bybit account switched off", async (t) => {
  const source = fixture(t);
  source.settings.contexts[source.ctx].manualBot = {
    name: "My Manual bot", state: "running", enabled: true, takesFrom: 123,
    settings: { tpPct: 3, targets: "2", tp1Pct: 1, tp1Share: 33, secret: "fixture-private" },
  };
  const exported = await source.call("GET", `/api/settings/export-bundle?ctx=${encodeURIComponent(source.ctx)}`);
  const { bundle } = exported.body;
  assert.equal(bundle.manualBot.settings.tp1Share, 33);
  assert.equal(JSON.stringify(bundle).includes("fixture-private"), false);
  assert.equal("enabled" in bundle.manualBot, false);

  const target = fixture(t);
  target.deps.trading = { manualVenue: () => null };
  const body = { bundle, ctx: target.ctx };
  const unsupported = await target.call("POST", "/api/settings/import-bundle", body);
  assert.match(unsupported.body.problems[0], /Bybit/);
  assert.equal(target.settings.contexts[target.ctx].manualBot, undefined);

  target.deps.trading = { manualVenue: (ctx) => ctx === target.ctx ? {} : null };
  const accepted = await target.call("POST", "/api/settings/import-bundle", body);
  assert.equal(accepted.body.imported.manualBot, true);
  const manual = target.settings.contexts[target.ctx].manualBot;
  assert.equal(manual.enabled, false);
  assert.equal(manual.state, "off");
  assert.equal(manual.takesFrom, 0);
  assert.equal(manual.settings.tp1Share, 33);
  const duplicate = await target.call("POST", "/api/settings/import-bundle?replace=1", body);
  assert.match(duplicate.body.problems[0], /already has one/);
  assert.deepEqual(target.settings.contexts[target.ctx].manualBot, manual);
});

test("a retired deal can be archived only after the practice exchange shows no position or order", async (t) => {
  const { call, dataFile, deps, settings } = fixture(t);
  const venue = await startFakeBybit();
  t.after(() => venue.close());
  const trading = new TradingDesk({ settings, dataFile, accounts: loadAccountStore({ dataFile, env: {} }), bybitBaseUrl: venue.url });
  deps.trading = trading;
  const { account } = await trading.connect({ exchange: "bybit", kind: "demo", apiKey: venue.key, apiSecret: venue.secret });
  const symbol = "BTCUSDT";
  const botId = "bot1";
  const book = dealBookPath(dataFile, account.ctx, botId);
  const row = { dealId: symbol, symbol, openedAt: 123, state: { side: "long", avgEntry: 100 } };
  mkdirSync(dirname(book), { recursive: true });
  writeFileSync(book, JSON.stringify({ open: [row], closed: [], realizedTotal: 7 }));
  const saved = () => JSON.parse(readFileSync(book, "utf8"));
  const body = { ctx: account.ctx, botId, dealId: symbol, openedAt: row.openedAt };
  const archive = () => call("POST", "/api/deals/archive-legacy", body);
  const oldClose = await call("POST", "/api/deals/close", body);
  assert.equal(oldClose.status, 410);
  assert.match(oldClose.body.error, /Positions and P&L/);

  const key = `${symbol}|0`;
  venue.state.positions[key] = { size: 1, avg: 100, side: "long" };
  assert.equal((await archive()).status, 409);
  delete venue.state.positions[key];
  const orderId = "old-ladder";
  venue.state.orders.push({ symbol, orderId, orderStatus: "New", side: "Buy", qty: "1" });
  assert.equal((await archive()).status, 409);
  assert.deepEqual(saved().open, [row]);
  venue.state.orders.pop();

  assert.equal((await archive()).status, 200);
  assert.equal((await archive()).status, 200);
  assert.deepEqual(saved().open, []);
  assert.deepEqual(saved().closed, []);
  assert.equal(saved().realizedTotal, 7);
  assert.deepEqual(saved().archivedLegacyDeals.map((item) => item.deal), [row]);
  assert.equal(venue.state.requests.some((req) => req.path === "/v5/order/create"), false);
});
