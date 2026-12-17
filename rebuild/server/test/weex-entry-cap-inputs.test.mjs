import assert from "node:assert/strict";
import { test } from "node:test";
import { WeexVenue } from "../src/execution/weex.ts";
import { createWeexPublicData } from "../src/execution/weex-public.ts";

const symbol = "PAPERUSDT";
const positionPath = "/capi/v3/account/position/allPosition";
const orderPath = "/capi/v3/order";
const instrument = {
  symbol, quoteAsset: "USDT", contractType: "PERPETUAL", forwardContractFlag: true,
  pricePrecision: 2, quantityPrecision: 4, minOrderSize: "0.01", maxOrderSize: "10",
  marketOpenLimitSize: "10", maxPositionSize: "1",
};
const envelope = (value) => JSON.stringify({ code: "0", data: value });

function fixture(leg) {
  let time = 1;
  let catalogue = envelope([instrument]);
  let catalogueStatus = 200;
  let eligible = envelope([symbol]);
  const row = { symbol, side: leg.toUpperCase(), size: "0.7", avgEntry: "96" };
  let positions = envelope([row]);
  let positionStatus = 200;
  const calls = { catalogue: 0, position: 0, guard: 0, post: 0 };
  const baseUrl = "http://fixture.invalid";
  const marketData = createWeexPublicData({ baseUrl, now: () => time, async fetch(url) {
    const path = new URL(url).pathname;
    if (path.endsWith("/apiTradingSymbols")) return new Response(eligible);
    assert.ok(path.endsWith("/exchangeInfo"));
    calls.catalogue++;
    return new Response(catalogue, { status: catalogueStatus });
  } });
  const adapter = new WeexVenue("fixture", "fixture", "fixture", { baseUrl, marketData, async fetch(url, request) {
    const path = new URL(url).pathname;
    if (path === "/capi/v3/account/accountConfig") return new Response(JSON.stringify({ dualSidePosition: true }));
    if (path === positionPath) {
      calls.position++;
      return new Response(positions, { status: positionStatus });
    }
    assert.equal(path, orderPath);
    assert.equal(request.method, "POST");
    calls.post++;
    return new Response(envelope({ orderId: "123" }));
  } });
  adapter.signingTimestamp = async () => "1";
  return {
    adapter, calls, row,
    catalogue(raw, status = 200) { catalogue = raw; catalogueStatus = status; },
    eligible(raw) { eligible = raw; },
    positions(raw, status = 200) { positions = raw; positionStatus = status; },
    expire() { time += 30 * 60_000; },
    entry() {
      return adapter.placeOrder({
        symbol, side: leg === "long" ? "buy" : "sell", positionSide: leg, type: "market",
        qty: 0.3, clientId: "fixture-only", beforeSend() { calls.guard++; },
      });
    },
  };
}

function localRefusal(pattern) {
  return (error) => error.outcome === "rejected" && error.notAttempted === true && pattern.test(error.message);
}

for (const leg of ["long", "short"]) {
  test(`WEEX ${leg} requires agreeing identity and exact sizes for relevant exposure`, async () => {
    const f = fixture(leg);
    const other = leg === "long" ? "SHORT" : "LONG";
    f.positions(envelope([{ ...f.row, size: "0", qty: "0", positionSide: other }]));
    await assert.rejects(f.entry(), localRefusal(/unverifiable position/));
    f.positions(envelope([{ ...f.row, qty: null }]));
    await assert.rejects(f.entry(), localRefusal(/unverifiable position/));
    f.positions(envelope([{ ...f.row, qty: "0.7" }]).replace('"qty":"0.7"', '"qty":0.700000000000000001'));
    await assert.rejects(f.entry(), localRefusal(/unverifiable position/));
    assert.equal(f.calls.guard, 0);
    assert.equal(f.calls.post, 0);
    assert.equal((await f.adapter.positions())[0].size, 0.7);
    f.positions(envelope([{ ...f.row, positionAmt: "7e-1", qty: "0.700", contractCode: symbol.toLowerCase() }]));
    await f.entry();
    assert.equal(f.calls.guard, 1);
    assert.equal(f.calls.post, 1);
  });

  test(`WEEX ${leg} scopes position sizes only after validating row identity`, async () => {
    const f = fixture(leg);
    const opposite = leg === "long" ? "SHORT" : "LONG";
    const relevant = { ...f.row, contractCode: symbol, positionSide: f.row.side };
    const otherMarket = { ...relevant, symbol: "OTHERUSDT", contractCode: "OTHERUSDT" };
    const otherLeg = { ...relevant, side: opposite, positionSide: opposite };

    for (const unrelated of [otherMarket, otherLeg]) {
      for (const [size, qty] of [["0", "2"], ["2", "0"]]) {
        const odd = { ...unrelated, size, qty };
        for (const rows of [[odd, relevant], [relevant, odd]]) {
          f.positions(envelope(rows));
          await f.entry();
        }
        f.positions(envelope([odd, { ...relevant, size, qty }]));
        await assert.rejects(f.entry(), localRefusal(/unverifiable position size/));
      }
    }
    for (const row of [
      { ...otherMarket, contractCode: symbol },
      { ...otherLeg, positionSide: f.row.side },
      { ...otherMarket, positionSide: null },
    ]) {
      f.positions(envelope([row, relevant]));
      await assert.rejects(f.entry(), localRefusal(/unverifiable position .*side/));
    }
    f.positions(envelope([otherMarket]).replace('"size":"0.7"', '"size":"0","s\\u0069ze":"2"'));
    await assert.rejects(f.entry(), localRefusal(/repeats a position field/));
    assert.equal(f.calls.guard, 8);
    assert.equal(f.calls.post, 8);
  });

  test(`WEEX ${leg} retries a disputed catalogue refresh and reuses the clean entry cache`, async () => {
    const f = fixture(leg);
    await f.entry();
    assert.equal(f.calls.catalogue, 1);
    f.expire();
    f.catalogue(envelope([instrument, { ...instrument, maxPositionSize: "0.999999999999999999" }]));
    await assert.rejects(f.entry(), localRefusal(/could not be verified/));
    f.eligible(envelope([{ symbol, instId: "OTHERUSDT" }]));
    await assert.rejects(f.entry(), localRefusal(/could not be verified/));
    f.catalogue(envelope([instrument]));
    f.eligible(envelope([symbol]).replace('"data"', '"data":["OTHERUSDT"],"d\\u0061ta"'));
    await assert.rejects(f.entry(), localRefusal(/repeats a field/));
    assert.equal(f.calls.post, 1);
    f.eligible(envelope([symbol]));
    f.catalogue(envelope([instrument, { ...instrument, maxPositionSize: "1.00" },
      { ...instrument, symbol: "OTHERUSDT", maxPositionSize: "0.9" }]));
    await f.entry();
    await f.entry();
    assert.deepEqual(f.calls, { catalogue: 5, position: 3, guard: 3, post: 3 });
  });

  test(`WEEX ${leg} failed or unreadable preflight reads do not carry local refusal proof`, async () => {
    const f = fixture(leg);
    const unknown = (error) => error.notAttempted !== true;
    f.catalogue(envelope([instrument]), 503);
    await assert.rejects(f.entry(), unknown);
    f.catalogue("{");
    await assert.rejects(f.entry(), unknown);
    f.catalogue(envelope([instrument]));
    f.positions(envelope([f.row]), 503);
    await assert.rejects(f.entry(), unknown);
    f.positions("{");
    await assert.rejects(f.entry(), unknown);
    assert.equal(f.calls.guard, 0);
    assert.equal(f.calls.post, 0);
  });
}
