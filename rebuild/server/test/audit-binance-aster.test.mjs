// Rules of the real Binance and Aster futures APIs that a forgiving practice
// copy would hide: 19-digit order ids, 1000-row history pages, a fired stop's
// changed type, unknown outcomes, and the pause after "too many requests".
import assert from "node:assert/strict";
import { test } from "node:test";
import { BinanceVenue } from "../src/execution/binance.ts";
import { AsterVenue } from "../src/execution/aster.ts";
import { adapterDealVenue } from "../src/runtime/adapter-deal-venue.ts";
import { fakeBinance } from "./conformance/fake-binance.mjs";
import { fakeAster } from "./conformance/fake-aster.mjs";
import { SYMBOL } from "./conformance/ledger.mjs";

const signer = { signer: "0x0000000000000000000000000000000000000001", sign: () => "0xsig" };
const MAKE = {
  Binance: (wrap = (f) => f) => { const f = fakeBinance(); f.ledger.positionMode = "hedge"; return { ledger: f.ledger, adapter: new BinanceVenue("key", "secret", { baseUrl: "http://fake.binance", fetch: wrap(f.fetch) }) }; },
  Aster: (wrap = (f) => f) => { const f = fakeAster(); f.ledger.positionMode = "hedge"; return { ledger: f.ledger, adapter: new AsterVenue({ baseUrl: "http://fake.aster", fetch: wrap(f.fetch), signer }) }; },
};
const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
/** Answers the matching requests itself and passes the rest on. */
const intercept = (matches, instead) => (fetch) => async (url, init) =>
  matches((init.method ?? "GET").toUpperCase(), new URL(url).pathname) ? instead() : fetch(url, init);
const buy = (extra = {}) => ({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 0.01, clientId: `cdopen${Math.random().toString(36).slice(2)}`, ...extra });
const close = { side: "sell", closing: true, reduceOnly: true };

for (const [name, make] of Object.entries(MAKE)) {
  test(`${name}: a 19-digit order id survives, so the order can be read and cancelled`, async () => {
    const { adapter, ledger } = make();
    const { orderId } = await adapter.placeOrder(buy({ type: "limit", price: 40_000 }));
    assert.equal(orderId, [...ledger.orders.keys()][0]);
    assert.equal((await adapter.getOrder(SYMBOL, orderId)).status, "resting");
    const [listed] = await adapter.setup.openOrders(SYMBOL);
    assert.equal(listed.orderId, orderId);
    await adapter.cancelOrder(SYMBOL, listed.orderId);
    assert.equal(ledger.orders.get(orderId).status, "gone");
  });

  test(`${name}: two closes with neighbouring long ids stay two trades`, async () => {
    const { adapter } = make();
    await adapter.placeOrder(buy());
    await adapter.placeOrder(buy({ ...close, qty: 0.004 }));
    await adapter.placeOrder(buy({ ...close, qty: 0.006 }));
    const trades = await adapter.closedTrades(Date.now() - 60_000);
    assert.deepEqual(trades.map((row) => row.qty).sort(), [0.004, 0.006]);
  });

  test(`${name}: history past the first 1000 rows is read, newest trades included`, async () => {
    const { adapter, ledger } = make();
    const start = Date.now() - 3 * 86_400_000;
    const add = (symbol, i) => {
      const at = start + i * 1000;
      const orderId = ledger.nextId();
      ledger.closes.push({ id: ledger.nextId(), orderId, symbol, side: "long", qty: 1, entry: 100, exit: 101, pnl: 1, at });
      ledger.fills.push({ id: ledger.nextId(), orderId, symbol, side: "sell", positionSide: "long", price: 101, qty: 1, realizedPnl: 1, at });
    };
    for (let i = 0; i < 2_300; i++) add(SYMBOL, i);
    add("ETHUSDT", 2_400);
    const trades = await adapter.closedTrades(start);
    assert.equal(trades.filter((row) => row.symbol === SYMBOL).length, 2_300);
    assert.equal(trades[0].symbol, "ETHUSDT", "the newest close, on another pair, is missing");
  });

  test(`${name}: "too many requests" stops every call until the pause is over`, async () => {
    let limited = true;
    let calls = 0;
    const { adapter } = make((fetch) => async (url, init) => {
      calls += 1;
      return limited ? answer(429, { code: -1003, msg: "Too many requests." }, { "retry-after": "30" }) : fetch(url, init);
    });
    await assert.rejects(adapter.positions(), /Too many requests/);
    limited = false;
    await assert.rejects(adapter.positions(), /asked for a pause, (29|30) s left/);
    await assert.rejects(adapter.cancelOrder(SYMBOL, "1"), (error) => error.outcome === "rejected" && error.notAttempted === true);
    assert.equal(calls, 1, "a request was sent during the pause");
  });

  test(`${name}: an order-count limit does not stop account reads`, async () => {
    const { adapter } = make(intercept((method, path) => method === "POST" && path.endsWith("/order"),
      () => answer(429, { code: -1015, msg: "Too many new orders." })));
    await assert.rejects(adapter.placeOrder(buy()), (error) => error.outcome === "rejected");
    assert.deepEqual(await adapter.positions(), []);
  });
}

test("Binance: a close whose position read failed says nothing was sent", async () => {
  const { adapter, ledger } = MAKE.Binance(intercept((_m, path) => path.endsWith("/positionRisk"), () => { throw new TypeError("fetch failed"); }));
  await assert.rejects(adapter.placeOrder(buy(close)), (error) => error.outcome === "rejected" && error.notAttempted === true);
  assert.equal(ledger.orderSends, 0);
});

test("Binance: a whole-leg stop triggers on the mark price; one placed on the last price is still recognised", async () => {
  const { adapter, ledger } = MAKE.Binance();
  await adapter.placeOrder(buy());
  const intent = { symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: "trp-mark", triggerPrice: 47_500, qty: 0.01 };
  const algoId = await adapter.conditionals.place(intent);
  const stop = ledger.conditionals.get(algoId);
  assert.equal(stop.workingType, "MARK_PRICE");
  stop.workingType = "CONTRACT_PRICE";
  assert.equal((await adapter.conditionals.read(intent, { algoId })).state.status, "resting");
});

test("Aster: a stop that fired is read as filled, and the next trade can be looked after", async () => {
  const { adapter, ledger } = MAKE.Aster();
  const deal = adapterDealVenue(adapter, async () => 50_000);
  await adapter.placeOrder(buy());
  await deal.protect({ symbol: SYMBOL, leg: "long", stopLoss: 47_500 });
  const stop = [...ledger.orders.values()].find((order) => order.closePosition);
  stop.qty = 0.01;
  ledger.fill(stop, 47_500);
  const read = await adapter.conditionals.read({ symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: stop.clientId, triggerPrice: 47_500, qty: 0.01 });
  assert.equal(read.state.status, "filled");
  assert.equal(await deal.position(SYMBOL, "long"), null);
  await adapter.placeOrder(buy());
  assert.equal((await deal.position(SYMBOL, "long")).stopLoss, null);
});

test("Aster: an unknown outcome is held, a refused signature is a refusal", async () => {
  const send = (code, msg) => MAKE.Aster(intercept((method, path) => method === "POST" && path.endsWith("/order"), () => answer(400, { code, msg }))).adapter.placeOrder(buy());
  await assert.rejects(send(-1007, "Timeout waiting for response from backend server."), (error) => error.outcome === "ambiguous");
  await assert.rejects(send(-1000, "Signature check failed"), (error) => error.outcome === "rejected");
});

test("Aster: rules that did not load mean no order was sent, not an unknown order", async () => {
  const { adapter, ledger } = MAKE.Aster(intercept((_m, path) => path.endsWith("/exchangeInfo"), () => { throw new TypeError("fetch failed"); }));
  await assert.rejects(adapter.placeOrder(buy()), (error) => error.outcome === "rejected" && error.notAttempted === true);
  assert.equal(ledger.orderSends, 0);
});

test("Aster: an order that is still live or unreadable is never called gone", async () => {
  const read = (status) => MAKE.Aster(intercept((method, path) => method === "GET" && path.endsWith("/order"),
    () => answer(200, { orderId: 7, symbol: SYMBOL, status, executedQty: "0", origQty: "1" }))).adapter.getOrder(SYMBOL, "7");
  assert.equal((await read("PENDING_CANCEL")).status, "resting");
  await assert.rejects(read("SOMETHING_NEW"), /unreadable/);
});

test("Aster: pairs settled in another coin than USDT are not offered", async () => {
  const pair = (symbol, coin) => ({ symbol, baseAsset: "BTC", quoteAsset: coin, marginAsset: coin, contractType: "PERPETUAL", quantityPrecision: 3, pricePrecision: 1,
    filters: [{ filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001" }, { filterType: "PRICE_FILTER", tickSize: "0.1" }, { filterType: "MIN_NOTIONAL", notional: "5" }] });
  const { adapter } = MAKE.Aster(intercept((_m, path) => path.endsWith("/exchangeInfo"), () => answer(200, { symbols: [pair("BTCUSDT", "USDT"), pair("BTCUSD1", "USD1")] })));
  assert.equal(await adapter.marketRules("BTCUSD1"), null);
  assert.ok(await adapter.marketRules("BTCUSDT"));
});
