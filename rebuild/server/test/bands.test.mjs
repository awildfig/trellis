/**
 * The band cache: key, window, request, record, ready and stale.
 *
 * These checks run without a venue and without a core. The fetcher is a function
 * and the engine is an object with one `call`, which is the whole reason the
 * cache was split from the warm loop: every rule that decides whether a bot may
 * enter can be pinned here instead of inferred from a live run.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  BAND_EPSILON,
  BandCache,
  bandRequest,
  bandSettings,
  bandStaleWindowMs,
  nextRefreshAt,
  readBandReply,
  rollingVwap,
  symbolHash,
} from "../src/engine/bands/cache.ts";

const AT = 1_793_000_000_000;
const FIVE_MIN = 300_000;

function document(entry = {}) {
  return { entry };
}

function candles(count, { openTimeOf } = {}) {
  const start = AT - count * FIVE_MIN;
  return Array.from({ length: count }, (_, index) => {
    const openTime = openTimeOf ? openTimeOf(index) : start + index * FIVE_MIN;
    const close = 100 + index;
    return { openTime, high: close + 1, low: close - 1, close, volume: 10 + index };
  });
}

function reply(overrides = {}) {
  return {
    kind: "bands",
    longVWAP: 0.02,
    shortVWAP: 0.03,
    rawLongVWAP: 0.02,
    rawShortVWAP: 0.03,
    lastLongVWAPUpdateTimestamp: AT - 2 * FIVE_MIN,
    lastShortVWAPUpdateTimestamp: AT - 3 * FIVE_MIN,
    ...overrides,
  };
}

function fakeEngine(answer = () => reply()) {
  const calls = [];
  return {
    calls,
    async call(op, body) {
      calls.push({ op, body });
      return answer(op, body);
    },
  };
}

describe("the band settings key", () => {
  test("is eight parts, and keeps the configured span beside the resolved one", () => {
    const settings = bandSettings(document({ vwmaTimeframe: "5m", vwmaPeriod: 5, olbLongRisk: 2 }));
    assert.equal(settings.cfgKey.split("|").length, 8);
    assert.deepEqual(settings.cfgKey.split("|"), ["5m", "5m", "5", "2", "2", "7", "0", "0"]);
  });

  test("an unsupported span runs 5m, refuses entries, and still changes the key", () => {
    const bad = bandSettings(document({ vwmaTimeframe: "7m" }));
    assert.equal(bad.timeframe, "5m");
    assert.equal(bad.cfgKey.split("|")[0], "7m");
    assert.match(bad.refusal, /configured Optimized VWMA timeframe "7m" is unsupported; 5m is retained/);

    const good = bandSettings(document({ vwmaTimeframe: "5m" }));
    assert.notEqual(good.cfgKey, bad.cfgKey, "raw and resolved both sit in the key");
  });

  test("clamps the fields the product clamps", () => {
    const settings = bandSettings(
      document({ vwmaPeriod: 9000, olbLongRisk: 0, olbShortRisk: 900, olbLookbackDays: 1000 }),
    );
    assert.equal(settings.period, 500);
    assert.equal(settings.longRisk, 1);
    assert.equal(settings.shortRisk, 100);
    assert.equal(settings.lookback, 90);
  });

  test("the floors are fractions in the key, not the percents stored", () => {
    const settings = bandSettings(document({ olbMinLongVwapPct: 2.5, olbMinShortVwapPct: 100 }));
    assert.equal(settings.minLong, 0.025);
    assert.equal(settings.minShort, 1);
    assert.equal(settings.cfgKey.split("|").slice(6).join("|"), "0.025|1");
  });

  test("the window needs the period plus one, or the lookback, whichever is larger", () => {
    // 7 days at 5m is 2016 candles; a 400-candle period still needs 401.
    assert.equal(bandSettings(document({ vwmaTimeframe: "5m", olbLookbackDays: 7 })).target, 2016);
    assert.equal(bandSettings(document({ vwmaTimeframe: "1d", olbLookbackDays: 1 })).target, 6);
  });

  test("a window above the build's cap is refused with a sentence, not shortened", () => {
    const settings = bandSettings(document({ vwmaTimeframe: "1m", olbLookbackDays: 90 }), { maxCandles: 5000 });
    assert.match(settings.targetRefusal, /needs 129600 candles per pair, above this build's 5000-candle cap/);
    assert.equal(settings.cfgKey.split("|")[0], "1m", "the key is still the configured one");
  });
});

describe("the rolling VWAP", () => {
  test("is a growing window, then a sliding one, in the product's association order", () => {
    const series = [
      { openTime: 1, high: 12, low: 8, close: 10, volume: 1 },
      { openTime: 2, high: 22, low: 18, close: 20, volume: 1 },
      { openTime: 3, high: 32, low: 28, close: 30, volume: 1 },
      { openTime: 4, high: 42, low: 38, close: 40, volume: 1 },
    ];
    // Window 2: 10, (10+20)/2, (20+30)/2, (30+40)/2.
    assert.deepEqual(rollingVwap(series, 2), [10, 15, 25, 35]);
  });

  test("a zero-volume window falls back to the candle's close, as the product does", () => {
    const series = [
      { openTime: 1, high: 12, low: 8, close: 10, volume: 0 },
      { openTime: 2, high: 22, low: 18, close: 20, volume: 0 },
    ];
    assert.deepEqual(rollingVwap(series, 5), [10, 20]);
  });
});

describe("the bands request", () => {
  test("carries the key, the count revision, and five fields per candle", () => {
    const settings = bandSettings(document({ vwmaTimeframe: "5m", olbMinLongVwapPct: 2, olbMinShortVwapPct: 3 }));
    const body = bandRequest({ botId: "bot1", symbol: "BTCUSDT", settings, candles: candles(3) });
    assert.equal(body.configRevision, settings.cfgKey);
    assert.equal(body.op, undefined, "the client owns the envelope");
    assert.equal(body.contextKey, "bot1");
    assert.equal(body.botId, "bot1");
    assert.equal(body.symbol, "BTCUSDT");
    assert.equal(body.period, 5);
    assert.equal(body.longRisk, 2);
    assert.equal(body.minLong, 0.02);
    assert.equal(body.minShort, 0.03);
    assert.deepEqual(Object.keys(body.candles[0]).sort(), ["close", "high", "low", "openTime", "volume"]);
    assert.equal(body.observedAtMs, body.candles[2].openTime);
    assert.equal(body.inputRevision, `3@${body.observedAtMs}`);
  });

  test("a refused reply is a sentence, never a record", () => {
    assert.throws(
      () => readBandReply({ kind: "error", message: "bands request: malformed_request" }),
      /bands request: malformed_request/,
    );
    assert.throws(() => readBandReply({ kind: "bands", longVWAP: 0.02 }), /without a usable "shortVWAP"/);
  });
});

describe("the refresh schedule", () => {
  test("fires just after the candle closes, with 2 s of slack and 0..29 s of jitter", () => {
    const settings = bandSettings(document({ vwmaTimeframe: "5m" }));
    const now = AT;
    const next = nextRefreshAt(settings, "BTCUSDT", now);
    const jitter = (symbolHash("BTCUSDT") % 30) * 1000;
    assert.equal(next, Math.floor(now / FIVE_MIN) * FIVE_MIN + FIVE_MIN + 2000 + jitter);
    assert.ok(next > now);
    assert.ok(next - (Math.floor(now / FIVE_MIN) * FIVE_MIN + FIVE_MIN) < 32_000);
  });

  test("the jitter is stable per symbol and spread across symbols", () => {
    assert.equal(symbolHash("BTCUSDT"), symbolHash("BTCUSDT"));
    const buckets = new Set(["BTCUSDT", "ETHUSDT", "SOLUSDT", "ARBUSDT"].map((s) => symbolHash(s) % 30));
    assert.ok(buckets.size > 1);
  });
});

describe("the band record", () => {
  test("a warmed pair is ready, carries the core's widths and the window's VWAP", async () => {
    let now = AT;
    const window = candles(30);
    const engine = fakeEngine(() => reply());
    const cache = new BandCache({
      engine,
      fetchCandles: async () => window,
      now: () => now,
      log: () => {},
    });
    cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    const record = await cache.warmSymbol("BTCUSDT");

    assert.equal(engine.calls.length, 1);
    assert.equal(engine.calls[0].op, "bands");
    assert.equal(record.ready, true);
    assert.equal(record.long, 0.02);
    assert.equal(record.short, 0.03);
    assert.equal(record.candles, 30);
    assert.equal(record.target, 2016);
    assert.equal(record.vwap, rollingVwap(window, 5).at(-1));
    assert.equal(record.staleReason, null);
  });

  test("a group key change un-readies every record without dropping it", async () => {
    const engine = fakeEngine();
    const cache = new BandCache({ engine, fetchCandles: async () => candles(30), now: () => AT, log: () => {} });
    cache.syncConfig(document({ vwmaTimeframe: "5m", olbLongRisk: 2 }));
    await cache.warmSymbol("BTCUSDT");
    assert.equal(cache.snapshot().BTCUSDT.ready, true);

    cache.syncConfig(document({ vwmaTimeframe: "5m", olbLongRisk: 3 }));
    const after = cache.snapshot().BTCUSDT;
    assert.equal(after.ready, false);
    assert.equal(after.computedAt > 0, true, "the old computation is still shown");
  });

  test("an old band is stale with the product's sentence and no VWAP", async () => {
    let now = AT;
    const engine = fakeEngine();
    const cache = new BandCache({ engine, fetchCandles: async () => candles(30), now: () => now, log: () => {} });
    const settings = cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    await cache.warmSymbol("BTCUSDT");

    now = AT + bandStaleWindowMs(settings) + 11 * 60_000;
    const record = cache.snapshot().BTCUSDT;
    assert.equal(record.ready, false);
    assert.match(record.staleReason, /^bands \d+m old$/);
    assert.equal(record.vwap, null);
  });

  test("the band's own age is reported before the candle's, as the product orders them", async () => {
    let now = AT;
    const engine = fakeEngine();
    const cache = new BandCache({
      engine,
      // A venue that stopped publishing: the window ends two hours early.
      fetchCandles: async () => candles(30, { openTimeOf: (index) => AT - 2 * 3_600_000 + index * FIVE_MIN }),
      now: () => now,
      log: () => {},
    });
    const settings = cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    await cache.warmSymbol("BTCUSDT");
    now = AT + bandStaleWindowMs(settings) + 60_000;
    const record = cache.snapshot().BTCUSDT;
    assert.match(record.staleReason, /^bands /);
  });

  test("an open candle is not part of the window", async () => {
    const engine = fakeEngine();
    const cache = new BandCache({
      engine,
      fetchCandles: async () => candles(30, { openTimeOf: (index) => AT - 29 * FIVE_MIN + index * FIVE_MIN }),
      now: () => AT,
      log: () => {},
    });
    cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    await cache.warmSymbol("BTCUSDT");
    const body = engine.calls[0].body;
    assert.equal(body.candles.length, 29, "the candle still forming at AT is dropped");
    assert.ok(body.candles.every((candle) => candle.openTime + FIVE_MIN <= AT));
  });

  test("a venue failure leaves a reason on the pair and retries it next window", async () => {
    const engine = fakeEngine();
    let fail = true;
    const cache = new BandCache({
      engine,
      fetchCandles: async () => {
        if (fail) throw new Error("bybit /v5/market/kline 500");
        return candles(30);
      },
      now: () => AT,
      log: () => {},
    });
    cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    const record = await cache.warmSymbol("BTCUSDT");
    assert.equal(record.ready, false);
    assert.match(record.staleReason, /candles unavailable: bybit .* 500/);

    fail = false;
    cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    // A never-ready pair stays due, so the next pass picks it up.
    assert.deepEqual(cache.due(["BTCUSDT"], 4), ["BTCUSDT"]);
    assert.equal((await cache.warmSymbol("BTCUSDT")).ready, true);
  });

  test("a core refusal is recorded, not turned into a zero band", async () => {
    const cache = new BandCache({
      engine: fakeEngine(() => ({ kind: "error", message: "Not enough candles to optimize. Period is 5 while size is 2" })),
      fetchCandles: async () => candles(30),
      now: () => AT,
      log: () => {},
    });
    cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    const record = await cache.warmSymbol("BTCUSDT");
    assert.equal(record.ready, false);
    assert.match(record.staleReason, /Not enough candles to optimize/);
  });

  test("a pair too short to compute is warming, with what it has", async () => {
    const cache = new BandCache({
      engine: fakeEngine(),
      fetchCandles: async () => candles(2),
      now: () => AT,
      log: () => {},
    });
    cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    const record = await cache.warmSymbol("BTCUSDT");
    assert.equal(record.ready, false);
    assert.equal(record.candles, 2);
    assert.equal(record.target, 2016);
    assert.equal(record.staleReason, null, "the core words the warming count itself");
  });

  test("an unsupported timeframe refuses while still reporting a target", async () => {
    const engine = fakeEngine();
    const cache = new BandCache({ engine, fetchCandles: async () => candles(30), now: () => AT, log: () => {} });
    cache.syncConfig(document({ vwmaTimeframe: "7m" }));
    const record = await cache.warmSymbol("BTCUSDT");
    assert.equal(record.ready, false);
    assert.match(record.staleReason, /unsupported/);
    assert.equal(engine.calls.length, 0, "no candles are fetched for a fail-closed config");
  });

  test("a pass warms only what is due, in watch order from the cursor", async () => {
    const engine = fakeEngine();
    const cache = new BandCache({ engine, fetchCandles: async () => candles(30), now: () => AT, log: () => {} });
    cache.syncConfig(document({ vwmaTimeframe: "5m" }));
    const first = await cache.warmDue(["BTCUSDT", "ETHUSDT", "SOLUSDT"], 2);
    assert.equal(first.asked, 2);
    assert.equal(first.warmed, 2);
    assert.deepEqual(engine.calls.map((call) => call.body.symbol), ["BTCUSDT", "ETHUSDT"]);

    // Their next refresh is a future candle close, so the same call now asks for
    // the third pair, and only it.
    const second = await cache.warmDue(["BTCUSDT", "ETHUSDT", "SOLUSDT"], 2);
    assert.deepEqual(engine.calls.map((call) => call.body.symbol).slice(2), ["SOLUSDT"]);
    assert.equal(second.asked, 1);
  });
});

describe("the epsilon", () => {
  test("is the one the optimizer adds, not a rounded friend", () => {
    assert.equal(BAND_EPSILON, 1e-4);
  });
});
