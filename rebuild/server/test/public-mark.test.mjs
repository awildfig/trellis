// The public mark-price read for each of the other six exchanges, against
// that exchange's practice copy.
import test from "node:test";
import assert from "node:assert/strict";
import { markPriceReader } from "../src/execution/public-mark.ts";
import { SYMBOL, MARK } from "./conformance/ledger.mjs";
import { fakeBinance } from "./conformance/fake-binance.mjs";
import { fakeBitget } from "./conformance/fake-bitget.mjs";
import { fakeBitunix } from "./conformance/fake-bitunix.mjs";
import { fakeBlofin } from "./conformance/fake-blofin.mjs";
import { fakeAster } from "./conformance/fake-aster.mjs";
import { fakeWeex } from "./conformance/fake-weex.mjs";

const FAKES = { binance: fakeBinance, bitget: fakeBitget, bitunix: fakeBitunix, blofin: fakeBlofin, aster: fakeAster, weex: fakeWeex };

for (const [venue, make] of Object.entries(FAKES)) {
  test(`${venue}: the mark price is read without a key`, async () => {
    const fake = make();
    const read = markPriceReader(venue, { baseUrl: "http://fake.exchange", fetch: fake.fetch });
    assert.equal(await read(SYMBOL), MARK);
    assert.equal(await read("NOPEUSDT"), null, "an unknown pair has no price");
  });
}

test("an exchange that cannot be reached is an error, never a missing price", async () => {
  const read = markPriceReader("binance", { fetch: async () => { throw new Error("offline"); } });
  await assert.rejects(read(SYMBOL), /did not answer/);
  const busy = markPriceReader("bitget", { fetch: async () => new Response("{}", { status: 503 }) });
  await assert.rejects(busy(SYMBOL), /did not answer/);
});

test("an exchange that turns this location away is an error, never a missing price", async () => {
  const blocked = markPriceReader("binance", { fetch: async () => new Response('{"code":0,"msg":"Service unavailable from a restricted location"}', { status: 451 }) });
  await assert.rejects(blocked(SYMBOL), /does not serve this computer's location/);
});

// What each exchange itself answered on 18 Dec 2026 (prices shortened), so the
// reads stay true to the real thing and not only to the practice copies.
const REAL = {
  bitget: '{"code":"00000","msg":"success","requestTime":1,"data":[{"symbol":"BTCUSDT","price":"44841.7","indexPrice":"44866.6","markPrice":"44843.9","ts":"1"}]}',
  bitunix: '{"code":0,"data":[{"symbol":"BTCUSDT","markPrice":"44842.6","lastPrice":"44842.6","open":"45202.6","last":"44847","quoteVol":"1","baseVol":"1","high":"46480.8","low":"44318.4"}],"msg":"Success"}',
  blofin: '{"code":"0","msg":"success","data":[{"instId":"BTC-USDT","indexPrice":"44866.6","markPrice":"44842.8","ts":"1"}]}',
  aster: '{"symbol":"BTCUSDT","markPrice":"44846.51","indexPrice":"44867.52","estimatedSettlePrice":"44858.88","lastFundingRate":"0.00001534","interestRate":"0.0001","nextFundingTime":1,"time":1}',
  weex: '[{"symbol":"BTCUSDT","markPrice":"44848.8","indexPrice":"44872.9625","forecastFundingRate":"-0.00000048","lastFundingRate":"0.00003643","interestRate":"0.0003","nextFundingTime":1,"time":1,"collectCycle":480}]',
};
const REAL_MARK = { bitget: 44843.9, bitunix: 44842.6, blofin: 44842.8, aster: 44846.51, weex: 44848.8 };
const REAL_PATH = {
  bitget: "/api/v2/mix/market/symbol-price?productType=USDT-FUTURES&symbol=BTCUSDT",
  bitunix: "/api/v1/futures/market/tickers?symbols=BTCUSDT",
  blofin: "/api/v1/market/mark-price?instId=BTC-USDT",
  aster: "/fapi/v1/premiumIndex?symbol=BTCUSDT",
  weex: "/capi/v3/market/premiumIndex?symbol=BTCUSDT",
};
for (const [venue, body] of Object.entries(REAL)) {
  test(`${venue}: the real exchange's answer is read`, async () => {
    let asked = "";
    const read = markPriceReader(venue, { baseUrl: "http://real.exchange", fetch: async (url) => { asked = String(url); return new Response(body, { status: 200 }); } });
    assert.equal(await read("BTCUSDT"), REAL_MARK[venue]);
    assert.equal(asked, `http://real.exchange${REAL_PATH[venue]}`);
  });
}
