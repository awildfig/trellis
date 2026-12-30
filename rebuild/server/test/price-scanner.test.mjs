import assert from "node:assert/strict";
import test from "node:test";
import { scanPrices } from "../src/domain/price-scanner.ts";
import { AVERAGING_DEFAULT, applyAveragingDraft, validateAveraging } from "../src/domain/averaging-bot.ts";
import { createStartGate, memorySignalStore } from "../src/runtime/start-gate.ts";

const step = 300_000;
const baseline = [9, 8, 7, 8, 9, 10, 9].map((l, i) => ({ t: i * step, o: l + 2, h: l + 3, l, c: l + 2, v: 10 }));
const reclaim = [...baseline, { t: 7 * step, o: 9, h: 10, l: 6, c: 8, v: 10 }];
const fade = reclaim.map((row) => ({ ...row, o: 20 - row.o, h: 20 - row.l, l: 20 - row.h, c: 20 - row.c }));

test("scanners wait for a closed candle with a confirmed pivot and reject gaps", () => {
  assert.equal(scanPrices("qfl", reclaim, 5, 8 * step - 1).signal, false);
  const support = scanPrices("qfl", reclaim, 5, 8 * step);
  assert.equal(support.level, 7);
  assert.equal(support.signal, true);
  assert.equal(scanPrices("resistance", fade, 5, 8 * step).signal, true);
  assert.equal(scanPrices("qfl", reclaim.filter((_, i) => i !== 4), 5, 8 * step).at, null);
});

test("the bot start gate consumes a scanner candle once, including across restart", async () => {
  const settings = applyAveragingDraft(AVERAGING_DEFAULT, { symbol: "BTCUSDT", side: "long", startWhen: "qfl", scannerTimeframe: "5m" });
  assert.equal(validateAveraging(settings).length, 0);
  assert.ok(validateAveraging({ ...settings, side: "short" }).some((p) => p.path === "side"));
  const bot = { id: "scanner", settings };
  let lastTrade;
  const makeGate = () => createStartGate({ settings: () => ({}), bars: async () => reclaim, signals: memorySignalStore(), lastTradeAt: () => lastTrade });
  assert.equal(await makeGate().allows(bot, 8 * step), true);
  lastTrade = 8 * step + 10;
  assert.equal(await makeGate().allows(bot, 8 * step + 20), false);
});
