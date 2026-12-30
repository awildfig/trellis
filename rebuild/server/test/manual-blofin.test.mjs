import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BlofinVenue } from "../src/execution/blofin.ts";
import { TradingDesk } from "../src/trading/desk.ts";
import { loadAccountStore } from "../src/state/account-store.ts";
import { seedSettings } from "../src/state/store.ts";
import { MANUAL_DEFAULT } from "../src/domain/manual-bot.ts";
import { manualStoreFor, startManualRunner, tickManual } from "../src/runtime/manual-runner.ts";
import { fileStore } from "../src/runtime/json-store.ts";
import { routes } from "../src/http/routes/manual.ts";
import { BUNDLE_KIND, BUNDLE_SCHEMA, routes as bundleRoutes } from "../src/http/routes/settings-bundle.ts";
import { fakeBlofin } from "./conformance/fake-blofin.mjs";
import { SYMBOL, MARK } from "./conformance/ledger.mjs";

async function fixture(t, kind = "demo") {
  const fake = fakeBlofin();
  const dir = mkdtempSync(join(tmpdir(), "manual-blofin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "trellis.json");
  const settings = seedSettings();
  const trading = new TradingDesk({
    accounts: loadAccountStore({ dataFile, env: {} }), settings, dataFile, previewExchanges: true,
    adapterFor: (_id, keys, env) => new BlofinVenue(keys.apiKey, keys.apiSecret, keys.passphrase, { baseUrl: "http://fake.blofin", fetch: fake.fetch, demo: env === "demo" }),
  });
  const { account } = await trading.connect({ exchange: "blofin", kind, apiKey: "KEYblofin0001", apiSecret: "SECRET0000000001", passphrase: "pass-phrase" });
  const ctx = account.ctx;
  const ledger = fake.ledger;
  ledger.positionMode = "hedge";
  const store = manualStoreFor(dataFile);
  const takesFrom = Date.now() - 3000;
  let now = takesFrom + 4000;
  const options = { settings: () => settings, store, ownedByBot: () => false, halted: () => false, now: () => now };
  const setup = () => { settings.contexts[ctx].manualBot = { state: "running", enabled: true, takesFrom, settings: MANUAL_DEFAULT }; };
  const open = (side = "long", more = {}) => {
    const pos = { positionId: ledger.nextId(), symbol: SYMBOL, side, size: .01, entry: MARK, createdAt: now - 1, ...more };
    ledger.positions.set(ledger.positionKey(SYMBOL, side), pos);
    return pos;
  };
  const tick = async ({ restart = false } = {}) => {
    const disk = restart ? fileStore(dataFile, "manual-trades.json") : null;
    const saved = disk ? { get: disk.get, put: (book) => disk.put(book.ctx, book), remove: disk.remove } : store;
    await tickManual(ctx, structuredClone(settings.contexts[ctx].manualBot), trading.manualVenue(ctx), { ...options, store: saved }, new Map());
    now += 4_000;
  };
  const requests = (path) => ledger.requests.filter((row) => row.method === "POST" && (!path || row.path.endsWith(path)));
  const live = () => [...ledger.conditionals.values()].filter((row) => row.status === "live");
  const call = async (method, path, body, table = routes) => {
    const url = new URL(`http://desk${path}`);
    const res = await table.find((route) => route.method === method && route.path === url.pathname)
      .handle({ url, body: body ? JSON.stringify({ ctx, ...body }) : "" }, { settings, config: { dataFile, version: "1.3.1" }, trading });
    return { status: res.status, ...JSON.parse(res.body) };
  };
  return { trading, ledger, ctx, call, setup, open, tick, requests, live, store, takesFrom, now: () => now };
}

test("only BloFin Demo exposes the one-target Manual form and standard hedge mode is required", async (t) => {
  const demo = await fixture(t);
  const form = await demo.call("GET", `/api/bots/manual?ctx=${demo.ctx}`);
  assert.deepEqual(form.support, { venue: "blofin", feed: "polling", split: false, followStop: false });
  assert.deepEqual(form.groups.map((group) => group.id), ["exit", "where"]);
  assert.equal((await demo.call("POST", "/api/bots/manual/create", { settings: { targets: "2" } })).status, 400);
  assert.equal((await demo.call("POST", "/api/bots/manual/create", { settings: { breakEven: "move" } })).status, 400);
  assert.equal((await demo.call("POST", "/api/bots/manual/create", { settings: { breakEven: "trail" } })).status, 400);
  assert.equal((await demo.call("POST", "/api/bots/manual/create", {})).status, 200);

  const stop = startManualRunner({ settings: () => ({}), store: demo.store, halted: () => false });
  t.after(stop);
  demo.ledger.positionMode = "one-way";
  assert.match((await demo.call("POST", "/api/bots/manual/check", {})).checks.find((item) => item.id === "mode").detail, /standard hedge mode/);
  assert.equal((await demo.call("POST", "/api/bots/manual/update", { enabled: true })).status, 409);
  demo.ledger.positionMode = "hedge";
  demo.ledger.multiPosition = true;
  assert.equal((await demo.call("POST", "/api/bots/manual/update", { enabled: true })).status, 409);
  demo.ledger.multiPosition = false;
  assert.equal((await demo.call("POST", "/api/bots/manual/update", { enabled: true })).status, 200);
  assert.equal(demo.requests("set-position-mode").length, 0);
  const real = await fixture(t, "real");
  assert.equal(real.trading.manualVenue(real.ctx), null);
  assert.equal((await real.call("POST", "/api/bots/manual/create", {})).status, 409);
});

test("an existing trade stays untouched and two fresh hedge sides get separate market exits", async (t) => {
  const d = await fixture(t);
  d.setup();
  d.open("long", { createdAt: d.takesFrom - 1 });
  await d.tick();
  assert.equal(d.requests("order-tpsl").length, 0);
  d.open("long");
  d.open("short");
  await d.tick();
  await d.tick();
  const orders = d.requests("order-tpsl").map((request) => request.params);
  assert.equal(orders.length, 4);
  assert.deepEqual(d.live().map((exit) => [exit.positionSide, exit.side, exit.kind, exit.trigger]).sort(), [
    ["long", "sell", "sl", 47500], ["long", "sell", "tp", 51000], ["short", "buy", "sl", 52500], ["short", "buy", "tp", 49000],
  ]);
  assert.ok(orders.every((row) => row.size === "-1" && row.reduceOnly === "true" &&
    (row.slTriggerPriceType === "mark" || row.tpTriggerPriceType === "mark")));
  assert.ok(orders.every((row) => (row.slOrderPrice ?? row.tpOrderPrice) === "-1"));
  assert.equal(d.requests("/order").length, 0);
});

test("a user stop and a closing limit without a reduce-only flag stay under user control", async (t) => {
  const d = await fixture(t);
  d.setup();
  d.open("long");
  const id = d.ledger.nextId();
  d.ledger.conditionals.set(id, { id, symbol: SYMBOL, positionSide: "long", side: "sell", kind: "sl", trigger: 48000, clientId: "your-stop", status: "live" });
  d.ledger.place({ symbol: SYMBOL, positionSide: "long", side: "sell", qty: .01, type: "limit", price: 55000, clientId: "your-limit" });
  await d.tick();
  assert.equal(d.requests("order-tpsl").length, 0);
  assert.equal(d.requests("cancel-tpsl").length, 0);
  const trade = d.store.get(d.ctx).trades[`${SYMBOL}|long`];
  assert.equal(trade.stopOwner, "you");
  assert.equal(trade.targetOwner, "you");
  assert.equal(trade.state, "protected");
});

test("a partial user stop is left in place and is never reported as whole-position protection", async (t) => {
  const d = await fixture(t);
  d.setup();
  d.open("long");
  const id = d.ledger.nextId();
  d.ledger.conditionals.set(id, { id, symbol: SYMBOL, positionSide: "long", side: "sell", kind: "sl", qty: .003, trigger: 48000, clientId: "your-partial-stop", status: "live" });
  await d.tick();
  assert.equal(d.requests("order-tpsl").length, 0);
  const trade = d.store.get(d.ctx).trades[`${SYMBOL}|long`];
  assert.equal(trade.state, "attention");
  assert.match(trade.note, /partial stop/);
});

test("lost protection acknowledgement reconciles once, and replacements leave the old stop on until confirmed", async (t) => {
  const d = await fixture(t);
  d.setup();
  const pos = d.open("long");
  d.ledger.dropNextTpslAnswer = true;
  await d.tick();
  await d.tick({ restart: true });
  assert.equal(d.requests("order-tpsl").length, 2);
  const oldStop = d.live().find((exit) => exit.kind === "sl");
  assert.ok(oldStop);
  pos.entry = 49000;
  pos.size = .02;
  d.ledger.marks.set(SYMBOL, 49000);
  const before = d.requests().length;
  await d.tick({ restart: true });
  await d.tick({ restart: true });
  const writes = d.requests().slice(before);
  assert.ok(writes[0].path.endsWith("order-tpsl"));
  assert.ok(writes[1].path.endsWith("cancel-tpsl"));
  assert.equal(oldStop.status, "canceled");
  assert.deepEqual(d.live().map((exit) => exit.trigger).sort(), [46550, 49980]);
});

test("a replacement with the same opening timestamp has its own protection and close result", async (t) => {
  const d = await fixture(t);
  d.setup();
  const first = d.open("long");
  await d.tick();
  const prior = d.live();
  d.ledger.closes.push({ id: d.ledger.nextId(), positionId: first.positionId, side: "long", qty: first.size, entry: first.entry, exit: 49900, pnl: -1, at: d.now() });
  d.ledger.closes.push({ id: d.ledger.nextId(), positionId: "different-position", side: "long", qty: .02, entry: 49000, exit: 50000, pnl: 20, at: d.now() });
  const next = d.open("long", { createdAt: first.createdAt, entry: 49500 });
  await d.tick();
  assert.equal(d.requests("order-tpsl").length, 2, "the replacement waits for the old exits to clear");
  assert.ok(prior.every((exit) => exit.status === "canceled"));
  await d.tick();
  const book = d.store.get(d.ctx);
  assert.equal(book.trades[`${SYMBOL}|long`].positionId, next.positionId);
  assert.deepEqual(book.closed.map(({ positionId, pnl }) => [positionId, pnl]), [[first.positionId, -1]]);
  assert.deepEqual(d.live().map((exit) => exit.trigger).sort(), [47025, 50490]);
});

test("unreadable position identity and crossed exit levels cannot send market closes", async (t) => {
  const d = await fixture(t);
  d.setup();
  const pos = d.open("long", { positionId: "" });
  await assert.rejects(d.tick, /unreadable or conflicting identity/);
  assert.equal(d.requests().length, 0);
  pos.positionId = "verified";
  d.ledger.marks.set(SYMBOL, 46000);
  await d.tick();
  assert.equal(d.requests("/order").length, 0);
  assert.equal(d.requests("order-tpsl").length, 1);
  assert.match(d.store.get(d.ctx).trades[`${SYMBOL}|long`].note, /already past the stop loss/);
});

test("bundles neither install split settings on BloFin Demo nor lose supported saved settings", async (t) => {
  const d = await fixture(t);
  const bundle = { kind: BUNDLE_KIND, schemaVersion: BUNDLE_SCHEMA, app: "1.3.1", manualBot: { name: "Portable exits", settings: { targets: "2" } } };
  let result = await d.call("POST", "/api/settings/import-bundle", { bundle }, bundleRoutes);
  assert.match(result.problems.join(" "), /one take-profit/);
  bundle.manualBot.settings = { tpPct: 3, slPct: 4 };
  result = await d.call("POST", "/api/settings/import-bundle", { bundle }, bundleRoutes);
  assert.equal(result.imported.manualBot, true);
  result = await d.call("GET", `/api/settings/export-bundle?ctx=${d.ctx}`, undefined, bundleRoutes);
  assert.equal(result.bundle.manualBot.name, "Portable exits");
  assert.equal(result.bundle.manualBot.settings.tpPct, 3);
  assert.equal(result.bundle.manualBot.enabled, undefined);
});
