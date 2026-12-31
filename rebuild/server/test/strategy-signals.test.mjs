/**
 * The Strategy builder and TradingView signal bots: indicator maths, rules,
 * the alert state machine, the start gate in the bot runner, the routes, and
 * moving settings between desks. No network: candles come from a fake source.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { series, computable } from "../src/domain/indicator-math.ts";
import { aggregate, barsNeeded, firesOn, validateStrategy } from "../src/domain/strategy.ts";
import { ALERT, parseAlert } from "../src/domain/signal.ts";
import { AVERAGING_DEFAULT, STARTERS, applyAveragingDraft, backtest, validateAveraging } from "../src/domain/averaging-bot.ts";
import { step } from "../src/domain/lifecycle.ts";
import { testStrategy } from "../src/runtime/strategy-test.ts";
import { bybitBars } from "../src/runtime/candles.ts";
import { createStartGate, fileSignalStore, memorySignalStore, receiveAlert } from "../src/runtime/start-gate.ts";
import { runOnce } from "../src/runtime/bot-runner.ts";
import { fileDealStore, memoryDealStore } from "../src/runtime/deal-manager.ts";
import { routes as strategyRoutes, tvWebhook } from "../src/http/routes/strategy.ts";
import { routes as bundleRoutes } from "../src/http/routes/settings-bundle.ts";
import { seedSettings } from "../src/state/store.ts";

const CTX = "env:futures";
const MIN = 60_000;

/** Candles that fall for `down` bars then rise, one a minute. */
function bars(count, { start = 100, down = count, now = Date.UTC(2026, 11, 17, 12) } = {}) {
  const out = [];
  let p = start;
  for (let i = 0; i < count; i++) {
    const o = p;
    p = i < down ? p * 0.997 : p * 1.004;
    out.push({ t: now - (count - i) * MIN, o, h: Math.max(o, p) * 1.001, l: Math.min(o, p) * 0.999, c: p, v: 100 + (i % 5) });
  }
  return out;
}

test("RSI reads low after a steady fall and high after a steady rise", () => {
  assert.ok(series("rsi", bars(80)).at(-1) < 10);
  assert.ok(series("rsi", bars(80, { down: 0 })).at(-1) > 90);
  assert.ok(Number.isNaN(series("rsi", bars(80))[5]), "not ready before the window fills");
});

test("Fisher Transform matches Ehlers' formula", () => {
  // Nine rising midpoints over a 9 candle window: position 1, so value 0.33 and Fisher 0.5*ln(1.33/0.67).
  const rising = Array.from({ length: 9 }, (_, i) => ({ t: i * MIN, o: 100 + i, h: 100 + i, l: 100 + i, c: 100 + i, v: 1 }));
  const first = series("fisher", rising, { len: 9 }).at(-1);
  assert.ok(Math.abs(first - 0.5 * Math.log(1.33 / 0.67)) < 1e-9, String(first));
});

test("DPO compares the close half a window back with today's average", () => {
  const rising = Array.from({ length: 80 }, (_, i) => ({ t: i * MIN, o: 100 + i, h: 100 + i, l: 100 + i, c: 100 + i, v: 1 }));
  const last = series("dpo", rising, { len: 20 }).at(-1);
  assert.ok(Math.abs(last - ((168 - 169.5) / 169.5) * 100) < 1e-9, String(last));
});

test("live rules fetch enough candles for the longest window", () => {
  const groups = [{ conditions: [{ ind: "vwap_dist", tf: "1m", op: "gt", value: 0, params: { len: 1500 } }] }];
  assert.ok(barsNeeded(groups, "1m") >= 1500);
});

test("every candle indicator in the catalogue computes; liquidation ones say they can't", () => {
  const b = bars(400, { down: 200 });
  for (const id of ["macd_hist", "adx", "supertrend_dist", "psar_dist", "bb_pctb", "mfi", "ichimoku_tk", "squeeze_on", "stdev_rank", "engulfing"]) {
    assert.ok(Number.isFinite(series(id, b).at(-1)), id);
  }
  assert.equal(computable("liq_count"), false);
});

test("finer candles join into whole coarser ones only", () => {
  const b = bars(31, { now: Date.UTC(2026, 11, 17, 12, 1) });
  const five = aggregate(b, 1, 5);
  assert.ok(five.every((x) => x.t % (5 * MIN) === 0));
  assert.equal(five.length, 6);
  assert.equal(five[0].o, b.find((x) => x.t === five[0].t).o);
  assert.equal(aggregate(aggregate(b, 1, 3), 3, 5).length, 0, "3m candles can't tile a 5m one");
});

test("Bybit candle volume is read in the coin on both markets", async () => {
  const now = Date.UTC(2026, 11, 17, 12);
  // [time, open, high, low, close, volume, turnover]: inverse volume is USD contracts, turnover is coin.
  const fetchJson = async (url) => ({ list: [[String(Number(new URL(url).searchParams.get("end"))), "100", "101", "99", "100", "5000", "50"]] });
  const read = (category) => bybitBars(fetchJson, "http://bybit.test")("BTCUSD", category, 1, now - 2 * MIN, now);
  assert.equal((await read("inverse"))[0].v, 50);
  assert.equal((await read("linear"))[0].v, 5000);
});

/** A source that builds any timeframe from one minute candles, recording each read. */
function source(minuteBars, reads = []) {
  return async (_s, _c, minutes, from, to) => {
    reads.push({ minutes, from, to });
    return aggregate(minuteBars.filter((b) => b.t >= from - minutes * MIN && b.t < to), 1, minutes).filter((b) => b.t >= from);
  };
}

test("a strategy test reads each timeframe on its own candles, with warm-up history", async () => {
  const now = Date.UTC(2026, 11, 17, 12);
  const minute = bars(60 * 24 * 40, { now, down: 60 * 24 * 40 });
  const settings = applyAveragingDraft(AVERAGING_DEFAULT, { symbol: "BTCUSDT", stopPct: 5, stopType: "market", leverage: 3, orders: 1 });
  // 3m and 5m together: 5m can't be built from 3m, so each is read on its own.
  const mixed = [{ conditions: [{ ind: "rsi", tf: "3m", op: "lt", value: 30, params: {} }, { ind: "rsi", tf: "5m", op: "lt", value: 30, params: {} }] }];
  const a = await testStrategy(settings, mixed, source(minute), now);
  assert.equal(a.base, "3m");
  assert.ok(a.signals > 0, "the 5m rule is read, not left empty");
  // A daily RSI next to a 1m rule: the daily candles start early enough to settle.
  const reads = [];
  const daily = [{ conditions: [{ ind: "rsi", tf: "1m", op: "lt", value: 30, params: {} }, { ind: "rsi", tf: "1d", op: "lt", value: 30, params: {} }] }];
  const b = await testStrategy(settings, daily, source(minute, reads), now);
  const day = reads.find((r) => r.minutes === 1440);
  assert.ok(now - day.from >= (14 + 15) * 86_400_000, "daily candles reach back past the 14 test days");
  assert.ok(b.signals > 0);
  assert.equal(b.days, 14);
});

test("a strategy is checked in plain sentences", () => {
  assert.deepEqual(validateStrategy({}), { ok: false, errors: ["Add at least one rule."] });
  const bad = validateStrategy({ long: [{ conditions: [{ ind: "rsi", tf: "2m", op: "lt", value: 30 }] }] });
  assert.match(bad.errors[0], /2m is not a timeframe/);
  const liq = validateStrategy({ long: [{ conditions: [{ ind: "liq_count", tf: "1m", op: "gt", value: 3 }] }] });
  assert.equal(liq.ok, true, "liquidation rules can be saved");
  const range = validateStrategy({ long: [{ conditions: [{ ind: "rsi", tf: "1m", op: "gt", value: 3, params: { len: 1 } }] }] });
  assert.match(range.errors[0], /Length must be between 2 and 100/);
  assert.equal(validateStrategy({ long: [{ conditions: [{ ind: "rsi", tf: "1m", op: "lt", value: "30" }] }] }).ok, true);
});

test("rules fire only on finished candles, and a cross fires once", () => {
  const b = bars(120, { down: 60 });
  const below = firesOn([{ conditions: [{ ind: "rsi", tf: "1m", op: "lt", value: 30, params: {} }] }], b, 1);
  assert.ok(below.slice(20, 60).every(Boolean));
  assert.ok(!below.slice(80).some(Boolean));
  const cross = firesOn([{ conditions: [{ ind: "rsi", tf: "1m", op: "cross_up", value: 50, params: {} }] }], b, 1);
  assert.equal(cross.filter(Boolean).length, 1);
});

test("the averaging replay opens only where the rules let it", () => {
  const b = bars(500, { down: 250 });
  const settings = { ...AVERAGING_DEFAULT, symbol: "BTCUSDT", stopPct: 5, leverage: 3 };
  assert.equal(backtest(settings, b, 1, () => false).trades, 0);
  assert.ok(backtest(settings, b, 1).trades > 0);
});

test("alerts: buy and sell follow the bot's direction, and a ticker must match", () => {
  assert.deepEqual(parseAlert({ action: "buy" }, "long", "SOLUSDT"), { ok: true, action: "open", symbol: null });
  assert.deepEqual(parseAlert({ action: "sell" }, "long", "SOLUSDT"), { ok: true, action: "close", symbol: null });
  assert.equal(parseAlert({ action: "sell", ticker: "BYBIT:SOLUSDT.P" }, "short", "SOLUSDT").action, "open");
  assert.match(parseAlert({ action: "open", symbol: "BTCUSDT" }, "long", "SOLUSDT").reason, /this bot trades SOLUSDT/);
  assert.match(parseAlert({}, "long", "SOLUSDT").reason, /open or close/);
  assert.throws(() => step(ALERT, "taken", "take"), /not allowed/);
});

/* ------------------------------------------------- the runner and the gate */

class Venue {
  constructor() { this.pos = null; this.sent = []; }
  async rules() { return { qtyStep: 0.001, priceStep: 0.01, minQty: 0.001, minNotional: 5 }; }
  async price() { return 100; }
  async balance() { return { equity: 1000, available: 1000 }; }
  async setLeverage() {}
  async position() { return this.pos ? { ...this.pos } : null; }
  async openOrders() { return []; }
  async place(order) {
    this.sent.push(order);
    if (order.type === "market" && !order.reduceOnly) this.pos = { side: order.leg, size: order.qty, avgPrice: 100, stopLoss: null, takeProfit: null };
    if (order.reduceOnly) this.pos = null;
    return { orderId: `o${this.sent.length}` };
  }
  async lookup(_s, clientId) {
    const o = this.sent.find((x) => x.clientId === clientId);
    return o ? { orderId: "o", status: "filled", filledQty: o.qty, avgPrice: 100 } : null;
  }
  async cancel() {}
  async protect(input) { if (this.pos) { this.pos.stopLoss = input.stopLoss ?? null; this.pos.takeProfit = input.takeProfit ?? null; } }
}

function desk(startWhen, extra = {}) {
  const settings = applyAveragingDraft(AVERAGING_DEFAULT, { symbol: "BTCUSDT", stopPct: 5, stopType: "market", leverage: 3, orders: 1, startWhen, ...extra });
  return { contexts: { [CTX]: { averagingBots: { b1: { name: "Bot", state: "running", enabled: true, settings } } } } };
}

test("a signal bot opens only on a fresh alert, uses it once, and closes on a close alert", async (t) => {
  let now = Date.UTC(2026, 11, 17, 12);
  const doc = desk("alert");
  const signals = memorySignalStore();
  // The file store, as the desk runs it: it hands back its live records.
  const dir = mkdtempSync(join(tmpdir(), "trellis-deals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = fileDealStore(join(dir, "trellis.json"));
  const venue = new Venue();
  const gate = createStartGate({ settings: () => doc, signals, bars: async () => [] });
  const round = () => runOnce({ settings: () => doc, venueFor: () => venue, store, gate, now: () => now });
  const bot = (hasTrade = false) => ({ id: "b1", running: true, hasTrade, settings: doc.contexts[CTX].averagingBots.b1.settings });

  await round();
  assert.equal(venue.sent.length, 0, "no alert, no trade");

  assert.equal(receiveAlert(signals, bot(), "b1", { secret: "wrong", action: "open" }, now).status, 401);
  const secret = signals.secret("b1");
  assert.equal(receiveAlert(signals, bot(), "b1", { secret, action: "open" }, now).body.state, "received");
  await round();
  assert.equal(venue.sent.filter((o) => o.type === "market").length, 1, "the alert opened one trade");
  assert.equal(signals.alerts("b1").at(-1).state, "taken");
  await round();
  assert.equal(venue.sent.filter((o) => o.type === "market" && !o.reduceOnly).length, 1, "used once");

  assert.equal(receiveAlert(signals, bot(true), "b1", { secret, action: "close" }, now).body.state, "received");
  await round();
  await round();
  assert.ok(venue.sent.some((o) => o.reduceOnly), "closed on the alert");
  assert.equal(signals.alerts("b1").at(-1).state, "taken");

  // An open alert the bot could not use within two minutes is let go.
  now += 10 * MIN;
  receiveAlert(signals, bot(), "b1", { secret, action: "open" }, now);
  now += 3 * MIN;
  await round();
  assert.equal(signals.alerts("b1").at(-1).state, "expired");
});

test("an alert is used once even when the exchange fails right after the entry", async () => {
  const now = Date.UTC(2026, 11, 17, 12);
  const doc = desk("alert");
  const signals = memorySignalStore();
  const store = memoryDealStore();
  const venue = new Venue();
  let fail = true;
  const lookup = venue.lookup.bind(venue);
  venue.lookup = async (...args) => { if (fail && venue.sent.length) { fail = false; throw new Error("exchange timed out"); } return lookup(...args); };
  const gate = createStartGate({ settings: () => doc, signals, bars: async () => [] });
  const secret = signals.secret("b1");
  receiveAlert(signals, { id: "b1", running: true, hasTrade: false, settings: doc.contexts[CTX].averagingBots.b1.settings }, "b1", { secret, action: "open" }, now);
  for (let i = 0; i < 3; i++) await runOnce({ settings: () => doc, venueFor: () => venue, store, gate, now: () => now + i * 1000 });
  assert.equal(signals.alerts("b1").at(-1).state, "taken");
  assert.equal(venue.sent.filter((o) => o.type === "market" && !o.reduceOnly).length, 1, "one entry for one alert");
});

test("TradingView controls persist, size stays bounded, and reversal waits for the original trade to close", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-signal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "trellis.json");
  const doc = desk("alert", { side: "both", firstOrderPct: 10, tpPct: 4, cooldownSec: 0 });
  const settings = doc.contexts[CTX].averagingBots.b1.settings;
  assert.deepEqual(validateAveraging(settings), []);
  const venue = new Venue();
  let holdClose = true;
  const place = venue.place.bind(venue);
  venue.place = async (order) => {
    const position = venue.pos;
    const answer = await place(order);
    if (holdClose && order.reduceOnly) venue.pos = position;
    return answer;
  };
  let now = Date.UTC(2026, 11, 17, 12);
  let signals, store, gate;
  const restart = () => {
    signals = fileSignalStore(dataFile);
    store = fileDealStore(dataFile);
    gate = createStartGate({ settings: () => doc, signals, bars: async () => [] });
  };
  restart();
  const secret = signals.secret("b1");
  const round = async () => {
    const result = await runOnce({ settings: () => doc, venueFor: () => venue, store, gate, now: () => ++now });
    assert.equal(result.get("b1")?.error, undefined);
  };
  const post = (action, alertId, fields = {}) => {
    const deal = store.get("b1");
    const hasTrade = !!deal && !["flat", "cooldown"].includes(deal.state);
    return receiveAlert(signals, { id: "b1", account: CTX, running: true, hasTrade, deal, settings }, "b1", {
      secret, action, alertId, symbol: "BTCUSDT", ...fields,
    }, ++now).body;
  };

  assert.equal(post("open", "old", { direction: "long" }).state, "received");
  assert.equal(post("pause", "pause").state, "taken");
  restart();
  assert.equal(post("open", "blocked", { direction: "long" }).state, "ignored");
  assert.equal(post("resume", "resume").state, "taken");
  await round();
  assert.equal(venue.sent.length, 0, "resume cannot replay an alert cancelled by pause");
  assert.equal(post("open", "wrong-pair", { direction: "long", symbol: "ETHUSDT" }).state, "ignored");
  assert.equal(post("open", "too-large", { direction: "long", firstOrderPct: 11 }).state, "ignored");
  assert.equal(post("open", "interrupted", { direction: "long" }).state, "received");
  venue.setLeverage = async () => { assert.equal(post("pause", "in-flight-pause").state, "taken"); };
  await round();
  assert.equal(venue.sent.length, 0, "a pause received while the entry checks the exchange prevents the order");
  venue.setLeverage = async () => {};
  assert.equal(post("resume", "in-flight-resume").state, "taken");
  assert.equal(post("open", "enter", { direction: "long", firstOrderPct: 5 }).state, "received");
  await round();
  await round();
  assert.equal(venue.sent[0].qty, 1.5, "5 percent of 1000 at 3x and a price of 100");
  restart();
  assert.equal(post("open", "enter", { direction: "long", firstOrderPct: 5 }).duplicate, true);
  const foreign = receiveAlert(signals, { id: "b1", account: "different:futures", running: true, hasTrade: true, deal: store.get("b1"), settings }, "b1", {
    secret, action: "close-all", alertId: "foreign", symbol: "BTCUSDT",
  }, ++now).body;
  assert.equal(foreign.state, "ignored");
  assert.equal(post("set-exits", "liquidation-stop", { stopPct: 50 }).state, "ignored");
  assert.equal(post("set-exits", "exit", { stopPct: 3, tpPct: 8 }).state, "taken");
  restart();
  await round();
  assert.deepEqual([venue.pos.stopLoss, venue.pos.takeProfit], [97, 108]);
  assert.equal(post("reverse", "reverse", { direction: "short" }).state, "received");
  await round();
  assert.equal(venue.sent.filter((order) => order.reduceOnly).length, 1);
  restart();
  await round();
  assert.equal(venue.sent.filter((order) => order.leg === "short").length, 0, "the old position is still on the exchange");
  holdClose = false;
  venue.pos = null;
  await round();
  await round();
  await round();
  assert.equal(venue.sent.filter((order) => order.leg === "short" && !order.reduceOnly).length, 1);
  assert.equal(venue.pos.stopLoss, 105, "the previous deal's override did not follow the new position");
  assert.equal(post("reverse", "reverse", { direction: "short" }).duplicate, true);
  assert.equal(post("close-all", "close").state, "received");
  await round();
  assert.equal(venue.pos, null);
});

test("a close alert waits while the trade is still opening, then closes it", () => {
  const signals = memorySignalStore();
  const secret = signals.secret("b1");
  const doc = desk("alert");
  const gate = createStartGate({ settings: () => doc, signals, bars: async () => [] });
  receiveAlert(signals, { id: "b1", running: true, hasTrade: true, settings: doc.contexts[CTX].averagingBots.b1.settings }, "b1", { secret, action: "close" }, 1);
  assert.equal(gate.takeClose("b1", 2, "settling"), false);
  assert.equal(signals.alerts("b1").at(-1).state, "received", "kept for the next round");
  assert.equal(gate.takeClose("b1", 3, "closable"), true);
  assert.equal(signals.alerts("b1").at(-1).state, "taken");
});

test("an alert for a switched-off bot is kept as not used, with the reason", () => {
  const signals = memorySignalStore();
  const secret = signals.secret("b1");
  const doc = desk("alert");
  const answer = receiveAlert(signals, { id: "b1", running: false, hasTrade: false, settings: doc.contexts[CTX].averagingBots.b1.settings }, "b1", { secret, action: "open" }, 1);
  assert.equal(answer.body.state, "ignored");
  assert.match(answer.body.note, /switched off/);
});

test("a strategy bot opens when its rules are met on the latest candles", async () => {
  const now = Date.UTC(2026, 11, 17, 12);
  const doc = desk("rules", { strategyId: "dip" });
  doc.strategies = { dip: { name: "Dip", def: { long: [{ conditions: [{ ind: "rsi", tf: "1m", op: "lt", value: 30, params: {} }] }], short: [] } } };
  const venue = new Venue();
  let falling = false;
  const gate = createStartGate({ settings: () => doc, signals: memorySignalStore(), bars: async (_s, _c, minutes, from, to) => bars(Math.floor((to - from) / (minutes * MIN)), { now: to, down: falling ? 1e9 : 0 }) });
  const store = memoryDealStore();
  await runOnce({ settings: () => doc, venueFor: () => venue, store, gate, now: () => now });
  assert.equal(venue.sent.length, 0);
  assert.equal(gate.reading("b1").met, false);
  falling = true;
  await runOnce({ settings: () => doc, venueFor: () => venue, store, gate, now: () => now + 60 * MIN });
  assert.equal(gate.reading("b1").met, true);
  assert.equal(venue.sent.filter((o) => o.type === "market").length, 1);
});

test("the ready-made trend bot waits for the latest closed candle and retries within the same period", async () => {
  const boundary = Date.UTC(2026, 11, 17, 12);
  const fourHours = 240 * MIN;
  const day = 1440 * MIN;
  const priceAt = (t) => 100 + (t - boundary) / (10 * day);
  const candle = (t, span) => {
    const o = priceAt(t);
    const c = span === fourHours && t === boundary - span ? 75 : priceAt(t + span);
    return { t, o, c, h: Math.max(o, c), l: Math.min(o, c), v: 1 };
  };
  let fourHourReads = 0;
  const gate = createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async (_symbol, _category, minutes, from, to) => {
    const span = minutes * MIN;
    const next = Math.floor(to / span) * span;
    const history = [];
    for (let t = Math.ceil(from / span) * span; t < next; t += span) history.push(candle(t, span));
    if (span !== fourHours) return history;
    fourHourReads += 1;
    if (fourHourReads <= 2) history.pop();
    if (fourHourReads >= 2) history.push(candle(next, span));
    return history;
  } });
  const bot = { id: "starter", settings: STARTERS[0].settings };

  assert.equal(await gate.allows(bot, boundary), false, "an old candle cannot reuse its qualifying signal after the next one closes");
  assert.equal(await gate.allows(bot, boundary + 1_000), false, "a newer unfinished candle does not cover the missing one");
  assert.match(gate.reading(bot.id).error, /latest closed 4h candle/);
  assert.equal(await gate.allows(bot, boundary + 2_000), false, "the newly arrived candle invalidates the old long signal");
  assert.equal(gate.reading(bot.id).error, null);
  assert.ok(gate.reading(bot.id).conditions.every(({ value }) => typeof value === "number"));
  assert.equal(await gate.allows(bot, boundary + 3_000), false);
  assert.equal(fourHourReads, 3, "only a response with the latest closed candle is cached");
  assert.equal(await gate.allows(bot, boundary + fourHours + 1_000), "long", "a fresh qualifying candle can open a trade");
});

test("a two-way bot waits when the other side's candles are missing", async () => {
  const now = Date.UTC(2026, 11, 17, 12);
  const doc = desk("rules", { strategyId: "both", side: "both" });
  const condition = (tf) => ({ conditions: [{ ind: "rsi", tf, op: "lt", value: 30, params: {} }] });
  doc.strategies = { both: { name: "Both", def: { long: [condition("1m")], short: [condition("5m")] } } };
  const bot = { id: "b1", settings: doc.contexts[CTX].averagingBots.b1.settings };
  let haveShort = false;
  const gate = createStartGate({ settings: () => doc, signals: memorySignalStore(), bars: async (_s, _c, minutes) => {
    if (minutes === 5 && !haveShort) return [];
    const candles = bars(500, { now, down: minutes === 1 ? 500 : 0 });
    return minutes === 1 ? candles : aggregate(candles, 1, 5);
  } });
  assert.equal(await gate.allows(bot, now), false);
  assert.match(gate.reading(bot.id).error, /latest closed 5m candle/);
  haveShort = true;
  assert.equal(await gate.allows(bot, now + 1000), "long");
});

/* --------------------------------------------------------------- routes */

function harness(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-strategy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = seedSettings();
  const deps = {
    settings,
    config: { dataFile: join(root, "trellis.json"), version: "0.1.0", host: "127.0.0.1", port: 8790, publicOrigin: null },
    bars: async (_s, _c, minutes, from, to) => bars(Math.min(3000, Math.floor((to - from) / (minutes * MIN))), { now: to, down: 150 }),
  };
  const all = [...strategyRoutes, ...bundleRoutes];
  const call = async (method, path, body) => {
    const route = all.find((r) => r.method === method && r.path === path.split("?")[0]);
    const url = new URL(`http://desk${path}`);
    const response = await route.handle({ url, body: body === undefined ? "" : JSON.stringify(body), method }, deps);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  return { deps, call };
}

const DEF = { long: [{ conditions: [{ ind: "rsi", tf: "15m", op: "lt", value: 30 }] }] };

test("strategies save, check, test and delete; a strategy in use can't be deleted", async (t) => {
  const { deps, call } = harness(t);
  assert.equal((await call("POST", "/api/strategy/save", { name: "", def: DEF })).status, 400);
  const saved = await call("POST", "/api/strategy/save", { name: "RSI dip", def: DEF });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.strategy.id, "rsi-dip");
  const list = await call("GET", "/api/strategy");
  assert.equal(list.body.strategies.length, 1);
  assert.deepEqual(list.body.indicators.filter((i) => i.liq).map((i) => i.id), ["liq_volume", "liq_count", "liq_imbalance", "liq_max", "liq_pace"]);

  const liqDef = { long: [{ conditions: [{ ind: "liq_volume", tf: "1m", op: "gt", value: 1 }] }] };
  const liqTest = await call("POST", "/api/strategy/backtest", { def: liqDef, side: "long", symbol: "BTCUSDT" });
  assert.equal(liqTest.status, 400);
  assert.match(liqTest.body.error, /can't be tested on past prices/);
  const liqCheck = await call("POST", "/api/strategy/check", { def: liqDef, side: "long", symbol: "BTCUSDT" });
  assert.equal(liqCheck.status, 200);
  assert.equal(liqCheck.body.met, false);
  assert.match(liqCheck.body.note, /switched off/);

  const check = await call("POST", "/api/strategy/check", { def: DEF, side: "long", symbol: "BTCUSDT" });
  assert.equal(check.status, 200);
  assert.equal(check.body.conditions.length, 1);
  const noShort = await call("POST", "/api/strategy/check", { def: DEF, side: "short", symbol: "BTCUSDT" });
  assert.match(noShort.body.error, /no short rules/);

  const run = await call("POST", "/api/strategy/backtest", { def: DEF, side: "long", symbol: "BTCUSDT", settings: { leverage: 3, stopPct: 5 } });
  assert.equal(run.status, 200, run.body.error);
  assert.ok(run.body.signals > 0);
  assert.equal(run.body.base, "15m");

  deps.settings.contexts[CTX].averagingBots = { b1: { name: "Dip bot", state: "off", enabled: false, settings: { ...AVERAGING_DEFAULT, startWhen: "rules", strategyId: "rsi-dip" } } };
  const refused = await call("POST", "/api/strategy/delete", { id: "rsi-dip" });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Dip bot uses this strategy/);
  deps.settings.contexts[CTX].averagingBots = {};
  assert.equal((await call("POST", "/api/strategy/delete", { id: "rsi-dip" })).status, 200);
});

test("a saved TA-Lib and SMC rule agrees in Check now, backtest and the bot start gate", async (t) => {
  const { deps, call } = harness(t);
  const now = Date.UTC(2026, 11, 17, 12);
  t.mock.method(Date, "now", () => now);
  const pattern = [
    [100, 100.2, 99.8, 100],
    [100, 101.7, 99.95, 101.5],
    [102, 102.6, 102, 102.3],
    [102, 102.2, 98, 100.4],
    [100.4, 100.5, 99.8, 100],
    [100, 100.2, 99.7, 100],
  ];
  const length = 60 * 24 * 25 + 3;
  const candles = Array.from({ length }, (_, i) => {
    const [o, h, l, c] = pattern[i % pattern.length];
    return { t: now - (length - i) * MIN, o, h, l, c, v: 100 };
  });
  deps.bars = source(candles);
  const def = { long: [{ conditions: [
    { ind: "ta_sma", tf: "1m", op: "gt", value: 100.5, params: { optInTimePeriod: 3 } },
    { ind: "smc_fvg", tf: "1m", op: "gt", value: 0, params: {} },
  ] }], short: [] };
  const list = await call("GET", "/api/strategy");
  assert.ok(list.body.indicators.some((item) => item.id === "ta_sma" && item.groupLabel.startsWith("TA-Lib")));
  assert.ok(list.body.indicators.some((item) => item.id === "smc_fvg" && item.event === "directional"));
  const saved = await call("POST", "/api/strategy/save", { name: "SMA and gap", def });
  assert.equal(saved.status, 200, saved.body.error);
  const { id } = saved.body.strategy;
  const disk = JSON.parse(readFileSync(deps.config.dataFile, "utf8"));
  assert.deepEqual(disk.strategies[id].def, def);

  const settings = { ...AVERAGING_DEFAULT, symbol: "BTCUSDT", startWhen: "rules", strategyId: id, side: "long" };
  const bot = { id: "b-ta-smc", settings };
  const gate = createStartGate({ settings: () => disk, signals: memorySignalStore(), bars: deps.bars });
  const body = { def: disk.strategies[id].def, side: "long", symbol: "BTCUSDT" };
  const checked = await call("POST", "/api/strategy/check", body);
  assert.equal(checked.status, 200, checked.body.error);
  assert.equal(checked.body.met, true);
  assert.equal(await gate.allows(bot, now - 1), false, "still-open gap candle cannot trigger an entry");
  assert.equal(await gate.allows(bot, now), true);
  assert.deepEqual(gate.reading(bot.id).conditions.map(({ side, ...condition }) => condition), checked.body.conditions);

  const backtest = await call("POST", "/api/strategy/backtest", { ...body, settings: { leverage: 3, stopPct: 5 } });
  assert.equal(backtest.status, 200, backtest.body.error);
  assert.ok(backtest.body.signals > 0);

  const sparse = createStartGate({
    settings: () => disk, signals: memorySignalStore(), bars: async () => candles.slice(-2),
  });
  assert.equal(await sparse.allows(bot, now), false, "both lookbacks need the full consecutive candle window");
  assert.ok(sparse.reading(bot.id).conditions.every(({ value, met }) => value === null && !met));

  disk.strategies[id].def.short = [{ conditions: [
    { ind: "ta_sma", tf: "1m", op: "lt", value: 5, params: { optInTimePeriod: 8 } },
  ] }];
  const both = { ...bot, settings: { ...settings, side: "both" } };
  const noShortReading = createStartGate({
    settings: () => disk, signals: memorySignalStore(), bars: async () => candles.slice(-3),
  });
  assert.equal(await noShortReading.allows(both, now), false, "a long match does not overrule a warming-up short");
  assert.equal(noShortReading.reading(both.id).conditions[0].met, true);
  assert.equal(noShortReading.reading(both.id).conditions[2].value, null);
  assert.equal(await gate.allows(both, now), "long");
});

test("the webhook and the page's test alert take the same path", async (t) => {
  const { deps, call } = harness(t);
  deps.settings.contexts[CTX].averagingBots = { b1: { name: "SOL alerts", state: "running", enabled: true, settings: { ...AVERAGING_DEFAULT, symbol: "SOLUSDT", startWhen: "alert" } } };
  const info = await call("GET", `/api/bots/averaging/alerts?ctx=${CTX}&id=b1`);
  assert.equal(info.body.reachable, false, "a loopback desk says TradingView can't reach it");
  assert.match(info.body.url, /\/api\/tv\/b1$/);
  const secret = JSON.parse(info.body.messages.open).secret;
  const hook = (body) => tvWebhook({ url: new URL("http://desk/api/tv/b1"), body, method: "POST" }, deps);
  assert.equal(hook(JSON.stringify({ secret: "nope", action: "open" })).status, 401);
  assert.equal(hook("not json").status, 401);
  const ok = hook(JSON.stringify({ secret, action: "buy", symbol: "SOLUSDT" }));
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).state, "received");
  const pause = JSON.stringify({ secret, action: "pause", alertId: "one", symbol: "SOLUSDT" });
  assert.equal(JSON.parse(hook(pause).body).state, "taken");
  assert.equal(JSON.parse(hook(pause).body).duplicate, true);
  assert.equal((await call("GET", `/api/bots/averaging/alerts?ctx=${CTX}&id=b1`)).body.pausedByAlert, true);
  const test2 = await call("POST", "/api/bots/averaging/alerts/test", { ctx: CTX, id: "b1", action: "close" });
  assert.equal(test2.body.state, "ignored", "the test never queues a close");
  const testOpen = await call("POST", "/api/bots/averaging/alerts/test", { ctx: CTX, id: "b1", action: "open" });
  assert.equal(testOpen.body.state, "ignored");
  const log = (await call("GET", `/api/bots/averaging/alerts?ctx=${CTX}&id=b1`)).body.alerts;
  assert.match(log[0].note, /Test alert recorded on this desk/);
  await call("POST", "/api/bots/averaging/alerts/rotate", { ctx: CTX, id: "b1" });
  assert.equal(hook(JSON.stringify({ secret, action: "open" })).status, 401, "the old secret stops working");
});

test("settings move between desks without keys, and bots arrive switched off", async (t) => {
  const from = harness(t);
  await from.call("POST", "/api/strategy/save", { name: "RSI dip", def: DEF });
  // A second strategy with the same name: each bot must keep its own.
  const deeper = structuredClone(DEF);
  deeper.long[0].conditions[0].value = 20;
  await from.call("POST", "/api/strategy/save", { name: "RSI dip", def: deeper });
  assert.ok(from.deps.settings.strategies["rsi-dip-2"]);
  from.deps.settings.contexts[CTX].averagingBots = {
    b1: { name: "Dip bot", state: "running", enabled: true, settings: { ...AVERAGING_DEFAULT, startWhen: "rules", strategyId: "rsi-dip" } },
    b2: { name: "Deep dip bot", state: "off", enabled: false, settings: { ...AVERAGING_DEFAULT, startWhen: "rules", strategyId: "rsi-dip-2" } },
  };
  const exported = await from.call("GET", "/api/settings/export-bundle");
  const text = JSON.stringify(exported.body.bundle);
  assert.ok(!/secret|apiKey|password|webhookUrl/i.test(text), "no secrets in the file");

  const to = harness(t);
  await to.call("POST", "/api/strategy/save", { name: "RSI dip", def: DEF });
  const imported = await to.call("POST", "/api/settings/import-bundle", { bundle: exported.body.bundle });
  assert.equal(imported.status, 200, imported.body.error);
  assert.deepEqual(imported.body.imported, { strategies: 2, bots: 2 });
  const byName = Object.fromEntries(Object.values(to.deps.settings.contexts[CTX].averagingBots).map((b) => [b.name, b]));
  assert.equal(byName["Dip bot"].enabled, false);
  const ruleOf = (b) => to.deps.settings.strategies[b.settings.strategyId].def.long[0].conditions[0].value;
  assert.equal(byName["Dip bot"].settings.strategyId, "rsi-dip-2", "the bot follows the strategy imported with it");
  assert.equal(ruleOf(byName["Dip bot"]), DEF.long[0].conditions[0].value);
  assert.equal(ruleOf(byName["Deep dip bot"]), 20, "same-named strategies stay apart");

  const replaced = await to.call("POST", "/api/settings/import-bundle?replace=1", { bundle: exported.body.bundle });
  assert.equal(replaced.status, 200);
  assert.equal(Object.keys(to.deps.settings.strategies).length, 2);
  assert.equal(Object.keys(to.deps.settings.contexts[CTX].averagingBots).length, 2);

  assert.equal((await to.call("POST", "/api/settings/import-bundle", { bundle: { kind: "other" } })).status, 400);
  const newer = await to.call("POST", "/api/settings/import-bundle", { bundle: { ...exported.body.bundle, app: "9.0.0" } });
  assert.equal(newer.status, 409);
});
