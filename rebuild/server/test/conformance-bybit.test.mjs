import assert from "node:assert/strict";
import { test } from "node:test";
import { SYMBOL } from "./conformance/ledger.mjs";
import { BybitVenue } from "../src/execution/bybit.ts";
import { fakeBybit } from "./conformance/fake-bybit.mjs";
import { runConformance } from "./conformance/suite.mjs";

runConformance("Bybit", () => {
  const { ledger, fetch } = fakeBybit();
  return { ledger, adapter: new BybitVenue("key", "secret", { baseUrl: "http://fake.bybit", fetch }) };
});

test("Bybit: refuses a whole-position stop when the position is not the confirmed size", async () => {
  const { ledger, fetch } = fakeBybit();
  const adapter = new BybitVenue("key", "secret", { baseUrl: "http://fake.bybit", fetch });
  await adapter.setup.setPositionMode("hedge");
  await adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 1, clientId: "size-check-1" });
  const before = ledger.requests.filter((r) => r.path === "/v5/position/trading-stop").length;
  await assert.rejects(adapter.conditionals.place({ symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: "s1", triggerPrice: 47_500, qty: 0.01 }),
    (error) => error.notAttempted === true);
  assert.equal(ledger.requests.filter((r) => r.path === "/v5/position/trading-stop").length, before);
});

test("Bybit: on a one-way account a stop for a long never touches a short", async () => {
  const { ledger, fetch } = fakeBybit();
  const adapter = new BybitVenue("key", "secret", { baseUrl: "http://fake.bybit", fetch });
  ledger.positionMode = "one-way";
  ledger.place({ symbol: SYMBOL, clientId: "short-1", side: "sell", positionSide: "short", type: "market", qty: 0.01 });
  await assert.rejects(adapter.conditionals.place({ symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: "s2", triggerPrice: 47_500, qty: 0.01 }),
    (error) => error.notAttempted === true);
  assert.equal(ledger.requests.filter((r) => r.path === "/v5/position/trading-stop").length, 0);
});
