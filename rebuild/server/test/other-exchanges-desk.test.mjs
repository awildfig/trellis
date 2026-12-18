// The six exchanges besides Bybit, through the trading desk: connect an
// account (preview switch on), read it, and run a whole bot trade on it. All
// against each exchange's practice copy.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TradingDesk } from "../src/trading/desk.ts";
import { AccountStore } from "../src/state/account-store.ts";
import { memoryDealStore, tickAveraging, closeDeal } from "../src/runtime/deal-manager.ts";
import { STARTERS } from "../src/domain/averaging-bot.ts";
import { memoryStore } from "../src/runtime/json-store.ts";
import { newGridRecord, stopGrid, tickGrid } from "../src/runtime/grid-runner.ts";
import { markPriceReader } from "../src/execution/public-mark.ts";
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

function deskFor(t, { preview = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trellis-other-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "trellis.json");
  const fakes = Object.fromEntries(Object.entries(FAKES).map(([id, make]) => [id, make()]));
  fakes.weex.ledger.positionMode = "hedge";
  const accounts = new AccountStore({ path: join(dir, "accounts.json"), secret: "test-secret-test-secret-test-secret" });
  const desk = new TradingDesk({
    accounts, settings: {}, dataFile, previewExchanges: preview,
    adapterFor: (venue, credentials) => BUILD[venue](fakes[venue], credentials),
    markFor: (venue) => markPriceReader(venue, { baseUrl: BASE, fetch: fakes[venue].fetch }),
  });
  return { desk, fakes, dir, dataFile };
}
const keys = (venue) => ({ exchange: venue, kind: REAL_ONLY.has(venue) ? "real" : "demo", apiKey: `KEY${venue}0001`, apiSecret: "SECRET0000000001", passphrase: "pass-phrase" });

const settings = { ...STARTERS[0].settings, symbol: SYMBOL, category: "linear", side: "long", marginMode: "isolated", leverage: 2,
  firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 2, priceStepScale: 1, trailingEntryPct: 0,
  tpPct: 1, trailingTpPct: 0, stopPct: 10, stopType: "market", stopLimitPct: 0, cooldownSec: 60, maxTrades: 0 };
const bot = { id: "avg-1", settings, opensTrades: true };

test("without the preview switch only Bybit can be connected", async (t) => {
  const { desk } = deskFor(t, { preview: false });
  await assert.rejects(desk.connect(keys("binance")), (error) => error.code === "exchange-not-ready");
  assert.deepEqual(desk.list(), []);
});

for (const venue of Object.keys(FAKES)) {
  test(`${venue}: connect, read the account, and run a bot trade that survives a restart`, async (t) => {
    const { desk, fakes, dir, dataFile } = deskFor(t);
    const { account, check } = await desk.connect(keys(venue));
    assert.equal(account.exchange, venue);
    assert.ok(check.notes.some((note) => /preview/.test(note)), "the preview is said plainly");
    assert.ok(desk.ownsContext(account.ctx));
    assert.equal(desk.list().length, 1);
    // Keys are sealed, never stored as typed.
    const stored = readFileSync(join(dir, "accounts.json"), "utf8");
    assert.ok(!stored.includes("SECRET0000000001") && !stored.includes("pass-phrase"), "keys are stored sealed");
    await assert.rejects(desk.connect(keys(venue)), (error) => error.code === "key-already-connected");

    const before = await desk.snapshot(account.ctx, true);
    assert.equal(before.exchange, venue);
    assert.ok(before.wallet.equity > 0, "equity is read");
    assert.deepEqual(before.positions, []);

    const store = memoryDealStore();
    let now = 1_000;
    let r = await tickAveraging(bot, desk.botVenue(account.ctx), store, now);
    for (let i = 0; i < 3 && r.state !== "open"; i++) r = await tickAveraging(bot, desk.botVenue(account.ctx), store, (now += 1000));
    assert.equal(r.state, "open", JSON.stringify(r));

    // BloFin keeps a leverage per side: the bot's 2x must be on the side it trades.
    if (venue === "blofin") assert.equal(fakes.blofin.ledger["lev:long"], 2, "leverage is set on the traded side");

    const during = await desk.snapshot(account.ctx, true);
    assert.equal(during.positions.length, 1);
    const held = during.positions[0];
    assert.equal(held.markPrice, MARK);
    assert.ok(held.stopLoss && held.stopLoss < MARK, "the stop shows on the position");
    assert.ok(held.takeProfit && held.takeProfit > MARK, "the target shows on the position");
    assert.ok(existsSync(join(dir, "protection.json")), "placed stops are remembered on disk");

    // A restart: a new desk on the same files finds the same stop and places no second one.
    const again = new TradingDesk({
      accounts: new AccountStore({ path: join(dir, "accounts.json"), secret: "test-secret-test-secret-test-secret" }),
      settings: {}, dataFile, previewExchanges: true,
      adapterFor: (v, credentials) => BUILD[v](fakes[v], credentials),
      markFor: (v) => markPriceReader(v, { baseUrl: BASE, fetch: fakes[v].fetch }),
    });
    const stops = (await again.snapshot(account.ctx, true)).orders.filter((order) => order.reduceOnly || order.triggerPrice).length;
    r = await tickAveraging(bot, again.botVenue(account.ctx), store, (now += 1000));
    assert.equal(r.state, "open", JSON.stringify(r));
    assert.equal((await again.snapshot(account.ctx, true)).orders.filter((order) => order.reduceOnly || order.triggerPrice).length, stops, "no second stop after a restart");

    // The resting averaging order fills: the next one is placed, with a position already open.
    const ledger = fakes[venue].ledger;
    const restingBuys = () => [...ledger.orders.values()].filter((o) => o.status === "resting" && o.type === "limit" && o.side === "buy").length;
    assert.equal(restingBuys(), 1);
    ledger.setMark(SYMBOL, MARK * 0.979);
    for (let i = 0; i < 3; i++) r = await tickAveraging(bot, again.botVenue(account.ctx), store, (now += 1000));
    assert.equal(r.state, "open", JSON.stringify(r));
    assert.equal(restingBuys(), 1, `the next averaging order rests: ${JSON.stringify(r)}`);
    assert.equal(ledger.requests.filter((q) => q.method === "POST" && /position-?mode|positionSide\/dual|set-position-mode|posMode|position_mode/i.test(q.path)).length <= 1, true, "two-sided mode is asked for once at most");

    assert.equal(await closeDeal("avg-1", store, (now += 1000)), true);
    for (let i = 0; i < 4; i++) r = await tickAveraging(bot, again.botVenue(account.ctx), store, (now += 1000));
    const after = await again.snapshot(account.ctx, true);
    assert.deepEqual(after.positions, []);
    assert.deepEqual(after.orders.map((o) => [o.orderLinkId, o.orderType, o.triggerPrice, o.reduceOnly, o.stopOrderType]), []);

    await again.remove(account.id);
    assert.deepEqual(again.list(), []);
  });
}

test("a key the exchange says can withdraw is refused and nothing is kept", async (t) => {
  const { desk, dir } = deskFor(t);
  const withdraw = { venue: "weex", label: "WEEX", setup: { verifyCredentials: async () => ({ canRead: true, canTrade: true, canWithdraw: true, notes: [] }) } };
  const picky = new TradingDesk({
    accounts: new AccountStore({ path: join(dir, "accounts.json"), secret: "test-secret-test-secret-test-secret" }),
    settings: {}, dataFile: join(dir, "trellis.json"), previewExchanges: true,
    adapterFor: () => withdraw, markFor: () => async () => null,
  });
  await assert.rejects(picky.connect(keys("weex")), (error) => error.code === "key-can-withdraw");
  assert.deepEqual(picky.list(), []);
  await assert.rejects(desk.connect({ ...keys("bitget"), passphrase: "" }), (error) => error.code === "passphrase-missing");
  await assert.rejects(desk.connect({ ...keys("weex"), kind: "demo" }), (error) => error.code === "no-demo");
});

const GRID_SPEC = { symbol: SYMBOL, lower: 47_500, upper: 52_500, levels: 5, spacing: "arithmetic", direction: "neutral", orderQuote: 500, leverage: 3, stopPct: 3 };
const restingOf = (ledger) => [...ledger.orders.values()].filter((o) => o.status === "resting").map((o) => `${o.side}@${o.price}`).sort();

for (const venue of Object.keys(FAKES)) {
  test(`${venue}: a grid rests its orders, books a round trip, and stops clean`, async (t) => {
    const { desk, fakes } = deskFor(t);
    const { account } = await desk.connect(keys(venue));
    const ledger = fakes[venue].ledger;
    const view = desk.gridVenue(account.ctx);
    assert.ok(view, "grids have a view of this account");
    assert.equal(desk.legVenue(account.ctx), null, "the Hedge bot stays on Bybit");
    const store = memoryStore();
    let now = 1_000;
    ledger.setMark(SYMBOL, 50_500);
    const record = newGridRecord(account.ctx, GRID_SPEC, "", now);
    await tickGrid(record, view, store, (now += 10_000));
    assert.equal(record.state, "running", record.note ?? "");
    await tickGrid(record, view, store, (now += 10_000));
    // Lines 47.5k 48.75k 50k 51.25k 52.5k at 50.5k: two buys below, one sell above.
    assert.deepEqual(restingOf(ledger), ["buy@47500", "buy@48750", "sell@52500"]);

    // Down through 48.75k: the buy fills and its exit rests at 50k.
    ledger.setMark(SYMBOL, 48_500);
    await tickGrid(record, view, store, (now += 10_000));
    assert.ok(restingOf(ledger).includes("sell@50000"), `exit placed: ${restingOf(ledger)}`);
    // Back up through 50k: a round trip is booked and the entry goes back.
    ledger.setMark(SYMBOL, 50_200);
    await tickGrid(record, view, store, (now += 10_000));
    assert.equal(record.trips, 1);
    assert.ok(record.profit > 0);
    await tickGrid(record, view, store, (now += 10_000));
    assert.ok(restingOf(ledger).includes("buy@48750"), `entry back: ${restingOf(ledger)}`);

    // Hold a position, then stop: its orders come off and what it holds is closed.
    ledger.setMark(SYMBOL, 48_500);
    await tickGrid(record, view, store, (now += 10_000));
    stopGrid(record, store, now, "You stopped it.");
    for (let i = 0; i < 3; i++) await tickGrid(record, view, store, (now += 10_000));
    assert.equal(record.state, "stopped", record.note ?? "");
    assert.deepEqual(restingOf(ledger), []);
    assert.equal(ledger.position(SYMBOL, "long"), null);

    // A hedge stop for one step is refused in words, never placed as something else.
    await assert.rejects(view.place({ symbol: SYMBOL, side: "buy", leg: "short", type: "market", qty: 0.001, reduceOnly: true,
      trigger: { price: 51_000, direction: "rise" }, clientId: "th-abc-1" }), /one step of a hedge/);
  });
}
