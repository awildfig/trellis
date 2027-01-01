/**
 * The deal manager against a small fake exchange: one-way USDT perpetual,
 * market orders fill at the mark, limit orders fill when the mark crosses
 * them, the stop and target sit on the position and fire at the mark.
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AVERAGERS } from "./averagers.mjs";
import { closeDeal, dealStoreFor, fileDealStore, memoryDealStore, orderId, tickAveraging } from "../src/runtime/deal-manager.ts";
import { averagingRuns } from "../src/runtime/bot-runner.ts";
import { BybitVenue } from "../src/execution/bybit.ts";
import { cruiserSettings } from "../src/runtime/cruiser-preset.ts";

class FakeExchange {
  constructor({ equity = 1000, mark = 100 } = {}) {
    this.equity = equity;
    this.mark = mark;
    this.pos = null; // { side, size, avgPrice, stopLoss, takeProfit }
    this.orders = new Map(); // clientId -> order
    this.leverage = null;
    this.sent = [];
    this.loseNextAnswer = false;
    this.refuseProtect = false;
    this.seq = 0;
  }
  async rules() { return { qtyStep: 0.01, priceStep: 0.01, minQty: 0.01, minNotional: 5 }; }
  async price() { return this.mark; }
  async balance() {
    const used = this.pos ? (this.pos.size * this.pos.avgPrice) / (this.leverage || 1) : 0;
    const resting = [...this.orders.values()].filter((o) => o.status === "resting" && !o.reduceOnly)
      .reduce((sum, o) => sum + (o.qty * o.price) / (this.leverage || 1), 0);
    return { equity: this.equity, available: this.equity - used - resting };
  }
  async setLeverage(_symbol, leverage) { this.leverage = leverage; }
  async position() { return this.pos ? { ...this.pos } : null; }
  async openOrders() {
    return [...this.orders.values()].filter((o) => o.status === "resting" || o.status === "partial")
      .map((o) => ({ orderId: o.orderId, clientId: o.clientId, side: o.side, price: o.price, qty: o.qty, reduceOnly: !!o.reduceOnly }));
  }
  async place(order) {
    if (this.orders.has(order.clientId)) throw new Error("duplicate order id");
    const o = { ...order, orderId: `o${++this.seq}`, status: "resting", filledQty: 0, avgPrice: 0 };
    this.orders.set(order.clientId, o);
    this.sent.push(order);
    if (order.type === "market") this.fill(o, this.mark);
    if (this.loseNextAnswer) { this.loseNextAnswer = false; const e = new Error("timed out"); e.kind = "ambiguous"; throw e; }
    return { orderId: o.orderId };
  }
  async lookup(_symbol, clientId) {
    const o = this.orders.get(clientId);
    return o ? { orderId: o.orderId, status: o.status, filledQty: o.filledQty, avgPrice: o.avgPrice } : null;
  }
  async lookupSplit(symbol, _leg, clientId) { return this.lookup(symbol, clientId); }
  async cancel(_symbol, id) { for (const o of this.orders.values()) if (o.orderId === id && (o.status === "resting" || o.status === "partial")) o.status = "gone"; }
  async protect({ stopLoss, takeProfit }) {
    if (this.refuseProtect) throw new Error("stop refused");
    if (!this.pos) throw new Error("no position");
    if (stopLoss !== undefined) this.pos.stopLoss = stopLoss;
    if (takeProfit !== undefined) this.pos.takeProfit = takeProfit;
  }
  fill(o, price) {
    o.status = "filled"; o.avgPrice = price;
    const side = o.side === "buy" ? "long" : "short";
    if (o.reduceOnly || (this.pos && this.pos.side !== side)) {
      const amount = Math.min(o.qty - o.filledQty, this.pos?.size ?? 0);
      o.filledQty += amount;
      this.closeAt(price, amount);
      return;
    }
    o.filledQty = o.qty;
    if (!this.pos) this.pos = { side, size: 0, avgPrice: 0, stopLoss: null, takeProfit: null };
    const size = this.pos.size + o.qty;
    this.pos.avgPrice = (this.pos.avgPrice * this.pos.size + price * o.qty) / size;
    this.pos.size = Number(size.toFixed(8));
  }
  closeAt(price, qty = this.pos?.size ?? 0) {
    if (!this.pos) return;
    const sign = this.pos.side === "long" ? 1 : -1;
    this.equity += sign * qty * (price - this.pos.avgPrice);
    this.pos.size = Number((this.pos.size - qty).toFixed(8));
    if (this.pos.size <= 0) this.pos = null;
  }
  /** Move the mark: rests fill, then the stop and target fire. */
  setMark(price) {
    this.mark = price;
    for (const o of this.orders.values()) {
      if ((o.status !== "resting" && o.status !== "partial") || o.type !== "limit") continue;
      if (o.side === "buy" ? price <= o.price : price >= o.price) this.fill(o, o.price);
    }
    if (this.pos) {
      const long = this.pos.side === "long";
      if (this.pos.stopLoss !== null && (long ? price <= this.pos.stopLoss : price >= this.pos.stopLoss)) this.closeAt(this.pos.stopLoss);
      else if (this.pos.takeProfit !== null && (long ? price >= this.pos.takeProfit : price <= this.pos.takeProfit)) this.closeAt(this.pos.takeProfit);
    }
  }
}

const base = { ...AVERAGERS[0].settings, symbol: "SOLUSDT", category: "linear", side: "long", marginMode: "isolated", leverage: 2,
  firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 2, priceStepScale: 1, trailingEntryPct: 0,
  tpPct: 1, trailingTpPct: 0, stopPct: 10, stopType: "market", stopLimitPct: 0, cooldownSec: 60, maxTrades: 0 };
const bot = (over = {}) => ({ id: "avg-1", settings: { ...base, ...over }, opensTrades: true });

const splitBot = (over = {}) => bot({ orders: 1, tpPct: 4, targets: "2", tp1Pct: 1, tp1Share: 50, ...over });
const splitVenue = () => Object.assign(new FakeExchange(), { splitTakeProfit: true });
const splitOrders = (ex) => [...ex.orders.values()].filter((order) => order.type === "limit" && order.reduceOnly);

for (const side of ["long", "short"]) {
  test(`split exits take portions of the ${side} while leaving the stop and final target in place`, async () => {
    const ex = splitVenue();
    const store = memoryDealStore();
    const run = splitBot({ side, targets: "4", tp1Share: 20, tp2Pct: 2, tp2Share: 25, tp3Pct: 3, tp3Share: 15 });
    const sign = side === "long" ? 1 : -1;
    await tickAveraging(run, ex, store, 0);
    assert.deepEqual(splitOrders(ex).map((o) => [o.leg, o.side, o.price, o.qty]),
      [1, 2, 3].map((level, index) => [side, side === "long" ? "sell" : "buy", 100 + sign * level, [.4, .5, .3][index]]));
    assert.equal(ex.pos.stopLoss, 100 - 10 * sign);
    assert.equal(ex.pos.takeProfit, 100 + 4 * sign);
    ex.setMark(100 + 2 * sign);
    await tickAveraging(run, ex, store, 7000);
    assert.equal(ex.pos.size, 1.1);
    assert.equal(ex.pos.stopLoss, 100 - 10 * sign);
    assert.deepEqual(store.get(run.id).splitExits.levels.map((level) => [level.state, level.done]), [["filled", .4], ["filled", .5], ["resting", 0]]);
    ex.setMark(100 + 4 * sign);
    assert.equal((await tickAveraging(run, ex, store, 14_000)).state, "cooldown");
    assert.equal(ex.pos, null);
    assert.equal(store.get(run.id).doneTrades, 1);
  });
}

test("an averaging fill reprices and resizes the earlier exit only after cancellation is confirmed", async () => {
  const ex = splitVenue();
  const store = memoryDealStore();
  const run = splitBot({ orders: 2 });
  await tickAveraging(run, ex, store, 0);
  const [first] = splitOrders(ex);
  ex.setMark(97.5);
  await tickAveraging(run, ex, store, 7000);
  assert.equal(first.status, "resting");
  await tickAveraging(run, ex, store, 14_000);
  assert.equal(first.status, "gone");
  assert.equal(splitOrders(ex).length, 1);
  await tickAveraging(run, ex, store, 21_000);
  const second = splitOrders(ex)[1];
  assert.equal(second.price, 99.98);
  assert.equal(second.qty, 2.02);
  assert.notEqual(second.clientId, first.clientId);
});

test("an ambiguous split send is recovered from the file, and closing cancels only this deal's split orders", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-split-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "settings.json");
  const ex = splitVenue();
  const run = splitBot();
  const place = ex.place.bind(ex);
  ex.place = async (order) => {
    if (order.reduceOnly && order.type === "limit" && !splitOrders(ex).length) ex.loseNextAnswer = true;
    return place(order);
  };
  await tickAveraging(run, ex, fileDealStore(dataFile), 0);
  const store = fileDealStore(dataFile);
  const [first] = splitOrders(ex);
  assert.equal(store.get(run.id).splitExits.levels[0].order.id, first.clientId);
  await tickAveraging(run, ex, store, 7000);
  assert.equal(splitOrders(ex).length, 1);
  await place({ symbol: "SOLUSDT", leg: "long", type: "limit", side: "sell", qty: .01, price: 200, clientId: "manual-other", reduceOnly: true });
  assert.equal(await closeDeal(run.id, store, 8000), true);
  await tickAveraging(run, ex, store, 9000);
  assert.equal(first.status, "gone");
  assert.equal(ex.pos.size, 2, "waits for cancellation to be observed before sending a close");
  await tickAveraging(run, ex, store, 16_000);
  assert.equal(ex.pos, null);
  assert.equal(ex.orders.get("manual-other").status, "resting");
});

test("a cancelled partial exit is only replaced for its remaining share", async () => {
  const ex = splitVenue();
  const store = memoryDealStore();
  const run = splitBot();
  await tickAveraging(run, ex, store, 0);
  const [first] = splitOrders(ex);
  first.filledQty = .4;
  first.status = "partial";
  ex.closeAt(101, .4);
  await tickAveraging(run, ex, store, 7000);
  await ex.cancel("SOLUSDT", first.orderId);
  await tickAveraging(run, ex, store, 14_000);
  assert.equal(splitOrders(ex)[1].qty, .6);
  assert.equal(store.get(run.id).splitExits.levels[0].done, .4);
});

test("contradictory split evidence cannot advance the deal or cancel an order", async () => {
  const ex = splitVenue();
  const store = memoryDealStore();
  const run = splitBot();
  await tickAveraging(run, ex, store, 0);
  const [order] = splitOrders(ex);
  ex.lookupSplit = async () => ({ orderId: order.orderId, status: "filled", filledQty: order.qty,
    avgPrice: order.price, orderQty: order.qty, orderPrice: order.price + .01 });
  await tickAveraging(run, ex, store, 7000);
  const split = store.get(run.id).splitExits;
  assert.match(split.note, /could not be reconciled/);
  assert.equal(split.levels[0].done, 0);
  assert.equal(order.status, "resting");
  assert.equal(splitOrders(ex).length, 1);
});

test("a split smaller than the minimum leaves the final target and an unsupported venue refuses before entry", async () => {
  const store = memoryDealStore();
  const unsupported = new FakeExchange();
  assert.match((await tickAveraging(splitBot(), unsupported, store, 0)).note, /available on Bybit/);
  assert.equal(unsupported.sent.length, 0);
  const ex = splitVenue();
  await tickAveraging(splitBot({ leverage: 1, firstOrderPct: .5 }), ex, store, 1000);
  assert.deepEqual(splitOrders(ex), []);
  assert.equal(ex.pos.takeProfit, 104);
  assert.match(store.get("avg-1").splitExits.note, /does not fit/);
});

test("Bybit split lookup requires explicit ownership and readable executed quantity", async () => {
  const good = { symbol: "SOLUSDT", orderId: "trade-1", orderLinkId: "bot-split-1", positionIdx: 2,
    side: "Buy", orderType: "Limit", reduceOnly: true, orderStatus: "PartiallyFilled", price: "100", qty: "1.25", cumExecQty: "0.25" };
  const venue = (list) => new BybitVenue("practice-key", "practice-secret", { baseUrl: "http://practice.invalid", fetch: async (url) => {
    assert.equal(new URL(url).searchParams.get("orderLinkId"), good.orderLinkId);
    return new Response(JSON.stringify({ retCode: 0, result: { list } }));
  } });
  const read = (list) => venue(list).getSplitOrder(good.symbol, good.orderLinkId, 2, "buy");
  assert.equal((await read([good])).state.filledBase, .25);
  assert.equal(await read([]), null);
  await assert.rejects(read(undefined), /readable split take profit order list/);
  for (const patch of [{ reduceOnly: false }, { positionIdx: 1 }, { side: "Sell" }, { orderLinkId: "other-id" },
    { orderType: "Market" }, { cumExecQty: null }, { cumExecQty: "0" }, { orderStatus: "Filled" }, { price: "" }, { orderStatus: "unknown" }]) {
    await assert.rejects(read([{ ...good, ...patch }]), /this deal's reduce-only limit order/);
  }
  await assert.rejects(read([good, good]), /more than one/);
});

test("Bybit funding uses complete bounded transaction pages for the proven side", async () => {
  const opened = 1_750_000_000_000;
  const week = 7 * 86_400_000;
  const now = opened + week + 10;
  const entry = (id, time, funding, extra = {}) => ({ id, transactionTime: String(time), funding, side: "Buy",
    symbol: "SOLUSDT", type: "SETTLEMENT", category: "linear", currency: "USDT", ...extra });
  const requests = [];
  const read = (response) => new BybitVenue("practice-key", "practice-secret", { baseUrl: "http://practice.invalid", now: () => now,
    fetch: async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/v5/market/time") return Response.json({ retCode: 0, time: now });
      assert.equal(pathname, "/v5/account/transaction-log");
      for (const [key, value] of Object.entries({ accountType: "UNIFIED", category: "linear", currency: "USDT", type: "SETTLEMENT", limit: "50" })) {
        assert.equal(searchParams.get(key), value, key);
      }
      const request = [Number(searchParams.get("startTime")), Number(searchParams.get("endTime")), searchParams.get("cursor")];
      requests.push(request);
      return Response.json({ retCode: 0, result: response(...request) });
    } });
  const first = entry("paid", opened + 1, "-0.08");
  const received = entry("credit", opened + week, "0.1");
  const opposite = entry("short", opened + 2, "-12.3", { side: "Sell" });
  const other = entry("other", opened + 2, "-7", { symbol: "ETHUSDT", side: "None" });
  const valid = read((start, _end, cursor) => {
    if (start > opened + week) return { list: [entry("last", now, "-0.01")], nextPageCursor: "" };
    return cursor ? { list: [received], nextPageCursor: "" } : { list: [first, opposite, other], nextPageCursor: "next" };
  });
  assert.equal(await valid.settledFunding("SOLUSDT", "long", opened, now), .01);
  assert.deepEqual(requests, [[opened + 1, opened + week, null], [opened + 1, opened + week, "next"], [opened + week + 1, now, null]]);
  assert.equal(await valid.settledFunding("SOLUSDT", "short", opened, now), -12.3);

  const corrupt = [
    () => ({ list: [{ ...first, side: "None" }], nextPageCursor: "" }),
    () => ({ list: [{ ...first, funding: "2e-4" }], nextPageCursor: "" }),
    () => ({ list: [first, first], nextPageCursor: "" }),
    () => ({ list: [{ ...first, transactionTime: String(opened) }], nextPageCursor: "" }),
    () => ({ list: [], nextPageCursor: "same" }),
    (_start, _end, cursor) => ({ list: [], nextPageCursor: String(Number(cursor) + 1) }),
    () => ({ list: [] }),
  ];
  for (const response of corrupt) assert.equal(await read(response).settledFunding("SOLUSDT", "long", opened, now), null);
  const count = requests.length;
  assert.equal(await valid.settledFunding("SOLUSDT", "long", opened - 4 * week, now), null);
  assert.equal(requests.length, count);
});

test("deals adjust a protected position with confirmed funding and revert on incomplete evidence", async () => {
  const store = memoryDealStore();
  const ex = new FakeExchange();
  const run = bot({ orders: 1, tpPct: 4, fundingOffset: "actual" });
  const calls = [];
  const place = ex.place.bind(ex);
  ex.place = async (order) => {
    const result = await place(order);
    if (ex.pos) ex.pos.openedAt = 1001;
    return result;
  };
  ex.confirmsPositionEntry = async (_symbol, _side, clientId, id, position) => ex.orders.get(clientId)?.orderId === id && position.openedAt === 1001;
  let settled = -2;
  ex.settledFunding = async (...args) => { calls.push(args); return settled; };
  await tickAveraging(run, ex, store, 1000);
  assert.equal(ex.pos.stopLoss, 90);
  assert.equal(ex.pos.takeProfit, 104);
  assert.deepEqual(calls, []);
  await tickAveraging(run, ex, store, 7000);
  assert.deepEqual(calls, [["SOLUSDT", "long", 1001, 7000]]);
  assert.equal(ex.pos.takeProfit, 105);
  assert.equal(store.get(run.id).funding.received, -2);
  settled = 2;
  await tickAveraging(run, ex, store, 66_999);
  assert.equal(calls.length, 1);
  await tickAveraging(run, ex, store, 67_000);
  assert.equal(ex.pos.takeProfit, 103);
  settled = null;
  await tickAveraging(run, ex, store, 127_000);
  assert.equal(ex.pos.takeProfit, 104);
  assert.equal(store.get(run.id).funding.received, null);
  ex.pos.openedAt = 128_000;
  await tickAveraging(run, ex, store, 187_000);
  assert.equal(calls.length, 3, "the different position's funding is never read");
});

test("custom price levels use their saved distances throughout the deal", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  const run = bot({ averagingMode: "custom", customStepPcts: "3, 6", activeOrders: 2, tpPct: 10 });
  await tickAveraging(run, ex, store, 0);
  assert.deepEqual((await ex.openOrders()).map(({ price }) => price), [97, 94]);
  await tickAveraging({ ...run, settings: { ...run.settings, averagingMode: "timed", stepEverySec: 60 } }, ex, store, 60_000);
  assert.deepEqual((await ex.openOrders()).map(({ price }) => price), [97, 94]);
  assert.equal(ex.sent.filter((order) => order.type === "market").length, 1);
});

test("timed averaging persists spacing, opens no resting entries and does not catch up after a pause", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-timed-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "settings.json");
  const ex = new FakeExchange();
  const run = bot({ averagingMode: "timed", stepEverySec: 60, tpPct: 10 });
  await tickAveraging(run, ex, fileDealStore(dataFile), 0);
  const store = fileDealStore(dataFile);
  assert.deepEqual(await ex.openOrders(), []);
  await tickAveraging(run, ex, store, 59_999);
  assert.equal(ex.sent.length, 1);
  await tickAveraging(run, ex, store, 600_000);
  assert.equal(ex.sent.length, 2);
  assert.equal(ex.sent[1].type, "market");
  assert.equal(ex.sent[1].stopLoss, 90);
  await tickAveraging(run, ex, store, 601_000);
  await tickAveraging(run, ex, store, 660_999);
  assert.equal(ex.sent.length, 2);
  await tickAveraging(run, ex, store, 661_000);
  assert.equal(ex.sent.length, 3);
});

test("a confirmed split tightens the stop to break-even and never loosens a stronger stop", async () => {
  const ex = splitVenue();
  const store = memoryDealStore();
  const run = splitBot({ splitBreakEven: "first", splitBreakEvenOffsetPct: .2 });
  await tickAveraging(run, ex, store, 0);
  assert.equal(ex.pos.stopLoss, 90);
  ex.setMark(101);
  await tickAveraging(run, ex, store, 7000);
  await tickAveraging(run, ex, store, 14_000);
  assert.equal(ex.pos.stopLoss, 100.2);
  assert.equal(ex.pos.takeProfit, 104);
  ex.pos.stopLoss = 100.6;
  await tickAveraging(run, ex, store, 21_000);
  assert.equal(ex.pos.stopLoss, 100.6);
});

test("ATR parameters are pinned at entry and missing candle evidence prevents an order", async () => {
  const ex = new FakeExchange();
  const run = bot({ averagingMode: "atr", atrLength: 3, atrStepMult: 1.5, targetMode: "atr", atrTargetMult: 2, trailingTpPct: 0, orders: 2 });
  const store = memoryDealStore();
  assert.match((await tickAveraging(run, ex, store, 0)).note, /completed hourly candles/);
  ex.atrPct = async () => null;
  assert.match((await tickAveraging(run, ex, store, 1000)).note, /Waiting for a complete set/);
  assert.equal(ex.sent.length, 0);
  let reads = 0;
  ex.atrPct = async (symbol, length, time) => { assert.deepEqual([symbol, length, time], ["SOLUSDT", 3, 2000]); reads += 1; return 2; };
  await tickAveraging(run, ex, store, 2000);
  assert.equal(ex.pos.takeProfit, 104);
  assert.deepEqual((await ex.openOrders()).map(({ price }) => price), [97]);
  await tickAveraging({ ...run, settings: { ...run.settings, atrTargetMult: 4 } }, ex, store, 9000);
  assert.equal(ex.pos.takeProfit, 104);
  assert.equal(reads, 1);
});

test("opens, protects at once, rests the next order, averages and re-protects, takes profit, rests", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  let t = 0;
  let r = await tickAveraging(bot(), ex, store, t);
  assert.equal(r.state, "open", JSON.stringify(r));
  assert.equal(ex.leverage, 2);
  assert.equal(ex.pos.size, 2); // 10% of 1000 at 2x = 200 USDT at 100
  assert.equal(ex.pos.stopLoss, 90);
  assert.equal(ex.pos.takeProfit, 101);
  assert.deepEqual((await ex.openOrders()).map((o) => [o.price, o.qty]), [[98, 2.04]]);

  ex.setMark(97.5); // averaging order fills at 98
  r = await tickAveraging(bot(), ex, store, (t += 1000));
  assert.equal(r.state, "open");
  const avg = ex.pos.avgPrice;
  assert.ok(avg < 99.1 && avg > 98.9, String(avg));
  assert.equal(ex.pos.takeProfit, Number((avg * 1.01).toFixed(2)));
  assert.deepEqual((await ex.openOrders()).map((o) => o.price), [96]);

  ex.setMark(100.5); // target fires on the exchange
  r = await tickAveraging(bot(), ex, store, (t += 1000));
  assert.equal(r.state, "cooldown");
  assert.deepEqual(await ex.openOrders(), []);
  assert.ok(ex.equity > 1000);
  // The finished trade is kept on the record; its result arrives once the exchange has booked it.
  let trades = store.get("avg-1").trades;
  assert.deepEqual(trades.map((x) => [x.seq, x.symbol, x.side, x.orders, x.pnl]), [[1, "SOLUSDT", "long", 2, null]]);
  ex.closedResult = async (symbol, side, since) => (symbol === "SOLUSDT" && side === "long" && since === trades[0].openedAt ? 6.1 : null);

  r = await tickAveraging(bot(), ex, store, (t += 1000));
  assert.equal(r.state, "cooldown");
  assert.equal(store.get("avg-1").trades[0].pnl, 6.1);
  r = await tickAveraging(bot(), ex, store, (t += 60_000));
  assert.equal(r.state, "open");
  assert.equal(store.get("avg-1").seq, 2);
});

test("a lost answer is looked up by its id and never sent twice", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  ex.loseNextAnswer = true;
  let r = await tickAveraging(bot(), ex, store, 0);
  assert.equal(r.state, "open");
  assert.equal(ex.sent.filter((o) => o.type === "market").length, 1);
  // A restart: a fresh store read from the same records finds the same orders.
  r = await tickAveraging(bot(), ex, store, 1000);
  assert.equal(ex.sent.length, 2); // entry and one averaging order, nothing doubled
});

test("after a crash between journal and send, the deal is settled from the exchange", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  // The record says "entering"; the exchange never got the order.
  store.put({ botId: "avg-1", seq: 1, state: "entering", symbol: "SOLUSDT", side: "long", cycleBalance: 1000, firstPrice: 0, filled: 0,
    pending: {}, trailPeak: null, entryArmed: false, entryExtreme: null, protectFailures: 0, nextAllowed: 0, doneTrades: 0,
    startedAt: 0, updatedAt: 0, note: null, history: [] });
  let r = await tickAveraging(bot(), ex, store, 5000);
  assert.equal(r.state, "entering"); // waits for a late answer first
  r = await tickAveraging(bot(), ex, store, 40_000);
  assert.equal(r.state, "flat");
  assert.equal(ex.sent.length, 0);
});

test("a position the bot did not open is left alone", async () => {
  const ex = new FakeExchange();
  ex.pos = { side: "long", size: 1, avgPrice: 100, stopLoss: null, takeProfit: null };
  const r = await tickAveraging(bot(), ex, memoryDealStore(), 0);
  assert.equal(r.state, "flat");
  assert.match(r.note, /not opened by this bot/);
  assert.equal(ex.sent.length, 0);
});

test("a stop that cannot be placed closes the trade", async () => {
  const ex = new FakeExchange();
  ex.refuseProtect = true;
  const store = memoryDealStore();
  let r;
  for (let i = 0; i < 3; i++) r = await tickAveraging(bot(), ex, store, i * 1000);
  assert.equal(r.state, "closing");
  r = await tickAveraging(bot(), ex, store, 4000);
  assert.equal(ex.pos, null);
  r = await tickAveraging(bot(), ex, store, 5000);
  assert.equal(r.state, "cooldown");
});

test("trailing target follows the price and closes on the pull-back", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  const b = bot({ trailingTpPct: 0.5, orders: 1 });
  await tickAveraging(b, ex, store, 0);
  assert.equal(ex.pos.takeProfit, null);
  ex.setMark(101.2);
  let r = await tickAveraging(b, ex, store, 1000);
  assert.equal(r.state, "trailing");
  ex.setMark(103);
  r = await tickAveraging(b, ex, store, 2000);
  assert.equal(r.state, "trailing");
  ex.setMark(102.4); // more than 0.5% below 103
  r = await tickAveraging(b, ex, store, 3000);
  assert.equal(ex.pos, null);
  r = await tickAveraging(b, ex, store, 4000);
  assert.equal(r.state, "cooldown");
});

test("a paused bot opens nothing new but still looks after its open trade", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  ex.setMark(97.5);
  const r = await tickAveraging({ ...bot(), opensTrades: false }, ex, store, 1000);
  assert.equal(r.state, "open");
  assert.ok(ex.pos.takeProfit < 101);
  ex.setMark(102);
  await tickAveraging({ ...bot(), opensTrades: false }, ex, store, 2000);
  const after = await tickAveraging({ ...bot(), opensTrades: false }, ex, store, 120_000);
  assert.equal(after.state, "flat");
  assert.equal(ex.pos, null);
});

test("Stop closes an open deal at the market", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  assert.equal(await closeDeal("avg-1", store, 1000), true);
  await tickAveraging({ ...bot(), opensTrades: false }, ex, store, 1000);
  assert.equal(ex.pos, null);
  const r = await tickAveraging({ ...bot(), opensTrades: false }, ex, store, 2000);
  assert.equal(r.state, "cooldown");
  assert.deepEqual(await ex.openOrders(), []);
});

test("order ids fit the exchange's limit", () => {
  const id = orderId("avg-0123456789abcdef", 123456, "a49");
  assert.ok(id.length <= 36, id);
  assert.match(id, /^[A-Za-z0-9-]+$/);
});

import { runOnce } from "../src/runtime/bot-runner.ts";
import { bybitDealVenue } from "../src/runtime/bybit-deal-venue.ts";

test("the runner ticks running bots and looks after open deals of paused ones", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  const settings = { contexts: { "env:futures": { averagingBots: {
    "avg-1": { name: "On", enabled: true, state: "running", settings: base },
    "avg-2": { name: "Off", enabled: false, state: "off", settings: { ...base, symbol: "XRPUSDT" } },
  } } } };
  let results = await runOnce({ settings: () => settings, venueFor: () => ex, store, now: () => 0 });
  assert.deepEqual([...results.keys()], ["avg-1"]);
  assert.equal(results.get("avg-1").state, "open");
  settings.contexts["env:futures"].averagingBots["avg-1"].enabled = false;
  settings.contexts["env:futures"].averagingBots["avg-1"].state = "paused";
  results = await runOnce({ settings: () => settings, venueFor: () => ex, store, now: () => 1000 });
  assert.equal(results.get("avg-1").state, "open"); // still looked after
  results = await runOnce({ settings: () => settings, venueFor: () => null, store, now: () => 2000 });
  assert.match(results.get("avg-1").error, /no exchange key/);
});

test("the Bybit view sends plain decimal text, books each deal on its side, and removes a stop with 0", async () => {
  const calls = [];
  const fake = {
    async marketRules() { return { qtyStep: 0.1, priceStep: 0.001, minQty: 0.1, minNotional: 5 }; },
    async wallet() { return { equity: 900, available: 800, usdt: { equity: 1000, walletBalance: 1000 } }; },
    async setLeverage(...a) { calls.push(["lev", ...a]); },
    async openPositions(symbol) {
      return symbol === "HEDGEUSDT"
        ? [{ symbol, side: "long", positionIdx: 1, size: 3, avgPrice: 10, markPrice: 10, stopLoss: 9, takeProfit: null },
           { symbol, side: "short", positionIdx: 2, size: 5, avgPrice: 11, markPrice: 10, stopLoss: 12, takeProfit: null }]
        : [{ symbol: "SOLUSDT", side: "long", positionIdx: 0, size: 2, avgPrice: 100, markPrice: 101, stopLoss: null, takeProfit: 101 }];
    },
    async openOrders() { return [
      { orderId: "1", orderLinkId: "tr-x-1-a1", side: "buy", price: 98, qty: 2, reduceOnly: false, stopOrderType: "" },
      { orderId: "2", orderLinkId: "", side: "sell", price: null, qty: 2, reduceOnly: true, stopOrderType: "TakeProfit" },
    ]; },
    async createOrder(r) { calls.push(["order", r]); return { orderId: "9" }; },
    async getOrderByClientId() { return { orderId: "9", state: { status: "partial", filledBase: 1, avgPrice: 99 } }; },
    async cancelOrder(...a) { calls.push(["cancel", ...a]); },
    async setTradingStop(r) { calls.push(["stop", r]); },
    async symbolPositionMode(symbol) { return symbol === "HEDGEUSDT" ? "hedge" : "one-way"; },
    async marginMode() { return "REGULAR_MARGIN"; },
  };
  const v = bybitDealVenue(fake, async () => null);
  assert.deepEqual(await v.balance(), { equity: 1000, available: 800 });
  assert.equal(await v.price("SOLUSDT"), 101);
  assert.equal((await v.openOrders("SOLUSDT")).length, 1);
  await v.place({ symbol: "SOLUSDT", leg: "long", side: "buy", type: "limit", qty: 2.04, price: 97.99999, clientId: "tr-x-1-a2" });
  assert.deepEqual(calls.at(-1)[1], { symbol: "SOLUSDT", side: "buy", type: "limit", qty: "2.0", price: "98.000", positionIdx: 0, orderLinkId: "tr-x-1-a2" });
  await v.protect({ symbol: "SOLUSDT", leg: "long", stopLoss: null, takeProfit: 101.0004 });
  assert.deepEqual(calls.at(-1)[1], { symbol: "SOLUSDT", positionIdx: 0, stopLoss: "0", takeProfit: "101.000" });
  assert.equal((await v.position("SOLUSDT", "long")).size, 2);
  assert.deepEqual(await v.positions(), [{ symbol: "SOLUSDT", side: "long", size: 2 }]);
  // Two-sided (hedge) mode: a short deal is the sell side, positionIdx 2.
  assert.equal((await v.position("HEDGEUSDT", "short")).size, 5);
  assert.equal((await v.position("HEDGEUSDT", "long")).size, 3);
  await v.place({ symbol: "HEDGEUSDT", leg: "short", side: "buy", type: "market", qty: 5, clientId: "tr-x-1-x1", reduceOnly: true });
  assert.equal(calls.at(-1)[1].positionIdx, 2);
  await v.protect({ symbol: "HEDGEUSDT", leg: "long", stopLoss: 9 });
  assert.deepEqual(calls.at(-1)[1], { symbol: "HEDGEUSDT", positionIdx: 1, stopLoss: "9.000" });
  assert.equal((await v.lookup("SOLUSDT", "tr-x-1-e")).status, "partial");
  assert.equal(await v.marginMode(), "cross");
  // Isolated margin: Bybit leaves the account-wide available balance empty.
  fake.wallet = async () => ({ equity: null, available: null, usdt: { equity: 1000, walletBalance: 950, positionIM: 100, orderIM: 50, locked: 0 } });
  assert.deepEqual(await v.balance(), { equity: 1000, available: 800 });
});

test("the trade ends only once its resting orders are really gone", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  assert.equal((await ex.openOrders()).length, 1);
  const cancel = ex.cancel.bind(ex);
  ex.cancel = async () => { throw new Error("exchange busy"); };
  ex.setMark(120); // target fires; the averaging order is still resting
  let r = await tickAveraging(bot(), ex, store, 1000);
  assert.equal(r.state, "open");
  assert.match(r.note, /could not be cancelled/);
  ex.cancel = cancel;
  r = await tickAveraging(bot(), ex, store, 2000);
  assert.equal(r.state, "cooldown");
  assert.deepEqual(await ex.openOrders(), []);
});

test("a close that only partly fills is followed by a new close with its own id", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  const place = ex.place.bind(ex);
  let halve = true;
  ex.place = async (order) => {
    if (order.reduceOnly && halve) {
      halve = false;
      ex.sent.push(order);
      const o = { ...order, orderId: `o${++ex.seq}`, status: "cancelled", filledQty: ex.pos.size / 2, avgPrice: ex.mark };
      ex.orders.set(order.clientId, o);
      ex.pos.size = ex.pos.size / 2;
      return { orderId: o.orderId };
    }
    return place(order);
  };
  closeDeal("avg-1", store, 500);
  let r = await tickAveraging(bot(), ex, store, 1000);
  assert.equal(r.state, "closing");
  assert.ok(ex.pos && ex.pos.size === 1);
  r = await tickAveraging(bot(), ex, store, 2000);
  assert.equal(ex.pos, null);
  const closes = ex.sent.filter((o) => o.reduceOnly).map((o) => o.clientId);
  assert.equal(closes.length, 2);
  assert.notEqual(closes[0], closes[1]);
  r = await tickAveraging(bot(), ex, store, 3000);
  assert.equal(r.state, "cooldown");
});

test("changing the direction in settings does not flip an open trade", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  assert.equal(ex.pos.side, "long");
  let r = await tickAveraging(bot({ side: "short" }), ex, store, 1000);
  assert.equal(r.state, "open");
  assert.equal(ex.pos.side, "long");
  assert.equal(ex.pos.stopLoss, 90); // still below the entry, as for a long
  assert.ok((await ex.openOrders()).every((o) => o.side === "buy"));
  ex.setMark(120);
  r = await tickAveraging(bot({ side: "short" }), ex, store, 2000);
  assert.equal(r.state, "cooldown");
  r = await tickAveraging(bot({ side: "short" }), ex, store, 70_000);
  assert.equal(ex.pos.side, "short"); // the next trade follows the new setting
});

test("a second bot on the same pair waits while the first one's entry is still pending", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  const place = ex.place.bind(ex);
  ex.place = async (order) => { // the entry is accepted but not filled yet
    const o = { ...order, orderId: `o${++ex.seq}`, status: "resting", filledQty: 0, avgPrice: 0 };
    ex.orders.set(order.clientId, o); ex.sent.push(order);
    return { orderId: o.orderId };
  };
  let r = await tickAveraging(bot(), ex, store, 0);
  assert.equal(r.state, "entering");
  r = await tickAveraging({ ...bot(), id: "avg-2" }, ex, store, 0);
  assert.equal(r.state, "flat");
  assert.match(r.note, /Another bot/);
  assert.equal(ex.sent.length, 1);
  // A bot on another account is not held up.
  ex.place = place;
  r = await tickAveraging({ ...bot(), id: "avg-3", account: "other" }, ex, store, 0);
  assert.notEqual(r.state, "flat");
});

test("a partly filled averaging order that is then cancelled counts as taken", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  const [rest] = await ex.openOrders();
  const o = ex.orders.get(rest.clientId);
  o.status = "gone"; o.filledQty = 1; o.avgPrice = 98; // half filled, rest cancelled
  ex.pos.avgPrice = (ex.pos.avgPrice * ex.pos.size + 98) / (ex.pos.size + 1); ex.pos.size += 1;
  ex.mark = 98;
  const r = await tickAveraging(bot(), ex, store, 1000);
  assert.equal(r.state, "open");
  assert.equal(store.get("avg-1").filled, 2);
  assert.deepEqual((await ex.openOrders()).map((x) => x.price), [96]); // the next level, a fresh id
});

test("a pair changed during the rest is used for the next trade", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  ex.setMark(120);
  let r = await tickAveraging(bot(), ex, store, 1000);
  assert.equal(r.state, "cooldown");
  r = await tickAveraging(bot({ symbol: "XRPUSDT" }), ex, store, 70_000);
  assert.equal(r.state, "open");
  assert.equal(store.get("avg-1").symbol, "XRPUSDT");
  assert.equal(ex.sent.at(-2).symbol, "XRPUSDT");
});

test("a bot set to isolated margin trades with the account's cross margin and records it", async () => {
  const ex = new FakeExchange();
  ex.marginMode = async () => null;
  const store = memoryDealStore();
  let r = await tickAveraging(bot(), ex, store, 0);
  assert.equal(r.state, "flat");
  assert.match(r.note, /could not be read/);
  assert.equal(ex.sent.length, 0);
  ex.marginMode = async () => "cross";
  r = await tickAveraging(bot(), ex, store, 1000);
  assert.equal(r.state, "open");
  assert.equal(store.get("avg-1").marginMode, "cross");
});

test("a bot paused or deleted while a round waits on the exchange sends no entry", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  let alive = true;
  const rules = ex.rules.bind(ex);
  ex.rules = async (s) => { alive = false; return rules(s); }; // deleted while this read was in flight
  const r = await tickAveraging({ ...bot(), stillOpens: () => alive }, ex, store, 0);
  assert.equal(r.state, "flat");
  assert.equal(ex.sent.length, 0);
  assert.equal(store.get("avg-1")?.seq ?? 0, 0);
});

test("an averaging order that fills while the trade's leftovers are cancelled keeps the trade going", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  ex.setMark(120); // target fires
  const cancel = ex.cancel.bind(ex);
  ex.cancel = async (sym, id) => { // the averaging order fills just before the cancel lands
    for (const o of ex.orders.values()) if (o.orderId === id && o.status === "resting") ex.fill(o, o.price);
    return cancel(sym, id);
  };
  let r = await tickAveraging(bot(), ex, store, 1000);
  assert.notEqual(r.state, "cooldown");
  assert.ok(ex.pos && ex.pos.size > 0);
  ex.cancel = cancel;
  ex.mark = 98; // back near the new entry, so the trade is protected rather than closed
  r = await tickAveraging(bot(), ex, store, 2000);
  assert.equal(r.state, "open");
  assert.ok(ex.pos.stopLoss !== null && ex.pos.takeProfit !== null);
});

test("an averaging order cancelled unfilled comes back under a new id", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  const [first] = await ex.openOrders();
  ex.orders.get(first.clientId).status = "gone"; // cancelled on the exchange, nothing filled
  await tickAveraging(bot(), ex, store, 1000);
  const [again] = await ex.openOrders();
  assert.ok(again, "the level is placed again");
  assert.equal(again.price, first.price);
  assert.notEqual(again.clientId, first.clientId);
  assert.ok(again.clientId.length <= 36);
});

test("a target the price already passed closes the trade instead of placing a refused trigger", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0); // in at 100, next order at 98
  ex.setMark(97.9); // fills at 98: average ~99, new target ~99.99
  ex.pos.takeProfit = 101; // the old target is still on the exchange
  ex.mark = 100.5; // the price ran past the new target before the next round
  ex.protect = async () => { throw new Error("TakeProfit price must be higher than the last price"); };
  const r = await tickAveraging(bot(), ex, store, 1000);
  assert.equal(ex.pos, null);
  assert.ok(ex.sent.some((o) => o.reduceOnly));
  assert.ok(["closing", "cooldown"].includes(r.state), r.state);
});

test("a level we cancel stays pending until the exchange confirms it left the book", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot({ activeOrders: 2 }), ex, store, 0);
  assert.equal((await ex.openOrders()).length, 2);
  ex.cancel = async () => {}; // accepted, not yet done
  await tickAveraging(bot({ activeOrders: 1 }), ex, store, 1000);
  await tickAveraging(bot({ activeOrders: 2 }), ex, store, 2000);
  const prices = (await ex.openOrders()).map((o) => o.price);
  assert.deepEqual(prices, [98, 96]); // never two orders at one level
});

test("a bot saved with a stop-limit stop is not traded as a market stop", async () => {
  const ex = new FakeExchange();
  const r = await tickAveraging(bot({ stopType: "limit", stopLimitPct: 1 }), ex, memoryDealStore(), 0);
  assert.equal(r.state, "flat");
  assert.match(r.note, /stop-limit stop, which Trellis no longer offers/);
  assert.equal(ex.sent.length, 0);
});

test("an open deal is looked after only on the account it opened on", async () => {
  const store = memoryDealStore();
  const ex = new FakeExchange();
  await tickAveraging({ ...bot(), account: "a:futures" }, ex, store, 0);
  const settings = { contexts: {
    "a:futures": { averagingBots: { "avg-1": { enabled: true, settings: base } } },
    "b:futures": { averagingBots: { "avg-1": { enabled: true, settings: base } } },
  } };
  const runs = averagingRuns(settings, store);
  assert.deepEqual([...runs.keys()], ["a:futures"]);
});

import { routes as safetyRoutes } from "../src/http/routes/bot-safety.ts";
import { lastReconciliation, reconcile, resetReconciliation } from "../src/runtime/bot-safety.ts";

test("stopping all bots opens nothing new but still looks after open trades", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  const settings = { contexts: { "env:futures": { averagingBots: {
    "avg-1": { enabled: true, state: "running", settings: base },
    "avg-2": { enabled: true, state: "running", settings: { ...base, symbol: "XRPUSDT" } },
  } } } };
  await runOnce({ settings: () => settings, venueFor: () => ex, store, now: () => 0 }); // avg-1 opens; avg-2 waits (one fake pair)
  settings.botsHalted = true;
  ex.setMark(97.5); // averaging fills
  const results = await runOnce({ settings: () => settings, venueFor: () => ex, store, now: () => 1000 });
  assert.equal(results.get("avg-1").state, "open"); // re-protected after the fill
  assert.ok(ex.pos.takeProfit < 101);
  assert.equal(results.has("avg-2") && results.get("avg-2").state !== "flat", false);
  ex.setMark(120);
  await runOnce({ settings: () => settings, venueFor: () => ex, store, now: () => 2000 });
  const after = await runOnce({ settings: () => settings, venueFor: () => ex, store, now: () => 200_000 });
  assert.equal(after.size, 0); // nothing open, nothing to do while stopped
  assert.equal(ex.pos, null);
});

test("the account check lists positions no bot's trade accounts for", async () => {
  resetReconciliation();
  const store = memoryDealStore();
  const ex = new FakeExchange();
  await tickAveraging({ ...bot(), account: "env:futures" }, ex, store, 0);
  const reader = { positions: async () => [
    { symbol: "SOLUSDT", side: "long", size: 2 }, // the bot's
    { symbol: "BTCUSDT", side: "short", size: 0.01 }, // opened by hand
  ] };
  const r = await reconcile(["env:futures", "other:futures"], (ctx) => (ctx === "env:futures" ? reader : null), store, 5);
  assert.deepEqual(r.unmanaged, [{ ctx: "env:futures", symbol: "BTCUSDT", side: "short", size: 0.01 }]);
  // A failed read keeps what the last good read showed.
  await reconcile(["env:futures"], () => ({ positions: async () => { throw new Error("timeout"); } }), store, 6);
  assert.equal(lastReconciliation().unmanaged.length, 1);
  assert.match(lastReconciliation().failed["env:futures"], /timeout/);
  // The account cannot be opened at all (say its key no longer decrypts): same.
  await reconcile(["env:futures"], () => null, store, 7);
  assert.equal(lastReconciliation().unmanaged.length, 1);
  assert.match(lastReconciliation().failed["env:futures"], /could not be opened/);
  const grid = await reconcile(["env:futures"], () => reader, store, 5, (_ctx, symbol) => symbol === "BTCUSDT");
  assert.deepEqual(grid.unmanaged, []); // a grid's pair is not a stray position
  resetReconciliation();
});

test("Stop all bots, with close, closes every open bot trade; Resume undoes the stop", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "trellis-safety-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataFile = join(root, "trellis.json");
  const store = dealStoreFor(dataFile);
  const ex = new FakeExchange();
  await tickAveraging({ ...bot(), account: "env:futures" }, ex, store, 0);
  const deps = { settings: { contexts: {} }, config: { dataFile } };
  const call = async (method, path, body) => {
    const route = safetyRoutes.find((r) => r.method === method && r.path === path);
    const response = await route.handle({ url: new URL(`http://desk${path}`), body: body === undefined ? "" : JSON.stringify(body), method }, deps);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  let r = await call("GET", "/api/bots/safety");
  assert.equal(r.body.halted, false);
  assert.equal(r.body.openTrades.length, 1);
  r = await call("POST", "/api/bots/stop-all", { close: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.halted, true);
  assert.equal(r.body.closing, 1);
  assert.equal(deps.settings.botsHalted, true);
  assert.equal(store.get("avg-1").state, "closing");
  await tickAveraging({ ...bot(), opensTrades: false, account: "env:futures" }, ex, store, 1000);
  assert.equal(ex.pos, null);
  r = await call("POST", "/api/bots/resume");
  assert.equal(r.body.halted, false);
  assert.equal(deps.settings.botsHalted, undefined);
});

test("switching on a trailing entry mid-trade pulls the resting level first", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0);
  assert.equal((await ex.openOrders()).length, 1);
  await tickAveraging(bot({ trailingEntryPct: 0.5 }), ex, store, 1000);
  assert.deepEqual(await ex.openOrders(), []);
  ex.setMark(97.5); // nothing rests at 98 any more, so nothing is bought on the way down
  assert.equal(ex.pos.size, 2);
});

test("averaging orders keep the leverage the trade opened with", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0); // 2x: next order 2.04 at 98
  const [before] = await ex.openOrders();
  ex.orders.get(before.clientId).status = "gone"; // cancelled; the level comes back
  await tickAveraging(bot({ leverage: 10 }), ex, store, 1000);
  const [again] = await ex.openOrders();
  assert.equal(again.qty, before.qty);
  assert.equal(ex.leverage, 2);
});

test("a new trade after a leverage change is sized with the new leverage", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  await tickAveraging(bot(), ex, store, 0); // 2x: 2 SOL
  ex.setMark(101.5); // target at 101 fires
  await tickAveraging(bot(), ex, store, 1000);
  assert.equal(store.get("avg-1").state, "cooldown");
  const r = await tickAveraging(bot({ leverage: 4 }), ex, store, 70_000);
  assert.equal(r.state, "open", JSON.stringify(r));
  assert.equal(ex.leverage, 4);
  const size = ex.pos.size;
  assert.ok(size > 3.9 && size < 4.1, String(size)); // 10% of ~1002 at 4x at 101.5
});

test("a close asked for while the entry is in flight closes the trade once it fills", async () => {
  const ex = new FakeExchange();
  const store = memoryDealStore();
  let r = await tickAveraging(bot(), ex, store, 0);
  // This fake fills market orders at once; put the deal back to before the fill was seen.
  const rec = store.get("avg-1"); rec.state = "entering"; store.put(rec);
  assert.equal(await closeDeal("avg-1", store, 10), true);
  r = await tickAveraging({ ...bot(), opensTrades: false }, ex, store, 1000);
  assert.equal(ex.pos, null);
  assert.ok(["closing", "cooldown"].includes(r.state), r.state);
});

test("a pair another kind of bot owns is left to it", async () => {
  const ex = new FakeExchange();
  const r = await tickAveraging({ ...bot(), pairTaken: (symbol) => symbol === "SOLUSDT" }, ex, memoryDealStore(), 0);
  assert.equal(r.state, "flat");
  assert.match(r.note, /Another bot/);
  assert.equal(ex.sent.length, 0);
});

test("Stop all bots names scalper trades it cannot close, and the account check counts them as a bot's", async (t) => {
  const { scalperPairTaken } = await import("../src/runtime/bot-safety.ts");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { dealBookPath } = await import("../src/state/deals.ts");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "trellis-scalper-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataFile = join(root, "trellis.json");
  const book = dealBookPath(dataFile, "env:futures", "bot1");
  mkdirSync(dirname(book), { recursive: true });
  writeFileSync(book, JSON.stringify({ open: [{ symbol: "BTCUSDT", state: { side: "short" } }], closed: [] }));
  const taken = scalperPairTaken(dataFile);
  assert.equal(taken("env:futures", "BTCUSDT"), true);
  assert.equal(taken("env:futures", "SOLUSDT"), false);
  assert.equal(taken("env:futures", "BTCUSDT", "short"), true);
  assert.equal(taken("env:futures", "BTCUSDT", "long"), false); // a hand-opened long beside it is still a stray
  const deps = { settings: { contexts: { "env:futures": {} } }, config: { dataFile } };
  const route = safetyRoutes.find((r) => r.path === "/api/bots/stop-all");
  const res = JSON.parse((await route.handle({ url: new URL("http://desk/api/bots/stop-all"), body: JSON.stringify({ close: true }), method: "POST" }, deps)).body);
  assert.equal(res.notClosed, 1);
  assert.deepEqual(res.openTrades.map((row) => [row.kind, row.symbol, row.closable]), [["liq-scalper", "BTCUSDT", false]]);
});

test("Stop all bots closes grids' and hedges' holdings, and the account check counts them as a bot's", async (t) => {
  const { otherBotsOwn } = await import("../src/runtime/bot-safety.ts");
  const { gridStoreFor, newGridRecord } = await import("../src/runtime/grid-runner.ts");
  const { hedgeStoreFor, hedgeId } = await import("../src/runtime/hedge-runner.ts");
  const { newHedgeRecord } = await import("../src/domain/hedge-engine.ts");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "trellis-legbots-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataFile = join(root, "trellis.json");
  const ctx = "env:futures";
  const grid = newGridRecord(ctx, { symbol: "ETHUSDT", lower: 1, upper: 2, levels: 3, spacing: "arithmetic", direction: "neutral", orderQuote: 10, leverage: 3, stopPct: 0 }, "", 0);
  grid.state = "running";
  grid.cells = [{ index: 0, kind: "long", entry: 1, exit: 1.5, qty: 3, state: "holding", clientId: null, orderId: null, sentAt: null, held: 1, trips: 0, profit: 0, failures: 0 }];
  gridStoreFor(dataFile).put(grid.id, grid);
  const hedge = { ...newHedgeRecord(ctx, "XRPUSDT", hedgeId(ctx, "XRPUSDT"), 0), state: "hedging", mainSide: "long" };
  hedge.legs.push({ id: 1, state: "open", qty: 5, entry: 1, level: 1, history: [] });
  hedgeStoreFor(dataFile).put(hedge.key, hedge);

  const owns = otherBotsOwn(dataFile);
  assert.equal(owns(ctx, "ETHUSDT", "short"), true, "a running grid owns both sides of its pair");
  assert.equal(owns(ctx, "XRPUSDT", "short"), true, "the hedge's steps");
  assert.equal(owns(ctx, "XRPUSDT", "long"), false, "the trade the hedge protects is not the hedge's");
  assert.equal(owns("env:other", "ETHUSDT", "long"), false);

  // A grid whose starting market order is sent but not yet confirmed holds nothing on paper.
  const seeding = newGridRecord(ctx, { symbol: "ADAUSDT", lower: 1, upper: 2, levels: 3, spacing: "arithmetic", direction: "long", orderQuote: 10, leverage: 3, stopPct: 0 }, "", 0);
  seeding.cells = [{ index: 0, kind: "long", entry: 1, exit: 1.5, qty: 3, state: "ready", clientId: null, orderId: null, sentAt: null, held: null, trips: 0, profit: 0, failures: 0 }];
  seeding.seed = { clientId: "tg-x-1", leg: "long", qty: 3, cells: [0], sentAt: 0, done: false };
  gridStoreFor(dataFile).put(seeding.id, seeding);

  const deps = { settings: { contexts: { [ctx]: {} } }, config: { dataFile } };
  const route = safetyRoutes.find((r) => r.path === "/api/bots/stop-all");
  const res = JSON.parse((await route.handle({ url: new URL("http://desk/api/bots/stop-all"), body: JSON.stringify({ close: true }), method: "POST" }, deps)).body);
  assert.equal(res.closing, 3);
  assert.equal(gridStoreFor(dataFile).get(seeding.id).state, "stopping");
  assert.equal(res.notClosed, 0);
  assert.deepEqual(res.openTrades.map((row) => [row.kind, row.symbol, row.side, row.closable]).sort(),
    [["grid", "ETHUSDT", "long", true], ["hedge-attach", "XRPUSDT", "short", true]]);
  assert.equal(gridStoreFor(dataFile).get(grid.id).state, "stopping");
  assert.equal(hedgeStoreFor(dataFile).get(hedge.key).state, "unwinding");
});

test("a slow account check never holds up the next round", async (t) => {
  const { startBotRunner } = await import("../src/runtime/bot-runner.ts");
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  let checking = false;
  let subsequentRounds = 0;
  let reached;
  let timeout;
  const progressed = new Promise((resolve, reject) => {
    reached = resolve;
    timeout = setTimeout(() => reject(new Error(`Only ${subsequentRounds} rounds ran while the account check hung.`)), 4000);
  });
  const settings = { accounts: [{ id: "a", contextId: "env:futures" }], contexts: { "env:futures": { averagingBots: {} } } };
  const stop = startBotRunner({
    settings: () => {
      if (checking && ++subsequentRounds >= 3) reached();
      return settings;
    },
    venueFor: () => ({ positions: () => { checking = true; return slow.then(() => []); } }),
    store: memoryDealStore(), intervalMs: 5, reconcileMs: 0,
  });
  t.after(() => { clearTimeout(timeout); stop(); release(); });
  await progressed;
});

test("a deal that opens while the account read is in flight is not reported as stray", async () => {
  resetReconciliation();
  const store = memoryDealStore();
  const ex = new FakeExchange();
  const reader = { positions: async () => {
    await tickAveraging({ ...bot(), account: "env:futures" }, ex, store, 0); // opens during the read
    return [{ symbol: "SOLUSDT", side: "long", size: 2 }];
  } };
  const r = await reconcile(["env:futures"], () => reader, store, 1);
  assert.deepEqual(r.unmanaged, []);
  resetReconciliation();
});

test("an account with a bot switched on or a grid running is listed as in use", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { gridStoreFor, newGridRecord, stopGrid } = await import("../src/runtime/grid-runner.ts");
  const { runningOnAccount } = await import("../src/runtime/bot-safety.ts");
  const dataFile = join(mkdtempSync(join(tmpdir(), "trellis-inuse-")), "trellis.json");
  const settings = { contexts: {
    "acct-a:futures": { averagingBots: { "avg-1": { name: "SOL ladder", enabled: true }, "avg-2": { name: "Idle", enabled: false } } },
    "acct-b:futures": { averagingBots: { "avg-3": { name: "Other", enabled: true } } },
  } };
  assert.deepEqual(runningOnAccount(dataFile, settings, "acct-a"), ["SOL ladder"]);
  const grid = newGridRecord("acct-a:futures", { symbol: "ETHUSDT", lower: 3000, upper: 3300, levels: 6, spacing: "arithmetic", direction: "neutral", orderQuote: 20, leverage: 3, stopPct: 5 }, "", 0);
  gridStoreFor(dataFile).put(grid.id, grid);
  assert.deepEqual(runningOnAccount(dataFile, settings, "acct-a"), ["SOL ladder", "ETHUSDT grid"]);
  assert.deepEqual(runningOnAccount(dataFile, { contexts: {} }, "acct-c"), []);
});

test("a two-way bot opens in the direction its strategy's rules are met for, and that trade keeps it", async () => {
  const { STARTERS } = await import("../src/domain/averaging-bot.ts");
  const { createStartGate, memorySignalStore } = await import("../src/runtime/start-gate.ts");
  const DAY = 86_400_000;
  const now0 = Date.UTC(2026, 11, 17, 12);
  // `slope` per day: the whole history rises or falls steadily.
  const gateFor = (slope) => createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async (_s, _c, minutes, from, to) => {
    const ms = minutes * 60_000, out = [];
    for (let t = Math.ceil(from / ms) * ms; t + ms <= to; t += ms) {
      const at = (x) => 100 * (1 + (slope * (x - now0)) / DAY / 1000);
      const o = at(t), c = at(t + ms);
      out.push({ t, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 1 });
    }
    return out;
  } });
  const start = { ...STARTERS[2].settings, cooldownSec: 60 };
  const doc = { contexts: { "acct-a:futures": { averagingBots: { "avg-1": { state: "running", enabled: true, settings: start } } } } };
  const ex = new FakeExchange();
  const store = memoryDealStore();
  let now = now0, gate = gateFor(-1);
  const round = () => runOnce({ settings: () => doc, venueFor: () => ex, store, gate, now: () => now });

  await round();
  assert.equal(gate.reading("avg-1").conditions.length, 4, "both directions are shown");
  assert.deepEqual([ex.pos.side, ex.pos.size, ex.pos.stopLoss], ["short", 5, 104]); // half of 1000 at 1x; the stop sits above
  assert.equal(ex.sent[0].stopLoss, 104, "the first order carries the stop");
  assert.equal(store.get("avg-1").side, "short");

  gate = gateFor(1); // the market turns: the open short is still looked after as a short
  now += 5000; await round();
  assert.equal(store.get("avg-1").side, "short");
  ex.setMark(104.5); // stopped out
  now += 5000; await round();
  assert.deepEqual(store.get("avg-1").trades.map((x) => x.side), ["short"]);
  now += 61_000; await round();
  assert.deepEqual([ex.pos.side, store.get("avg-1").side], ["long", "long"]);
});

test("a two-way bot opens nothing until its strategy gives a direction", async () => {
  const ex = new FakeExchange();
  const r = await tickAveraging(bot({ side: "both" }), ex, memoryDealStore(), 0);
  assert.equal(r.state, "flat");
  assert.match(r.note, /waits for its strategy/);
  assert.equal(ex.sent.length, 0);
});

function cruiserRun(stillOpens = () => true) {
  return { id: "preset:SOLUSDT", cruiserParent: "preset", settings: cruiserSettings("SOLUSDT"),
    account: "env:futures", cruiser: { at: 30_000, limit: 100, stop: 102, replaces: false },
    opensTrades: true, stillOpens };
}

function cruiserExchange() {
  const ex = splitVenue();
  ex.cruiserCross = async () => true;
  ex.cruiserBalance = () => ex.balance();
  const place = ex.place.bind(ex);
  ex.place = async (order, beforeSend) => {
    beforeSend?.();
    const accepted = await place(order);
    if (order.immediateOrCancel) {
      const stored = ex.orders.get(order.clientId);
      ex.fill(stored, ex.mark);
      ex.pos.stopLoss = order.stopLoss;
    }
    return accepted;
  };
  return ex;
}

test("Cruiser opens and protects one IOC short with 10× cross and 2% equity margin", async () => {
  const ex = cruiserExchange();
  const store = memoryDealStore();
  const run = cruiserRun();
  const result = await tickAveraging(run, ex, store, 30_001);
  assert.equal(result.state, "open", result.note);
  assert.equal(ex.leverage, 10);
  assert.equal(store.get(run.id).marginMode, "cross");
  assert.equal(ex.pos.size, 2); // 1000 current equity × .02 × 10 ÷ 100
  assert.deepEqual(ex.sent.map(({ side, qty, price, immediateOrCancel, stopLoss }) =>
    [side, qty, price, immediateOrCancel, stopLoss]),
    [["sell", 2, 100, true, 102], ["buy", .5, 99.5, undefined, undefined],
      ["buy", .5, 99, undefined, undefined], ["buy", .5, 98, undefined, undefined]]);
  assert.equal(ex.pos.takeProfit, 95);
  ex.setMark(99.5);
  await tickAveraging({ ...run, cruiser: undefined, opensTrades: false }, ex, store, 37_001);
  await tickAveraging({ ...run, cruiser: undefined, opensTrades: false }, ex, store, 44_001);
  assert.equal(ex.pos.stopLoss, 100, "a paused Cruiser still moves the stop after TP1");
  assert.equal(ex.sent.filter((order) => order.immediateOrCancel).length, 1);
});

test("Cruiser refuses an ineligible or paused entry and never replays an attempted candle", async () => {
  const ex = cruiserExchange();
  const store = memoryDealStore();
  let active = true;
  const run = cruiserRun(() => active);
  ex.cruiserCross = async () => false;
  assert.match((await tickAveraging(run, ex, store, 30_001)).note, /regular cross/);
  ex.cruiserCross = async () => true;
  ex.cruiserBalance = async () => ({ equity: 1000, available: 19 });
  assert.match((await tickAveraging(run, ex, store, 31_001)).note, /free balance/);
  ex.cruiserBalance = () => ex.balance();
  ex.pos = { side: "long", size: .2, avgPrice: 100 };
  assert.match((await tickAveraging(run, ex, store, 32_001)).note, /position/);
  ex.pos = null;
  const place = ex.place.bind(ex);
  ex.place = async (order, guard) => { active = false; return place(order, guard); };
  assert.match((await tickAveraging(run, ex, store, 33_001)).note, /paused or the setup expired/);
  assert.equal(ex.sent.length, 0);
  active = true;
  ex.place = place;
  assert.match((await tickAveraging(run, ex, store, 34_001)).note, /fresh setup/);
  assert.equal(ex.sent.length, 0);
});
