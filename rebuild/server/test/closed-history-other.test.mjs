// Closed-trade history on the six exchanges besides Bybit: each exchange's
// own history page (or trade list) is read back into the same rows the
// Positions screen shows for Bybit. Against each exchange's practice copy.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TradingDesk } from "../src/trading/desk.ts";
import { AccountStore } from "../src/state/account-store.ts";
import { markPriceReader } from "../src/execution/public-mark.ts";
import { closesFromFills } from "../src/execution/closed-history.ts";
import { SYMBOL, MARK } from "./conformance/ledger.mjs";
import { BinanceVenue } from "../src/execution/binance.ts";
import { BitgetVenue } from "../src/execution/bitget.ts";
import { BitunixVenue } from "../src/execution/bitunix.ts";
import { BlofinVenue } from "../src/execution/blofin.ts";
import { AsterVenue } from "../src/execution/aster.ts";
import { WeexVenue } from "../src/execution/weex.ts";
import { fakeBinance } from "./conformance/fake-binance.mjs";
import { fakeBitget } from "./conformance/fake-bitget.mjs";
import { fakeBitunix } from "./conformance/fake-bitunix.mjs";
import { fakeBlofin } from "./conformance/fake-blofin.mjs";
import { fakeAster } from "./conformance/fake-aster.mjs";
import { fakeWeex, WEEX_INSTRUMENT } from "./conformance/fake-weex.mjs";

const signer = { signer: "0x0000000000000000000000000000000000000001", sign: () => "0xsig" };
const BASE = "http://fake.exchange";
const BUILD = {
  binance: (f, c) => new BinanceVenue(c.apiKey, c.apiSecret, { baseUrl: BASE, fetch: f.fetch }),
  bitget: (f, c) => new BitgetVenue(c.apiKey, c.apiSecret, c.passphrase, { baseUrl: BASE, fetch: f.fetch }),
  bitunix: (f, c) => new BitunixVenue(c.apiKey, c.apiSecret, { baseUrl: BASE, fetch: f.fetch }),
  blofin: (f, c) => new BlofinVenue(c.apiKey, c.apiSecret, c.passphrase, { baseUrl: BASE, fetch: f.fetch }),
  aster: (f) => new AsterVenue({ baseUrl: BASE, fetch: f.fetch, signer }),
  weex: (f, c) => new WeexVenue(c.apiKey, c.apiSecret, c.passphrase, { baseUrl: BASE, fetch: f.fetch, marketData: { instruments: async () => [WEEX_INSTRUMENT], freshEligiblePrice: async () => MARK } }),
};
const FAKES = { binance: fakeBinance, bitget: fakeBitget, bitunix: fakeBitunix, blofin: fakeBlofin, aster: fakeAster, weex: fakeWeex };
const REAL_ONLY = new Set(["bitunix", "aster", "weex"]);
const keys = (venue) => ({ exchange: venue, kind: REAL_ONLY.has(venue) ? "real" : "demo", apiKey: `KEY${venue}0001`, apiSecret: "SECRET0000000001", passphrase: "pass-phrase" });

function deskFor(t) {
  const dir = mkdtempSync(join(tmpdir(), "trellis-closed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakes = Object.fromEntries(Object.entries(FAKES).map(([id, make]) => [id, make()]));
  fakes.weex.ledger.positionMode = "hedge";
  const accounts = new AccountStore({ path: join(dir, "accounts.json"), secret: "test-secret-test-secret-test-secret" });
  const desk = new TradingDesk({
    accounts, settings: {}, dataFile: join(dir, "trellis.json"), previewExchanges: true, sleep: async () => {},
    adapterFor: (venue, credentials) => BUILD[venue](fakes[venue], credentials),
    markFor: (venue) => markPriceReader(venue, { baseUrl: BASE, fetch: fakes[venue].fetch }),
  });
  return { desk, fakes };
}

const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);

for (const venue of Object.keys(FAKES)) {
  test(`${venue}: closed trades come back from the exchange's own history`, async (t) => {
    const { desk, fakes } = deskFor(t);
    const { account } = await desk.connect(keys(venue));
    const ledger = fakes[venue].ledger;
    ledger.positionMode = "hedge";
    const order = (side, positionSide, qty) => ledger.place({ symbol: SYMBOL, side, positionSide, type: "market", qty, clientId: "" });

    // A long closed in two parts at a profit, then a short closed at a loss.
    ledger.setMark(SYMBOL, MARK);
    order("buy", "long", 0.1);
    ledger.setMark(SYMBOL, 51_000);
    order("sell", "long", 0.04);
    order("sell", "long", 0.06);
    order("sell", "short", 0.05);
    ledger.setMark(SYMBOL, 51_500);
    order("buy", "short", 0.05);

    const trades = await desk.closedTrades(account.ctx);
    assert.equal(trades.length, 3, JSON.stringify(trades));
    const sorted = [...trades].sort((a, b) => a.qty - b.qty);
    const [first, shortClose, second] = sorted;
    assert.deepEqual([first.side, shortClose.side, second.side], ["long", "short", "long"]);
    near(first.qty, 0.04, "first part size");
    near(second.qty, 0.06, "second part size");
    near(shortClose.qty, 0.05, "short size");
    near(first.pnl, 40, "first part result");
    near(second.pnl, 60, "second part result");
    near(shortClose.pnl, -25, "short result");
    near(first.entry, MARK, "long entry");
    near(first.exit, 51_000, "long exit");
    near(shortClose.entry, 51_000, "short entry");
    near(shortClose.exit, 51_500, "short exit");
    // A bot's trade is settled at the result the exchange booked.
    const since = Math.min(...trades.map((row) => row.closedAt)) - 5_000;
    const deal = desk.botVenue(account.ctx);
    near(await deal.closedResult(SYMBOL, "long", since), 100, "the bot's long result");
    near(await deal.closedResult(SYMBOL, "short", since), -25, "the bot's short result");
    assert.equal(await deal.closedResult("ETHUSDT", "long", since), null, "nothing booked on another pair");
    for (const row of trades) {
      assert.equal(row.symbol, SYMBOL);
      assert.ok(row.closedAt > 0, "each close has a time");
    }
  });
}

test("a one-way account's closes are read from the realised result on each fill", () => {
  const fills = [
    { symbol: SYMBOL, orderId: "1", side: "BUY", positionSide: "BOTH", price: 100, qty: 2, realizedPnl: 0, time: 1 },
    { symbol: SYMBOL, orderId: "2", side: "SELL", positionSide: "BOTH", price: 110, qty: 1, realizedPnl: 10, time: 2 },
    { symbol: SYMBOL, orderId: "2", side: "SELL", positionSide: "BOTH", price: 120, qty: 1, realizedPnl: 20, time: 3 },
  ];
  const [close, ...rest] = closesFromFills(fills);
  assert.equal(rest.length, 0, "the opening fill is not a close; one order's fills are one close");
  assert.deepEqual({ side: close.side, qty: close.qty, exit: close.exit, pnl: close.pnl, entry: close.entry, at: close.closedAt },
    { side: "long", qty: 2, exit: 115, pnl: 30, entry: 100, at: 3 });
});

test("closes older than the week are left out", async (t) => {
  const { desk, fakes } = deskFor(t);
  const { account } = await desk.connect(keys("bitget"));
  const ledger = fakes.bitget.ledger;
  ledger.positionMode = "hedge";
  ledger.place({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 0.1, clientId: "" });
  ledger.place({ symbol: SYMBOL, side: "sell", positionSide: "long", type: "market", qty: 0.1, clientId: "" });
  ledger.closes[0].at = Date.now() - 8 * 24 * 60 * 60 * 1000;
  assert.deepEqual(await desk.closedTrades(account.ctx), []);
});
