// The Manual bot: you open the trade on the exchange, it puts your take profit
// and stop loss on it. Decisions first, then the runner against the practice
// Bybit, then the routes and what the screens show.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { startFakeBybit } from "./fake-bybit/server.mjs";
import { TradingDesk } from "../src/trading/desk.ts";
import { loadAccountStore } from "../src/state/account-store.ts";
import { seedSettings } from "../src/state/store.ts";
import { applyManualDraft, covers, MANUAL_DEFAULT, planLevel, summariseManual, validateManual } from "../src/domain/manual-bot.ts";
import { manualFeedLive, manualHolds, manualStoreFor, startManualRunner, tickManual, tradingBotsOwn } from "../src/runtime/manual-runner.ts";
import { dealStoreFor } from "../src/runtime/deal-manager.ts";
import { deskBook, ownerOf } from "../src/state/desk-book.ts";
import { runningOnAccount } from "../src/runtime/bot-safety.ts";
import { routes } from "../src/http/routes/manual.ts";
import { configPatch } from "../src/http/routes/config.ts";

let bybit;
before(async () => { bybit = await startFakeBybit(); });
after(async () => { await bybit.close(); });
beforeEach(() => bybit.reset());

const T0 = Date.UTC(2026, 11, 29, 9);

/** You, opening or closing a trade on Bybit's own app: nothing in Trellis knows about it. */
function open(symbol, side, size, avg, more = {}) {
  bybit.state.positions[`${symbol}|${more.idx ?? 0}`] = { side, size, avg, tp: null, sl: null, created: more.at ?? T0 + 1000, ...more };
  return bybit.state.positions[`${symbol}|${more.idx ?? 0}`];
}
function close(symbol, pnl, at, idx = 0) {
  const p = bybit.state.positions[`${symbol}|${idx}`];
  delete bybit.state.positions[`${symbol}|${idx}`];
  bybit.state.closed.unshift({ symbol, side: p.side === "long" ? "Sell" : "Buy", qty: String(p.size), closedSize: String(p.size), avgEntryPrice: String(p.avg), avgExitPrice: "1",
    closedPnl: String(pnl), leverage: "10", orderId: `c${at}`, createdTime: String(at), updatedTime: String(at) });
}
const sent = (path = "/v5/position/trading-stop") => bybit.state.requests.filter((r) => r.path === path);

async function desk(settings = {}, { on = true } = {}) {
  const dataFile = join(mkdtempSync(join(tmpdir(), "manual-bot-")), "trellis.json");
  const all = seedSettings();
  const trading = new TradingDesk({ accounts: loadAccountStore({ dataFile, env: {} }), settings: all, dataFile, bybitBaseUrl: bybit.url, sleep: async () => {} });
  const { account } = await trading.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret });
  const ctx = account.ctx;
  const d = { dataFile, all, trading, ctx, now: T0 + 3000, events: [], halted: false, seen: new Map(), account };
  if (on) all.contexts[ctx].manualBot = { name: "Manual bot", state: "running", enabled: true, takesFrom: T0, settings: applyManualDraft(MANUAL_DEFAULT, settings) };
  d.options = {
    settings: () => all, venueFor: (c) => trading.manualVenue(c), store: manualStoreFor(dataFile), ownedByBot: tradingBotsOwn(dataFile),
    halted: () => d.halted, now: () => d.now, onEvent: (event) => d.events.push(event),
  };
  d.tick = async (times = 1) => { for (let i = 0; i < times; i++) { await tickManual(ctx, structuredClone(all.contexts[ctx].manualBot), trading.manualVenue(ctx), d.options, d.seen); d.now += 2000; } };
  d.trade = (key) => manualStoreFor(dataFile).get(ctx)?.trades[key];
  d.book = () => manualStoreFor(dataFile).get(ctx);
  d.call = async (method, path, body) => {
    const url = new URL(`http://desk${path}`);
    const res = await routes.find((r) => r.method === method && r.path === url.pathname).handle({ url, body: body ? JSON.stringify({ ctx, ...body }) : "" }, { settings: all, config: { dataFile }, trading });
    return { status: res.status, ...JSON.parse(res.body) };
  };
  return d;
}

describe("settings and decisions", () => {
  test("drafts are cleaned, and settings that do nothing are refused", () => {
    const s = applyManualDraft(MANUAL_DEFAULT, { tpPct: "3", pairMode: "only", pairs: "btcusdt, ETHUSDT btcusdt", other: 1 });
    assert.deepEqual([s.tpPct, s.pairs, s.other], [3, ["BTCUSDT", "ETHUSDT"], undefined]);
    assert.deepEqual(validateManual(s), []);
    const said = (patch) => validateManual(applyManualDraft(MANUAL_DEFAULT, patch)).map((p) => p.path);
    assert.deepEqual(said({ tpPct: 0, slPct: 0 }), ["slPct"]);
    assert.deepEqual(said({ tpPct: "" }), ["tpPct"]);
    assert.deepEqual(said({ slPct: 91 }), ["slPct"]);
    assert.deepEqual(said({ pairMode: "only", pairs: "" }), ["pairs"]);
    assert.deepEqual(said({ pairMode: "except", pairs: "BTC" }), ["pairs"]);
    assert.deepEqual(said({ side: "up" }), ["side"]);
    assert.ok(covers(s, "BTCUSDT", "short") && !covers(s, "SOLUSDT", "long"));
    assert.ok(!covers(applyManualDraft(s, { side: "long" }), "BTCUSDT", "short"));
    assert.equal(summariseManual(MANUAL_DEFAULT).maxLeverage, 18);
  });

  test("a level goes the right way for longs and shorts, and yours is never the bot's", () => {
    const base = { side: "long", avgPrice: 100, mark: 100, pct: 5, kind: "stop", current: null, placed: null, before: null, ownOrder: false, priceStep: 0.01, round: (p) => Number(p.toFixed(2)) };
    const plan = (patch) => planLevel({ ...base, ...patch });
    assert.deepEqual(plan({}), { owner: "bot", want: 95, send: true, past: false });
    assert.equal(plan({ kind: "target" }).want, 105);
    assert.equal(plan({ side: "short" }).want, 105);
    assert.equal(plan({ side: "short", kind: "target" }).want, 95);
    assert.deepEqual([plan({ mark: 94 }).past, plan({ side: "short", mark: 106 }).past, plan({ kind: "target", mark: 106 }).past], [true, true, true]);
    assert.equal(plan({ current: 90 }).owner, "you");
    assert.equal(plan({ ownOrder: true }).owner, "you");
    assert.deepEqual([plan({ current: 90, placed: 90 }).send, plan({ current: 95, placed: 95 }).send], [true, false]);
    assert.equal(plan({ current: 90, placed: 95, before: 90 }).owner, "bot"); // a move that never arrived
    assert.equal(plan({ pct: 0 }).owner, "off");
  });
});

describe("on the practice exchange", () => {
  test("a trade opened on Bybit gets both levels in the first look, with the broker id", async () => {
    const d = await desk();
    await d.tick();
    const p = open("SOLUSDT", "long", 10, 214, { at: d.now - 500 });
    const q = open("ETHUSDT", "short", 1, 3912, { at: d.now - 500 });
    await d.tick();
    assert.deepEqual([p.tp, p.sl], [218.28, 203.3]);
    assert.deepEqual([q.tp, q.sl], [3833.76, 4107.6]);
    await d.tick(3);
    assert.equal(d.trade("SOLUSDT|long").state, "protected");
    assert.equal(sent().length, 2, "nothing is sent again once it is in place");
    assert.ok(sent().every((r) => r.referer === "Jf000991" && r.params.tpslMode === "Full"));
    assert.equal(sent("/v5/order/create").length, 0, "it never opens a trade");
    assert.deepEqual(d.events.map((e) => e.kind), ["protected", "protected"]);
    assert.match(d.events.find((e) => e.sentence.includes("SOLUSDT")).sentence, /SOLUSDT long: take profit at 218.28, stop loss at 203.3\./);
  });

  test("two-sided accounts: each side of a pair is its own trade", async () => {
    const d = await desk();
    bybit.state.hedge = true;
    const long = open("SOLUSDT", "long", 10, 214, { idx: 1 });
    const short = open("SOLUSDT", "short", 10, 215, { idx: 2 });
    await d.tick(2);
    assert.deepEqual([long.sl, short.sl], [203.3, 225.75]);
  });

  test("adding to the trade moves both levels; taking part off does not", async () => {
    const d = await desk();
    const p = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    p.size = 5;
    await d.tick(2);
    assert.equal(sent().length, 1);
    p.size = 20; p.avg = 212;
    await d.tick(2);
    assert.deepEqual([p.tp, p.sl], [216.24, 201.4]);
  });

  test("your own stop, target or exit order is kept, and only what is missing is added", async () => {
    const d = await desk();
    const mine = open("SOLUSDT", "long", 10, 214, { sl: 200 });
    const eth = open("ETHUSDT", "long", 1, 3900);
    bybit.state.orders.push({ orderId: "u1", symbol: "ETHUSDT", side: "Sell", orderType: "Limit", price: "4200", qty: "0.5", reduceOnly: true, orderStatus: "New", positionIdx: 0 });
    const xrp = open("XRPUSDT", "long", 100, 2.38);
    bybit.state.orders.push({ orderId: "u2", symbol: "XRPUSDT", side: "Sell", orderType: "Market", triggerPrice: "2.3", qty: "50", reduceOnly: true, orderStatus: "Untriggered", stopOrderType: "PartialStopLoss", positionIdx: 0 });
    await d.tick(3);
    assert.deepEqual([mine.sl, mine.tp], [200, 218.28]);
    assert.deepEqual([eth.tp, eth.sl], [null, 3705]);
    assert.equal(xrp.sl, 2.261, "half a stop does not cover the trade");
    assert.equal(d.trade("ETHUSDT|long").targetOwner, "you");
    assert.equal(d.trade("ETHUSDT|long").state, "protected");
    // Dragged on Bybit's chart afterwards: yours from then on, even when the average moves.
    mine.tp = 230; mine.avg = 212;
    await d.tick(3);
    assert.deepEqual([mine.tp, mine.sl], [230, 200]);
    // The bot's own stop taken off by hand goes back on.
    eth.sl = null;
    await d.tick(2);
    assert.equal(eth.sl, 3705);
  });

  test("trades open before it was switched on are left alone until you ask", async () => {
    const d = await desk();
    const old = open("SOLUSDT", "long", 10, 214, { at: T0 - 60_000 });
    await d.tick(3);
    assert.equal(sent().length, 0);
    assert.equal(d.trade("SOLUSDT|long").state, "left");
    assert.equal((await d.call("POST", "/api/bots/manual/trade", { symbol: "SOLUSDT", side: "long", action: "take" })).status, 200);
    await d.tick(2);
    assert.equal(old.sl, 203.3);
    assert.equal((await d.call("POST", "/api/bots/manual/trade", { symbol: "SOLUSDT", side: "long", action: "leave" })).status, 200);
    old.avg = 200;
    await d.tick(2);
    assert.equal(old.sl, 203.3, "left alone means left as it is");
    assert.equal((await d.call("POST", "/api/bots/manual/trade", { symbol: "SOLUSDT", side: "long", action: "leave" })).status, 409);
  });

  test("a trade opened while Trellis was off is picked up on the next start", async () => {
    const d = await desk();
    await d.tick();
    d.now += 3_600_000;
    d.seen = new Map();
    const p = open("SOLUSDT", "long", 10, 214, { at: d.now - 1_800_000 });
    await d.tick(2);
    assert.equal(p.sl, 203.3);
  });

  test("a trade found late and already past its stop is never closed: it says so, and keeps the target", async () => {
    const d = await desk();
    await d.tick();
    d.now += 3_600_000;
    const p = open("SOLUSDT", "long", 10, 240, { at: d.now - 1_800_000 }); // mark 214.375, stop would be 228
    await d.tick(4);
    assert.equal(p.size, 10);
    assert.deepEqual([p.sl, p.tp], [null, 244.8]);
    assert.equal(d.trade("SOLUSDT|long").state, "attention");
    assert.equal(d.events.filter((e) => e.kind === "attention").length, 1);
    assert.equal(sent().length, 1);
    bybit.state.marks.SOLUSDT = 235; // the price comes back: now it can be placed
    await d.tick(2);
    assert.equal(p.sl, 228);
    assert.equal(d.trade("SOLUSDT|long").state, "protected");
  });

  test("a fresh trade whose price ran past the stop first is closed once, reduce-only", async () => {
    const d = await desk();
    await d.tick();
    open("SOLUSDT", "long", 10, 240, { at: d.now - 500 });
    await d.tick(5);
    const orders = sent("/v5/order/create");
    assert.equal(orders.length, 1);
    assert.deepEqual([orders[0].params.side, orders[0].params.reduceOnly, orders[0].params.qty], ["Sell", true, "10"]);
    assert.equal(d.trade("SOLUSDT|long"), undefined);
    assert.equal(d.book().closed.length, 1);
  });

  test("another bot's trade is never touched, nor the moment after it closes", async () => {
    const d = await desk();
    dealStoreFor(d.dataFile).put({ botId: "avg-1", seq: 1, state: "open", symbol: "SOLUSDT", side: "long", account: d.ctx, filled: 1, pending: {}, trades: [] });
    const p = open("SOLUSDT", "long", 10, 214, { at: d.now });
    await d.tick(2);
    dealStoreFor(d.dataFile).put({ botId: "avg-1", seq: 1, state: "flat", symbol: "SOLUSDT", side: "long", account: d.ctx, filled: 1, pending: {}, trades: [] });
    await d.tick(2);
    assert.deepEqual([p.sl, p.tp, sent().length], [null, null, 0]);
  });

  test("a refused level keeps the other one, and is said once after three tries", async () => {
    const d = await desk();
    const p = open("SOLUSDT", "long", 10, 214);
    bybit.state.failTradingStop = true;
    await d.tick(8);
    assert.equal(p.size, 10, "your trade is not closed over it");
    assert.equal(d.trade("SOLUSDT|long").state, "attention");
    assert.equal(d.events.filter((e) => e.kind === "attention").length, 1);
    bybit.state.failTradingStop = false;
    await d.tick(12);
    assert.equal(p.sl, 203.3);
    assert.equal(d.trade("SOLUSDT|long").state, "protected");
  });

  test("the close is seen after two looks, with the exchange's own result, parts included", async () => {
    const d = await desk();
    open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    bybit.state.closed.unshift({ symbol: "SOLUSDT", side: "Sell", closedSize: "5", closedPnl: "3", createdTime: String(T0 + 4000), updatedTime: String(T0 + 4000) });
    close("SOLUSDT", 7, d.now - 100);
    await d.tick();
    assert.equal(d.book().closed.length, 0);
    await d.tick(3);
    assert.equal(d.book().closed[0].pnl, 10);
    assert.deepEqual(d.events.map((e) => e.kind), ["protected", "closed", "result"]);
  });

  test("closed and opened again between two looks is a new trade with new levels", async () => {
    const d = await desk();
    open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    close("SOLUSDT", 5, d.now - 1500);
    const next = open("SOLUSDT", "long", 4, 213, { at: d.now - 500 });
    await d.tick(2);
    assert.equal(next.sl, 202.35);
    assert.equal(d.book().closed.length, 1);
    assert.equal(d.trade("SOLUSDT|long").seq, 2);
  });

  test("a stop past the forced-close price is pointed out", async () => {
    const d = await desk();
    bybit.state.leverage.SOLUSDT = 50;
    open("SOLUSDT", "long", 10, 214);
    await d.tick(3);
    assert.match(d.trade("SOLUSDT|long").warning, /force-close/);
    assert.equal(d.events.filter((e) => e.kind === "warning").length, 1);
  });

  test("new settings apply to the next trade; Stop all bots takes on nothing new", async () => {
    const d = await desk();
    const p = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    assert.equal((await d.call("POST", "/api/bots/manual/update", { settings: { slPct: 1 } })).status, 200);
    await d.tick(2);
    assert.equal(p.sl, 203.3);
    d.halted = true;
    const q = open("ETHUSDT", "long", 1, 3900, { at: d.now - 100 });
    p.sl = null;
    await d.tick(2);
    assert.equal(q.sl, null);
    assert.equal(p.sl, 203.3, "a trade it already has keeps its stop");
  });

  /** The runner as it runs for real, on the practice exchange's live feed. */
  async function live(d) {
    d.options.now = Date.now;
    d.all.contexts[d.ctx].manualBot.takesFrom = Date.now();
    const stop = startManualRunner(d.options);
    for (let i = 0; i < 200 && !(manualFeedLive(d.ctx) && d.book()?.baseline > 0); i++) await sleep(20);
    await sleep(100);
    return stop;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (what, ms = 3000) => { const from = performance.now(); while (!what() && performance.now() - from < ms) await sleep(2); return performance.now() - from; };

  test("on the live feed both levels are on well inside a second, even with a slow line", async () => {
    const d = await desk();
    const stop = await live(d);
    try {
      assert.ok(manualFeedLive(d.ctx));
      bybit.state.delayMs = 200; // Europe to Bybit and back
      const took = [];
      for (const [symbol, side, avg] of [["SOLUSDT", "long", 214], ["ETHUSDT", "short", 3912], ["XRPUSDT", "long", 2.38], ["DOGEUSDT", "short", 0.412]]) {
        await sleep(130); // land at different moments of the regular check
        const p = open(symbol, side, 100, avg, { at: Date.now() });
        bybit.pushPosition(symbol);
        took.push(Math.round(await until(() => p.sl && p.tp)));
        assert.ok(p.sl && p.tp, symbol);
      }
      console.log(`# levels on after ${took.join(", ")} ms with a 200 ms round trip`);
      assert.ok(Math.max(...took) < 1000, took.join(", "));
      // Two at once: neither waits for the other.
      const two = [open("BTCUSDT", "long", 0.1, 104000, { at: Date.now() }), open("SOLUSDT", "long", 5, 213, { at: Date.now() + 1 })];
      bybit.pushPosition("BTCUSDT");
      bybit.pushPosition("SOLUSDT");
      const both = Math.round(await until(() => two.every((p) => p.sl && p.tp)));
      assert.ok(both < 1000, String(both));
      await until(() => d.trade("DOGEUSDT|short")?.state === "protected");
      assert.equal(d.trade("DOGEUSDT|short").state, "protected");
      assert.ok(d.trade("DOGEUSDT|short").placedMs < 1000);
      assert.equal(sent().length, 6);
    } finally { stop(); }
  });

  test("a stop of yours that lands a moment after the trade is kept", async () => {
    const d = await desk();
    const stop = await live(d);
    try {
      bybit.state.delayMs = 120;
      const p = open("SOLUSDT", "long", 10, 214, { at: Date.now() });
      bybit.pushPosition("SOLUSDT");
      await sleep(40);
      p.sl = 209;
      bybit.pushPosition("SOLUSDT");
      await until(() => p.tp);
      await sleep(400);
      assert.deepEqual([p.sl, p.tp], [209, 218.28]);
      assert.equal(d.trade("SOLUSDT|long").stopOwner, "you");
    } finally { stop(); }
  });

  test("without the live feed a trade is still found within a second or so, and the feed comes back", async () => {
    const d = await desk();
    const stop = await live(d);
    try {
      bybit.state.feedDown = true;
      bybit.dropFeeds();
      await until(() => !manualFeedLive(d.ctx));
      assert.ok(!manualFeedLive(d.ctx));
      const p = open("SOLUSDT", "long", 10, 214, { at: Date.now() });
      assert.ok(await until(() => p.sl && p.tp) < 1500);
      bybit.state.feedDown = false;
      await until(() => manualFeedLive(d.ctx), 8000);
      assert.ok(manualFeedLive(d.ctx));
      assert.equal(bybit.listening(), 1, "one feed per account");
      d.all.contexts[d.ctx].manualBot.enabled = false;
      await until(() => bybit.listening() === 0);
      assert.equal(bybit.listening(), 0, "switched off means it stops listening");
    } finally { stop(); }
  });

  test("the live feed never takes another bot's fresh trade", async () => {
    const d = await desk();
    const stop = await live(d);
    try {
      dealStoreFor(d.dataFile).put({ botId: "avg-1", seq: 1, state: "entering", symbol: "SOLUSDT", side: "long", account: d.ctx, filled: 0, pending: {}, trades: [] });
      open("SOLUSDT", "long", 10, 214, { at: Date.now() });
      bybit.pushPosition("SOLUSDT");
      await sleep(300);
      assert.equal(sent().length, 0);
    } finally { stop(); }
  });

  test("the runner finds a trade by itself", async () => {
    const d = await desk();
    d.options.now = Date.now;
    d.all.contexts[d.ctx].manualBot.takesFrom = Date.now();
    const stop = startManualRunner({ ...d.options, intervalMs: 20 });
    const p = open("SOLUSDT", "long", 10, 214, { at: Date.now() + 1 });
    for (let i = 0; i < 100 && !p.sl; i++) await new Promise((r) => setTimeout(r, 20));
    stop();
    assert.equal(p.sl, 203.3);
  });
});

describe("routes and screens", () => {
  test("create, switch on, refuse a second, switch off and delete", async () => {
    const d = await desk({}, { on: false });
    assert.equal((await d.call("GET", `/api/bots/manual?ctx=${d.ctx}`)).bot, null);
    assert.equal((await d.call("POST", "/api/bots/manual/create", { settings: { tpPct: 0, slPct: 0 } })).status, 400);
    const made = await d.call("POST", "/api/bots/manual/create", { settings: { tpPct: 4 } });
    assert.deepEqual([made.status, made.enabled, made.settings.tpPct], [200, false, 4]);
    assert.equal((await d.call("POST", "/api/bots/manual/create", {})).status, 409);
    // Without a runner nothing would look for trades, so it refuses to pretend.
    assert.equal((await d.call("POST", "/api/bots/manual/update", { enabled: true })).status, 409);
    const stop = startManualRunner({ ...d.options, intervalMs: 60_000 });
    const on = await d.call("POST", "/api/bots/manual/update", { enabled: true });
    assert.deepEqual([on.status, on.enabled], [200, true]);
    assert.deepEqual(runningOnAccount(d.dataFile, d.all, d.account.id), ["Manual bot"]);
    assert.equal((await d.call("POST", "/api/bots/manual/delete", {})).status, 409);
    assert.equal((await d.call("POST", "/api/bots/manual/update", { enabled: false })).status, 200);
    stop();
    assert.equal((await d.call("POST", "/api/bots/manual/delete", {})).status, 200);
    assert.equal(d.all.contexts[d.ctx].manualBot, undefined);
    assert.equal(JSON.parse(readFileSync(d.dataFile, "utf8")).contexts[d.ctx].manualBot, undefined);
  });

  test("My bots, Deals and Positions show it, and a settings save cannot change it", async () => {
    const d = await desk();
    open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    assert.ok(manualHolds(d.dataFile, d.all, d.ctx, "SOLUSDT", "long"));
    assert.equal(ownerOf(d.dataFile, d.all, d.ctx, "SOLUSDT", "long"), "You, with Manual bot");
    const book = deskBook(d.dataFile, d.all, d.ctx, null);
    assert.deepEqual([book.bots[0].id, book.bots[0].running, book.open[0].stop, book.open[0].stateWords], ["manual", true, 203.3, "take profit and stop loss in place"]);
    const patch = { contexts: { [d.ctx]: { manualBot: { enabled: false } } } };
    const res = configPatch({ url: new URL(`http://desk/api/config?ctx=${d.ctx}`), body: JSON.stringify(patch) }, d.all, { dataFile: d.dataFile });
    assert.equal(res.status, 400);
    d.all.contexts[d.ctx].manualBot.enabled = false;
    assert.equal(ownerOf(d.dataFile, d.all, d.ctx, "SOLUSDT", "long"), null);
    assert.equal(deskBook(d.dataFile, d.all, d.ctx, null).open.length, 0);
  });

  test("a second account does not inherit it", async () => {
    const d = await desk();
    d.trading.accounts.write({ ...d.trading.accounts.read(), accounts: [] });
    const { account } = await d.trading.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret });
    assert.notEqual(account.ctx, d.ctx);
    assert.equal(d.all.contexts[account.ctx].manualBot, undefined);
  });
});
