// A size typed off the pair's step is rounded down in the order preview and
// shown, on every exchange whose adapter refuses off-grid numbers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { stageNumber, VENUE_NUMBER_POLICY } from "../src/execution/service.ts";

for (const venue of ["binance", "bitget", "bitunix", "weex", "aster"]) {
  test(`${venue}: a typed size off the step rounds down and says so`, () => {
    assert.equal(VENUE_NUMBER_POLICY[venue], "grid-assert");
    const staged = stageNumber({ venue, value: 0.0105, what: "quantity", symbol: "BTCUSDT", step: 0.001, stepText: "0.001" });
    assert.equal(staged.text, "0.01");
    assert.equal(staged.changed, true);
    assert.match(staged.note, /rounded to 0\.01/);
  });

  test(`${venue}: a size already on the step is unchanged`, () => {
    const staged = stageNumber({ venue, value: 0.012, what: "quantity", symbol: "BTCUSDT", step: 0.001, stepText: "0.001" });
    assert.equal(staged.text, "0.012");
    assert.equal(staged.changed, false);
  });

  test(`${venue}: a size under one step is refused, not sent as zero`, () => {
    assert.throws(() => stageNumber({ venue, value: 0.0004, what: "quantity", symbol: "BTCUSDT", step: 0.001, stepText: "0.001" }), /smaller than one/);
  });
}

test("a typed price rounds to the nearest tick", () => {
  const staged = stageNumber({ venue: "bitget", value: 50_000.07, what: "price", symbol: "BTCUSDT", step: 0.1, stepText: "0.1" });
  assert.equal(staged.text, "50000.1");
});
