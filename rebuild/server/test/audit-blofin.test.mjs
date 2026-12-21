// BloFin against the rules of the real exchange that a kinder practice copy
// hid: short list pages, small cancel batches, refusals whose reason sits on
// the order's row, one leverage per pair on a cross account, contract sizes.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { BlofinVenue } from "../src/execution/blofin.ts";
import { adapterLegVenue } from "../src/runtime/adapter-leg-venue.ts";
import { fakeBlofin } from "./conformance/fake-blofin.mjs";
import { MARK, reply, SYMBOL } from "./conformance/ledger.mjs";

let count = 0;
const id = () => `cdt${(++count).toString(36).padStart(8, "0")}`;
/** An adapter on a fake whose answers a test may replace: `over(path, init, url)` returns a body or nothing. */
function make(options = {}, over = () => undefined) {
  const fake = fakeBlofin(options);
  fake.ledger.positionMode = "hedge";
  const swap = { over };
  const adapter = new BlofinVenue("key", "secret", "pass", { baseUrl: "http://fake.blofin", fetch: async (url, init) => {
    const body = await swap.over(new URL(url).pathname, init, url);
    return body === undefined ? fake.fetch(url, init) : reply(body);
  } });
  return { ledger: fake.ledger, adapter, swap };
}
const buy = (extra = {}) => ({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 0.01, clientId: id(), ...extra });
const rest = (extra = {}) => buy({ type: "limit", price: 40_000, ...extra });

test("the signature is path, method, time, nonce and body: hex, then base64 of the hex", async () => {
  let checked = 0;
  const { adapter } = make({}, (path, init, url) => {
    const h = init.headers;
    const text = `${url.slice("http://fake.blofin".length)}${init.method}${h["ACCESS-TIMESTAMP"]}${h["ACCESS-NONCE"]}${init.body ?? ""}`;
    assert.equal(h["ACCESS-SIGN"], Buffer.from(createHmac("sha256", "secret").update(text).digest("hex")).toString("base64"));
    assert.equal(h["ACCESS-PASSPHRASE"], "pass");
    checked += 1;
  });
  await adapter.placeOrder(rest());
  await adapter.setup.openOrders(SYMBOL);
  assert.ok(checked >= 4);
});

test("every waiting order is listed, and cancel-all takes them all off, past one page and one batch", async () => {
  const { adapter, ledger } = make();
  await adapter.placeOrder(buy());
  for (let n = 0; n < 130; n += 1) await adapter.placeOrder(rest({ price: 40_000 + n }));
  for (let n = 0; n < 25; n += 1) await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "long", qty: 0.001, triggerPrice: 45_000 + n, clientId: id() });
  assert.equal((await adapter.setup.openOrders(SYMBOL)).length, 155);
  await adapter.setup.cancelAll(SYMBOL);
  assert.deepEqual(await adapter.setup.openOrders(SYMBOL), []);
  assert.equal(ledger.position(SYMBOL, "long").size, 0.01);
});

test("cancel-all succeeds when an order fills between the list and the cancel, and says why when one stays", async () => {
  const { adapter, ledger, swap } = make();
  await adapter.placeOrder(rest({ price: 49_000 }));
  await adapter.placeOrder(rest({ price: 40_000 }));
  swap.over = (path) => { if (path.endsWith("cancel-batch-orders")) ledger.setMark(SYMBOL, 48_000); };
  await adapter.setup.cancelAll(SYMBOL);
  await adapter.placeOrder(rest());
  swap.over = (path) => (path.endsWith("cancel-batch-orders") ? { code: "1", msg: "All operations failed", data: [{ code: "103013", msg: "Try later" }] } : undefined);
  await assert.rejects(adapter.setup.cancelAll(SYMBOL), /1 order\(s\).*still open.*Try later/);
});

test("a refused order carries the exchange's reason, not only \"All operations failed\"", async () => {
  const { adapter } = make();
  await assert.rejects(adapter.placeOrder(buy({ side: "sell", reduceOnly: true })), (error) => {
    assert.equal(error.outcome, "rejected");
    assert.match(error.message, /don't have any positions/);
    return true;
  });
});

test("a repeated id, an internal error or an answer without a code is unknown, never refused", async () => {
  const { adapter, ledger, swap } = make();
  const order = buy();
  await adapter.placeOrder(order);
  const unknown = (error) => { assert.equal(error.outcome, "ambiguous", error.message); return true; };
  await assert.rejects(adapter.placeOrder(order), unknown);
  assert.equal(ledger.orders.size, 1);
  for (const body of [
    { code: "0", data: [{ code: "103013", msg: "Internal error; unable to process your request. Please try again." }] },
    { code: "1", msg: "All operations failed", data: [{ code: "103013", msg: "Internal error; unable to process your request. Please try again." }] },
    { code: "1", msg: "All operations failed", data: [{ code: "150003", msg: "clientId already exist" }] },
    {},
  ]) {
    swap.over = (path) => (path.endsWith("/trade/order") || path.endsWith("/order-tpsl") ? body : undefined);
    await assert.rejects(adapter.placeOrder(buy()), unknown);
    await assert.rejects(adapter.conditionals.place({ symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: `trp-${id()}`, triggerPrice: 45_000, qty: 0.01 }), unknown);
  }
});

test("leverage is confirmed however a cross account lists it, and a wrong value is still caught", async () => {
  for (const row of [{ positionSide: "net" }, {}, { positionSide: "long", twin: "short" }]) {
    let leverage = "3";
    const { adapter } = make({}, (path) => {
      if (!path.endsWith("batch-leverage-info")) return undefined;
      const { twin, ...one } = { instId: "BTC-USDT", marginMode: "cross", leverage, ...row };
      return { code: "0", data: twin ? [one, { ...one, positionSide: twin }] : [one] };
    });
    await adapter.setup.setLeverage(SYMBOL, 3);
    leverage = "20";
    await assert.rejects(adapter.setup.setLeverage(SYMBOL, 3), /did not change/);
  }
  const { adapter } = make();
  await adapter.setup.setLeverage(SYMBOL, 5);
  await adapter.setup.setMarginMode(SYMBOL, "isolated");
  await adapter.setup.setLeverage(SYMBOL, 4);
});

test("an id BloFin does not know reads as absent, and one past the first history page is still found", async () => {
  const { adapter, swap } = make();
  const first = buy();
  const placed = await adapter.placeOrder(first);
  for (let n = 0; n < 130; n += 1) await adapter.placeOrder(buy());
  assert.equal(await adapter.getOrderByClientId(SYMBOL, id()), null);
  swap.over = (path) => (path.endsWith("order-detail") ? { code: "102068", msg: "Order does not exist" } : undefined);
  assert.equal((await adapter.getOrderByClientId(SYMBOL, first.clientId)).orderId, placed.orderId);
  assert.equal((await adapter.getOrder(SYMBOL, placed.orderId)).status, "filled");
  assert.equal(await adapter.getOrder(SYMBOL, "1"), null);
  // Lists that cannot be read prove nothing.
  swap.over = (path) => (path.endsWith("order-detail") || path.endsWith("orders-history") ? { code: "152401", msg: "Access key does not exist" } : undefined);
  await assert.rejects(adapter.getOrderByClientId(SYMBOL, id()));
});

test("a hedge step's stop is found and cancelled through the same venue view the bot uses", async () => {
  const { adapter, ledger } = make();
  const venue = adapterLegVenue(adapter, async () => MARK);
  await venue.place({ symbol: SYMBOL, side: "buy", leg: "long", type: "market", qty: 0.01, clientId: "th-abc-1" });
  const stop = { symbol: SYMBOL, side: "sell", leg: "long", type: "market", qty: 0.002, reduceOnly: true, trigger: { price: 45_000, direction: "fall" } };
  const { orderId } = await venue.place({ ...stop, clientId: "th-abc-2" });
  assert.equal((await venue.lookup(SYMBOL, "th-abc-2")).status, "waiting");
  await venue.cancel(SYMBOL, orderId);
  await venue.cancel(SYMBOL, orderId); // already gone is fine
  assert.equal((await venue.lookup(SYMBOL, "th-abc-2")).status, "gone");
  await venue.place({ ...stop, clientId: "th-abc-3" });
  ledger.setMark(SYMBOL, 44_000);
  assert.equal((await venue.lookup(SYMBOL, "th-abc-3")).status, "filled");
});

test("a stop that could not be sent as an order reads as gone, and a stop the exchange will not cancel is reported", async () => {
  const { adapter, ledger, swap } = make();
  await adapter.placeOrder(buy());
  const intent = { symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: `trp-${id()}`, triggerPrice: 45_000, qty: 0.01 };
  const algoId = await adapter.conditionals.place(intent);
  swap.over = (path) => (path.endsWith("cancel-tpsl") ? { code: "1", msg: "All operations failed", data: [{ code: "1", msg: "Busy" }] } : undefined);
  await assert.rejects(adapter.conditionals.cancel(intent, { algoId }), /still live after cancel.*Busy/);
  await assert.rejects(adapter.stepStops.cancel(SYMBOL, algoId), /was not cancelled.*Busy/);
  swap.over = () => undefined;
  ledger.conditionals.get(algoId).status = "order_failed";
  assert.equal((await adapter.conditionals.read(intent, { algoId })).state.status, "gone");
  await adapter.conditionals.cancel(intent, { algoId }); // already gone is fine
});

test("an order state BloFin has not documented is unreadable, not cancelled", async () => {
  const { adapter } = make({}, (path) => (path.endsWith("order-detail") ? { code: "0", data: { orderId: "7", state: "pending_new", filledSize: "0" } } : undefined));
  await assert.rejects(adapter.getOrder(SYMBOL, "7"), /state pending_new is unreadable/);
});

test("a tenth of a contract is a whole lot where the pair says so, and sizes carry no float dust", async () => {
  const { adapter, ledger } = make({ instrument: { lotSize: "0.1", minSize: "0.1" } });
  await adapter.placeOrder(buy({ qty: 0.0003 }));
  assert.equal(ledger.requests.findLast((r) => r.path.endsWith("/trade/order")).params.size, "0.3");
  await assert.rejects(adapter.placeOrder(buy({ qty: 0.00035 })), /not a whole number/);

  // AAVE-USDT on the real exchange: 0.1 coin a contract, lots of 0.1 contract.
  const aave = make({}, (path) => {
    if (path.endsWith("/instruments")) return { code: "0", data: [{ instId: "AAVE-USDT", contractValue: "0.1", lotSize: "0.1", minSize: "0.1", tickSize: "0.01", state: "live" }] };
    if (path.endsWith("order-detail")) return { code: "0", data: { orderId: "7", state: "filled", size: "0.7", filledSize: "0.7", averagePrice: "100" } };
  }).adapter;
  const rules = await aave.marketRules("AAVEUSDT");
  assert.equal(rules.minQty, 0.01, "0.01 AAVE is the smallest order and must not be refused as below it");
  assert.equal(rules.qtyStep, 0.01);
  assert.equal((await aave.getOrder("AAVEUSDT", "7")).filledBase, 0.07);
});

test("a position on a paused or newly listed pair is shown at its true size", async () => {
  const inst = (instId, state, contractValue) => ({ instId, state, contractValue, lotSize: "1", minSize: "1", tickSize: "0.1" });
  let list = [inst("BTC-USDT", "live", "0.001"), inst("OLD-USDT", "suspend", "0.01")];
  const row = (instId) => ({ instId, positionSide: "long", positions: "10", averagePrice: "5" });
  let loads = 0;
  const { adapter } = make({}, (path) => {
    if (path.endsWith("/instruments")) { loads += 1; return { code: "0", data: list }; }
    if (path.endsWith("/account/positions")) return { code: "0", data: [row("OLD-USDT"), row("NEW-USDT")] };
  });
  await adapter.instruments();
  list = [...list, inst("NEW-USDT", "live", "100")];
  const sizes = Object.fromEntries((await adapter.positions()).map((p) => [p.symbol, p.size]));
  assert.deepEqual(sizes, { OLDUSDT: 0.1, NEWUSDT: 1000 });
  await adapter.positions();
  assert.equal(loads, 2);
  assert.equal(await adapter.marketRules("OLDUSDT"), null, "a paused pair is not offered");
});

test("after a refusal the account's modes are read again", async () => {
  const { adapter, ledger } = make();
  await adapter.placeOrder(buy());
  ledger.positionMode = "one-way"; // switched on BloFin itself
  await assert.rejects(adapter.placeOrder(buy()));
  const sent = ledger.orderSends;
  await assert.rejects(adapter.placeOrder(buy()), /one-way mode/);
  assert.equal(ledger.orderSends, sent);
});

test("closed trades are each counted once when a page repeats", async () => {
  const rows = Array.from({ length: 100 }, (_, n) => ({ positionId: "9", instId: "BTC-USDT", positionSide: "long", closePositions: "1", realizedPnl: "1", updateTime: String(1_700_000_000_000 + n) }));
  let reads = 0;
  const { adapter } = make({}, (path) => { if (path.endsWith("positions-history")) { reads += 1; return { code: "0", data: rows }; } });
  assert.equal((await adapter.closedTrades(0)).length, 100);
  assert.equal(reads, 2);
});
