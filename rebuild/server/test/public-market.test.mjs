// The other exchanges' public chart and order book reads. The answers below
// are trimmed copies of what each exchange really sent on 18 Dec 2026
// (BTCUSDT, 5m candles, depth 5); Binance's shape is Aster's, which copies it.
import test from "node:test";
import assert from "node:assert/strict";
import { publicMarket, chartTimeframes } from "../src/execution/public-market.ts";

const ANSWERS = {
  bitget: {
    candles: { code: "00000", msg: "success", data: [["1797582600000", "44647.5", "44711.5", "44600.1", "44630", "116.0483", "5180306.3"], ["1797582900000", "44630", "44659.2", "44580.5", "44626", "111.6071", "4979733.6"]] },
    book: { code: "00000", msg: "success", data: { asks: [[44618.4, 5.5699], [44618.5, 3.9466]], bids: [[44618.3, 0.0048], [44617.2, 0.019]], ts: "1797583439134" } },
  },
  bitunix: {
    candles: { code: 0, data: [{ open: "44634.9", high: "44663.2", low: "44581.4", close: "44627", quoteVol: "2853500.7", baseVol: "63.9446", time: "1797582900000" }, { open: "44649", high: "44709.9", low: "44599.9", close: "44634.9", quoteVol: "3919387.9", baseVol: "87.785", time: "1797582600000" }] },
    book: { code: 0, data: { asks: [["44620.1", "4.5364"], ["44620.2", "6.3561"]], bids: [["44620", "6.1256"], ["44619.9", "2.1343"]] }, msg: "Success" },
  },
  blofin: {
    candles: { code: "0", msg: "success", data: [["1797582900000", "44627.7", "44663.2", "44589.5", "44627", "5010", "5.0104", "223606.9", "1"], ["1797582600000", "44644.5", "44701.2", "44590.6", "44635", "6846", "6.8463", "305646.9", "1"]] },
    book: { code: "0", msg: "success", data: [{ asks: [["44620.1", "7121"], ["44620.5", "413"]], bids: [["44620", "2669"], ["44619.9", "9"]], ts: "1797583440083" }] },
    instruments: { code: "0", msg: "success", data: [{ instId: "BTC-USDT", contractValue: "0.001" }] },
  },
  aster: {
    candles: [[1797582600000, "44645.6", "44710.0", "44600.8", "44630.8", "45.739", 1797582899999, "2041820.4", 190, "23.1", "1031415.2", "0"], [1797582900000, "44634.8", "44660.7", "44583.2", "44628.7", "28.043", 1797583199999, "1251563.5", 200, "11.4", "512723.6", "0"]],
    book: { lastUpdateId: 1, E: 1797583440593, T: 1797583440550, bids: [["44617.5", "0.336"], ["44617.1", "0.336"]], asks: [["44617.6", "0.001"], ["44617.7", "0.001"]] },
  },
  weex: {
    candles: [[1797582900000, "44634.8", "44663.1", "44581.0", "44626.8", "95.1703", 1797583200000, "4246474.1", 1611, "64.2", "2865777.1"], [1797582600000, "44648.8", "44709.9", "44599.8", "44634.8", "127.9379", 1797582900000, "5711288.9", 1623, "79.0", "3527447.7"]],
    book: { asks: [["44619.9", "2.5585"], ["44620.0", "3.3082"]], bids: [["44619.8", "1.1"], ["44619.7", "0.5"]] },
  },
};
ANSWERS.binance = ANSWERS.aster;

function fakeFetch(venue, seen) {
  return async (url) => {
    seen.push(url);
    const a = ANSWERS[venue];
    const body = /instruments/.test(url) ? a.instruments : /kline|candles/.test(url) ? a.candles : a.book;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
}

for (const venue of Object.keys(ANSWERS)) {
  test(`${venue}: candles oldest first and a sorted book in coins`, async () => {
    const seen = [];
    const market = publicMarket(venue, { fetch: fakeFetch(venue, seen) });
    const candles = await market.candles("BTCUSDT", "5m", 50);
    assert.equal(candles.length, 2);
    assert.ok(candles[0].t < candles[1].t, "oldest first");
    assert.ok(candles.every((c) => c.h >= c.l && c.v > 0));
    const book = await market.book("BTCUSDT", 12);
    assert.ok(book.bids[0][0] > book.bids[1][0], "best bid first");
    assert.ok(book.asks[0][0] < book.asks[1][0], "best ask first");
    assert.ok(book.bids[0][0] < book.asks[0][0], "bids below asks");
    if (venue === "blofin") assert.equal(book.asks[0][1], 7.121, "contracts turned into coins");
    // Every read went to that exchange's own address.
    const host = { binance: "fapi.binance.com", aster: "fapi.asterdex.com", bitget: "api.bitget.com", bitunix: "fapi.bitunix.com", blofin: "openapi.blofin.com", weex: "api-contract.weex.com" }[venue];
    assert.ok(seen.every((url) => url.includes(host)), seen.join(" "));
  });
}

test("demo accounts read the exchange's demo address where it has one", async () => {
  const seen = [];
  await publicMarket("blofin", { env: "demo", fetch: fakeFetch("blofin", seen) }).candles("BTCUSDT", "1h");
  assert.match(seen[0], /demo-trading-openapi\.blofin\.com.*bar=1H/);
  await publicMarket("binance", { env: "demo", fetch: fakeFetch("binance", seen) }).book("BTCUSDT", 12);
  assert.match(seen[1], /demo-fapi\.binance\.com\/fapi\/v1\/depth\?symbol=BTCUSDT&limit=20/);
});

test("WEEX is asked for a depth it accepts, and a missing candle length is refused in words", async () => {
  const seen = [];
  await publicMarket("weex", { fetch: fakeFetch("weex", seen) }).book("BTCUSDT", 12);
  assert.match(seen[0], /limit=15$/);
  assert.equal(chartTimeframes("bitget").includes("2h"), false);
  await assert.rejects(publicMarket("bitget", { fetch: fakeFetch("bitget", []) }).candles("BTCUSDT", "2h"), /bitget has no 2h candles/);
});

test("a location block is said plainly", async () => {
  const market = publicMarket("binance", { fetch: async () => new Response("{}", { status: 451 }) });
  await assert.rejects(market.book("BTCUSDT"), /does not serve this computer's location/);
});
