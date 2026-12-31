import test from "node:test";
import assert from "node:assert/strict";
import { createStartGate, forcedCloseUsd, memorySignalStore, startWhenOf } from "../src/runtime/start-gate.ts";
import { AVERAGING_DEFAULT, applyAveragingDraft, validateAveraging, summariseAveraging } from "../src/domain/averaging-bot.ts";
import { liveDataOn } from "../src/feed/switches.ts";
import { LiqRing } from "../src/feed/ring.ts";

const settings = (extra = {}) => applyAveragingDraft(AVERAGING_DEFAULT, { symbol: "BTCUSDT", side: "long", startWhen: "liquidation", liqMinUsd: 50000, liqWindowSec: 30, ...extra });
const gateWith = (feed) => createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async () => [], liquidations: () => feed });
const close = (ts, sizeUsd, side = "long", symbol = "BTCUSDT") => ({ ts, sizeUsd, side, symbol });

test("forced closes are added up for the bot's pair and side inside the window", () => {
  const tape = [close(1000, 20000), close(2000, 40000), close(2500, 99999, "short"), close(2600, 99999, "long", "ETHUSDT"), close(9000, 5000)];
  assert.equal(forcedCloseUsd(tape, "BTCUSDT", "long", 0, 3000), 60000);
  assert.equal(forcedCloseUsd(tape, "BTCUSDT", "long", 1000, 3000), 40000);
  assert.equal(forcedCloseUsd(tape, "BTCUSDT", "short", 0, 3000), 99999);
});

test("a liquidation bot waits for a big enough burst, and one burst opens one trade", async () => {
  const tape = [];
  const gate = gateWith({ live: () => true, recent: () => tape });
  const bot = { id: "avg-1", settings: settings() };
  assert.equal(startWhenOf(bot.settings), "liquidation");
  const t0 = 1_000_000;
  assert.equal(await gate.allows(bot, t0), false);
  tape.push(close(t0 + 1000, 30000));
  assert.equal(await gate.allows(bot, t0 + 2000), false);
  assert.deepEqual(gate.liquidationReading("avg-1"), { at: t0 + 2000, met: false, seenUsd: 30000, needUsd: 50000, windowSec: 30, error: null });
  tape.push(close(t0 + 3000, 25000));
  assert.equal(await gate.allows(bot, t0 + 4000), true);
  gate.opened("avg-1", t0 + 4000);
  // The same burst is spent; only newer forced closes count.
  assert.equal(await gate.allows(bot, t0 + 5000), false);
  tape.push(close(t0 + 6000, 60000));
  assert.equal(await gate.allows(bot, t0 + 7000), true);
  // Old forced closes fall out of the window.
  gate.opened("avg-1", t0 + 7000);
  tape.push(close(t0 + 8000, 60000));
  assert.equal(await gate.allows(bot, t0 + 8000 + 31_000), false);
});

test("a short bot counts shorts being closed, and no feed means no trade", async () => {
  const tape = [close(5000, 80000, "long")];
  const gate = gateWith({ live: () => true, recent: () => tape });
  const short = { id: "avg-2", settings: settings({ side: "short" }) };
  assert.equal(await gate.allows(short, 6000), false);
  tape.push(close(5500, 80000, "short"));
  assert.equal(await gate.allows(short, 6000), true);

  const off = gateWith(null);
  assert.equal(await off.allows({ id: "avg-3", settings: settings() }, 6000), false);
  assert.match(off.liquidationReading("avg-3").error, /switched off/);

  const stale = gateWith({ live: () => false, recent: () => [] });
  assert.equal(await stale.allows({ id: "avg-4", settings: settings() }, 6000), false);
  assert.match(stale.liquidationReading("avg-4").error, /reconnecting/);
});

test("liquidation settings are checked and described in words", () => {
  assert.equal(validateAveraging(settings()).some((p) => p.path === "liqMinUsd" || p.path === "startWhen"), false);
  assert.equal(validateAveraging(settings({ liqMinUsd: 5 })).some((p) => p.path === "liqMinUsd"), true);
  // The limits only apply to a bot that starts on forced closes.
  assert.equal(validateAveraging(settings({ startWhen: "now", liqMinUsd: 5 })).some((p) => p.path === "liqMinUsd"), false);
  assert.match(JSON.stringify(summariseAveraging(settings())), /50,000 USD of long positions are forcibly closed within 30 seconds/);
});

test("live market data requires opt-in and offline mode takes precedence", () => {
  assert.equal(liveDataOn(undefined, {}), false);
  assert.equal(liveDataOn("1", {}), true);
  assert.equal(liveDataOn("1", { TRELLIS_OFFLINE: "1" }), false);
  assert.equal(liveDataOn("0", {}), false);
});

test("percentile entries use earlier measured sizes on the selected feed and direction", async () => {
  const source = "bybit-usdt";
  const ring = new LiqRing();
  const at = 100_000;
  const put = (ts, sizeUsd, extra = {}, lane = source) => ring.ingest({
    source: lane, nativeSymbol: "BTCUSDT", side: "long", price: 100, sizeUsd, ts, timestampOrigin: "venue", ...extra,
  }, ts, lane);
  for (let i = 0; i < 30; i++) put(at - 60_000 + i, 1000 + 100 * i);
  put(at - 3, 50_000, { side: "short" });
  put(at - 2, 50_000, {}, "binance-usdt");
  put(at - 1, 50_000, { sizeEstimated: true });
  const gate = createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async () => [],
    liquidations: () => ({ live: () => true, recent: () => ring.all(), ring }), liquidationSources: () => [source] });
  const bot = { id: "rank", settings: settings({ liqSizeMode: "percentile", liqPercentile: 90 }) };
  assert.equal(await gate.allows(bot, at, "demo:futures"), false);
  put(at, 10_000);
  assert.equal(await gate.allows(bot, at + 1, "demo:futures"), true);
  assert.deepEqual(gate.liquidationReading(bot.id).percentile, { rank: 90, thresholdUsd: 3610, met: true });
  const both = { id: "both", settings: settings({ liqSizeMode: "both", liqPercentile: 90, liqMinUsd: 15_000 }) };
  assert.equal(await gate.allows(both, at + 1, "demo:futures"), false);
  put(at + 2, 5_000);
  assert.equal(await gate.allows(both, at + 3, "demo:futures"), true);
  gate.opened(bot.id, at + 3);
  assert.equal(await gate.allows(bot, at + 4, "demo:futures"), false);
  assert.equal(ring.sizes.rows([source], at + 4).find((row) => row.side === "long").count, 32);
});
