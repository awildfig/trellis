// Bitget, checked against the rules in its public v2 documents that a
// forgiving practice copy would hide. Every request goes to fake-bitget.mjs.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { BitgetVenue } from "../src/execution/bitget.ts";
import { fakeBitget } from "./conformance/fake-bitget.mjs";
import { MARK, SYMBOL } from "./conformance/ledger.mjs";

const DAY = 86_400_000;
function make(options = {}, wrap = (fetch) => fetch) {
  const fake = fakeBitget();
  const adapter = new BitgetVenue("key", "secret", "pass", { baseUrl: "http://fake.bitget", fetch: wrap(fake.fetch), ...options });
  return { ...fake, adapter };
}
async function hedged(options, wrap) {
  const venue = make(options, wrap);
  await venue.adapter.setup.setPositionMode("hedge");
  return venue;
}
const market = (over = {}) => ({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 0.01, clientId: "TR0-en-one", ...over });
const paths = (ledger, path) => ledger.requests.filter((q) => q.path === path);
const stop = (over = {}) => ({ symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: `trp-${"A".repeat(32)}`, triggerPrice: 45_000, qty: 0.01, ...over });

test("the position mode comes from the single-account read, the only one that says it", async () => {
  const { adapter, ledger } = make();
  assert.equal(await adapter.accountPositionMode(), "one-way");
  ledger.positionMode = "hedge";
  assert.equal(await adapter.accountPositionMode(), "hedge");
  assert.deepEqual(paths(ledger, "/api/v2/mix/account/account")[0].params, { symbol: "BTCUSDT", productType: "USDT-FUTURES", marginCoin: "USDT" });
});

test("a unified account is recognised with a signed read and refused in plain words", async () => {
  const { adapter, ledger } = make();
  ledger.unified = true;
  await assert.rejects(adapter.setup.verifyCredentials(), /unified account.*classic Bitget accounts.*nothing was sent/);
  assert.equal(await adapter.mode(), "uta");
});

test("a lost settings answer does not decide the account model for good", async () => {
  let lose = true;
  const { adapter, ledger } = make({}, (fetch) => async (url, init) => {
    if (lose && url.includes("/v3/account/settings")) { lose = false; throw new TypeError("socket hang up"); }
    return fetch(url, init);
  });
  ledger.unified = true;
  assert.equal(await adapter.mode(), "classic");
  assert.equal(await adapter.mode(), "uta");
});

test("key permissions are read from Bitget's own codes", async () => {
  const { adapter, ledger } = make();
  const check = async (authorities) => { ledger.authorities = authorities; const c = await adapter.setup.verifyCredentials(); return [c.canTrade, c.canWithdraw]; };
  assert.deepEqual(await check(["coow", "cpow", "wtow"]), [true, false]);
  assert.deepEqual(await check(["coow", "cpow", "wwow"]), [true, true], "a key that can withdraw is called out");
  assert.deepEqual(await check(["coor", "cpor"]), [false, false], "a read-only key cannot trade");
  assert.deepEqual(await check(["something-new"]), [null, null], "an unknown list is not a promise");
});

test("demo requests carry paptrading and a signature over exactly what is sent", async () => {
  const sent = [];
  const { adapter, ledger } = await hedged({ demo: true }, (fetch) => (url, init) => { sent.push({ url, init }); return fetch(url, init); });
  await adapter.placeOrder(market());
  await adapter.setup.openOrders(SYMBOL);
  const signed = sent.filter(({ init }) => init.headers?.["ACCESS-SIGN"]);
  assert.ok(signed.length > 5);
  for (const { url, init } of signed) {
    const { pathname, search } = new URL(url);
    const h = init.headers;
    assert.equal(h.paptrading, "1", pathname);
    assert.equal(h["ACCESS-PASSPHRASE"], "pass");
    assert.equal(h["ACCESS-SIGN"], createHmac("sha256", "secret").update(`${h["ACCESS-TIMESTAMP"]}${init.method}${pathname}${search}${init.body ?? ""}`).digest("base64"));
  }
  const real = await hedged();
  assert.ok(real.ledger.headers.every(({ headers }) => headers.paptrading === undefined));
  assert.equal(ledger.position(SYMBOL, "long").size, 0.01);
});

test("asking for the settings the account already has is not refused while a position is open", async () => {
  const { adapter, ledger } = await hedged();
  await adapter.setup.setMarginMode(SYMBOL, "isolated");
  await adapter.placeOrder(market());
  await adapter.setup.setPositionMode("hedge");
  await adapter.setup.setMarginMode(SYMBOL, "isolated");
  await assert.rejects(adapter.setup.setMarginMode(SYMBOL, "cross"), /45117/);
  assert.equal(ledger.margin.get(SYMBOL), "isolated");
});

test("leverage follows a margin mode changed on Bitget since the last read", async () => {
  const { adapter, ledger } = await hedged();
  await adapter.setup.setLeverage(SYMBOL, 5);
  ledger.margin.set(SYMBOL, "isolated");
  await adapter.setup.setLeverage(SYMBOL, 7);
  assert.deepEqual(paths(ledger, "/api/v2/mix/account/set-leverage").map((q) => q.params.holdSide), [undefined, "long", "short"]);
});

test("closing sides are said the way a person reads them, partly filled orders included", async () => {
  const { adapter, ledger } = await hedged();
  ledger.place({ symbol: SYMBOL, side: "sell", positionSide: "long", tradeSide: "close", type: "limit", price: 60_000, qty: 0.01, clientId: "close-long" });
  ledger.place({ symbol: SYMBOL, side: "buy", positionSide: "long", tradeSide: "open", type: "limit", price: 40_000, qty: 0.02, filled: 0.01, avg: 40_000, clientId: "part" });
  const orders = await adapter.setup.openOrders(SYMBOL);
  const by = (id) => orders.find((o) => o.clientId === id);
  assert.equal(by("close-long").side, "sell");
  assert.equal(by("close-long").reduceOnly, true);
  assert.equal(by("part")?.side, "buy", "a partly filled order is still open");
  assert.equal(orders.length, 2);
});

test("more than one page of open orders is read, and the exchange's own trigger orders go with cancel-all", async () => {
  const { adapter, ledger } = await hedged();
  for (let i = 0; i < 130; i += 1) ledger.place({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "limit", price: 40_000, qty: 0.001, clientId: `g${i}` });
  const plan = (kind, id) => ledger.conditionals.set(id, { id, clientId: id, symbol: SYMBOL, kind, trigger: 45_000, holdSide: "long", status: "live", qty: 0.01, tradeSide: kind === "normal_plan" ? "open" : "close" });
  plan("normal_plan", "2000001"); plan("loss_plan", "2000002"); plan("pos_profit", "2000003");
  const orders = await adapter.setup.openOrders(SYMBOL);
  assert.equal(orders.length, 133);
  assert.equal(orders.find((o) => o.type === "normal_plan").reduceOnly, false, "it opens a trade");
  await adapter.setup.cancelAll(SYMBOL);
  assert.deepEqual(await adapter.setup.openOrders(SYMBOL), []);
  assert.ok([...ledger.conditionals.values()].every((a) => a.status === "cancelled"));
});

test("a stop is cancelled by its own plan type, and one Bitget would not cancel is not called gone", async () => {
  const { adapter, ledger } = await hedged();
  await adapter.placeOrder(market());
  const algoId = await adapter.conditionals.place(stop());
  await adapter.conditionals.cancel(stop(), { algoId });
  assert.equal(ledger.conditionals.get(algoId).status, "cancelled");
  const id = await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "long", qty: 0.005, triggerPrice: 45_000, clientId: "th-step" });
  ledger.refusePlanCancels = true;
  await assert.rejects(adapter.stepStops.cancel(SYMBOL, id), /still live/);
  ledger.refusePlanCancels = false;
  await adapter.stepStops.cancel(SYMBOL, id);
  await adapter.stepStops.cancel(SYMBOL, id); // twice is fine
  assert.equal((await adapter.stepStops.read(SYMBOL, "th-step")).state.status, "gone");
});

test("a stop whose order Bitget could not carry out reads as gone, so it is replaced", async () => {
  const { adapter, ledger } = await hedged();
  await adapter.placeOrder(market());
  const algoId = await adapter.conditionals.place(stop());
  ledger.conditionals.get(algoId).status = "fail_execute";
  assert.equal((await adapter.conditionals.read(stop(), { algoId })).state.status, "gone");
});

test("a triggered step stop reports the price it really traded at", async () => {
  const { adapter, ledger } = await hedged();
  await adapter.placeOrder(market());
  await adapter.stepStops.place({ symbol: SYMBOL, positionSide: "long", qty: 0.005, triggerPrice: 45_000, clientId: "th-step" });
  ledger.setMark(SYMBOL, 44_000); // falls straight through the trigger
  const read = await adapter.stepStops.read(SYMBOL, "th-step");
  assert.equal(read.state.status, "filled");
  assert.equal(read.state.filledBase, 0.005);
  assert.equal(read.state.avgPrice, 44_000);
});

test("a stop behind a page of newer ones is still found", async () => {
  const { adapter, ledger } = await hedged();
  await adapter.placeOrder(market());
  const algoId = await adapter.conditionals.place(stop());
  for (let i = 0; i < 120; i += 1) {
    const id = ledger.nextId();
    ledger.conditionals.set(id, { id, clientId: `x${i}`, symbol: SYMBOL, kind: "loss_plan", trigger: 44_000, holdSide: "long", status: "live", qty: 0.001 });
  }
  assert.equal((await adapter.conditionals.read(stop(), { algoId }))?.algoId, algoId);
});

test("order history never reaches past what Bitget answers, by order id or by our own id", async () => {
  const { adapter, ledger } = await hedged();
  const { orderId } = await adapter.placeOrder(market());
  ledger.orders.get(orderId).archived = true; // no longer on the detail read
  assert.equal((await adapter.getOrder(SYMBOL, orderId)).status, "filled");
  assert.equal((await adapter.getOrderByClientId(SYMBOL, "TR0-en-one")).orderId, orderId, "an order still in the history is not absent");
  assert.equal(await adapter.getOrderByClientId(SYMBOL, "TR0-en-never"), null);
  assert.equal(await adapter.getOrder(SYMBOL, "999"), null);
});

test("closed trades since long ago ask for the most Bitget gives, not for a refusal", async () => {
  const { adapter, ledger } = await hedged();
  await adapter.placeOrder(market());
  ledger.setMark(SYMBOL, MARK + 100);
  await adapter.placeOrder(market({ side: "sell", reduceOnly: true, closing: true, clientId: "TR0-cl-one" }));
  assert.equal((await adapter.closedTrades(Date.now() - 200 * DAY)).length, 1);
});

test("a bot entry is read back though Bitget's order rows name no product type", async () => {
  const { adapter } = await hedged();
  const { orderId } = await adapter.placeOrder(market({ exactOrderId: true }));
  const owner = { clientId: "TR0-en-one", side: "buy", leg: "long" };
  assert.equal((await adapter.getOrder(SYMBOL, orderId, owner)).positionExecution.base, "0.01");
  assert.equal((await adapter.getOrderByClientId(SYMBOL, "TR0-en-one", owner)).orderId, orderId);
});

test("a success status with nothing in it leaves an order unknown, not refused", async () => {
  const { adapter } = await hedged({}, (fetch) => async (url, init) => {
    const answer = await fetch(url, init);
    return url.endsWith("/place-order") ? new Response("", { status: 200 }) : answer;
  });
  await assert.rejects(adapter.placeOrder(market()), (error) => error.outcome === "ambiguous");
  assert.ok(await adapter.getOrderByClientId(SYMBOL, "TR0-en-one"), "and it is found by its id");
});

test("two first reads at once both get the pair's rules", async () => {
  const { adapter } = make();
  const [a, b] = await Promise.all([adapter.marketRules(SYMBOL), adapter.marketRules(SYMBOL)]);
  assert.ok(a && b, "the second read waits for the list instead of finding it empty");
});
