/**
 * Averaging bots: the ready-made bots share one set of settings, the replay follows
 * its rules on known candles, backfill pages Bybit's candles and caches them,
 * and the routes create, switch and delete through the bot machine.
 *
 * `node --experimental-strip-types test/averaging-bot.test.mjs` from `rebuild/server`.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AVERAGERS } from "./averagers.mjs";

import { AVERAGING_DEFAULT, STARTERS, applyAveragingDraft, averagingAtrPct, backtest, ladder, marginShares, summariseAveraging, validateAveraging } from "../src/domain/averaging-bot.ts";
import { strategyById, validateStrategy } from "../src/domain/strategy.ts";
import { backfill, bybitCandles } from "../src/runtime/backfill.ts";
import { routes } from "../src/http/routes/averaging.ts";
import { routes as opsRoutes } from "../src/http/routes/ops-extra.ts";
import { startBotRunner } from "../src/runtime/bot-runner.ts";
import { memoryDealStore } from "../src/runtime/deal-manager.ts";
import { seedSettings } from "../src/state/store.ts";

const CTX = "env:futures";
const M15 = 15 * 60_000;


function scratch(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-averaging-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "trellis.json");
}

const candle = (i, o, h, l, c) => ({ t: Date.UTC(2026, 0, 1) + i * M15, o, h, l, c });

test("the saved bot's ATR preview uses the same closed candle plan as its runner", async () => {
  const settings = seedSettings();
  settings.contexts[CTX].averagingBots = { atr: { settings: { ...AVERAGING_DEFAULT, symbol: "BTCUSDT", orders: 3, activeOrders: 2,
    averagingMode: "atr", atrLength: 3, targetMode: "atr" } } };
  const route = opsRoutes.find(({ path }) => path === "/api/dca/atr-preview");
  const rc = { url: new URL(`http://localhost/api/dca/atr-preview?ctx=${CTX}&id=atr`) };
  const bars = async (symbol, category, minutes, from, now) => {
    assert.deepEqual([symbol, category, minutes], ["BTCUSDT", "linear", 60]);
    const hour = 3_600_000;
    const close = Math.floor(now / hour) * hour;
    return [4, 3, 2, 1].map((age) => ({ t: close - age * hour, o: 100, h: 101, l: 99, c: 100, v: 1 }));
  };
  const response = await route.handle(rc, { settings, bars });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { ok: true, symbol: "BTCUSDT", atrPct: 2, targetPct: 4, steps: [2, 4] });
  assert.equal((await route.handle(rc, { settings, bars: async () => [] })).status, 409);
});

test("every ready-made bot trades both ways on the built-in strategy, at 1x, with a stop", () => {
  assert.deepEqual(STARTERS.map((s) => s.settings.symbol), ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"]);
  for (const { id, settings: s } of STARTERS) {
    assert.deepEqual(validateAveraging(s), [], id);
    assert.deepEqual([s.side, s.startWhen, s.leverage, s.orders, s.stopPct, s.stopType], ["both", "rules", 1, 1, 4, "market"], id);
    // One set of settings for every coin: nothing is tuned to one coin's past.
    assert.deepEqual({ ...s, symbol: "" }, { ...STARTERS[0].settings, symbol: "" }, id);
    const strategy = strategyById({}, s.strategyId);
    assert.ok(strategy.def.long.length && strategy.def.short.length, id);
    assert.equal(validateStrategy(strategy.def).ok, true, id);
  }
});

test("both ways needs a strategy to give the direction", () => {
  const s = { ...STARTERS[0].settings, startWhen: "now" };
  assert.ok(validateAveraging(s).some((p) => p.path === "side"));
});

test("a two-way replay buys and sells short as it is told, one trade at a time", () => {
  const s = { ...STARTERS[0].settings, trailingTpPct: 0, tpPct: 5, stopPct: 4, cooldownSec: 0 };
  const candles = [candle(0, 100, 106, 100, 105), candle(1, 105, 105, 99, 99), candle(2, 99, 99, 99, 99)];
  const r = backtest(s, candles, 15, (i) => ["long", "short", null][i]);
  assert.equal(r.trades, 2);
  assert.equal(r.wins, 2);
  assert.ok(r.returnPct > 4.8 && r.returnPct < 5.1, String(r.returnPct));
  assert.equal(backtest(s, candles, 15).trades, 0, "without a direction it opens nothing");
});

test("funding is paid by a long and received by a short, only while a trade is open", () => {
  const s = { ...STARTERS[0].settings, side: "long", startWhen: "now", tpPct: 50, trailingTpPct: 0 };
  const flat = Array.from({ length: 10 }, (_, i) => candle(i, 100, 100, 100, 100));
  const funding = [{ t: flat[0].t, rate: 0.01 }, { t: flat[4].t, rate: 0.01 }, { t: flat[9].t + M15 * 5, rate: 0.01 }];
  const none = backtest(s, flat, 15);
  assert.equal(none.fundingPct, null);
  const long = backtest(s, flat, 15, undefined, funding);
  assert.equal(long.fundingPct, 0.5, "half the balance at 1%, once");
  assert.ok(Math.abs(none.returnPct - long.returnPct - 0.5) < 0.011);
  assert.equal(backtest({ ...s, side: "short" }, flat, 15, undefined, funding).fundingPct, -0.5);
});

test("the replay moves the final exit for paid and received funding, with the configured fallback", () => {
  const fixed = { ...AVERAGING_DEFAULT, symbol: "SOLUSDT", side: "long", orders: 1, firstOrderPct: 10, leverage: 1,
    tpPct: 4, stopPct: 10, trailingTpPct: 0, maxTrades: 1 };
  const adjust = { ...fixed, fundingOffset: "actual" };
  const candles = [candle(0, 100, 100, 100, 100), candle(1, 100, 104.5, 100, 104), candle(2, 104, 106, 104, 106)];
  const charge = [{ t: candles[1].t, rate: .01 }];
  assert.equal(backtest(fixed, candles.slice(0, 2), 15, undefined, charge).trades, 1);
  assert.equal(backtest(adjust, candles.slice(0, 2), 15, undefined, charge).trades, 0);
  assert.equal(backtest(adjust, candles, 15, undefined, charge).returnPct, .39);
  assert.deepEqual(backtest(adjust, candles, 15), backtest(fixed, candles, 15));

  const flat = [candle(0, 100, 103.5, 100, 103.5), candle(1, 103.5, 103.5, 103.5, 103.5)];
  const credit = [{ t: flat[1].t, rate: -.01 }];
  assert.equal(backtest(fixed, flat, 15, undefined, credit).trades, 0);
  assert.equal(backtest(adjust, flat, 15, undefined, credit).trades, 1);
});

test("the ladder and order sizes grow as described", () => {
  const s = { ...AVERAGERS[0].settings, orders: 4, priceStepPct: 1, priceStepScale: 2, amountScale: 1.5 };
  assert.deepEqual(ladder(s), [0, 1, 3, 7]);
  assert.deepEqual(marginShares(s), [10, 15, 22.5, 33.75]);
  const summary = summariseAveraging(AVERAGERS[0].settings);
  assert.equal(summary.hasStop, false);
  assert.equal(summary.ordersAffordable, 10);
});

test("a dip fills an averaging order and the bounce takes profit from the lower average", () => {
  const s = { ...AVERAGERS[2].settings, leverage: 1, firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 2, priceStepScale: 1, tpPct: 1, stopType: "market" };
  const candles = [
    candle(0, 100, 100.2, 99.5, 99.8),  // opens at 100
    candle(1, 99.8, 99.9, 97.9, 98.2),  // fills the 98 order; average 99
    candle(2, 98.2, 100.1, 98.1, 100),  // reaches 99.99 target
    candle(3, 100, 100.1, 99.9, 100),   // a new trade opens at 100
  ];
  const r = backtest(s, candles, 15);
  assert.equal(r.trades, 1);
  assert.equal(r.wins, 1);
  assert.equal(r.mostOrdersUsed, 2);
  assert.ok(r.returnPct > 0.15 && r.returnPct < 0.2, String(r.returnPct));
  assert.equal(r.openAtEnd.orders, 1);
});

test("a stop closes the trade when it is set", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, orders: 1, stopPct: 3 };
  const r = backtest(s, [candle(0, 100, 100, 99, 99.5), candle(1, 99.5, 99.6, 96, 96.5)], 15);
  assert.equal(r.stops, 1);
  assert.equal(r.trades, 1);
});

test("split settings go through the builder, preserve legacy defaults and require ordered levels and a remainder", () => {
  const draft = applyAveragingDraft(AVERAGING_DEFAULT, { targets: "3", tpPct: 4, tp1Pct: 1, tp1Share: 40, tp2Pct: 2, tp2Share: 30 });
  assert.deepEqual(validateAveraging(draft), []);
  assert.match(summariseAveraging(draft).sentences.join(" "), /1%.*40%/);
  assert.ok(validateAveraging({ ...draft, tp2Pct: 1, tp2Share: 60 }).some((problem) => problem.path === "tp2Pct"));
  assert.ok(validateAveraging({ ...draft, tp2Share: 60 }).some((problem) => problem.path === "targets"));
  assert.equal(applyAveragingDraft(AVERAGING_DEFAULT, {}).targets, "1");
});

test("replay books partial exits at their own prices and leaves only the remainder for a stop", () => {
  const settings = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, orders: 1, stopPct: 3, tpPct: 4,
    trailingTpPct: 0, targets: "2", tp1Pct: 2, tp1Share: 50, maxTrades: 1 };
  const reach = [candle(0, 100, 100, 100, 100), candle(1, 100, 104.5, 100, 104)];
  const split = backtest(settings, reach, 15);
  assert.equal(split.trades, 1);
  assert.equal(split.wins, 1);
  assert.equal(split.returnPct, .29, "half at 102 and half at 104 less entry and exit fees");
  const reverse = backtest(settings, [candle(0, 100, 100, 100, 100), candle(1, 100, 102.5, 100, 102), candle(2, 102, 102, 96, 96)], 15);
  assert.equal(reverse.trades, 1);
  assert.equal(reverse.stops, 1);
  assert.equal(reverse.returnPct, -.06, "half at 102, half at the 97 stop, less fees");
  const tightened = backtest({ ...settings, splitBreakEven: "first", splitBreakEvenOffsetPct: .12 },
    [candle(0, 100, 100, 100, 100), candle(1, 100, 102.5, 100, 102), candle(2, 102, 102, 96, 96)], 15);
  assert.equal(tightened.stops, 1);
  assert.equal(tightened.returnPct, .1, "half at 102 and half at the moved stop, less fees");
});

test("custom and timed entries use the same ladder rules in the builder and replay", () => {
  const draft = applyAveragingDraft(AVERAGING_DEFAULT, { averagingMode: "custom", orders: 3, activeOrders: 2, customStepPcts: "1, 7" });
  assert.deepEqual(validateAveraging(draft), []);
  assert.deepEqual(ladder(draft), [0, 1, 7]);
  assert.ok(validateAveraging({ ...draft, customStepPcts: "2, 1" }).some((problem) => problem.path === "customStepPcts"));
  const settings = { ...draft, stopPct: 10, tpPct: 10, firstOrderPct: 10, leverage: 1, amountScale: 1 };
  const candles = [candle(0, 100, 100, 99.5, 100), candle(1, 100, 100, 98, 100), candle(2, 100, 100, 98, 100)];
  assert.equal(backtest(settings, candles, 15).openAtEnd.orders, 2, "only the 1% custom price level was reached");
  const timed = { ...settings, averagingMode: "timed", stepEverySec: 1800 };
  assert.equal(backtest(timed, candles.slice(0, 2), 15).openAtEnd.orders, 1);
  assert.equal(backtest(timed, candles, 15).openAtEnd.orders, 2);
  assert.ok(validateAveraging({ ...timed, stepEverySec: 0 }).some((problem) => problem.path === "stepEverySec"));
});

test("ATR price steps and final targets use only contiguous, completed hourly candles", () => {
  const draft = applyAveragingDraft(AVERAGING_DEFAULT, { averagingMode: "atr", atrStepMult: 1.5,
    targetMode: "atr", atrTargetMult: 2, atrLength: 3, orders: 2, activeOrders: 1, trailingTpPct: 0, maxTrades: 1 });
  assert.deepEqual(validateAveraging(draft), []);
  const hour = 60 * 60_000;
  const history = Array.from({ length: 4 }, (_, index) => ({ t: index * hour, o: 100, h: 101, l: 99, c: 100 }));
  const move = { t: 4 * hour, o: 100, h: 104.5, l: 100, c: 104 };
  assert.equal(averagingAtrPct(history, 3, 4 * hour), 2);
  assert.deepEqual(ladder(draft, 2), [0, 3]);
  assert.equal(averagingAtrPct([...history, move], 3, 4 * hour), null);
  assert.equal(averagingAtrPct(history.filter(({ t }) => t !== hour), 3, 4 * hour), null);
  assert.equal(backtest(draft, history, 60).openAtEnd, null);
  assert.equal(backtest(draft, [...history, move], 60).trades, 1);
  assert.equal(backtest(draft, [history[0], history[2], history[3], move], 60).trades, 0);
});

test("isolated leverage is force-closed past its margin", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 2, orders: 1 };
  const r = backtest(s, [candle(0, 100, 100, 99, 99.5), candle(1, 99.5, 99.6, 40, 45)], 15);
  assert.equal(r.liquidations, 1);
  assert.ok(Math.abs(r.returnPct + 10.06) < 0.1, String(r.returnPct));
});

test("a forced close met before a deeper averaging order ends the trade", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 3, firstOrderPct: 10, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 50, priceStepScale: 1, tpPct: 1 };
  const r = backtest(s, [candle(0, 100, 101, 49, 100)], 15);
  assert.equal(r.liquidations, 1);
  assert.equal(r.mostOrdersUsed, 1);
  assert.ok(r.returnPct < -9, String(r.returnPct));
});

test("the dip inside a candle that ends at the target still counts", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, orders: 1, tpPct: 1 };
  const r = backtest(s, [candle(0, 100, 101, 50, 101)], 15);
  assert.equal(r.wins, 1);
  assert.ok(r.maxDrawdownPct >= 4.9, String(r.maxDrawdownPct));
  assert.ok(r.maxMarginUsedPct > 9, String(r.maxMarginUsedPct));
});

test("an averaging order with no money left drops out and the forced close still counts", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 3, firstOrderPct: 60, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 10, priceStepScale: 1, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 101, 49, 100)], 15);
  assert.equal(r.liquidations, 1);
  assert.equal(r.wins, 0);
  assert.equal(r.mostOrdersUsed, 1);
  assert.ok(r.returnPct < -50, String(r.returnPct));
});

test("an armed trailing exit is met before a forced close further down", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 3, firstOrderPct: 10, orders: 1, tpPct: 1, trailingTpPct: 0.4 };
  const r = backtest(s, [candle(0, 100, 110, 100, 110), candle(1, 110, 110, 60, 100)], 15);
  assert.equal(r.liquidations, 0);
  assert.equal(r.wins, 1);
  assert.ok(r.returnPct > 2.5, String(r.returnPct));
});

test("a 1x coin-margined long is still closed out at about half its entry", () => {
  const btc = { ...AVERAGERS.find((x) => x.id === "btc-long").settings, symbol: "BTCUSD", category: "inverse" };
  const s = { ...btc, leverage: 1, orders: 1, firstOrderPct: 60, trailingEntryPct: 0, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 101, 10, 100)], 15);
  assert.equal(r.liquidations, 1);
  assert.equal(r.wins, 0);
});

test("a trailing exit armed at the high is met on the way back to the close", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 3, firstOrderPct: 10, orders: 1, tpPct: 1, trailingTpPct: 0.4 };
  const r = backtest(s, [candle(0, 100, 110, 100, 100)], 15);
  assert.equal(r.wins, 1);
  assert.equal(r.openAtEnd, null);
});

test("cross margin is closed out when the account runs out", () => {
  const s = { ...AVERAGERS[0].settings, marginMode: "cross", leverage: 3, firstOrderPct: 60, orders: 1, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 101, 1, 100)], 15);
  assert.equal(r.liquidations, 1);
  assert.equal(r.wins, 0);
  assert.ok(r.returnPct <= -99 && r.returnPct > -100.1, String(r.returnPct));
});

test("a trailing entry buys on the bounce, so a forced close on the way down comes first", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 3, firstOrderPct: 10, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 30, priceStepScale: 1, trailingEntryPct: 10, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 101, 65, 100)], 15);
  assert.equal(r.liquidations, 1);
  assert.equal(r.mostOrdersUsed, 1);
});

test("a trailing entry fills at the bounce from the low", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 5, priceStepScale: 1, trailingEntryPct: 1, tpPct: 50, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 100, 90, 92)], 15);
  assert.equal(r.openAtEnd.orders, 2);
});

test("a short can average more than 100% above its entry", () => {
  const s = { ...AVERAGERS[0].settings, side: "short", leverage: 1, firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 50, priceStepScale: 1, trailingEntryPct: 0, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 210, 99, 100)], 15);
  assert.equal(r.mostOrdersUsed, 3);
});

test("a stop-limit sells at the trigger on a smooth fall, not at its limit", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, orders: 1, stopPct: 3, stopType: "limit", stopLimitPct: 10, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 100, 96, 98)], 15);
  assert.equal(r.stops, 1);
  assert.ok(r.returnPct > -0.4 && r.returnPct < -0.25, String(r.returnPct));
});

test("a stop-limit jumped past rests until the price comes back to it", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, orders: 1, stopPct: 3, stopType: "limit", stopLimitPct: 1, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 100, 99.5, 99.5), candle(1, 90, 91, 89, 90), candle(2, 90, 96.5, 90, 95)], 15);
  assert.equal(r.stops, 1);
  assert.equal(r.trades, 1);
  assert.ok(r.returnPct < -0.4 && r.returnPct > -0.5, String(r.returnPct));
});

test("the target met on the way up comes before a trailing entry's bounce", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 1, priceStepScale: 1, trailingEntryPct: 10, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 110, 95, 100)], 15);
  assert.equal(r.wins, 1);
  assert.equal(r.mostOrdersUsed, 1);
  assert.ok(r.returnPct > 0, String(r.returnPct));
});

test("an exit jumped past at the open is met at the open", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, orders: 1, tpPct: 1, trailingTpPct: 0.4 };
  const r = backtest(s, [candle(0, 100, 110, 100, 110), candle(1, 100, 101, 99, 100)], 15);
  assert.equal(r.wins, 1);
  assert.ok(Math.abs(r.returnPct) < 0.05, String(r.returnPct));
});

test("a stop raised by a fill on the bounce is met on the way to the close", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 1, priceStepScale: 1, trailingEntryPct: 10, stopPct: 3, stopType: "market", tpPct: 50, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 108, 98, 99)], 15);
  assert.equal(r.stops, 1);
  assert.equal(r.mostOrdersUsed, 2);
  assert.equal(r.openAtEnd, null);
});

test("an armed trailing entry carries over to the next candle", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 5, priceStepScale: 1, trailingEntryPct: 10, tpPct: 50, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 100, 94, 100), candle(1, 100, 104, 99, 104)], 15);
  assert.equal(r.openAtEnd.orders, 2);
});

test("a jump past a stop-limit's limit still meets the forced close beyond it", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 3, firstOrderPct: 10, orders: 1, stopPct: 3, stopType: "limit", stopLimitPct: 10, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 100, 100, 100), candle(1, 40, 41, 39, 40)], 15);
  assert.equal(r.liquidations, 1);
  assert.equal(r.openAtEnd, null);
});

test("a fall from a high inside the candle counts as a dip", () => {
  const s = { ...AVERAGERS[0].settings, leverage: 1, firstOrderPct: 10, orders: 1, tpPct: 50, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 140, 100, 100)], 15);
  assert.ok(r.maxDrawdownPct > 3.8, String(r.maxDrawdownPct));
});

test("a coin-margined long's stop must sit nearer than its forced close", () => {
  const btc = { ...AVERAGERS.find((x) => x.id === "btc-long").settings, symbol: "BTCUSD", category: "inverse" };
  const problems = validateAveraging({ ...btc, leverage: 2, orders: 1, activeOrders: 1, stopPct: 40 });
  assert.ok(problems.some((p) => p.path === "stopPct"), JSON.stringify(problems));
  assert.ok(!validateAveraging({ ...btc, leverage: 2, orders: 1, activeOrders: 1, stopPct: 30 }).some((p) => p.path === "stopPct"));
});

test("a huge order count is refused without building a huge ladder", () => {
  const s = { ...AVERAGERS[0].settings, orders: 1e9 };
  assert.ok(validateAveraging(s).some((p) => p.path === "orders"));
  assert.ok(ladder(s).length <= 100);
  assert.ok(marginShares(s).length <= 100);
});

test("a short's summary counts orders more than 100% above its entry", () => {
  const s = { ...AVERAGERS[0].settings, side: "short", leverage: 1, firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 50, priceStepScale: 1 };
  const sum = summariseAveraging(s);
  assert.equal(sum.ordersAffordable, 3);
  assert.equal(sum.marginAllPct, 30);
  assert.ok(sum.sentences.some((line) => line.includes("above the first entry")));
  assert.ok(!sum.sentences.some((line) => line.includes("below a price of zero")));
});

test("with cross margin an open loss leaves less to pay for the next order", () => {
  const s = { ...AVERAGERS[0].settings, marginMode: "cross", leverage: 3, firstOrderPct: 40, amountScale: 1, orders: 2, activeOrders: 1, priceStepPct: 50, priceStepScale: 1, trailingEntryPct: 0, tpPct: 1, trailingTpPct: 0 };
  const r = backtest(s, [candle(0, 100, 101, 49, 100)], 15);
  assert.equal(r.mostOrdersUsed, 1);
  // Only the first order trades, so the profit is the first order's alone.
  assert.ok(r.returnPct < 1.3, String(r.returnPct));
});

test("backfill pages Bybit candles newest-first, sends the right query and caches", async (t) => {
  const dataFile = scratch(t);
  const now = Date.UTC(2026, 11, 17, 12, 0);
  const urls = [];
  const fetchJson = async (url) => {
    urls.push(url);
    const q = new URL(url).searchParams;
    const end = Number(q.get("end")), start = Number(q.get("start"));
    const list = [];
    for (let t = Math.floor(end / M15) * M15; t >= start && list.length < 1000; t -= M15) list.push([String(t), "10", "10.2", "9.9", "10.1", "1", "1"]);
    return { list };
  };
  const candles = await bybitCandles("SOLUSDT", "linear", 90, now, fetchJson, "https://bybit.test");
  assert.equal(candles.length, 90 * 96);
  assert.ok(candles.every((c, i) => i === 0 || c.t - candles[i - 1].t === M15));
  assert.match(urls[0], /^https:\/\/bybit\.test\/v5\/market\/kline\?category=linear&symbol=SOLUSDT&interval=15/);

  urls.length = 0;
  const first = await backfill(dataFile, AVERAGERS[2].settings, { now, fetchJson });
  assert.equal(first.ok, true);
  assert.ok(urls.length >= 9);
  assert.ok(existsSync(join(dataFile, "..", "backfill.json")));
  urls.length = 0;
  const again = await backfill(dataFile, AVERAGERS[2].settings, { now: now + 60_000, fetchJson });
  assert.equal(urls.length, 0);
  assert.deepEqual(again, first);
});

test("a blocked exchange is reported in words, not a crash", async (t) => {
  const dataFile = scratch(t);
  const result = await backfill(dataFile, AVERAGERS[1].settings, { fetchJson: async () => { throw new Error("403"); } });
  assert.equal(result.ok, false);
  assert.match(result.error, /could not be read from Bybit/);
});

function harness(t) {
  const dataFile = scratch(t);
  const settings = seedSettings();
  settings.accounts = [{ id: "env", venue: "bybit", contextId: CTX, label: "Bybit demo" }];
  const bybitReady = { ready: true };
  const deps = { settings, config: { dataFile }, execution: { hasStoredAccountKeysForContext: () => true },
    trading: { botVenue: () => (bybitReady.ready ? {} : null) }, bybitReady };
  const call = async (method, path, body) => {
    const route = routes.find((r) => r.method === method && r.path === path.split("?")[0]);
    const response = await route.handle({ url: new URL(`http://desk${path}`), body: body === undefined ? "" : JSON.stringify(body), method }, deps);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  return { deps, call };
}

test("averaging bots are created from a starter switched off, and follow the bot machine", async (t) => {
  const { call, deps } = harness(t);
  const made = await call("POST", "/api/bots/averaging/create", { ctx: CTX, settings: {} });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.state, "off");
  assert.equal(made.body.settings.symbol, "SOLUSDT");
  const id = made.body.id;

  const coin = await call("POST", "/api/bots/averaging/create", { ctx: CTX, settings: { symbol: "BTCUSD", category: "inverse", leverage: 2 } });
  assert.equal(coin.status, 200);
  assert.equal(coin.body.checks.find((c) => c.id === "market").ok, false);

  const edited = await call("POST", "/api/bots/averaging/update", { ctx: CTX, id, name: "Mine", settings: { tpPct: 1.5 } });
  assert.equal(edited.body.settings.tpPct, 1.5);
  assert.equal(edited.body.settings.orders, 18);

  // Without the bot runner nothing would look after its orders, so it stays off.
  const blocked = await call("POST", "/api/bots/averaging/update", { ctx: CTX, id, enabled: true });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.checks.find((c) => c.id === "orders").ok, false);
  const stop = startBotRunner({ settings: () => deps.settings, venueFor: () => null, store: memoryDealStore(), intervalMs: 3_600_000 });
  t.after(stop);
  // An account on an exchange the bots cannot trade on yet is refused too.
  deps.bybitReady.ready = false;
  const other = await call("POST", "/api/bots/averaging/update", { ctx: CTX, id, enabled: true });
  assert.equal(other.status, 409);
  assert.match(other.body.checks.find((c) => c.id === "orders").detail, /Bybit/);
  deps.bybitReady.ready = true;
  const on = await call("POST", "/api/bots/averaging/update", { ctx: CTX, id, enabled: true });
  assert.equal(on.body.state, "running");
  assert.equal((await call("POST", "/api/bots/averaging/delete", { ctx: CTX, id })).status, 409);
  const off = await call("POST", "/api/bots/averaging/update", { ctx: CTX, id, enabled: false });
  assert.equal(off.body.state, "paused");
  assert.equal((await call("POST", "/api/bots/averaging/delete", { ctx: CTX, id })).status, 200);
  assert.equal(deps.settings.contexts[CTX].averagingBots[id], undefined);
});

test("bad settings are refused with the field named", async (t) => {
  const { call } = harness(t);
  const r = await call("POST", "/api/bots/averaging/create", { ctx: CTX, settings: { leverage: 50 } });
  assert.equal(r.status, 400);
  assert.equal(r.body.problems[0].path, "leverage");
});

test("stops are market orders: the builder does not offer stop-limit and a saved draft becomes market", async () => {
  const { AVERAGING_FIELDS, AVERAGING_DEFAULT, applyAveragingDraft } = await import("../src/domain/averaging-bot.ts");
  assert.equal(AVERAGING_FIELDS.some((field) => field.path === "stopType" || field.path === "stopLimitPct"), false);
  assert.equal(AVERAGING_DEFAULT.stopType, "market");
  const next = applyAveragingDraft({ ...AVERAGING_DEFAULT, stopType: "limit", stopLimitPct: 2 }, { stopPct: 5, stopType: "limit" });
  assert.deepEqual([next.stopType, next.stopLimitPct, next.stopPct], ["market", 0, 5]);
});

test("a ready-made bot is measured with its rules over 12 months and 90 days, funding counted", async (t) => {
  const dataFile = scratch(t);
  const now = Date.UTC(2026, 11, 17, 12, 0);
  const asked = [];
  const SPAN = { 60: 3_600_000, 240: 14_400_000, D: 86_400_000 };
  // A year that falls steadily: the bot should sell it short.
  const at = (x) => 200 - ((x - (now - 600 * 86_400_000)) / 86_400_000) * 0.2;
  const fetchJson = async (url) => {
    const u = new URL(url), q = u.searchParams, list = [];
    asked.push(u.pathname + ":" + (q.get("interval") ?? ""));
    if (u.pathname.endsWith("/funding/history")) {
      const step = 8 * 3_600_000;
      for (let x = Math.floor(Number(q.get("endTime")) / step) * step; x >= Number(q.get("startTime")) && list.length < 200; x -= step) list.push({ fundingRateTimestamp: String(x), fundingRate: "0.0001" });
      return { list };
    }
    const ms = SPAN[q.get("interval")];
    for (let x = Math.floor(Number(q.get("end")) / ms) * ms; x >= Number(q.get("start")) && list.length < 1000; x -= ms) list.push([String(x), String(at(x)), String(at(x)), String(at(x + ms)), String(at(x + ms)), "1", "1"]);
    return { list };
  };
  const done = await backfill(dataFile, STARTERS[0].settings, { now, fetchJson });
  assert.equal(done.ok, true, done.error);
  assert.ok(Math.abs(done.year.days - 365) < 0.1 && Math.abs(done.result.days - 90) < 0.1);
  assert.equal(done.year.candleMinutes, 60);
  assert.ok(done.year.returnPct > 0, String(done.year.returnPct));
  assert.ok(done.year.fundingPct < 0, "a short is paid when funding is positive");
  assert.ok(asked.includes("/v5/market/kline:D") && asked.includes("/v5/market/kline:240"));

  // Funding that cannot be read leaves a result that says so, not a failure.
  const without = await backfill(scratch(t), STARTERS[0].settings, { now, fetchJson: async (url) => { if (url.includes("funding")) throw new Error("no"); return fetchJson(url); } });
  assert.equal(without.ok, true);
  assert.equal(without.year.fundingPct, null);
});

test("a ready-made bot can be created, changed and pointed at another pair without saving a strategy", async (t) => {
  const { call, deps } = harness(t);
  const made = await call("POST", "/api/bots/averaging/create", { ctx: CTX, starter: "btc-trend", settings: { symbol: "LTCUSDT", stopPct: 5 } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual([made.body.settings.side, made.body.settings.strategyId, made.body.settings.symbol, made.body.settings.stopPct], ["both", "ready-trend", "LTCUSDT", 5]);
  assert.equal(made.body.checks.find((c) => c.id === "start").ok, true);
  assert.equal(made.body.start.strategy.ready, true);
  assert.equal(deps.settings.strategies?.["ready-trend"], undefined);
  const form = await call("GET", `/api/bots/averaging?ctx=${encodeURIComponent(CTX)}&results=0`);
  assert.ok(form.body.fields.find((f) => f.path === "strategyId").options.some((o) => o.value === "ready-trend"));
});
