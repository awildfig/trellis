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
import { fileStore } from "../src/runtime/json-store.ts";
import { seedSettings } from "../src/state/store.ts";
import { applyManualDraft, covers, MANUAL_DEFAULT, planBreakEven, planLevel, stopGoal, summariseManual, validateManual } from "../src/domain/manual-bot.ts";
import { askTrade, manualFeedLive, manualHolds, manualStoreFor, startManualRunner, tickManual, tradingBotsOwn } from "../src/runtime/manual-runner.ts";
import { bybitManualVenue } from "../src/runtime/bybit-manual-venue.ts";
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

  test("two trades in quick succession each keep their own result", async () => {
    const d = await desk();
    open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    const reopened = d.now - 500;
    close("SOLUSDT", 7, reopened - 300);
    open("SOLUSDT", "long", 4, 213, { at: reopened });
    await d.tick();
    close("SOLUSDT", 3, reopened + 1500);
    await d.tick(6);
    assert.deepEqual(d.book().closed.map((row) => row.pnl), [7, 3]);
  });

  test("a trade of unknown age found after a gap is never closed for it", async () => {
    const d = await desk();
    await d.tick();
    d.now += 3_600_000;
    d.seen = new Map(); // Trellis was off for an hour
    const p = open("SOLUSDT", "long", 10, 240, { noTime: true }); // already past its stop
    await d.tick(3);
    assert.deepEqual([p.size, sent("/v5/order/create").length, d.trade("SOLUSDT|long").state], [10, 0, "attention"]);
    // One that opens while Trellis is watching is fresh, whether or not the exchange says when.
    open("ETHUSDT", "long", 1, 4500, { noTime: true });
    await d.tick(2);
    assert.equal(sent("/v5/order/create").length, 1);
  });

  test("a stop order of yours counts only for what it can still close", async () => {
    const rows = [{ side: "sell", positionIdx: 0, orderLinkId: "", stopOrderType: "Stop", reduceOnly: true, triggerPrice: 200, qty: 10, filled: 5 }];
    const venue = bybitManualVenue({ openOrders: async () => rows });
    const own = () => venue.ownExits({ symbol: "SOLUSDT", side: "long", positionIdx: 0, size: 10, avgPrice: 214, stopLoss: null, takeProfit: null }, () => false);
    assert.equal((await own()).stop, false);
    rows[0].filled = 0;
    assert.equal((await own()).stop, true);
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
      await sleep(400);
      const two = [open("BTCUSDT", "long", 0.1, 104000, { at: Date.now() }), open("SOLUSDT", "long", 5, 213, { at: Date.now() + 1 })];
      bybit.pushPosition("BTCUSDT");
      bybit.pushPosition("SOLUSDT");
      const both = Math.round(await until(() => two.every((p) => p.sl && p.tp)));
      console.log(`# two at once: both on after ${both} ms`);
      assert.ok(both < 550, String(both));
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

describe("several take profit levels, and the stop that follows", () => {
  const resting = () => bybit.state.orders.filter((o) => o.orderStatus === "New");
  const three = { targets: "3", tp1Pct: 1, tp1Share: 50, tp2Pct: 2, tp2Share: 25, tpPct: 3 };

  test("settings: hidden fields cannot be wrong, and the levels must make sense", () => {
    const said = (patch) => validateManual(applyManualDraft(MANUAL_DEFAULT, patch)).map((p) => p.path);
    assert.deepEqual(said({ tp1Share: 400 }), []);
    assert.deepEqual(said({ targets: "2" }), []);
    assert.deepEqual(said({ targets: "3" }), []);
    assert.deepEqual(said({ targets: "4" }), []);
    assert.deepEqual(said(three), []);
    assert.deepEqual(said({ ...three, tp2Pct: 0.5 }), ["tp2Pct"]);
    assert.deepEqual(said({ ...three, tpPct: 1.5 }), ["tpPct"]);
    assert.deepEqual(said({ ...three, tp2Share: 50 }), ["tp2Share"]);
    assert.deepEqual(said({ targets: "2", beLevel: "2" }), ["beLevel"]);
    assert.deepEqual(said({ targets: "2", beOffsetPct: 1 }), ["beOffsetPct"]);
    assert.deepEqual(said({ breakEven: "move", bePct: 0.1 }), ["beOffsetPct"]);
    assert.deepEqual(said({ ...three, tpPct: 0, slPct: 0 }), []);
  });

  test("where the stop belongs, for each choice", () => {
    const splits = [{ pct: 1, share: 50 }, { pct: 2, share: 25 }, { pct: 3, share: 15 }];
    const at = (even) => [0, 1, 2, 3].map((passed) => stopGoal(even, splits, passed, 0));
    assert.deepEqual(at({ after: "level", level: 1, offset: 0.1 }), [null, 0.1, 0.1, 0.1]);
    assert.deepEqual(at({ after: "level", level: 2, offset: 0.1 }), [null, null, 0.1, 0.1]);
    assert.deepEqual(at({ after: "ladder", offset: 0.1 }), [null, 0.1, 1, 2]);
    assert.equal(stopGoal({ after: "move", pct: 1, offset: 0 }, [], 0, 1.2), 0);
    assert.equal(stopGoal(null, splits, 3, 9), null);
  });

  test("a move to break-even only ever tightens a stop of yours", () => {
    const base = { side: "long", avgPrice: 100, mark: 103, offset: 0, done: false, current: null, placed: 95, before: null, priceStep: 0.01, round: (p) => Number(p.toFixed(2)) };
    const plan = (patch) => planBreakEven({ ...base, ...patch });
    assert.deepEqual([plan({ current: 95 }).want, plan({ current: 95 }).send], [100, true]);
    assert.equal(plan({ current: 97 }).want, 100);
    assert.equal(plan({ current: 101 }).owner, "you");
    assert.equal(plan({ current: 97, done: true }).owner, "you");
    assert.equal(plan({ current: 95, mark: 99 }).past, true);
    assert.equal(plan({ side: "short", current: 105, placed: 105, mark: 97 }).want, 100);
  });

  test("levels go on as reduce-only orders with the broker id; the first one filling moves the stop past the entry", async () => {
    const d = await desk(three);
    const p = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    assert.deepEqual(resting().map((o) => [o.side, o.orderType, o.price, o.qty, o.reduceOnly]), [["Sell", "Limit", "216.14", "5.0", true], ["Sell", "Limit", "218.28", "2.5", true]]);
    assert.ok(sent("/v5/order/create").every((r) => r.referer === "Jf000991"));
    assert.deepEqual([p.tp, p.sl], [220.42, 203.3]);
    await d.tick(3);
    assert.equal(sent("/v5/order/create").length, 2, "nothing is sent twice");
    bybit.setMark("SOLUSDT", 216.5);
    assert.equal(p.size, 5);
    await d.tick(2);
    assert.equal(p.sl, 214.26);
    assert.equal(resting().length, 1);
    assert.equal(resting()[0].qty, "2.5", "shares are of the whole trade");
    assert.equal(sent("/v5/order/create").length, 2);
    assert.ok(d.events.some((e) => e.kind === "level" && /First take profit taken/.test(e.sentence)));
    assert.equal(d.events.filter((e) => e.kind === "stop").length, 1);
    // You drag the stop after that: it is yours.
    p.sl = 212;
    bybit.setMark("SOLUSDT", 218.5);
    await d.tick(4);
    assert.deepEqual([p.sl, p.size], [212, 2.5]);
  });

  test("a short, stepping up one level each time", async () => {
    const d = await desk({ ...three, breakEven: "ladder" });
    const p = open("ETHUSDT", "short", 1, 4000);
    bybit.state.marks.ETHUSDT = 4000;
    await d.tick(2);
    assert.deepEqual(resting().map((o) => [o.side, o.price, o.qty]), [["Buy", "3960.00", "0.50"], ["Buy", "3920.00", "0.25"]]);
    bybit.setMark("ETHUSDT", 3955);
    await d.tick(2);
    assert.equal(p.sl, 3995.2);
    bybit.setMark("ETHUSDT", 3915);
    await d.tick(2);
    assert.equal(p.sl, 3960);
  });

  test("after a price move, with one take profit, and your own looser stop moves too", async () => {
    const d = await desk({ breakEven: "move", bePct: 1, beOffsetPct: 0 });
    const p = open("SOLUSDT", "long", 10, 214, { sl: 209 });
    await d.tick(2);
    assert.equal(p.sl, 209);
    bybit.setMark("SOLUSDT", 216.2);
    await d.tick(2);
    assert.equal(p.sl, 214);
  });

  test("adding to the trade moves and resizes the levels; an order you move stays yours", async () => {
    const d = await desk(three);
    const p = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    p.size = 20; p.avg = 213;
    await d.tick(5);
    assert.deepEqual(resting().map((o) => [o.price, o.qty]), [["215.13", "10.0"], ["217.26", "5.0"]]);
    resting()[1].price = "219";
    await d.tick(2);
    p.avg = 212.5; p.size = 24;
    await d.tick(6);
    assert.deepEqual(resting().map((o) => o.price).sort(), ["214.63", "219"].sort());
  });

  test("closing the trade takes its waiting levels off, so they never close part of the next one", async () => {
    const d = await desk(three);
    open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    close("SOLUSDT", 3, d.now - 100);
    await d.tick(5);
    assert.equal(resting().length, 0);
    assert.deepEqual(d.book().sweep, []);
  });

  test("your own take profit order replaces the levels, and a small trade is not split", async () => {
    const d = await desk(three);
    open("SOLUSDT", "long", 10, 214, { tp: 230 });
    open("BTCUSDT", "long", 0.001, 104000);
    await d.tick(3);
    assert.equal(sent("/v5/order/create").length, 0);
    assert.match(d.trade("BTCUSDT|long").splitNote, /too small to split/);
    assert.ok(bybit.state.positions["BTCUSDT|0"].sl);
  });

  test("a lost answer never makes a second order, and a refused level is said once", async () => {
    const d = await desk({ ...three, targets: "2" });
    bybit.state.dropNextCreate = true;
    open("SOLUSDT", "long", 10, 214);
    await d.tick(4);
    assert.equal(resting().length, 1);
    const eth = open("ETHUSDT", "long", 1, 3900);
    for (let i = 0; i < 4; i++) { bybit.state.rejectNextCreate = [110003, "fake: price refused"]; await d.tick(9); }
    assert.ok(eth.sl, "the stop is on whatever happens to the levels");
    assert.ok(resting().filter((o) => o.symbol === "ETHUSDT").length <= 1);
  });

  test("a level the exchange keeps taking off is not sent again on every look", async () => {
    const d = await desk({ ...three, targets: "2" });
    open("SOLUSDT", "long", 10, 214);
    for (let i = 0; i < 30; i++) { await d.tick(); for (const order of resting()) order.orderStatus = "Cancelled"; } // a minute
    assert.ok(sent("/v5/order/create").length <= 6, String(sent("/v5/order/create").length));
    assert.match(d.trade("SOLUSDT|long").splitNote, /took it off/);
    await d.tick(20); // it stays on now
    assert.equal(resting().length, 1);
    assert.equal(d.trade("SOLUSDT|long").splitNote, null);
  });

  test("one level that keeps being refused is said, though the others are on", async () => {
    const d = await desk({ ...three, targets: "4", tp1Share: 25, tp3Pct: 2.5, tp3Share: 25 });
    open("SOLUSDT", "long", 10, 214);
    const real = d.trading.manualVenue(d.ctx);
    let refuse = true;
    d.trading.manualVenue = () => ({ ...real, placeLevel: async (pos, order) => {
      if (refuse && order.clientId.includes("-p2-")) throw Object.assign(new Error("bybit 110003: price refused"), { retCode: 110003 });
      return real.placeLevel(pos, order);
    } });
    await d.tick(2);
    assert.equal(resting().length, 2, "the others do not wait for it");
    await d.tick(30);
    assert.match(d.trade("SOLUSDT|long").splitNote, /could not be placed/);
    assert.equal(d.events.filter((e) => e.kind === "attention").length, 1);
    refuse = false;
    await d.tick(20);
    assert.equal(resting().length, 3);
    assert.equal(d.trade("SOLUSDT|long").splitNote, null);
  });

  test("a level filled before is never mistaken for one of a new bot, or of a trade picked up again", async () => {
    const d = await desk(three);
    const p = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    bybit.setMark("SOLUSDT", 216.5);
    await d.tick(3);
    assert.equal(p.sl, 214.26);
    bybit.setMark("SOLUSDT", 214.4);
    const again = async () => {
      await d.tick(6);
      assert.equal(resting().length, 2);
      assert.equal(d.trade("SOLUSDT|long").splits[0].state, "resting");
    };
    askTrade(d.options.store, d.ctx, "SOLUSDT|long", "leave", MANUAL_DEFAULT, d.now);
    askTrade(d.options.store, d.ctx, "SOLUSDT|long", "take", applyManualDraft(MANUAL_DEFAULT, three), d.now);
    await again();
    // The bot deleted and made again starts a new record.
    for (const order of resting()) order.orderStatus = "Cancelled";
    delete bybit.state.positions["SOLUSDT|0"];
    d.options.store.remove(d.ctx);
    d.seen.clear();
    await d.tick();
    open("SOLUSDT", "long", 10, 214, { at: d.now - 500 });
    await again();
  });

  test("an answer from before the trade was reopened never undoes what the live feed said", async () => {
    const d = await desk(three);
    open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    const venue = d.trading.manualVenue(d.ctx);
    const [old] = await venue.positions();
    const heard = new Map();
    const bot = d.all.contexts[d.ctx].manualBot;
    const next = { ...old, openedAt: d.now - 200, size: 4, sizeText: "4", stopLoss: null, takeProfit: null };
    let hung = true;
    const slow = { ...venue, positions: async (symbol) => {
      if (symbol || !hung) return [next];
      hung = false;
      d.now += 100;
      heard.set("SOLUSDT|long", { pos: next, at: d.now });
      await tickManual(d.ctx, structuredClone(bot), slow, d.options, d.seen, heard, ["SOLUSDT|long"]);
      return [old];
    } };
    await tickManual(d.ctx, structuredClone(bot), slow, d.options, d.seen, heard);
    assert.equal(d.book().closed.length, 1);
    assert.deepEqual([d.trade("SOLUSDT|long").seq, d.trade("SOLUSDT|long").size], [2, 4]);
  });

  for (const source of ["live feed", "position poll"]) {
    test(`a split waits when the ${source} finds a same-side replacement during its rule lookup`, async () => {
      const d = await desk({ ...three, targets: "2" });
      open("SOLUSDT", "long", 10, 214);
      const venue = d.trading.manualVenue(d.ctx);
      const bot = d.all.contexts[d.ctx].manualBot;
      const heard = new Map();
      const viaFeed = source === "live feed";
      await tickManual(d.ctx, structuredClone(bot), {
        ...venue,
        rules: async (symbol) => {
          const rules = await venue.rules(symbol);
          d.now += viaFeed ? 1 : 1001;
          open(symbol, "long", 2, 213, { at: d.now });
          if (viaFeed) {
            const [replacement] = await venue.positions(symbol);
            heard.set("SOLUSDT|long", { pos: replacement, at: d.now });
          }
          return rules;
        },
      }, d.options, d.seen, heard);
      assert.equal(sent("/v5/order/create").length, 0, "the earlier trade cannot place a split on the replacement");
      assert.equal(sent().length, 1, "the first trade's stop was sent before planning its split");

      const before = bybit.state.requests.length;
      await tickManual(d.ctx, structuredClone(bot), venue, d.options, d.seen, heard, viaFeed ? ["SOLUSDT|long"] : []);
      assert.deepEqual([d.trade("SOLUSDT|long").seq, d.trade("SOLUSDT|long").size], [2, 2]);
      const writes = bybit.state.requests.slice(before).filter((r) => ["/v5/position/trading-stop", "/v5/order/create"].includes(r.path));
      assert.deepEqual(writes.map((r) => r.path), ["/v5/position/trading-stop", "/v5/order/create"]);
      assert.deepEqual(resting().map((o) => [o.price, o.qty]), [["215.13", "1.0"]]);
    });
  }

  test("an update during a split order lookup defers resizing until the next look", async () => {
    const d = await desk({ ...three, targets: "2" });
    const pos = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    const [first] = resting();
    pos.size = 20;
    await d.tick(); // the runner has seen the mismatch long enough by the next round
    const venue = d.trading.manualVenue(d.ctx);
    const bot = d.all.contexts[d.ctx].manualBot;
    const heard = new Map();
    let looked = false;
    await tickManual(d.ctx, structuredClone(bot), {
      ...venue,
      findLevel: async (symbol, clientId) => {
        const order = await venue.findLevel(symbol, clientId);
        if (!looked) {
          looked = true;
          pos.size = 12;
          const [reduced] = await venue.positions(symbol);
          heard.set("SOLUSDT|long", { pos: reduced, at: ++d.now });
        }
        return order;
      },
    }, d.options, d.seen, heard);
    assert.equal(looked, true);
    assert.deepEqual(resting().map((o) => o.orderId), [first.orderId]);
    assert.equal(sent("/v5/order/create").length, 1);

    await d.tick(3);
    assert.deepEqual(resting().map((o) => o.qty), ["6.0"]);
    assert.equal(sent("/v5/order/create").length, 2);
  });

  test("a cancelled split is sized for what remains after its partial fill", async () => {
    const d = await desk({ ...three, targets: "2" });
    const pos = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    const [first] = resting();
    first.orderStatus = "PartiallyFilled";
    first.cumExecQty = "2";
    pos.size = 8;
    await d.tick(2);
    assert.equal(d.trade("SOLUSDT|long").splits[0].filled, 2);
    assert.equal(sent("/v5/order/create").length, 1);
    assert.equal(pos.sl, 203.3, "a partial fill alone does not move the stop");

    first.orderStatus = "PartiallyFilledCanceled";
    await d.tick(2);
    assert.equal(d.trade("SOLUSDT|long").splits[0].done, 2);
    assert.deepEqual(resting().map((o) => o.qty), ["3.0"]);
    assert.notEqual(resting()[0].orderLinkId, first.orderLinkId);
  });

  test("a price that fell back past the entry keeps the stop that is on, and never closes the trade", async () => {
    const d = await desk(three);
    const p = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    bybit.setMark("SOLUSDT", 216.5);
    bybit.setMark("SOLUSDT", 213);
    await d.tick(4);
    assert.deepEqual([p.size, p.sl], [5, 203.3]);
    bybit.setMark("SOLUSDT", 215);
    await d.tick(2);
    assert.equal(p.sl, 214.26);
  });

  test("a restart carries on: nothing is sent again, and a fill meanwhile moves the stop", async () => {
    const d = await desk(three);
    const p = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    d.seen = new Map();
    const saved = JSON.parse(readFileSync(join(d.dataFile, "..", "manual-trades.json"), "utf8"));
    assert.equal(saved[d.ctx].trades["SOLUSDT|long"].splits.length, 2);
    bybit.setMark("SOLUSDT", 217);
    d.now += 600_000;
    await d.tick(2);
    assert.equal(p.sl, 214.26);
    assert.equal(sent("/v5/order/create").length, 2);
  });

  test("on the live feed the stop has followed in under a second", async () => {
    const d = await desk(three);
    d.options.now = Date.now;
    d.all.contexts[d.ctx].manualBot.takesFrom = Date.now();
    const stop = startManualRunner(d.options);
    const wait = async (what) => { const from = performance.now(); while (!what() && performance.now() - from < 4000) await new Promise((r) => setTimeout(r, 2)); return Math.round(performance.now() - from); };
    try {
      await wait(() => manualFeedLive(d.ctx) && d.book()?.baseline > 0);
      bybit.state.delayMs = 200;
      const p = open("SOLUSDT", "long", 10, 214, { at: Date.now() });
      bybit.pushPosition("SOLUSDT");
      const levels = await wait(() => p.sl && p.tp && resting().length === 2);
      await new Promise((r) => setTimeout(r, 700));
      bybit.setMark("SOLUSDT", 216.5);
      const moved = await wait(() => p.sl === 214.26);
      console.log(`# every level on after ${levels} ms, stop moved after ${moved} ms, with a 200 ms round trip`);
      assert.ok(levels < 1000 && moved < 1000, `${levels} ${moved}`);
    } finally { stop(); }
  });
});

describe("Bybit Manual trailing protection", () => {
  const settings = { breakEven: "trail", bePct: 1, trailGapPct: 1, tpPct: 0 };
  const key = "SOLUSDT|long";

  test("the bot tightens a long stop with higher marks and keeps it after retreat, an add and restart", async () => {
    const d = await desk(settings);
    const pos = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    assert.equal(pos.sl, 203.3);
    bybit.setMark("SOLUSDT", 219);
    await d.tick(2);
    assert.equal(pos.sl, 216.81);
    bybit.setMark("SOLUSDT", 225);
    await d.tick(2);
    assert.equal(pos.sl, 222.75);

    const sends = sent().length;
    bybit.setMark("SOLUSDT", 224);
    pos.avg = 210;
    pos.size = 12;
    const disk = fileStore(d.dataFile, "manual-trades.json");
    assert.equal(disk.get(d.ctx).trades[key].trailPeak, 225);
    assert.equal(disk.get(d.ctx).trades[key].trailFloor, 222.75);
    const store = { get: disk.get, put: (book) => disk.put(book.ctx, book), remove: disk.remove };
    const bot = d.all.contexts[d.ctx].manualBot;
    await tickManual(d.ctx, structuredClone(bot), d.trading.manualVenue(d.ctx), { ...d.options, store }, new Map());
    assert.equal(pos.sl, 222.75);
    assert.equal(sent().length, sends);
  });

  test("a short trailing stop follows lower marks and a user's replacement stays untouched", async () => {
    const d = await desk(settings);
    const pos = open("SOLUSDT", "short", 10, 214);
    await d.tick(2);
    assert.equal(pos.sl, 224.7);
    bybit.setMark("SOLUSDT", 210);
    await d.tick(2);
    assert.equal(pos.sl, 212.1);
    bybit.setMark("SOLUSDT", 206);
    await d.tick(2);
    assert.equal(pos.sl, 208.06);
    pos.sl = 212;
    bybit.setMark("SOLUSDT", 204);
    const sends = sent().length;
    await d.tick(2);
    assert.equal(pos.sl, 212);
    assert.equal(sent().length, sends);
    assert.equal(d.trade("SOLUSDT|short").stopOwner, "you");
  });

  test("a user-authored stop observed at dispatch blocks the trailing amendment", async () => {
    const d = await desk(settings);
    const pos = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    bybit.setMark("SOLUSDT", 219);
    const heard = new Map();
    const venue = d.trading.manualVenue(d.ctx);
    const bot = d.all.contexts[d.ctx].manualBot;
    const sends = sent().length;
    await tickManual(d.ctx, structuredClone(bot), {
      ...venue,
      setLevels: async (before, levels, guard) => {
        pos.sl = 205;
        heard.set(key, { pos: { ...before, stopLoss: 205 }, at: ++d.now });
        return venue.setLevels(before, levels, guard);
      },
    }, d.options, d.seen, heard);
    assert.equal(pos.sl, 205);
    assert.equal(sent().length, sends);
    await d.tick();
    assert.equal(d.trade(key).stopOwner, "you");
  });

  test("a retreat through an unplaced trailing level leaves the prior stop and sends no market close", async () => {
    const d = await desk(settings);
    const pos = open("SOLUSDT", "long", 10, 214);
    await d.tick(2);
    bybit.setMark("SOLUSDT", 219);
    bybit.state.failTradingStop = true;
    await d.tick();
    assert.equal(pos.sl, 203.3);
    bybit.state.failTradingStop = false;
    bybit.setMark("SOLUSDT", 215);
    await d.tick(2);
    assert.equal(pos.sl, 203.3);
    assert.equal(sent("/v5/order/create").length, 0);
    bybit.setMark("SOLUSDT", 220);
    await d.tick(2);
    assert.equal(pos.sl, 217.8);
  });

  test("the initial stop is still placed when Bybit omitted position timing, and trailing waits", async () => {
    const d = await desk(settings);
    await d.tick();
    const pos = open("SOLUSDT", "long", 10, 214, { noTime: true });
    await d.tick(2);
    assert.equal(pos.sl, 203.3);
    bybit.setMark("SOLUSDT", 219);
    await d.tick(2);
    assert.equal(pos.sl, 203.3);
    assert.match(d.trade(key).note, /waiting for Bybit to identify/);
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
