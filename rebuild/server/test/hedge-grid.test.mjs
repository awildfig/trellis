/**
 * The Hedge bot and Grids, end to end against the small practice Bybit in
 * test/fake-bybit: real signed requests through the same Bybit adapter as
 * manual trading, prices moved by the test, resting orders filled when price
 * crosses them and stops fired when price reaches them.
 *
 * What this proves:
 *   - Hedge: a pair is switched to hedge mode, a hedge step opens when price
 *     moves against the trade, its stop goes on once it is in profit, the
 *     stop closing it is noticed, the shared target closes everything, a
 *     closed main trade unwinds the hedge, a lost answer is looked up, not
 *     resent, and stopping the hedge closes the steps but never the trade.
 *   - Grids: orders rest at their lines, a fill places the exit, an exit fill
 *     books a round trip and re-places the entry, the stop beyond the range
 *     closes the grid, and stopping cancels and closes only what it holds.
 *   - Every request carries the broker ID.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { startFakeBybit } from "./fake-bybit/server.mjs";
import { TradingDesk } from "../src/trading/desk.ts";
import { loadAccountStore } from "../src/state/account-store.ts";
import { seedSettings } from "../src/state/store.ts";
import { memoryStore } from "../src/runtime/json-store.ts";
import {
  HEDGE, HEDGE_LEG, HEDGE_DEFAULT, decideHedge, hedgeConfigOf, newHedgeRecord, combinedPct,
} from "../src/domain/hedge-engine.ts";
import { attachHedge, closeHedgeSteps, detachHedge, runHedgesOnce, tickHedge } from "../src/runtime/hedge-runner.ts";
import { AVERAGING_DEFAULT } from "../src/domain/averaging-bot.ts";
import { memoryDealStore, tickAveraging } from "../src/runtime/deal-manager.ts";
import { GRID, GRID_CELL, gridLines, gridProblems, planCells, replayGrid, suggestGrid } from "../src/domain/grid-engine.ts";
import { newGridRecord, restartGrid, stopGrid, tickGrid } from "../src/runtime/grid-runner.ts";
import { BYBIT_BROKER_ID } from "../src/bybit-broker.ts";

let bybit;
before(async () => { bybit = await startFakeBybit(); });
after(async () => { await bybit.close(); });
beforeEach(() => bybit.reset());

let clock = Date.UTC(2026, 11, 17, 12, 0);
const now = () => clock;
const later = (ms = 10_000) => { clock += ms; return clock; };

async function connected() {
  const dir = mkdtempSync(join(tmpdir(), "desk-hedge-"));
  const dataFile = join(dir, "trellis.json");
  const accounts = loadAccountStore({ dataFile, env: {} });
  const settings = seedSettings();
  const desk = new TradingDesk({ accounts, settings, dataFile, bybitBaseUrl: bybit.url, sleep: async () => {}, now });
  const { account } = await desk.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret });
  return { desk, ctx: account.ctx, venue: desk.legVenue(account.ctx) };
}

/** Open a main trade by hand, as the Terminal or a bot would. */
function openMain(symbol, side, size, price) {
  bybit.state.marks[symbol] = price;
  bybit.state.positions[`${symbol}|${side === "long" ? 1 : 2}`] = { size, avg: price, side, created: Date.now() };
}

const CFG = {
  ...HEDGE_DEFAULT,
  levels: [{ distance: 2, size: 50 }, { distance: 4, size: 100 }],
  lockAt: 1, lockGap: 0.5, maxWithoutStop: 60, minStep: 10, safeZone: 0.4, sharedTarget: 0.5,
  trailAfter: 2, trailStep: 1, trailCooldownMs: 0,
};

describe("hedge rules", () => {
  test("the machines only allow the listed moves", () => {
    assert.equal(HEDGE.moves.off.attach, "waiting");
    assert.equal(HEDGE.moves.hedging.mainClosed, "unwinding");
    assert.equal(HEDGE.moves.waiting.legOpened, undefined);
    assert.equal(HEDGE_LEG.moves.open.stopFilled, undefined, "a step with no stop cannot close on one");
    assert.equal(HEDGE_LEG.moves.protected.stopFilled, "closed");
  });

  test("old settings names still read", () => {
    const cfg = hedgeConfigOf({ tpActivation: 4, tpOffset: 1, pairedTP: 0.7, pairedTPDenominator: "combined", levels: [{ distance: 8, size: 20, maxWithoutStop: 20 }] });
    assert.equal(cfg.lockAt, 4);
    assert.equal(cfg.lockGap, 1);
    assert.equal(cfg.sharedTarget, 0.7);
    assert.deepEqual(cfg.levels, [{ distance: 8, size: 20 }]);
  });

  test("a step opens only past its distance, capped by the most without a stop", () => {
    const record = { ...newHedgeRecord("c", "BTCUSDT", "abcdef", 0), state: "watching", mainSide: "long" };
    const facts = (price) => ({ price, main: { size: 1, entry: 100 }, now: 0, minQty: 0.001, minNotional: 5, qtyStep: 0.001 });
    assert.deepEqual(decideHedge(record, CFG, facts(99)), []);
    assert.deepEqual(decideHedge(record, CFG, facts(97.9)), [{ do: "open", qty: 0.5, level: 1 }]);
    // At step 2 the hedge wants 100% but only 60% may go without a stop.
    assert.deepEqual(decideHedge(record, CFG, facts(95.9)), [{ do: "open", qty: 0.6, level: 2 }]);
  });

  test("the shared target counts the main trade, the hedge and profit already taken", () => {
    const record = { ...newHedgeRecord("c", "BTCUSDT", "abcdef", 0), state: "hedging", mainSide: "long", cycleRealized: 1 };
    record.legs.push({ id: 1, state: "open", qty: 0.5, entry: 98, level: 1, history: [] });
    const pct = combinedPct(record, CFG, { size: 1, entry: 100 }, 99);
    // main -1, hedge -0.5, taken +1: -0.5 over 100 + 49 = -0.3356%
    assert.ok(Math.abs(pct - (-0.5 / 149) * 100) < 1e-9);
  });
});

describe("hedge on the practice Bybit", () => {
  test("automatic attachment keeps its managed trade identity and respects detach", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    await venue.useHedgeMode("BTCUSDT");
    openMain("BTCUSDT", "long", 0.1, 100_000);
    const sentAt = bybit.state.positions["BTCUSDT|1"].created;
    let deal = { ctx, symbol: "BTCUSDT", side: "long", botId: "auto-test", seq: 1, openedAt: sentAt - 10_000 };
    const opts = { settings: () => ({}), configFor: () => ({ ...CFG, autoAttach: true, autoAttachPairs: ["BTCUSDT"] }),
      venueFor: () => venue, store, autoDeals: () => [deal], now: () => Date.now() };
    const key = `${ctx}|BTCUSDT`;
    await runHedgesOnce(opts);
    assert.equal(store.get(key), null, "similar timestamps cannot authorise a hedge on a replacement");
    deal = { ...deal, openedAt: sentAt };
    await runHedgesOnce(opts);
    const record = store.get(key);
    assert.deepEqual(record.autoFor, { botId: "auto-test", seq: 1, openedAt: sentAt });
    assert.equal(record.state, "watching");
    detachHedge(record, store, Date.now());
    await runHedgesOnce(opts);
    assert.equal(store.get(key).state, "off");
    openMain("BTCUSDT", "long", 0.1, 100_000);
    deal = { ...deal, seq: 2, openedAt: bybit.state.positions["BTCUSDT|1"].created };
    await runHedgesOnce(opts);
    assert.equal(store.get(key).autoFor.seq, 2);
    bybit.state.positions["BTCUSDT|1"].created += 10_000;
    await runHedgesOnce(opts);
    assert.equal(store.get(key).state, "off", "a replacement cannot inherit its predecessor's hedge");
  });

  test("target hand-off pauses and restores a fixed target while keeping the exchange stop", async () => {
    const { desk, ctx } = await connected();
    const venue = desk.botVenue(ctx);
    const store = memoryDealStore();
    bybit.state.marks.BTCUSDT = 100_000;
    let hedgeId = null;
    const bot = { id: "hedge-handoff", account: ctx, opensTrades: true, hedgeOwnsTarget: () => hedgeId,
      settings: { ...AVERAGING_DEFAULT, symbol: "BTCUSDT", orders: 1, activeOrders: 1, firstOrderPct: 20, tpPct: 2, stopPct: 5 } };
    for (let i = 0; i < 3; i++) await tickAveraging(bot, venue, store, later());
    let position = await venue.position("BTCUSDT", "long");
    assert.ok(position?.takeProfit > 0 && position?.stopLoss > 0);
    assert.ok(position.openedAt);
    assert.equal(store.get(bot.id).positionOpenedAt, position.openedAt, "the entry execution proved the exact position identity");
    const before = position;
    hedgeId = "proof";
    await tickAveraging(bot, venue, store, later());
    position = await venue.position("BTCUSDT", "long");
    assert.equal(position.takeProfit, null);
    assert.equal(position.stopLoss, before.stopLoss);
    hedgeId = null;
    await tickAveraging(bot, venue, store, later());
    position = await venue.position("BTCUSDT", "long");
    assert.equal(position.takeProfit, before.takeProfit);
    hedgeId = "next-hedge";
    let changed = false;
    await tickAveraging(bot, { ...venue, async price(symbol) {
      if (!changed) { changed = true; await venue.protect({ symbol, leg: "long", takeProfit: 103_000 }); }
      return venue.price(symbol);
    } }, store, later());
    hedgeId = null;
    await tickAveraging(bot, venue, store, later());
    assert.equal((await venue.position("BTCUSDT", "long")).takeProfit, 103_000, "the user's target survives takeover and release");
  });
  test("switches the pair, hedges a fall, locks profit, and the stop closing it is noticed", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = await attachHedge(ctx, "BTCUSDT", venue, store, now());
    assert.equal(bybit.state.hedgeSymbols.BTCUSDT, true, "the pair went to hedge mode");
    assert.equal(record.state, "waiting");

    openMain("BTCUSDT", "long", 0.1, 100_000);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.state, "watching");
    assert.equal(record.mainSide, "long");

    // 2.5% against the trade: step 1 wants 50% of 0.1.
    bybit.setMark("BTCUSDT", 97_500);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.state, "hedging");
    assert.equal(record.legs.length, 1);
    assert.equal(record.legs[0].state, "open");
    assert.equal(bybit.state.positions["BTCUSDT|2"].size, 0.05);

    // The step is 1% in profit: a stop goes on 0.5% under its entry.
    bybit.setMark("BTCUSDT", 96_400);
    await tickHedge(record, CFG, venue, store, later());
    const leg = record.legs[0];
    assert.equal(leg.state, "protected");
    assert.equal(leg.stop, 97_012.5);
    const stopOrder = bybit.state.orders.find((o) => o.orderLinkId === leg.stopClientId);
    assert.equal(stopOrder.orderStatus, "Untriggered");
    assert.equal(stopOrder.reduceOnly, true);
    assert.equal(stopOrder.triggerDirection, 1, "a short step's stop fires as price rises");

    // Price comes back up through the stop: Bybit closes the step.
    bybit.setMark("BTCUSDT", 97_300);
    assert.equal(bybit.state.positions["BTCUSDT|2"], undefined);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs.length, 0);
    assert.equal(record.closed[0].closedBy, "Its stop closed it, keeping the profit.");
    assert.ok(record.closed[0].pnl > 0);
    assert.equal(record.state, "watching");
    assert.ok(record.safeZone > 0, "no new step until price moves on");

    // Every request carried the broker id.
    assert.ok(bybit.state.requests.every((r) => r.referer === BYBIT_BROKER_ID));
  });

  test("the shared target closes the hedge and the main trade together", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = await attachHedge(ctx, "ETHUSDT", venue, store, now());
    openMain("ETHUSDT", "short", 2, 4000);
    await tickHedge(record, { ...CFG, sharedTarget: 0.3 }, venue, store, later());
    bybit.setMark("ETHUSDT", 4090); // 2.25% against a short
    await tickHedge(record, { ...CFG, sharedTarget: 0.3 }, venue, store, later());
    assert.equal(record.legs[0].qty, 1);
    // Price falls well below the main entry: main +300, hedge -240, together +60
    // on 12 090 of trades, past 0.3%.
    bybit.setMark("ETHUSDT", 3850);
    await tickHedge(record, { ...CFG, sharedTarget: 0.3 }, venue, store, later());
    assert.equal(bybit.state.positions["ETHUSDT|1"], undefined, "hedge closed");
    assert.equal(bybit.state.positions["ETHUSDT|2"], undefined, "main closed");
    await tickHedge(record, { ...CFG, sharedTarget: 0.3 }, venue, store, later());
    assert.equal(record.state, "waiting");
    assert.match(record.note, /target/);
  });

  test("when the main trade closes on its own the hedge unwinds", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = await attachHedge(ctx, "SOLUSDT", venue, store, now());
    openMain("SOLUSDT", "long", 10, 200);
    await tickHedge(record, CFG, venue, store, later());
    bybit.setMark("SOLUSDT", 195);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs.length, 1);
    delete bybit.state.positions["SOLUSDT|1"]; // its own stop closed it
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(bybit.state.positions["SOLUSDT|2"], undefined);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.state, "waiting");
  });

  test("a lost answer is looked up, never sent twice", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = await attachHedge(ctx, "BTCUSDT", venue, store, now());
    openMain("BTCUSDT", "long", 0.1, 100_000);
    await tickHedge(record, CFG, venue, store, later());
    bybit.setMark("BTCUSDT", 97_500);
    bybit.state.dropNextCreate = true;
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs[0].state, "opening");
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs[0].state, "open");
    const sent = bybit.state.requests.filter((r) => r.path === "/v5/order/create" && r.params.positionIdx === 2 && !r.params.reduceOnly);
    assert.equal(sent.length, 1);
  });

  test("stopping the hedge closes the steps and leaves the trade", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = await attachHedge(ctx, "BTCUSDT", venue, store, now());
    openMain("BTCUSDT", "long", 0.1, 100_000);
    await tickHedge(record, CFG, venue, store, later());
    bybit.setMark("BTCUSDT", 97_500);
    await tickHedge(record, CFG, venue, store, later());
    detachHedge(record, store, now());
    assert.equal(record.state, "unwinding");
    await tickHedge(record, CFG, venue, store, later());
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.state, "off");
    assert.equal(bybit.state.positions["BTCUSDT|2"], undefined);
    assert.equal(bybit.state.positions["BTCUSDT|1"].size, 0.1);
  });

  test("closing the steps by hand keeps hedging", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = await attachHedge(ctx, "BTCUSDT", venue, store, now());
    openMain("BTCUSDT", "long", 0.1, 100_000);
    await tickHedge(record, CFG, venue, store, later());
    bybit.setMark("BTCUSDT", 97_500);
    await tickHedge(record, CFG, venue, store, later());
    closeHedgeSteps(record, store, now());
    await tickHedge(record, CFG, venue, store, later());
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.state, "watching");
  });

  test("a pair with a one-way trade open cannot be switched, and says why", async () => {
    const { venue, ctx } = await connected();
    bybit.state.positions["XRPUSDT|0"] = { size: 10, avg: 2.3, side: "long", created: Date.now() };
    await assert.rejects(attachHedge(ctx, "XRPUSDT", venue, memoryStore(), now()), /only switches a pair to hedge mode/);
  });
});

describe("grid rules", () => {
  const spec = { symbol: "BTCUSDT", lower: 90_000, upper: 110_000, levels: 5, spacing: "arithmetic", direction: "neutral", orderQuote: 20, leverage: 3, stopPct: 5 };

  test("lines, cells and directions", () => {
    assert.deepEqual(gridLines(spec), [90_000, 95_000, 100_000, 105_000, 110_000]);
    const neutral = planCells(spec, 101_000);
    assert.deepEqual(neutral.map((c) => [c.index, c.kind, c.entry, c.exit]), [[0, "long", 90_000, 95_000], [1, "long", 95_000, 100_000], [3, "short", 110_000, 105_000]]);
    const long = planCells({ ...spec, direction: "long" }, 101_000);
    assert.deepEqual(long.filter((c) => c.seed).map((c) => c.index), [2, 3]);
    assert.equal(GRID.moves.running.stopLine, "stopping");
    assert.equal(GRID_CELL.moves.exiting.exitFilled, "ready");
  });

  test("refuses steps narrower than the fees", () => {
    assert.match(gridProblems({ ...spec, lower: 100_000, upper: 100_100, levels: 100 }).join(" "), /fees/);
    assert.deepEqual(gridProblems(spec), []);
  });

  test("the replay books round trips and stops beyond the range", () => {
    const candles = [];
    let t = 0;
    for (let i = 0; i < 40; i++) {
      const up = i % 2 === 0;
      candles.push({ t: (t += 900_000), o: up ? 96_000 : 104_000, h: 106_000, l: 89_500, c: up ? 104_000 : 96_000 });
    }
    const r = replayGrid(spec, candles);
    assert.ok(r.roundTrips >= 40, `round trips ${r.roundTrips}`);
    assert.ok(r.gridProfit > 0);
    const crash = replayGrid(spec, [...candles, { t: (t += 900_000), o: 96_000, h: 96_000, l: 80_000, c: 81_000 }]);
    assert.ok(crash.stoppedAt);
    assert.match(crash.stoppedWhy, /fell/);
  });

  test("a suggestion covers last week's range", () => {
    const candles = Array.from({ length: 700 }, (_, i) => ({ t: i * 900_000, o: 100, h: 101 + Math.sin(i / 20), l: 99 - Math.sin(i / 20), c: 100 }));
    const s = suggestGrid("BTCUSDT", candles);
    assert.ok(s.lower < 100 && s.upper > 100);
    assert.deepEqual(gridProblems(s), []);
  });
});

describe("grids on the practice Bybit", () => {
  const spec = { symbol: "BTCUSDT", lower: 95_000, upper: 105_000, levels: 5, spacing: "arithmetic", direction: "neutral", orderQuote: 100, leverage: 3, stopPct: 3 };

  test("shifts one bounded step after proving the old outer order is gone", async () => {
    const { venue, ctx } = await connected();
    const record = newGridRecord(ctx, { ...spec, trailMode: "shift", trailMaxSteps: 1, trailMaxPct: 10 }, "", now());
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 100_000;
    await tickGrid(record, venue, store, later());
    const old = record.cells.find((cell) => cell.index === 0);
    assert.equal(old.state, "entering");
    bybit.setMark("BTCUSDT", 106_000);
    await tickGrid(record, venue, store, later());
    assert.equal(record.trailDrop?.index, 0);
    assert.equal(record.trail, undefined);
    await tickGrid(record, venue, store, later());
    assert.deepEqual(record.trail, { low: 1, high: 5, moves: 1 });
    assert.ok(record.cells.some((cell) => cell.entry === 107_500));
    assert.ok(!record.cells.some((cell) => cell.index === 0));
    bybit.setMark("BTCUSDT", 108_000);
    await tickGrid(record, venue, store, later());
    assert.equal(record.trail.moves, 1);
  });

  test("the whole-grid loss limit starts an orderly close inside the range", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = newGridRecord(ctx, { ...spec, lossLimitUsd: 0.5 }, "", now());
    bybit.state.marks.BTCUSDT = 100_000;
    await tickGrid(record, venue, store, later());
    bybit.setMark("BTCUSDT", 97_000);
    await tickGrid(record, venue, store, later());
    assert.match(record.stopReason, /loss limit/);
    assert.ok(["stopping", "stopped"].includes(record.state));
  });

  test("a resting partial fill counts towards the whole-grid loss limit", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = newGridRecord(ctx, { ...spec, lossLimitUsd: 0.5 }, "", now());
    bybit.state.marks.BTCUSDT = 100_000;
    await tickGrid(record, venue, store, later());
    const step = record.cells.find((cell) => cell.kind === "long" && cell.entry === 97_500);
    const order = bybit.state.orders.find((candidate) => candidate.orderLinkId === step.clientId);
    Object.assign(order, { orderStatus: "PartiallyFilled", cumExecQty: "0.001", cumExecValue: "97.5", avgPrice: "97500" });
    openMain("BTCUSDT", "long", .001, 97_500);
    bybit.state.marks.BTCUSDT = 96_500;
    await tickGrid(record, venue, store, later());
    assert.match(record.stopReason, /loss limit/);
  });

  test("restart starts a new P&L cycle and resets the trailing range", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = newGridRecord(ctx, { ...spec, profitTargetUsd: .5 }, "", now());
    record.state = "stopped";
    record.profit = 7.5;
    record.trail = { low: 1, high: 5, moves: 1 };
    record.trailDrop = { index: 1, clientId: "past" };
    restartGrid(record, store, now());
    assert.equal(record.cycleBaseProfit, 7.5);
    assert.equal(record.trail, undefined);
    assert.equal(record.trailDrop, undefined);
    bybit.state.marks.BTCUSDT = 100_000;
    await tickGrid(record, venue, store, later());
    assert.equal(record.state, "running");
  });

  test("rests orders at the lines, books round trips and re-places entries", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, spec, "", now());
    await tickGrid(record, venue, store, later());
    assert.equal(record.state, "running");
    assert.equal(bybit.state.leverage.BTCUSDT, 3);
    await tickGrid(record, venue, store, later());
    const resting = bybit.state.orders.filter((o) => o.orderStatus === "New");
    // Lines 95k 97.5k 100k 102.5k 105k at 101k: two long cells below, one short cell above.
    assert.deepEqual(resting.map((o) => `${o.side}@${o.price}`).sort(), ["Buy@95000.0", "Buy@97500.0", "Sell@105000.0"]);

    // Down through 97.5k: the buy fills and its exit rests at 100k.
    bybit.setMark("BTCUSDT", 97_000);
    await tickGrid(record, venue, store, later());
    const exit = bybit.state.orders.find((o) => o.orderStatus === "New" && o.side === "Sell" && o.price === "100000.0");
    assert.ok(exit, "exit placed");
    assert.equal(exit.reduceOnly, true);
    // Back up through 100k: round trip booked, entry back at 97.5k.
    bybit.setMark("BTCUSDT", 100_500);
    await tickGrid(record, venue, store, later());
    assert.equal(record.trips, 1);
    assert.ok(Math.abs(record.profit - 2500 * record.cells.find((c) => c.entry === 97_500).qty) < 1e-6);
    await tickGrid(record, venue, store, later());
    assert.ok(bybit.state.orders.some((o) => o.orderStatus === "New" && o.side === "Buy" && o.price === "97500.0"));
    assert.ok(bybit.state.requests.every((r) => r.referer === BYBIT_BROKER_ID));
  });

  test("stopping cancels its orders and closes only what it holds", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, spec, "", now());
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later());
    bybit.setMark("BTCUSDT", 97_000);
    await tickGrid(record, venue, store, later());
    stopGrid(record, store, now(), "You stopped it.");
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later());
    assert.equal(record.state, "stopped");
    assert.equal(bybit.state.orders.filter((o) => o.orderStatus === "New").length, 0);
    assert.equal(bybit.state.positions["BTCUSDT|1"], undefined);
    restartGrid(record, store, now());
    assert.equal(record.state, "starting");
  });

  test("the stop beyond the range closes the grid", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, spec, "", now());
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later());
    bybit.setMark("BTCUSDT", 92_000); // 3.2% under the range
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later());
    assert.equal(record.state, "stopped");
    assert.match(record.note, /below the range/);
    assert.equal(bybit.state.positions["BTCUSDT|1"], undefined);
  });

  test("a long grid buys its starting position at the market", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, { ...spec, direction: "long" }, "", now());
    await tickGrid(record, venue, store, later());
    assert.equal(record.state, "running");
    const held = record.cells.filter((c) => c.state === "holding" || c.state === "exiting").length;
    assert.equal(held, 2, "the cells at and above price are held from the start");
    assert.ok(bybit.state.positions["BTCUSDT|1"].size > 0);
  });
});

describe("Stop all bots reaches grids and the Hedge bot", () => {
  const spec = { symbol: "BTCUSDT", lower: 95_000, upper: 105_000, levels: 5, spacing: "arithmetic", direction: "neutral", orderQuote: 100, leverage: 3, stopPct: 3 };

  test("a new grid places nothing while bots are stopped", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, { ...spec, direction: "long" }, "", now());
    await tickGrid(record, venue, store, later(), true);
    assert.equal(record.state, "starting");
    assert.equal(bybit.state.orders.length, 0);
    assert.equal(bybit.state.positions["BTCUSDT|1"], undefined);
    assert.match(record.note, /resume/);
  });

  test("a running grid takes down its entries, keeps its exits and places no new entry", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, spec, "", now());
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later());
    bybit.setMark("BTCUSDT", 97_000); // the 97.5k buy fills; its exit goes up at 100k
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later(), true);
    await tickGrid(record, venue, store, later(), true);
    const resting = bybit.state.orders.filter((o) => o.orderStatus === "New");
    assert.deepEqual(resting.map((o) => `${o.side}@${o.price}`), ["Sell@100000.0"]);
    assert.equal(resting[0].reduceOnly, true);
  });

  test("a halt pressed while the grid waits on the exchange still stops its entries", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    let halted = false;
    const slow = Object.create(venue);
    slow.rules = async (symbol) => { const rules = await venue.rules(symbol); halted = true; return rules; };
    const record = newGridRecord(ctx, { ...spec, direction: "long" }, "", now());
    await tickGrid(record, slow, store, later(), () => halted);
    assert.equal(bybit.state.orders.length, 0);
    assert.equal(bybit.state.positions["BTCUSDT|1"], undefined);
  });

  test("stopping a grid whose starting order is still unconfirmed closes what it bought", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, { ...spec, direction: "long" }, "", now());
    await tickGrid(record, venue, store, later());
    assert.ok(bybit.state.positions["BTCUSDT|1"].size > 0);
    // Put the grid back to before the fill was seen, then ask it to stop.
    record.seed.done = false;
    for (const cell of record.cells) if (record.seed.cells.includes(cell.index)) { cell.state = "ready"; cell.held = null; cell.clientId = null; }
    stopGrid(record, store, now(), "Stop all bots closed it.");
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later());
    assert.equal(record.state, "stopped");
    assert.equal(bybit.state.positions["BTCUSDT|1"], undefined);
  });

  test("a grid waiting for you still takes down its entries when bots are stopped", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, spec, "", now());
    await tickGrid(record, venue, store, later());
    await tickGrid(record, venue, store, later());
    assert.ok(bybit.state.orders.some((o) => o.orderStatus === "New"));
    record.state = "attention";
    await tickGrid(record, venue, store, later(), true);
    assert.equal(bybit.state.orders.filter((o) => o.orderStatus === "New").length, 0);
  });

  test("stopping re-reads the exchange when the starting order fills after the first read", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    bybit.state.marks.BTCUSDT = 101_000;
    const record = newGridRecord(ctx, { ...spec, direction: "long" }, "", now());
    await tickGrid(record, venue, store, later());
    record.seed.done = false;
    for (const cell of record.cells) if (record.seed.cells.includes(cell.index)) { cell.state = "ready"; cell.held = null; cell.clientId = null; }
    stopGrid(record, store, now(), "Stop all bots closed it.");
    let reads = 0;
    const stale = Object.create(venue);
    stale.legs = async (symbol) => (reads++ === 0 ? [] : venue.legs(symbol)); // the first read predates the fill
    await tickGrid(record, stale, store, later());
    await tickGrid(record, venue, store, later());
    assert.equal(record.state, "stopped");
    assert.equal(bybit.state.positions["BTCUSDT|1"], undefined);
  });

  test("the Hedge bot opens no new step while bots are stopped", async () => {
    const { venue, ctx } = await connected();
    const store = memoryStore();
    const record = await attachHedge(ctx, "BTCUSDT", venue, store, now());
    openMain("BTCUSDT", "long", 0.1, 100_000);
    await tickHedge(record, CFG, venue, store, later(), true);
    bybit.setMark("BTCUSDT", 97_500);
    await tickHedge(record, CFG, venue, store, later(), true);
    assert.equal(record.legs.length, 0);
    assert.equal(bybit.state.positions["BTCUSDT|2"], undefined);
    assert.match(record.note, /resume/);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs.length, 1, "after resuming it hedges again");
  });
});

describe("grids own their pair against averaging bots", () => {
  test("an averaging bot may not open on a pair an active grid trades", async () => {
    const { averagingPairTaken } = await import("../src/runtime/bot-safety.ts");
    const { gridStoreFor } = await import("../src/runtime/grid-runner.ts");
    const dataFile = join(mkdtempSync(join(tmpdir(), "trellis-grid-owns-")), "trellis.json");
    const taken = averagingPairTaken(dataFile);
    assert.equal(taken("env:futures", "ETHUSDT"), false);
    const record = newGridRecord("env:futures", { symbol: "ETHUSDT", lower: 3700, upper: 4100, levels: 11, spacing: "arithmetic", direction: "neutral", orderQuote: 20, leverage: 3, stopPct: 5 }, "", Date.now());
    record.state = "running";
    gridStoreFor(dataFile).put(record.id, record);
    assert.equal(taken("env:futures", "ETHUSDT"), true);
    assert.equal(taken("env:futures", "ETHUSDT", "long"), true);
    assert.equal(taken("env:futures", "BTCUSDT"), false);
    assert.equal(taken("env:spot", "ETHUSDT"), false);
    record.state = "stopped";
    gridStoreFor(dataFile).put(record.id, record);
    assert.equal(taken("env:futures", "ETHUSDT"), false);
  });
});
