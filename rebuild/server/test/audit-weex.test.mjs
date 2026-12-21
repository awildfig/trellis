// WEEX's own rules, where a practice copy that was too kind hid a refusal:
// bare answers, 18-digit ids, history limits, refusals inside HTTP 200, and
// pairs with Chinese names in the public list. Written from WEEX's public v3
// documents and its live public answers of 21 Dec 2026; no signed call has
// been made to WEEX itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WeexVenue } from "../src/execution/weex.ts";
import { createWeexPublicData } from "../src/execution/weex-public.ts";
import { fakeWeex, wireId, WEEX_INSTRUMENT } from "./conformance/fake-weex.mjs";
import { clientId, protectionId } from "./conformance/suite.mjs";
import { MARK, SYMBOL } from "./conformance/ledger.mjs";

const DAY = 86_400_000;
const LONG_LEG = { symbol: SYMBOL, side: "buy", positionSide: "long" };
function make() {
  const fake = fakeWeex();
  fake.ledger.positionMode = "hedge";
  const state = { wrap: (response) => response };
  const fetch = async (url, init) => state.instead?.(init) ?? state.wrap(await fake.fetch(url, init), new URL(url), init);
  const marketData = { instruments: async () => [WEEX_INSTRUMENT], freshEligiblePrice: async () => MARK };
  return { ledger: fake.ledger, state, adapter: new WeexVenue("key", "secret", "pass", { baseUrl: "http://fake.weex", fetch, marketData }) };
}
const buy = (adapter, extra = {}) => adapter.placeOrder({ ...LONG_LEG, type: "market", qty: 0.01, clientId: clientId(), ...extra });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("a pair with a Chinese name in WEEX's list does not stop every other pair", async () => {
  const row = (symbol, extra = {}) => ({ symbol, quoteAsset: "USDT", contractType: "PERPETUAL", forwardContractFlag: true, pricePrecision: 1,
    quantityPrecision: 4, minOrderSize: 0.0001, maxOrderSize: 1000, maxPositionSize: 1000, marketOpenLimitSize: 120, ...extra });
  const data = createWeexPublicData({ fetch: async (url) => json(url.endsWith("exchangeInfo")
    ? { symbols: [row("币安人生USDT"), row(SYMBOL), row("VVVUSDT", { quantityPrecision: 1, minOrderSize: 0.01 })] } : [SYMBOL, "VVVUSDT"]) });
  assert.equal((await data.entryInstrument(SYMBOL)).maxOrderQty, 1000);
  assert.equal((await data.entryInstrument("VVVUSDT")).minQty, 0.1, "a minimum below one step cannot be sent");
  assert.equal(await data.entryInstrument("ETHUSDT"), undefined);
});

test("the bare order answer is read, with every digit of its id", async () => {
  const { adapter, ledger } = make();
  const placed = await buy(adapter);
  const [order] = ledger.orders.values();
  assert.equal(placed.orderId, wireId(order.id));
  assert.equal((await adapter.getOrder(SYMBOL, placed.orderId)).status, "filled");
  assert.equal((await adapter.balances()).equityUsd, 1000);
  const id = clientId();
  const exact = await buy(adapter, { clientId: id, exactOrderId: true });
  const position = { clientId: id, side: "buy", leg: "long" };
  assert.equal((await adapter.getOrderByClientId(SYMBOL, id, position)).orderId, exact.orderId);
  assert.equal((await adapter.getOrder(SYMBOL, exact.orderId, position)).weexExecution.base, "0.01");
});

test("a stop is cancelled by its own id, not a rounded one", async () => {
  const { adapter, ledger } = make();
  await buy(adapter);
  const intent = { symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: protectionId(), triggerPrice: 47_500, qty: 0.01 };
  const algoId = await adapter.conditionals.place(intent);
  const [stop] = ledger.conditionals.values();
  assert.equal(algoId, wireId(stop.id));
  await adapter.conditionals.cancel(intent, { algoId });
  assert.equal(stop.status, "CANCELED");
});

test("an order refused inside HTTP 200 is rejected; a system error stays unknown", async () => {
  const { adapter, ledger } = make();
  ledger.refuseNextOrder = ["-3201", "The order quantity exceeds the limit."];
  await assert.rejects(buy(adapter), (error) => error.outcome === "rejected" && /exceeds the limit/.test(error.message));
  for (const code of ["-1000", "-1054"]) {
    ledger.refuseNextOrder = [code, "Retry later."];
    await assert.rejects(buy(adapter), (error) => error.outcome === "ambiguous");
  }
});

test("an unreadable order list is never taken for 'no such order'", async () => {
  for (const path of ["/capi/v3/openOrders", "/capi/v3/order/history"]) {
    const { adapter, state } = make();
    state.wrap = (response, url) => (url.pathname === path ? json({}) : response);
    await assert.rejects(adapter.getOrderByClientId(SYMBOL, clientId()), /unreadable/);
  }
});

test("a lost order is found past the first 100 orders of history", async () => {
  const { adapter, ledger } = make();
  const id = clientId();
  await buy(adapter, { clientId: id });
  for (let i = 0; i < 150; i += 1) ledger.place({ ...LONG_LEG, clientId: `peer-${i}`, type: "market", qty: 0.001 });
  assert.ok(await adapter.getOrderByClientId(SYMBOL, id));
  assert.equal(await adapter.getOrderByClientId(SYMBOL, clientId()), null);
  await assert.rejects(adapter.getOrderByClientId(SYMBOL, "tg-old-1", undefined, Date.now() - 120 * DAY), /90 days/);
});

test("app orders without a client id do not block a bot's own order lookup", async () => {
  const { adapter, ledger } = make();
  ledger.place({ ...LONG_LEG, clientId: "", type: "market", qty: 0.01 });
  const id = clientId();
  const placed = await buy(adapter, { clientId: id, exactOrderId: true });
  assert.equal((await adapter.getOrderByClientId(SYMBOL, id, { clientId: id, side: "buy", leg: "long" })).orderId, placed.orderId);
});

test("open orders and stops are listed beyond the first page", async () => {
  const { adapter, ledger } = make();
  await buy(adapter);
  for (let i = 0; i < 130; i += 1) {
    ledger.place({ ...LONG_LEG, clientId: `rest-${i}`, type: "limit", qty: 0.001, price: 40_000 });
    const id = ledger.nextId();
    ledger.conditionals.set(id, { id, createdAt: Date.now(), clientId: `stop-${i}`, symbol: SYMBOL, positionSide: "LONG", kind: "STOP_MARKET", trigger: 40_000, qty: 0.001, status: "UNTRIGGERED" });
  }
  const open = await adapter.setup.openOrders(SYMBOL);
  assert.equal(open.filter((row) => !row.conditional).length, 130);
  assert.equal(open.filter((row) => row.conditional).length, 130);
});

test("a stop is found in a history too long for one answer", async () => {
  const { adapter, ledger } = make();
  const now = Date.now();
  for (let i = 0; i < 2500; i += 1) {
    const id = ledger.nextId();
    ledger.conditionals.set(id, { id, createdAt: now - (2500 - i) * 60_000, clientId: `old-${i}`, symbol: SYMBOL, positionSide: "LONG", kind: "STOP_MARKET", trigger: 40_000, qty: 0.001, status: "CANCELED" });
  }
  assert.equal((await adapter.stepStops.read(SYMBOL, "old-3")).state.status, "gone");
  assert.equal(await adapter.stepStops.read(SYMBOL, "never-sent"), null);
});

test("a triggered stop is settled by the order it sent", async () => {
  const { adapter, ledger } = make();
  await buy(adapter);
  const stopId = protectionId();
  await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "long", qty: 0.01, triggerPrice: 47_500, clientId: stopId });
  ledger.setMark(SYMBOL, 47_000);
  const [stop] = ledger.conditionals.values();
  stop.status = "TRIGGERED";
  const read = await adapter.stepStops.read(SYMBOL, stopId);
  assert.deepEqual([read.state.status, read.state.avgPrice], ["filled", 47_000]);
  const intent = { symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: stopId, triggerPrice: 47_500, qty: 0.01 };
  assert.equal((await adapter.conditionals.read(intent)).state.status, "filled");
  stop.childId = null;
  await assert.rejects(adapter.stepStops.read(SYMBOL, stopId), /no order yet/);
  await assert.rejects(adapter.conditionals.read(intent), /not settled/);
});

test("cancelling an order that has just filled is not reported as a failure; a live one still is", async () => {
  const { adapter, ledger, state } = make();
  const placed = await buy(adapter, { type: "limit", price: 40_000 });
  state.instead = (init) => (init.method === "DELETE" ? json({ code: -1054, msg: "System error" }, 400) : null);
  await assert.rejects(adapter.cancelOrder(SYMBOL, placed.orderId), /still reads resting/);
  ledger.setMark(SYMBOL, 39_000);
  await adapter.cancelOrder(SYMBOL, placed.orderId);
  assert.equal((await adapter.getOrder(SYMBOL, placed.orderId)).status, "filled");
});

test("closed trades cover weeks and more than 100 fills, each counted once", async () => {
  const { adapter, ledger } = make();
  const now = Date.now();
  for (let i = 0; i < 260; i += 1) {
    ledger.fills.push({ id: ledger.nextId(), orderId: ledger.nextId(), symbol: SYMBOL, side: "sell", positionSide: "long", price: 100, qty: 1, realizedPnl: 1, at: now - 1000 - i * 60_000 });
  }
  ledger.fills.push({ id: ledger.nextId(), orderId: ledger.nextId(), symbol: SYMBOL, side: "sell", positionSide: "long", price: 100, qty: 1, realizedPnl: 5, at: now - 20 * DAY });
  const rows = await adapter.closedTrades(now - 30 * DAY);
  assert.equal(rows.length, 261);
  assert.equal(rows.reduce((sum, row) => sum + row.pnl, 0), 265);
});

test("a refused timestamp makes the next request compare clocks again", async () => {
  const { adapter, ledger, state } = make();
  await adapter.positions();
  state.wrap = (response, url) => (url.pathname.endsWith("allPosition") ? json({ code: -1046, msg: "expired" }, 400) : response);
  await assert.rejects(adapter.positions());
  state.wrap = (response) => response;
  await adapter.positions();
  assert.equal(ledger.requests.filter((r) => r.path === "/capi/v3/market/time").length, 2);
});
