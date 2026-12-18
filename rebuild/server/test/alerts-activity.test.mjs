// Discord alerts, the activity list, problem notes and the trade events that feed them.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { notifierFor, webhookProblem } from "../src/runtime/notifier.ts";
import { activityFor } from "../src/runtime/activity.ts";
import { dealEvents, sentenceFor, watchedDealStore } from "../src/runtime/deal-events.ts";
import { memoryDealStore } from "../src/runtime/deal-manager.ts";
import { routes } from "../src/http/routes/alerts.ts";

const HOOK = "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyzABCDEFGHIJ";
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "trellis-alerts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "trellis.json");
}

test("only official Discord webhook addresses are accepted", () => {
  assert.equal(webhookProblem(HOOK), null);
  for (const bad of ["", "not a url", "http://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz", "https://evil.example/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz", "https://discord.com/api/webhooks/1/short", "https://user:pw@discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz"]) {
    assert.equal(typeof webhookProblem(bad), "string", bad);
  }
});

test("the webhook is kept sealed, alerts are sent to it, and failures are told plainly", async (t) => {
  const dataFile = folder(t);
  const calls = [];
  let answer = { ok: true, status: 204 };
  const notifier = notifierFor(dataFile, { secret: () => "s3cret", fetch: async (url, init) => { calls.push([url, JSON.parse(init.body)]); return answer; } });
  assert.equal(notifier.status().configured, false);
  assert.equal((await notifier.send("hello")).ok, false);
  assert.throws(() => notifier.save("https://example.com/hook"), /Discord/);
  notifier.save(HOOK);
  assert.equal(notifier.status().configured, true);
  assert.ok(!readFileSync(join(dataFile, "..", "alerts.json"), "utf8").includes("abcdefghij"), "the address is not stored in the clear");
  assert.deepEqual(await notifier.send("SOL ladder opened a SOLUSDT long."), { ok: true });
  assert.equal(calls[0][0], HOOK);
  assert.equal(calls[0][1].content, "SOL ladder opened a SOLUSDT long.");
  assert.deepEqual(calls[0][1].allowed_mentions, { parse: [] });
  answer = { ok: false, status: 404 };
  assert.match((await notifier.send("x")).error, /no longer exists/);
  notifier.save("");
  assert.equal(notifier.status().configured, false);
});

test("a bot trade opening, closing and getting its result each make one event", () => {
  const base = { botId: "avg-1", seq: 1, symbol: "SOLUSDT", side: "long", filled: 0, firstPrice: 0, protectFailures: 0, trades: [] };
  const entering = { ...base, state: "entering" };
  const open = { ...base, state: "open", filled: 1, firstPrice: 214.4 };
  assert.deepEqual(dealEvents(null, entering), []);
  assert.deepEqual(dealEvents(entering, open).map((e) => [e.kind, e.price]), [["opened", 214.4]]);
  assert.deepEqual(dealEvents(open, { ...open, filled: 2 }), []);
  const closed = { ...open, state: "cooldown", trades: [{ seq: 1, symbol: "SOLUSDT", side: "long", openedAt: 1, closedAt: 2, orders: 2, entry: 214.4, pnl: null }] };
  assert.deepEqual(dealEvents(open, closed).map((e) => [e.kind, e.pnl]), [["closed", null]]);
  const booked = { ...closed, trades: [{ ...closed.trades[0], pnl: -3.25 }] };
  assert.deepEqual(dealEvents(closed, booked).map((e) => [e.kind, e.pnl]), [["result", -3.25]]);
  assert.deepEqual(dealEvents(booked, booked), []);
  // The third failed try at the stop moves the trade to closing in the same save.
  const bare = { ...open, state: "unprotected", protectFailures: 2 };
  assert.deepEqual(dealEvents({ ...bare, protectFailures: 1 }, bare), []);
  assert.deepEqual(dealEvents(bare, { ...bare, state: "closing", protectFailures: 3 }).map((e) => e.kind), ["unprotected"]);
  assert.equal(sentenceFor({ kind: "closed", botId: "avg-1", symbol: "SOLUSDT", side: "long", pnl: 6.1 }, "SOL ladder"), "SOL ladder closed its SOLUSDT long: +6.10 USDT.");
  assert.match(sentenceFor({ kind: "result", botId: "avg-1", symbol: "SOLUSDT", side: "long", pnl: -3.25 }, "SOL ladder"), /\u22123\.25 USDT/);

  const seen = [];
  const store = watchedDealStore(memoryDealStore(), (event) => { seen.push(event.kind); throw new Error("a listener that fails must not stop the save"); });
  store.put({ ...entering, pending: {}, history: [] });
  store.put({ ...open, pending: {}, history: [] });
  assert.deepEqual(seen, ["opened"]);
  assert.equal(store.get("avg-1").state, "open");

  // The real store hands back the live record, which a tick changes in place.
  const live = {};
  const told = [];
  const fileLike = watchedDealStore({ get: (id) => live[id] ?? null, put: (r) => { live[r.botId] = r; }, all: () => Object.values(live) }, (event) => told.push(event.kind));
  fileLike.put({ ...entering, pending: {}, history: [] });
  const record = fileLike.get("avg-1");
  Object.assign(record, { state: "open", filled: 1, firstPrice: 150 });
  fileLike.put(record);
  assert.deepEqual(told, ["opened"]);
  record.trades = [{ seq: record.seq, symbol: "SOLUSDT", side: "long", openedAt: 1, closedAt: 2, orders: 1, entry: 150, pnl: null }];
  record.state = "cooldown";
  fileLike.put(record);
  assert.deepEqual(told, ["opened", "closed"]);
});

test("activity is kept newest first and survives a restart; notes are saved to a file", async (t) => {
  const dataFile = folder(t);
  const activity = activityFor(dataFile);
  activity.record("trade", "one", 1);
  activity.record("warn", "two", 2);
  assert.deepEqual(activity.recent().map((row) => row.message), ["two", "one"]);
  assert.equal(readFileSync(join(dataFile, "..", "activity.jsonl"), "utf8").trim().split("\n").length, 2);

  const deps = { config: { dataFile }, settings: {} };
  const call = (method, path, body) => routes.find((r) => r.method === method && r.path === path)
    .handle({ body: body ? JSON.stringify(body) : "", url: new URL(`http://x${path}`) }, deps);
  const logs = JSON.parse((await call("GET", "/api/logs")).body);
  assert.deepEqual(logs.rows.map((row) => row.message), ["two", "one"]);
  assert.equal((await call("POST", "/api/feedback", { text: "  " })).status, 400);
  const saved = await call("POST", "/api/feedback", { text: "The chart was blank." });
  assert.equal(saved.status, 200);
  assert.match(readFileSync(join(dataFile, "..", "feedback.jsonl"), "utf8"), /The chart was blank/);
  assert.equal(JSON.parse((await call("GET", "/api/notify/routing")).body).configured, false);
  assert.equal((await call("PATCH", "/api/notify/routing", { webhookUrl: "https://example.com/x" })).status, 400);
  assert.equal((await call("POST", "/api/notify/test", {})).status, 409);
});
