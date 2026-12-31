// Liquidation bands: an averaging bot that starts on a burst of forced closes
// past its band around the VWAP. The band source (`runtime/bot-bands.ts`) runs a
// real band cache per bot, here with a fake engine and fake candles.
import test from "node:test";
import assert from "node:assert/strict";
import { createStartGate, memorySignalStore, startWhenOf, newestClosePrice } from "../src/runtime/start-gate.ts";
import { createBotBands, bandDocumentFor, bandEdges, pastEdge, botBandsOn } from "../src/runtime/bot-bands.ts";
import { AVERAGING_DEFAULT, applyAveragingDraft, validateAveraging, summariseAveraging } from "../src/domain/averaging-bot.ts";
import { bandSettings } from "../src/engine/bands/cache.ts";

const FIVE_MIN = 300_000;
const AT = Date.UTC(2026, 11, 18, 9, 0, 0);

const settings = (extra = {}) => applyAveragingDraft(AVERAGING_DEFAULT, {
  symbol: "BTCUSDT", side: "long", startWhen: "bands", liqMinUsd: 50000, liqWindowSec: 30,
  bandTimeframe: "5m", bandLookbackDays: 1, bandRisk: 2, ...extra,
});
const close = (ts, sizeUsd, price, side = "long", symbol = "BTCUSDT") => ({ ts, sizeUsd, price, side, symbol });

/** A day of 5-minute candles ending at AT, every close at 100: the VWAP is 100. */
function flatDay() {
  const count = 300;
  return Array.from({ length: count }, (_, i) => ({ openTime: AT - (count - i) * FIVE_MIN, high: 101, low: 99, close: 100, volume: 10 }));
}

/** The engine's band answer: a 2% long band and a 3% short band. */
const engine = {
  calls: 0,
  async call(op) {
    this.calls += 1;
    assert.equal(op, "bands");
    return { kind: "bands", longVWAP: 0.02, shortVWAP: 0.03, rawLongVWAP: 0.02, rawShortVWAP: 0.03,
      lastLongVWAPUpdateTimestamp: AT - FIVE_MIN, lastShortVWAPUpdateTimestamp: AT - FIVE_MIN };
  },
};

/** Wait for every band worker's first pass to land. */
async function settle(bands) {
  for (let i = 0; i < 200; i++) {
    if (bands.list().every((row) => row.band.state === "ready")) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the band never became ready");
}

test("a bot's band settings become the band cache's document", () => {
  const doc = bandDocumentFor({ bandTimeframe: "15m", bandLookbackDays: 3, bandRisk: 5 });
  assert.deepEqual(doc.entry, { vwmaTimeframe: "15m", vwmaPeriod: 5, olbLongRisk: 5, olbShortRisk: 5, olbLookbackDays: 3 });
  // Unknown choices fall back to the defaults rather than to an unsupported span.
  assert.equal(bandDocumentFor({ bandTimeframe: "7m" }).entry.vwmaTimeframe, "5m");
  assert.equal(bandSettings(bandDocumentFor({})).refusal, null);
  // Seven days of 1-minute candles still fits the cache's window.
  assert.equal(bandSettings(bandDocumentFor({ bandTimeframe: "1m", bandLookbackDays: 7 })).targetRefusal, null);
});

test("edges sit around the VWAP, and only a flush past the bot's edge counts", () => {
  const record = { vwap: 100, long: 0.02, short: 0.03, ready: true };
  assert.deepEqual(bandEdges(record), { lower: 98, upper: 103 });
  assert.equal(pastEdge(record, "long", 97.9), true);
  assert.equal(pastEdge(record, "long", 98), false);
  assert.equal(pastEdge(record, "short", 103.1), true);
  assert.equal(pastEdge(record, "short", 102), false);
  assert.equal(pastEdge({ ...record, vwap: null }, "long", 50), false);
});

test("the newest forced close on the bot's side gives the price", () => {
  const tape = [close(1000, 1, 99), close(3000, 1, 97), close(2000, 1, 95), close(4000, 1, 120, "short")];
  assert.equal(newestClosePrice(tape, "BTCUSDT", "long", 0, 5000), 97);
  assert.equal(newestClosePrice(tape, "BTCUSDT", "long", 3000, 5000), null);
});

test("a band bot trades a burst only past its band, once the band is ready", async (t) => {
  const bands = createBotBands({ engine, fetchCandles: async () => flatDay(), enabled: true, now: () => AT, log: () => {} });
  t.after(() => bands.stop());
  const tape = [];
  const gate = createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async () => [],
    liquidations: () => ({ live: () => true, recent: () => tape }), bands: () => bands });
  const bot = { id: "band-1", settings: settings() };
  assert.equal(startWhenOf(bot.settings), "bands");

  // First ask: the band starts warming, so no trade even with a burst.
  tape.push(close(AT - 1000, 80000, 97));
  assert.equal(await gate.allows(bot, AT), false);
  await settle(bands);

  // Band ready (VWAP 100, floor 98). A big burst at 99 is inside the band: no trade.
  tape.length = 0;
  tape.push(close(AT - 500, 80000, 99));
  assert.equal(await gate.allows(bot, AT), false);
  let reading = gate.liquidationReading("band-1");
  assert.equal(reading.band.state, "ready");
  assert.equal(reading.band.vwap, 100);
  assert.equal(reading.band.lower, 98);
  assert.equal(reading.band.past, false);

  // A burst that flushed below the floor opens the trade.
  tape.push(close(AT - 100, 10000, 97.5));
  assert.equal(await gate.allows(bot, AT), true);
  reading = gate.liquidationReading("band-1");
  assert.equal(reading.band.past, true);
  assert.equal(reading.band.price, 97.5);

  // Past the floor but too small a burst: no trade.
  gate.opened("band-1", AT);
  tape.push(close(AT + 1000, 1000, 96));
  assert.equal(await gate.allows(bot, AT + 2000), false);

  // The Bands screen sees the bot's band.
  const [row] = bands.list();
  assert.equal(row.botId, "band-1");
  assert.equal(row.band.state, "ready");
});

test("a short band bot waits above the ceiling", async (t) => {
  const bands = createBotBands({ engine, fetchCandles: async () => flatDay(), enabled: true, now: () => AT, log: () => {} });
  t.after(() => bands.stop());
  const tape = [close(AT - 100, 80000, 104, "short")];
  const gate = createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async () => [],
    liquidations: () => ({ live: () => true, recent: () => tape }), bands: () => bands });
  const bot = { id: "band-2", settings: settings({ side: "short" }) };
  await gate.allows(bot, AT);
  await settle(bands);
  assert.equal(await gate.allows(bot, AT), true);
  // A new burst that stayed under the ceiling does not.
  gate.opened("band-2", AT);
  tape.push(close(AT + 100, 80000, 102, "short"));
  assert.equal(await gate.allows(bot, AT + 200), false);
  assert.equal(gate.liquidationReading("band-2").band.upper, 103);
});

test("switched off, a band bot says so and never trades", async () => {
  const off = createBotBands({ engine: null, fetchCandles: null, enabled: false });
  const gate = createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async () => [],
    liquidations: () => ({ live: () => true, recent: () => [close(AT - 10, 1e9, 1)] }), bands: () => off });
  assert.equal(await gate.allows({ id: "b", settings: settings() }, AT), false);
  assert.equal(gate.liquidationReading("b").band.state, "off");
  assert.match(gate.liquidationReading("b").band.note, /Bands are off.*TRELLIS_BANDS=1/);
  assert.equal(botBandsOn({ TRELLIS_OFFLINE: "1" }), false);
  assert.equal(botBandsOn({ TRELLIS_BANDS: "0" }), false);
  assert.equal(botBandsOn({}), false);
  assert.equal(botBandsOn({ TRELLIS_BANDS: "1" }), true);
});

test("a changed pair starts a new band; an idle one is let go", async () => {
  let now = AT;
  const started = [];
  const stopped = [];
  const bands = createBotBands({ enabled: true, engine: null, fetchCandles: null, now: () => now, idleMs: 60_000,
    workerFor: (id) => ({ start: (watched) => started.push(`${id}:${watched().join()}`), stop: () => stopped.push(id), snapshot: () => ({}) }) });
  bands.bandFor({ id: "x", settings: settings() });
  bands.bandFor({ id: "x", settings: settings() });
  assert.deepEqual(started, ["x:BTCUSDT"]);
  bands.bandFor({ id: "x", settings: settings({ symbol: "ETHUSDT" }) });
  assert.deepEqual(started, ["x:BTCUSDT", "x:ETHUSDT"]);
  assert.deepEqual(stopped, ["x"]);
  now += 61_000;
  assert.equal(bands.list().length, 0);
  assert.deepEqual(stopped, ["x", "x"]);
});

test("band settings are checked only on band bots and described in words", () => {
  assert.deepEqual(validateAveraging(settings()), []);
  assert.equal(validateAveraging(settings({ bandLookbackDays: 0 })).some((p) => p.path === "bandLookbackDays"), true);
  assert.equal(validateAveraging(settings({ bandTimeframe: "7m" })).some((p) => p.path === "bandTimeframe"), true);
  // A bot that is not a band bot ignores them, and an older saved bot without them still passes.
  const older = { ...applyAveragingDraft(AVERAGING_DEFAULT, { symbol: "BTCUSDT" }) };
  delete older.bandTimeframe; delete older.bandLookbackDays; delete older.bandRisk;
  assert.deepEqual(validateAveraging(older), []);
  assert.match(JSON.stringify(summariseAveraging(settings())), /below its liquidation band/);
});
