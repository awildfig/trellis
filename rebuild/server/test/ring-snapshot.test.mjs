import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ENTRY_EXPIRY } from "../src/feed/freshness.ts";
import { LiqHub } from "../src/feed/liq.ts";
import { overlayTiming } from "../src/runtime/liq-overlay.ts";
import { ringSnapshotSource } from "../src/runtime/scheduler.ts";
import { seedSettings } from "../src/state/store.ts";

const AT = 1_700_000_000_000;
const BASE_MONO = 10_000;

function clocks() {
  let wall = AT;
  let mono = BASE_MONO;
  return {
    now: () => wall,
    monotonicNow: () => mono,
    advance(to, monotonicTo = to) {
      wall = AT + to;
      mono = BASE_MONO + monotonicTo;
    },
  };
}

function fixture(settings = seedSettings(), options = {}) {
  const clock = clocks();
  const hub = new LiqHub({ env: {}, ...clock, ...options.hub });
  const source = ringSnapshotSource(() => hub, options);
  return {
    hub, clock, settings,
    read(context = "env:futures") {
      return source({ context, botId: "bot1", settings, now: clock.now(), monotonicNow: clock.monotonicNow() });
    },
    bybit(sourceId, symbol, eventMs, price = 100, { side = "Buy", qty = 2 } = {}) {
      return hub.streamFor(sourceId).receive({ data: [{ T: AT + eventMs, s: symbol, S: side, v: qty, p: price }] });
    },
    binance(symbol, eventMs, price = 101, { side = "SELL", qty = 3 } = {}) {
      return hub.streamFor("binance-usdt").receive({
        e: "forceOrder", o: { T: AT + eventMs, s: symbol, q: qty, p: price, S: side },
      });
    },
  };
}

test("the real seed context uses the home lane and resolves its own watches", () => {
  const settings = seedSettings();
  const other = { entry: {} };
  Object.assign(settings.contexts, { "second:futures": other, "third:futures": other, "empty:futures": other });
  const watched = {
    "env:futures": ["BTCUSDT"],
    "second:futures": ["ETHUSDT"],
    "third:futures": ["SOLUSDT"],
  };
  const bands = { BTCUSDT: { symbol: "BTCUSDT", ready: true } };
  const f = fixture(settings, {
    venue: (id) => id === "second:futures" ? "binance" : "bybit",
    watched: (id) => watched[id] ?? [],
    bands: (id) => id === "env:futures" ? bands : {},
    marks: () => ({ BTCUSDT: 61_000 }),
  });
  f.bybit("bybit-usdt", "BTCUSDT", 0);
  f.bybit("bybit-usdt", "ETHUSDT", 0);
  f.binance("ETHUSDT", 0);
  f.binance("SOLUSDT", 0);
  const home = f.read();
  assert.deepEqual(home.watched, ["BTCUSDT"]);
  assert.deepEqual(home.prints.map(({ symbol, source }) => [symbol, source]), [["BTCUSDT", "bybit-usdt"]]);
  assert.deepEqual(home.bands, bands);
  assert.deepEqual(home.marks, { BTCUSDT: 61_000 });
  assert.deepEqual(f.read("second:futures").prints.map(({ symbol, source }) => [symbol, source]), [["ETHUSDT", "binance-usdt"]]);
  assert.deepEqual(f.read("third:futures").prints, []);
  assert.deepEqual(f.read("empty:futures").prints, []);
  assert.deepEqual(f.read().prints, []);
  assert.deepEqual(ringSnapshotSource(() => null)({ context: "env:futures", settings, now: AT }),
    { watched: [], prints: [], bands: {} });
});

test("inverse input follows XBT and XDG aliases to every distinct watched target", () => {
  const entry = {
    liqSources: ["bybit-inverse"], pairMode: "manual",
    manualPairs: [" BTCUSDT ", "BTCUSDT", "BTCUSD", "BTCPERP", "DOGEUSDT", "DOGEUSD", "ETHUSDT"],
  };
  const f = fixture({ contexts: {
    "env:futures": { entry, filters: { blacklist: ["DOGEUSD"] } },
    "other:inverse": { entry: { liqSources: ["bybit-inverse"] } },
  }, universalBlacklist: ["ETHUSDT"] }, {
    watched: () => ["BTCUSD"],
  });
  f.bybit("bybit-inverse", "XBTUSD", 0);
  f.bybit("bybit-inverse", "XDGUSD", 0);
  f.bybit("bybit-inverse", "ETHUSD", 0);
  f.bybit("bybit-usdt", "BTCUSDT", 0);
  const prints = f.read().prints;
  assert.deepEqual(prints.map(({ symbol }) => symbol), ["BTCUSDT", "BTCUSD", "BTCPERP", "DOGEUSDT"]);
  assert.ok(prints.every(({ printCount, sources }) =>
    printCount === 1 && sources.length === 1 && sources[0] === "bybit-inverse"));
  assert.deepEqual(f.read("other:inverse").prints.map(({ symbol }) => symbol), ["BTCUSD"]);
});

test("default USDC, inverse and third-venue futures selections group the home lane with their sibling", () => {
  const f = fixture({ contexts: {
    "env:usdc": {}, "env:inverse": {}, "third:futures": {},
  } }, { venue: () => "bitget", watched: () => ["BTCUSDT"] });
  f.bybit("bybit-usdt", "BTCUSDT", 0);
  f.bybit("bybit-usdc", "BTCPERP", 0);
  f.bybit("bybit-inverse", "BTCUSD", 0);
  f.binance("BTCUSDT", 0);
  const contexts = ["env:usdc", "env:inverse", "third:futures"];
  for (const id of contexts) assert.deepEqual(f.read(id).prints, []);
  f.clock.advance(1400);
  for (const [index, sibling] of ["bybit-usdc", "bybit-inverse", "binance-usdt"].entries()) {
    const [print] = f.read(contexts[index]).prints;
    assert.deepEqual(print.sources, ["bybit-usdt", sibling]);
    assert.equal(print.printCount, 2);
  }
});

test("groups by target, side and second and closes at the end of the second plus 400 ms", () => {
  const f = fixture({ contexts: { "env:futures": { entry: { liqSources: ["bybit-usdt", "binance-usdt"] } } } },
    { watched: () => ["BTCUSDT", "BTCPERP"] });
  f.clock.advance(110);
  f.bybit("bybit-usdt", "BTCUSDT", 100, 100);
  f.clock.advance(550);
  f.bybit("bybit-usdt", "BTCUSDT", 500, 105, { qty: 1 });
  f.bybit("bybit-usdt", "BTCUSDT", 500, 100, { side: "Sell" });
  f.clock.advance(1050);
  f.binance("BTCUSDT", 700, 102); // Arrives in the next second, still within grace.
  f.binance("BTCUSDT", 1010);
  f.clock.advance(1399);
  assert.deepEqual(f.read().prints, []);
  f.clock.advance(1400);
  const prints = f.read().prints;
  assert.deepEqual(prints.map(({ symbol, side }) => [symbol, side]), [
    ["BTCUSDT", "long"], ["BTCPERP", "long"], ["BTCUSDT", "short"], ["BTCPERP", "short"],
  ]);
  for (const print of prints.filter(({ side }) => side === "long")) {
    assert.equal(print.sizeUsd, 611);
    assert.equal(print.printCount, 3);
    assert.deepEqual(print.sources, ["bybit-usdt", "binance-usdt"]);
    assert.equal(print.ts, AT + 700);
    assert.equal(print.price, 102);
    assert.equal(print.venueTimestamp, AT + 100);
    assert.equal(print[ENTRY_EXPIRY], BASE_MONO + 2600);
  }
  f.clock.advance(2400);
  assert.deepEqual(f.read().prints.map(({ ts, printCount }) => [ts, printCount]), [[AT + 1010, 1], [AT + 1010, 1]]);
  assert.deepEqual(f.read().prints, []);
});

test("late arrivals open a new group without extending the first group's monotonic expiry", () => {
  const settings = { contexts: { "env:futures": { entry: { liqSources: ["bybit-usdt", "binance-usdt"] } } } };
  const f = fixture(settings, { watched: () => ["BTCUSDT"] });
  f.bybit("bybit-usdt", "BTCUSDT", 0);
  f.clock.advance(800);
  f.binance("BTCUSDT", 700);
  f.clock.advance(1401);
  f.binance("BTCUSDT", 800, 102);
  const prints = f.read().prints;
  assert.deepEqual(prints.map(({ printCount }) => printCount), [2, 1]);
  assert.deepEqual(prints.map((print) => print[ENTRY_EXPIRY]), [BASE_MONO + 2500, BASE_MONO + 3300]);

  const delayed = fixture(settings, { watched: () => ["BTCUSDT"] });
  delayed.bybit("bybit-usdt", "BTCUSDT", 0);
  delayed.clock.advance(800);
  delayed.binance("BTCUSDT", 700);
  delayed.clock.advance(1300, 2501); // Wall clock rolled back, the original input still expired.
  assert.deepEqual(delayed.read().prints, []);
});

test("the OKX decoder binds local proof to OKX-only routed objects and buckets on arrival", async (t) => {
  const f = fixture({ contexts: {
    "env:futures": { entry: { liqSources: ["okx-inverse"] } },
    "other:futures": { entry: { liqSources: ["okx-inverse", "okx-usdt"] } },
    "mixed:futures": { entry: { liqSources: ["okx-inverse", "bybit-usdt"] } },
  } }, {
    watched: () => ["BTCUSDT"],
    hub: {
      connect: () => ({ close() {} }),
      fetchBybit: async () => ({ list: [] }),
      fetchPublic: async (url) => url.includes("exchangeInfo")
        ? { symbols: [{ symbol: "BTCUSD_PERP", contractSize: 100 }] }
        : { data: [{ instId: "BTC-USD-SWAP", ctVal: "100", ctType: "inverse" }] },
      log: () => {},
    },
  });
  t.after(() => f.hub.stop());
  f.hub.start();
  await setImmediate();
  f.clock.advance(650);
  f.bybit("bybit-usdt", "BTCUSDT", 600);
  f.hub.ring.ingest({
    source: "okx-inverse", nativeSymbol: "BTC-USD-SWAP", side: "long", ts: AT, sizeUsd: 60, price: 100,
  }, f.clock.now()); // A tape row alone cannot mint local proof.
  f.clock.advance(850);
  assert.equal(f.hub.streamFor("okx-inverse").receive({
    arg: { channel: "liquidation-orders" },
    data: [{ instId: "BTC-USD-SWAP", details: [{ ts: AT + 12_000, side: "sell", sz: "2", bkPx: "105" }] }],
  }), 1);
  const [immediate] = f.read().prints;
  assert.equal(immediate.ts, AT + 12_000);
  assert.deepEqual(overlayTiming(immediate), {
    freshAt: AT + 850, expiresAt: BASE_MONO + 3350, localSources: ["okx-inverse"],
  });
  assert.equal(overlayTiming({ ...immediate }), undefined);
  assert.equal(overlayTiming(JSON.parse(JSON.stringify(immediate))), undefined);
  assert.throws(() => immediate.sources.push("bybit-usdt"), TypeError);
  f.clock.advance(1399);
  assert.deepEqual(f.read("other:futures").prints, []);
  f.clock.advance(1400);
  const [grouped] = f.read("other:futures").prints;
  assert.deepEqual(overlayTiming(grouped)?.localSources, ["okx-inverse"]);
  assert.equal(grouped.timestampOrigin, undefined);
  const [mixed] = f.read("mixed:futures").prints;
  assert.deepEqual(mixed.sources, ["bybit-usdt", "okx-inverse"]);
  assert.equal(mixed.venueTimestamp, AT + 600);
  assert.equal(overlayTiming(mixed)?.localSources, undefined);
  assert.equal(mixed[ENTRY_EXPIRY], BASE_MONO + 3100);
});

test("a selected lane change clears pending groups and reads new events once", () => {
  const entry = { liqSources: ["bybit-usdt", "binance-usdt"] };
  const settings = { contexts: { "env:futures": { entry } } };
  const f = fixture(settings, { watched: () => ["BTCUSDT"] });
  f.bybit("bybit-usdt", "BTCUSDT", 0);
  assert.deepEqual(f.read().prints, []);
  entry.liqSources = ["binance-usdt"];
  f.clock.advance(200);
  assert.deepEqual(f.read().prints, []);
  f.binance("BTCUSDT", 200);
  assert.deepEqual(f.read().prints.map(({ source }) => source), ["binance-usdt"]);
  f.clock.advance(1400);
  assert.deepEqual(f.read().prints, []);
});
