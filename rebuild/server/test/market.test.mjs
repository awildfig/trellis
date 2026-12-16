/**
 * The venue read behind the band cache: interval words, paging, tickers.
 *
 * `fetchJson` is injected, so these checks prove the shapes Bybit publishes are
 * read correctly without a network. The paging rule is the one worth pinning: a
 * window that needs 2,016 candles arrives over three pages, and the seam between
 * pages is where an off-by-one lives.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { BybitMarketData, readCandle } from "../src/feed/market.ts";

const AT = 1_793_000_000_000;
const FIVE_MIN = 300_000;

/** A Bybit kline row: strings, newest first, seven fields. */
function row(openTime, close) {
  return [String(openTime), String(close), String(close + 1), String(close - 1), String(close), "10", "600"];
}

function pageOf(openTimes) {
  // The venue sends newest first.
  return [...openTimes].reverse().map((openTime) => row(openTime, 100 + (openTime % 100)));
}

describe("the kline row", () => {
  test("is read from its seven string fields, and a malformed row is dropped", () => {
    assert.deepEqual(readCandle(row(AT, 100)), {
      openTime: AT,
      high: 101,
      low: 99,
      close: 100,
      volume: 10,
    });
    assert.equal(readCandle([String(AT), "1", "2"]), null);
    assert.equal(readCandle(["0", "1", "2", "1", "1", "1"]), null);
    assert.equal(readCandle("nope"), null);
  });
});

describe("the candle read", () => {
  test("pages backwards until the window is full, oldest first", async () => {
    const asked = [];
    const openTimes = Array.from({ length: 5 }, (_, index) => AT - (5 - index) * FIVE_MIN);
    const market = new BybitMarketData({
      fetchJson: async (url) => {
        asked.push(url);
        const end = Number(new URL(url).searchParams.get("end"));
        const limit = Number(new URL(url).searchParams.get("limit"));
        const older = openTimes.filter((openTime) => openTime <= end).slice(-limit);
        return { list: pageOf(older) };
      },
      now: () => AT,
      pageLimit: 200,
      maxPages: 4,
    });

    const candles = await market.candles({
      symbol: "BTCUSDT",
      timeframe: "5m",
      venueInterval: "5",
      count: 5,
      now: AT,
    });

    assert.deepEqual(candles.map((candle) => candle.openTime), openTimes);
    assert.equal(asked.length, 1, "five candles fit in one 200-row page");
    assert.match(asked[0], /interval=5/);
    assert.match(asked[0], /symbol=BTCUSDT/);
  });

  test("keeps paging while pages are full and stops when the venue runs out", async () => {
    const asked = [];
    const market = new BybitMarketData({
      fetchJson: async (url) => {
        asked.push(url);
        const end = Number(new URL(url).searchParams.get("end"));
        const limit = Number(new URL(url).searchParams.get("limit"));
        // Two full pages, then one short page: history ends.
        if (asked.length <= 2) {
          return { list: pageOf(Array.from({ length: limit }, (_, index) => end - index * FIVE_MIN)) };
        }
        return { list: pageOf([end - FIVE_MIN]) };
      },
      now: () => AT,
      pageLimit: 200,
      maxPages: 5,
    });

    const candles = await market.candles({
      symbol: "ETHUSDT",
      timeframe: "5m",
      venueInterval: "5",
      count: 450,
      now: AT,
    });

    assert.equal(asked.length, 3, "two full pages, one short page, then stop");
    assert.equal(candles.length, 401, "200 + 200 + 1");
    assert.equal(new Set(candles.map((candle) => candle.openTime)).size, candles.length, "no duplicated seam");
  });

  test("a venue error rejects with the reason, so the cache can record it", async () => {
    const market = new BybitMarketData({
      fetchJson: async () => {
        throw new Error("bybit /v5/market/kline 500");
      },
      now: () => AT,
    });
    await assert.rejects(
      () => market.candles({ symbol: "BTCUSDT", timeframe: "5m", venueInterval: "5", count: 10, now: AT }),
      /bybit \/v5\/market\/kline 500/,
    );
  });
});

describe("the ticker read", () => {
  test("carries marks and quote turnover, and reuses one read inside the TTL", async () => {
    let reads = 0;
    const market = new BybitMarketData({
      fetchJson: async () => {
        reads += 1;
        return {
          list: [
            { symbol: "BTCUSDT", lastPrice: "60000", turnover24h: "1200000000" },
            { symbol: "ETHUSDT", lastPrice: "3000", turnover24h: "400000000" },
            { symbol: "BADUSDT", lastPrice: "0", turnover24h: "nope" },
          ],
        };
      },
      now: () => AT,
    });

    const first = await market.tickers();
    assert.deepEqual(first.marks, { BTCUSDT: 60000, ETHUSDT: 3000 });
    assert.deepEqual(first.volume24h, { BTCUSDT: 1_200_000_000, ETHUSDT: 400_000_000 });
    await market.tickers();
    assert.equal(reads, 1, "the second call inside the TTL is the cached one");
  });

  test("a failed read keeps the previous snapshot instead of taking the marks away", async () => {
    let fail = false;
    const market = new BybitMarketData({
      fetchJson: async () => {
        if (fail) throw new Error("timeout");
        return { list: [{ symbol: "BTCUSDT", lastPrice: "60000", turnover24h: "1" }] };
      },
      now: () => AT,
      tickerTtlMs: 0,
      log: () => {},
    });
    await market.tickers();
    fail = true;
    const again = await market.tickers();
    assert.equal(again.marks.BTCUSDT, 60000);
  });
});
