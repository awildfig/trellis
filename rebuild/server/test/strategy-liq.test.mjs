// Liquidation indicators (liq_*) in strategy rules: they read the forced
// closes the liquidation feed has heard for the pair over the last N minutes.
import test from "node:test";
import assert from "node:assert/strict";
import { validateStrategy, prepare, readCondition, sideMet, timeframesOf, describeCondition } from "../src/domain/strategy.ts";
import { liqReading } from "../src/domain/liq-rules.ts";
import { createStartGate, memorySignalStore } from "../src/runtime/start-gate.ts";

const NOW = Date.UTC(2026, 11, 21, 12, 0);
const MIN = 60_000;
const close = (minsAgo, sizeUsd, side = "long", symbol = "BTCUSDT") => ({ symbol, side, sizeUsd, ts: NOW - minsAgo * MIN });
const TAPE = [close(1, 60_000), close(2, 30_000, "short"), close(3, 20_000), close(7, 10_000), close(1, 1e9, "long", "ETHUSDT")];

test("each liquidation reading over its window, on its own pair only", () => {
  assert.equal(liqReading("liq_volume", TAPE, "BTCUSDT", NOW, 5), 110_000);
  assert.equal(liqReading("liq_count", TAPE, "BTCUSDT", NOW, 5), 3);
  assert.equal(liqReading("liq_max", TAPE, "BTCUSDT", NOW, 5), 60_000);
  // 80k of longs against 30k of shorts.
  assert.ok(Math.abs(liqReading("liq_imbalance", TAPE, "BTCUSDT", NOW, 5) - ((80 - 30) / 110) * 100) < 1e-9);
  // 110k now against 10k in the five minutes before.
  assert.equal(liqReading("liq_pace", TAPE, "BTCUSDT", NOW, 5), 11);
  assert.ok(Number.isNaN(liqReading("liq_imbalance", [], "BTCUSDT", NOW, 5)), "no prints, no direction");
  assert.equal(liqReading("liq_pace", [close(1, 5)], "BTCUSDT", NOW, 5), 99, "a burst from nothing is capped");
});

const DEF = { long: [{ conditions: [
  { ind: "liq_volume", tf: "1m", op: "gt", value: 100_000, params: { windowMin: 5 } },
  { ind: "liq_imbalance", tf: "1m", op: "gt", value: 30 },
] }] };

test("a strategy with liquidation rules saves, reads no candles, and is met on the feed", () => {
  const checked = validateStrategy(DEF);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const groups = checked.def.long;
  assert.deepEqual(timeframesOf(groups), [], "no candles are read for liquidation rules");
  assert.equal(describeCondition(groups[0].conditions[0]), "Liquidation volume over 5 min is above 100000");
  const fed = prepare(groups, {}, { prints: TAPE, symbol: "BTCUSDT" });
  assert.equal(sideMet(groups, fed, NOW), true);
  assert.equal(readCondition(groups[0].conditions[0], fed, NOW).value, 110_000);
  // Ten minutes later the window is empty.
  assert.equal(sideMet(groups, fed, NOW + 10 * MIN), false);
  // No feed: never met, no value.
  const off = prepare(groups, {}, null);
  assert.equal(sideMet(groups, off, NOW), false);
  assert.equal(readCondition(groups[0].conditions[0], off, NOW).value, null);
});

test("crossing a liquidation level compares with one minute before", () => {
  const groups = validateStrategy({ long: [{ conditions: [{ ind: "liq_count", tf: "1m", op: "cross_up", value: 2, params: { windowMin: 5 } }] }] }).def.long;
  const fed = prepare(groups, {}, { prints: [close(0.5, 1), close(1.5, 1), close(2, 1)], symbol: "BTCUSDT" });
  assert.equal(sideMet(groups, fed, NOW), true, "2 a minute ago, 3 now");
  assert.equal(sideMet(groups, fed, NOW + 6 * MIN), false);
});

test("the start gate opens a rules bot on liquidation rules, and says so when the feed is off", async () => {
  const doc = { strategies: { flush: { name: "Flush", def: validateStrategy(DEF).def, updatedAt: 1 } } };
  const bot = { id: "b1", running: true, hasTrade: false, settings: { symbol: "BTCUSDT", category: "linear", side: "long", startWhen: "rules", strategyId: "flush" } };
  const fed = createStartGate({ settings: () => doc, signals: memorySignalStore(), bars: async () => { throw new Error("no candles needed"); },
    liquidations: () => ({ live: () => true, recent: () => TAPE }) });
  assert.equal(await fed.allows(bot, NOW), true);
  assert.equal(fed.reading("b1").error, null);
  assert.equal(fed.reading("b1").conditions.length, 2);

  const off = createStartGate({ settings: () => doc, signals: memorySignalStore(), bars: async () => [], liquidations: () => null });
  assert.equal(await off.allows(bot, NOW), false);
  assert.match(off.reading("b1").error, /liquidation feed is switched off/);
});
