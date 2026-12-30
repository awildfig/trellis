import assert from "node:assert/strict";
import { test } from "node:test";
import { BinanceVenue } from "../src/execution/binance.ts";
import { finalPositionFill, positionFillProven, samePositionFill } from "../src/execution/position-entry.ts";

const symbol = "PAPERUSDT";
const orderId = "928374650000000001";
const clientId = "synthetic-entry";
const position = { clientId, side: "buy", leg: "long" };
const row = { symbol, clientOrderId: clientId, side: "BUY", positionSide: "LONG", status: "FILLED",
  origQty: "1", executedQty: "0.300", avgPrice: "96", cumQuote: "28.80" };

function fixture(values, replace = (text) => text) {
  return new BinanceVenue("synthetic", "synthetic", {
    baseUrl: "http://127.0.0.1",
    fetch: async (url, input) => {
      const request = new URL(url);
      assert.equal(input.method, "GET");
      assert.equal(request.pathname, "/fapi/v1/order");
      assert.equal(request.searchParams.get("symbol"), symbol);
      assert.ok(request.searchParams.get("orderId") === orderId ||
        request.searchParams.get("origClientOrderId") === clientId);
      return new Response(replace(JSON.stringify({ orderId, ...values })));
    },
  });
}

test("regular bot fill reads preserve long IDs and compare decimal execution exactly", async () => {
  const wireNumber = (text) => text.replace(`"${orderId}"`, orderId);
  const client = fixture({ ...row, cumQuote: undefined }, wireNumber);
  const pinned = fixture({ ...row, avgPrice: undefined }, wireNumber);
  const found = await client.getOrderByClientId(symbol, clientId, position);
  assert.equal(found.orderId, orderId);
  const derived = finalPositionFill(found.state, 1, "binance");
  const supplied = finalPositionFill(await pinned.getOrder(symbol, orderId, position), 1, "binance");
  assert.equal(derived.quote, 28.8);
  assert.equal(supplied.quote, 28.8);
  assert.ok(samePositionFill(derived, supplied));
});

for (const [label, amounts] of [
  ["the average is rounded", { executedQty: "0.300", avgPrice: "96.12", cumQuote: "28.837" }],
  ["the quote rounds half up at its stated precision", { executedQty: "0.003", avgPrice: "96.125", cumQuote: "0.28838" }],
]) {
  test(`Binance preserves exact wire amounts when ${label}`, async () => {
    const parser = fixture({ ...row, ...amounts });
    const client = finalPositionFill((await parser.getOrderByClientId(symbol, clientId, position)).state, 1, "binance");
    const pinned = finalPositionFill(await parser.getOrder(symbol, orderId, position), 1, "binance");
    assert.deepEqual(pinned.execution, { base: amounts.executedQty, quote: amounts.cumQuote, average: amounts.avgPrice });
    assert.equal(pinned.quote, Number(amounts.cumQuote));
    assert.ok(positionFillProven("binance", pinned), "the saved receipt has the same valuation proof as the wire read");
    assert.ok(samePositionFill(client, pinned));
  });
}

test("Binance refuses a quote outside the exact decimal rounding bounds", async () => {
  const parser = fixture({ ...row, avgPrice: "96.12", cumQuote: "28.838" });
  await assert.rejects(parser.getOrder(symbol, orderId, position), /execution quote/);
  await assert.rejects(parser.getOrderByClientId(symbol, clientId, position), /execution quote/);
});

test("wire digits below floating-point resolution can still contradict a fill", async () => {
  const parser = fixture(row, (text) => text.replace('"28.80"', "28.800000000000000001"));
  await assert.rejects(parser.getOrder(symbol, orderId, position), /execution quote/);
  await assert.rejects(parser.getOrderByClientId(symbol, clientId, position), /execution quote/);
  assert.equal((await parser.getOrder(symbol, orderId)).filledQuote, 28.8);
});

test("a reread to replace a legacy final receipt must explicitly echo the original leg", async () => {
  const missing = fixture({ ...row, positionSide: undefined });
  const legacy = { ...position, requireLeg: true };
  assert.equal((await missing.getOrder(symbol, orderId, position)).status, "filled");
  await assert.rejects(missing.getOrder(symbol, orderId, legacy), /original bot entry identity/);
  assert.equal((await fixture(row).getOrder(symbol, orderId, legacy)).status, "filled");
});

for (const [field, same, conflict] of [
  ["orderId", orderId, "another-order"],
  ["symbol", symbol, "OTHERUSDT"],
  ["clientOrderId", clientId, "other-client"],
  ["side", "BUY", "SELL"],
  ["positionSide", "LONG", "SHORT"],
  ["status", "FILLED", "NEW"],
  ["origQty", "1", "2"],
  ["executedQty", "0.300", "0.1"],
  ["cumQuote", "28.80", "8.80"],
  ["avgPrice", "96", "97"],
]) {
  test(`raw bot reads reject repeated ${field}, including escaped names and reversed values`, async () => {
    const plain = `"${field}":${JSON.stringify(same)}`;
    const second = `"\\u${field.charCodeAt(0).toString(16).padStart(4, "0")}${field.slice(1)}"`;
    for (const added of [
      `${plain},"${field}":${JSON.stringify(same)}`,
      `${second}:${JSON.stringify(conflict)},${plain}`,
      `${plain},${second}:${JSON.stringify(conflict)}`,
    ]) {
      const parser = fixture(row, (text) => text.replace(plain, added));
      await assert.rejects(parser.getOrder(symbol, orderId, position), /repeats/);
      await assert.rejects(parser.getOrderByClientId(symbol, clientId, position), /repeats/);
    }
  });
}

test("a generic read still collapses duplicate bot-only fields and preserves the exact numeric ID", async () => {
  const parser = fixture(row, (text) => text.replace(`"${orderId}"`, orderId)
    .replace(`"clientOrderId":"${clientId}"`, `"clientOrderId":"ignored","clientOrderId":"${clientId}"`));
  assert.equal((await parser.getOrder(symbol, orderId)).status, "filled");
  assert.equal((await parser.getOrderByClientId(symbol, clientId)).orderId, orderId);
});

for (const [label, patch] of [
  ["wrong symbol", { symbol: "OTHERUSDT" }],
  ["wrong side", { side: "SELL" }],
  ["wrong leg", { positionSide: "SHORT" }],
  ["missing client", { clientOrderId: undefined }],
  ["wrong client", { clientOrderId: "unrelated" }],
  ["nonstrings", { clientOrderId: 42 }],
  ["conflicting aliases", { origClientOrderId: "unrelated" }],
  ["fill without an explicit quantity", { executedQty: undefined }],
  ["malformed quote", { cumQuote: "?" }],
  ["negative average", { avgPrice: "-96" }],
  ["zero quote on a fill", { cumQuote: "0" }],
]) {
  test(`regular bot client and pinned reads reject ${label}`, async () => {
    const parser = fixture({ ...row, ...patch });
    await assert.rejects(parser.getOrderByClientId(symbol, clientId, position));
    await assert.rejects(parser.getOrder(symbol, orderId, position));
  });
}
