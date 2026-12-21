// Bitunix rules a live account meets that a friendlier practice copy hid:
// short lists, one position-wide stop, stops without a side, market orders
// without a price, and refusals worded differently than expected.
import test from "node:test";
import assert from "node:assert/strict";
import { BitunixVenue } from "../src/execution/bitunix.ts";
import { adapterDealVenue } from "../src/runtime/adapter-deal-venue.ts";
import { fakeBitunix } from "./conformance/fake-bitunix.mjs";
import { clientId, protectionId } from "./conformance/suite.mjs";
import { MARK, reply, SYMBOL } from "./conformance/ledger.mjs";

/** `answer(path, params)` may stand in for the exchange on one call. */
function desk(answer = () => undefined) {
  const { ledger, fetch } = fakeBitunix();
  ledger.positionMode = "hedge";
  const adapter = new BitunixVenue("key", "secret", {
    baseUrl: "http://fake.bitunix", sleep: async () => {},
    fetch: async (url, init) => answer(new URL(url).pathname, init, ledger) ?? fetch(url, init),
  });
  const hold = (side, size = 0.1) => ledger.positions.set(ledger.positionKey(SYMBOL, side), { symbol: SYMBOL, side, size, entry: MARK });
  const sent = (path) => ledger.requests.filter((r) => r.method === "POST" && r.path.endsWith(path));
  return { ledger, adapter, hold, sent };
}
const limit = (adapter, i) => adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "limit", qty: 0.01, price: 40_000 + i, clientId: clientId() });
const waiting = (ledger) => [...ledger.conditionals.values()].filter((a) => a.status === "PENDING");

test("every resting order is listed, past the 10 a plain read answers and past one page of 100", async () => {
  const { adapter } = desk();
  for (let i = 0; i < 130; i++) await limit(adapter, i);
  const open = await adapter.setup.openOrders(SYMBOL);
  assert.equal(open.length, 130);
  assert.equal(new Set(open.map((o) => o.orderId)).size, 130);
});

test("a list that repeats its first page is refused, not read as complete", async () => {
  const row = (i) => ({ orderId: String(i), symbol: SYMBOL, side: "BUY", qty: "1", price: "1" });
  const { adapter } = desk((path) => path.endsWith("/trade/get_pending_orders")
    ? reply({ code: 0, data: { orderList: Array.from({ length: 100 }, (_, i) => row(i)) } }) : undefined);
  await assert.rejects(adapter.setup.openOrders(SYMBOL), /repeated a page/);
});

test("the eleventh stop, waiting or finished, is still found", async () => {
  const { adapter, hold } = desk();
  hold("short");
  const ids = [];
  for (let i = 0; i < 14; i++) ids.push(await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "short", qty: 0.001, triggerPrice: 51_000 + i, clientId: "x" }));
  const read = (i) => adapter.stepStops.read(SYMBOL, "x", 0, { positionSide: "short", qty: 0.001, triggerPrice: 51_000 + i, orderId: ids[i] });
  for (let i = 0; i < 14; i++) assert.equal((await read(i))?.state.status, "resting", `stop ${i}`);
  for (const id of ids) await adapter.stepStops.cancel(SYMBOL, id);
  for (let i = 0; i < 14; i++) assert.equal((await read(i))?.state.status, "gone", `stop ${i}`);
});

test("a stop and a target stand together, and moving one leaves the other", async () => {
  const { adapter, ledger, hold, sent } = desk();
  hold("long");
  const deal = adapterDealVenue(adapter, async () => MARK);
  await deal.protect({ symbol: SYMBOL, leg: "long", stopLoss: 48_000, takeProfit: 53_000 });
  let pos = await deal.position(SYMBOL, "long");
  assert.deepEqual([pos.stopLoss, pos.takeProfit], [48_000, 53_000]);
  await deal.protect({ symbol: SYMBOL, leg: "long", takeProfit: 54_000 });
  await deal.protect({ symbol: SYMBOL, leg: "long", stopLoss: 49_000 });
  pos = await deal.position(SYMBOL, "long");
  assert.deepEqual([pos.stopLoss, pos.takeProfit], [49_000, 54_000]);
  assert.equal(waiting(ledger).length, 2);
  // The stop covers the whole leg, whatever its size becomes; the target is for the leg's size.
  assert.ok(sent("/tpsl/position/place_order").every((r) => r.params.slPrice && !r.params.tpPrice));
  assert.ok(sent("/tpsl/place_order").every((r) => r.params.tpQty === "0.1" && r.params.tpOrderType === "MARKET"));
});

for (const [kind, price] of [["stopLoss", 48_000], ["takeProfit", 53_000]]) {
  test(`a ${kind} whose answer was lost is taken up again, not sent twice`, async () => {
    const { adapter, ledger, hold } = desk();
    hold("long");
    const deal = adapterDealVenue(adapter, async () => MARK);
    ledger.dropNextStopAnswer = true;
    // The call that lost its answer may fail, or may already find the order by reading back.
    await deal.protect({ symbol: SYMBOL, leg: "long", [kind]: price }).catch(() => undefined);
    await deal.protect({ symbol: SYMBOL, leg: "long", [kind]: price });
    assert.equal(waiting(ledger).length, 1);
    assert.equal((await deal.position(SYMBOL, "long"))[kind], price);
  });
}

test("a hedge step's stop at the same price is not mistaken for the whole leg's stop", async () => {
  const { adapter, ledger, hold } = desk();
  hold("long");
  const step = await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "long", qty: 0.05, triggerPrice: 48_000, clientId: "x" });
  const id = await adapter.conditionals.place({ symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: protectionId(), triggerPrice: 48_000, qty: 0.1 });
  assert.notEqual(id, step);
  assert.equal(waiting(ledger).length, 2);
});

test("a step stop whose answer was lost is found by its position, on the right side only", async () => {
  const { adapter, ledger, hold } = desk();
  hold("long"); hold("short");
  ledger.dropNextStopAnswer = true;
  await assert.rejects(adapter.stepStops.place({ symbol: SYMBOL, positionSide: "short", qty: 0.05, triggerPrice: 51_000, clientId: "x" }));
  const known = { positionSide: "short", qty: 0.05, triggerPrice: 51_000, orderId: "" };
  assert.equal((await adapter.stepStops.read(SYMBOL, "x", Date.now(), known))?.state.status, "resting");
  assert.equal(await adapter.stepStops.read(SYMBOL, "x", Date.now(), { ...known, positionSide: "long" }), null);
});

test("an old stop at the same price and size is not read as the one just sent", async () => {
  const { adapter, ledger, hold } = desk();
  hold("short");
  await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "short", qty: 0.05, triggerPrice: 51_000, clientId: "x" });
  Object.assign(waiting(ledger)[0], { status: "TRIGGERED", at: Date.now() - 86_400_000 });
  const known = { positionSide: "short", qty: 0.05, triggerPrice: 51_000, orderId: "" };
  assert.equal(await adapter.stepStops.read(SYMBOL, "x", Date.now(), known), null);
});

test("removing a step stop: one already gone is done, one still waiting is a failure", async () => {
  let refuse = false;
  const { adapter, hold } = desk((path) => refuse && path.endsWith("/tpsl/cancel_order") ? reply({ code: 30001, msg: "Refused", data: null }) : undefined);
  hold("long");
  const id = await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "long", qty: 0.05, triggerPrice: 48_000, clientId: "x" });
  refuse = true;
  await assert.rejects(adapter.stepStops.cancel(SYMBOL, id), /Refused/);
  refuse = false;
  await adapter.stepStops.cancel(SYMBOL, id);
  await adapter.stepStops.cancel(SYMBOL, id);
});

test("a waiting stop is listed on the side it closes", async () => {
  const { adapter, hold } = desk();
  hold("long");
  await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "long", qty: 0.05, triggerPrice: 48_000, clientId: "x" });
  const [stop] = await adapter.setup.openOrders(SYMBOL);
  assert.deepEqual([stop.side, stop.positionSide], ["sell", "long"]);
});

test("cancel-all waits for cancels that take effect a moment later", async () => {
  let late = 2;
  const { adapter } = desk((path, init, ledger) => {
    if (path.endsWith("/trade/cancel_all_orders")) return reply({ code: 0, data: null });
    if (path.endsWith("/trade/get_pending_orders") && ledger.requests.some((r) => r.path.endsWith("/trade/get_pending_orders")) && late-- === 0) {
      for (const o of ledger.orders.values()) o.status = "gone";
    }
    return undefined;
  });
  await limit(adapter, 1);
  await adapter.setup.cancelAll(SYMBOL);
  assert.deepEqual(await adapter.setup.openOrders(SYMBOL), []);
});

test("a market fill reads at the price it traded, from its trades", async () => {
  const { adapter } = desk();
  const id = clientId();
  const { orderId } = await adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 0.01, clientId: id });
  assert.equal((await adapter.getOrder(SYMBOL, orderId)).avgPrice, MARK);
  assert.equal((await adapter.getOrderByClientId(SYMBOL, id)).state.filledQuote, 0.01 * MARK);
});

test("a limit order filled better than asked reads at the better price", async () => {
  const { adapter, ledger } = desk();
  const { orderId } = await limit(adapter, 0);
  ledger.fill(ledger.orders.get(orderId), 39_500);
  assert.equal((await adapter.getOrder(SYMBOL, orderId)).avgPrice, 39_500);
});

test("a market fill whose trades are not listed yet is asked again, never booked at zero", async () => {
  let listed = false;
  const { adapter } = desk((path) => !listed && path.endsWith("/get_history_trades") ? reply({ code: 0, data: { tradeList: [], total: "0" } }) : undefined);
  const { orderId } = await adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 0.01, clientId: clientId() });
  await assert.rejects(adapter.getOrder(SYMBOL, orderId), /price is not listed yet/);
  listed = true;
  assert.equal((await adapter.getOrder(SYMBOL, orderId)).avgPrice, MARK);
});

test("leverage that is already set is not sent again", async () => {
  const { adapter, sent } = desk();
  await adapter.setup.setLeverage(SYMBOL, 3);
  await adapter.setup.setLeverage(SYMBOL, 3);
  assert.equal(sent("/change_leverage").length, 1);
});

test("only USDT pairs are offered, though the list carries coin-margined ones", async () => {
  const { adapter } = desk();
  assert.deepEqual((await adapter.instruments()).map((i) => i.symbol), [SYMBOL]);
  assert.equal(await adapter.marketRules("BTCUSD"), null);
});

test("a stop that finished long ago reads as gone however long the pair's history is", async () => {
  const past = (from) => Array.from({ length: 100 }, (_, i) => ({ id: `old${from + i}`, symbol: SYMBOL, slPrice: "1", slQty: "1", status: "CANCELED" }));
  const { adapter } = desk((path) => path.endsWith("/tpsl/get_history_orders") ? reply({ code: 0, data: { orderList: past(0) } }) : undefined);
  const known = { positionSide: "long", qty: 0.05, triggerPrice: 48_000, orderId: "missing" };
  assert.equal(await adapter.stepStops.read(SYMBOL, "x", 0, known), null);
  assert.equal((await adapter.stepStops.read(SYMBOL, "x", 0, { ...known, orderId: "old7" })).state.status, "gone");
});
