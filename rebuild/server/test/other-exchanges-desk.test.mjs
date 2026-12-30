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
import { AVERAGERS } from "./averagers.mjs";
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

function deskFor(t, { preview = true, filters = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trellis-other-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataFile = join(dir, "trellis.json");
  const fakes = Object.fromEntries(Object.entries(FAKES).map(([id, make]) => [id, make(filters[id])]));
  fakes.weex.ledger.positionMode = "hedge";
  const accounts = new AccountStore({ path: join(dir, "accounts.json"), secret: "test-secret-test-secret-test-secret" });
  const desk = new TradingDesk({
    accounts, settings: {}, dataFile, previewExchanges: preview, sleep: async () => {},
    adapterFor: (venue, credentials) => BUILD[venue](fakes[venue], credentials),
    markFor: (venue) => markPriceReader(venue, { baseUrl: BASE, fetch: fakes[venue].fetch }),
  });
  return { desk, fakes, dir, dataFile };
}
const keys = (venue) => ({ exchange: venue, kind: REAL_ONLY.has(venue) ? "real" : "demo", apiKey: `KEY${venue}0001`, apiSecret: "SECRET0000000001", passphrase: "pass-phrase" });

const settings = { ...AVERAGERS[0].settings, symbol: SYMBOL, category: "linear", side: "long", marginMode: "isolated", leverage: 2,
  firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 2, priceStepScale: 1, trailingEntryPct: 0,
  tpPct: 1, trailingTpPct: 0, stopPct: 10, stopType: "market", stopLimitPct: 0, cooldownSec: 60, maxTrades: 0 };
const bot = { id: "avg-1", settings, opensTrades: true };

test("without the preview switch only Bybit can be connected", async (t) => {
  const { desk } = deskFor(t, { preview: false });
  await assert.rejects(desk.connect(keys("binance")), (error) => error.code === "exchange-not-ready");
  assert.deepEqual(desk.list(), []);
});

for (const [venue, market, limit] of [["binance", .01, .02], ["bitget", .02, .01], ["bitunix", .01, .02], ["aster", .01, .02]]) {
  test(`${venue}: a preview applies the maximum for its order type after rounding`, async (t) => {
    const { desk, fakes } = deskFor(t, { filters: { [venue]: { maxLimitQty: String(limit), maxMarketQty: String(market) } } });
    const { account } = await desk.connect(keys(venue));
    const preview = (type, size) => desk.preview({ ctx: account.ctx, symbol: SYMBOL, side: "long", type,
      price: MARK, sizeMode: "qty", size, leverage: 3 });
    for (const [type, cap] of [["market", market], ["limit", limit]]) {
      assert.equal(Number((await preview(type, cap + .0005)).qty), cap);
      await assert.rejects(preview(type, cap + .001), (error) => error.code === "above-maximum" && error.message.includes(`${type} order, ${cap}`));
    }
    assert.equal(fakes[venue].ledger.orderSends, 0);
  });
}

test("a Bitget limit maximum does not stand in for an unreported market maximum", async (t) => {
  const { desk, fakes } = deskFor(t, { filters: { bitget: { maxLimitQty: "0.01" } } });
  const { account } = await desk.connect(keys("bitget"));
  const args = { ctx: account.ctx, symbol: SYMBOL, side: "long", price: MARK, sizeMode: "qty", size: .011, leverage: 3 };
  assert.equal(Number((await desk.preview({ ...args, type: "market" })).qty), .011);
  await assert.rejects(desk.preview({ ...args, type: "limit" }), (error) => error.code === "above-maximum");
  assert.equal(fakes.bitget.ledger.orderSends, 0);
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

test("weex: a grid order that rested for days is still found after a long pause", async (t) => {
  const { desk, fakes } = deskFor(t);
  const { account } = await desk.connect(keys("weex"));
  const ledger = fakes.weex.ledger;
  const view = desk.gridVenue(account.ctx);
  ledger.setMark(SYMBOL, 50_500);
  await view.useHedgeMode();
  await view.place({ symbol: SYMBOL, side: "buy", leg: "long", type: "limit", price: 48_750, qty: 0.01, clientId: "tg-g1-1" });
  // Three days pass with Trellis switched off, and the order fills meanwhile.
  const sentAt = Date.now() - 3 * 86_400_000;
  for (const o of ledger.orders.values()) o.createdAt = sentAt;
  ledger.setMark(SYMBOL, 48_500);
  // A grid's id carries no time, so without the send time only the last day is searched.
  assert.equal(await view.lookup(SYMBOL, "tg-g1-1"), null);
  const found = await view.lookup(SYMBOL, "tg-g1-1", sentAt);
  assert.equal(found?.status, "filled", "found by the time it was sent, so it is never placed twice");
  assert.equal(found.filledQty, 0.01);
});

test("binance: a stop already resting on a pair is seen when asking whether the pair is free", async (t) => {
  const { desk, fakes } = deskFor(t);
  const { account } = await desk.connect(keys("binance"));
  fakes.binance.ledger.setMark(SYMBOL, 50_000);
  const deal = desk.botVenue(account.ctx);
  await deal.setLeverage(SYMBOL, 3);
  await deal.place({ symbol: SYMBOL, side: "buy", leg: "long", type: "market", qty: 0.01, clientId: "tr-aaaaaaaa-1-e" });
  await deal.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
  const orders = await desk.gridVenue(account.ctx).openOrders(SYMBOL);
  assert.ok(orders.some((o) => o.triggerPrice === 45_000), "the stop is listed");
});

for (const venue of Object.keys(FAKES)) {
  test(`${venue}: a grid rests its orders, books a round trip, and stops clean`, async (t) => {
    const { desk, fakes } = deskFor(t);
    const { account } = await desk.connect(keys(venue));
    const ledger = fakes[venue].ledger;
    const view = desk.gridVenue(account.ctx);
    assert.ok(view, "grids have a view of this account");
    assert.equal(desk.legVenue(account.ctx), view, "the Hedge bot uses the same view of the account");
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

    // A triggered order that is not a stop for part of a leg is refused in words, never placed as something else.
    await assert.rejects(view.place({ symbol: SYMBOL, side: "buy", leg: "short", type: "market", qty: 0.001, reduceOnly: true,
      trigger: { price: 47_000, direction: "fall" }, clientId: "th-abc-1" }), /only takes a stop that closes part of a step/);
  });
}

for (const venue of Object.keys(FAKES)) {
  test(`${venue}: a waiting order that fills, or is cancelled on the exchange, is followed up`, async (t) => {
    const { desk, fakes } = deskFor(t);
    const { account } = await desk.connect(keys(venue));
    const ctx = account.ctx;
    const ledger = fakes[venue].ledger;
    ledger.setMark(SYMBOL, 50_000);
    const place = async (price) => (await desk.place((await desk.preview({ ctx, symbol: SYMBOL, side: "long", type: "limit", price, sizeMode: "usdt", size: 400, leverage: 2 })).token)).orderId;
    const outcomeOf = (orderId) => desk.journalFor(ctx).find((row) => row.kind === "open" && row.orderId === orderId)?.outcome;
    const fills = await place(49_000);
    const pulled = await place(48_000);
    await desk.snapshot(ctx, true);
    assert.equal(outcomeOf(fills), "placed", "still resting, so left alone");
    // The price drops through the first; the second is cancelled on the exchange itself.
    ledger.setMark(SYMBOL, 48_900);
    for (const o of ledger.orders.values()) if (o.status === "resting") o.status = "gone";
    const snap = await desk.snapshot(ctx, true);
    assert.equal(outcomeOf(fills), "filled");
    assert.ok(desk.journalFor(ctx).find((row) => row.orderId === fills).filledQty > 0);
    assert.equal(outcomeOf(pulled), "cancelled");
    assert.equal(snap.positions.find((p) => p.symbol === SYMBOL && p.side === "long")?.owner, "Terminal");
  });
}

for (const venue of Object.keys(FAKES)) {
  test(`${venue}: trade by hand: preview, place with stop and target, edit, close half, close the rest`, async (t) => {
    const { desk, fakes } = deskFor(t);
    const { account } = await desk.connect(keys(venue));
    const ledger = fakes[venue].ledger;
    const ctx = account.ctx;

    await assert.rejects(desk.preview({ ctx, symbol: SYMBOL, side: "long", type: "market", sizeMode: "usdt", size: 400, leverage: 2, stopPct: 150 }), (e) => e.code === "stop-too-far");
    await assert.rejects(desk.preview({ ctx, symbol: SYMBOL, side: "long", type: "limit", price: 49_000, sizeMode: "usdt", size: 400, leverage: 2, stopPct: 5 }), (e) => e.code === "limit-with-stop");
    const sends = ledger.orderSends;
    const preview = await desk.preview({ ctx, symbol: SYMBOL, side: "long", type: "market", sizeMode: "usdt", size: 400, leverage: 2, stopPct: 10, targetPct: 2 });
    assert.equal(ledger.orderSends, sends, "a preview sends nothing");
    assert.equal(Number(preview.stop), 45_000);
    assert.equal(Number(preview.target), 51_000);
    assert.ok(preview.warnings.some((w) => /preview/.test(w)));

    const placed = await desk.place(preview.token);
    assert.ok(placed.filledQty > 0, JSON.stringify(placed));
    assert.equal(placed.protection.ok, true, JSON.stringify(placed.protection));
    await assert.rejects(desk.place(preview.token), (e) => e.code === "preview-gone");
    let snap = await desk.snapshot(ctx, true);
    assert.equal(snap.positions.length, 1);
    assert.equal(snap.positions[0].owner, "Terminal");
    assert.equal(snap.positions[0].stopLoss, 45_000);
    assert.equal(snap.positions[0].takeProfit, 51_000);

    // Move the stop; the target stays.
    const edited = await desk.protect({ ctx, symbol: SYMBOL, side: "long", stop: 46_000 });
    assert.equal(edited.stop, 46_000);
    assert.equal(edited.target, 51_000);
    await assert.rejects(desk.protect({ ctx, symbol: SYMBOL, side: "long", stop: 60_000 }), (e) => e.code === "stop-wrong-side");

    // Close half: the stop and target stay on what is left.
    const size = snap.positions[0].size;
    const half = await desk.close({ ctx, symbol: SYMBOL, side: "long", fraction: 0.5 });
    assert.equal(half.complete, true, JSON.stringify(half));
    snap = await desk.snapshot(ctx, true);
    assert.ok(snap.positions[0].size < size);
    assert.equal(snap.positions[0].stopLoss, 46_000, "the stop covers what is left");
    assert.equal(snap.positions[0].takeProfit, 51_000);

    // Close the rest: nothing is left behind on the exchange.
    const rest = await desk.close({ ctx, symbol: SYMBOL, side: "long" });
    assert.equal(rest.complete, true);
    snap = await desk.snapshot(ctx, true);
    assert.deepEqual(snap.positions, []);
    assert.deepEqual(snap.orders, []);

    // A limit order rests, shows as waiting, and can be cancelled.
    const limit = await desk.preview({ ctx, symbol: SYMBOL, side: "short", type: "limit", price: 52_000, sizeMode: "usdt", size: 400, leverage: 2 });
    const resting = await desk.place(limit.token);
    assert.equal(resting.resting, true);
    snap = await desk.snapshot(ctx, true);
    assert.equal(snap.orders.length, 1);
    assert.equal((await desk.cancel({ ctx, symbol: SYMBOL, orderId: snap.orders[0].orderId })).cancelled, true);
    assert.deepEqual((await desk.snapshot(ctx, true)).orders, []);

    // Close everything: a position with a stop and a resting order, all gone.
    const again = await desk.preview({ ctx, symbol: SYMBOL, side: "long", type: "market", sizeMode: "usdt", size: 400, leverage: 2, stopPct: 10 });
    await desk.place(again.token);
    const all = await desk.closeAll(ctx);
    assert.deepEqual(all.problems, []);
    assert.deepEqual(all.closed, [`${SYMBOL} long`]);
    snap = await desk.snapshot(ctx, true);
    assert.deepEqual(snap.positions, []);
    assert.deepEqual(snap.orders, []);
    assert.ok(desk.journalFor(ctx).length >= 6, "every step is journalled");
  });
}

test("a lost answer on another exchange is looked up by its id, never sent twice", async (t) => {
  const { desk, fakes } = deskFor(t);
  const { account } = await desk.connect(keys("binance"));
  const ledger = fakes.binance.ledger;
  const preview = await desk.preview({ ctx: account.ctx, symbol: SYMBOL, side: "long", type: "market", sizeMode: "usdt", size: 400, leverage: 2 });
  ledger.dropNextOrderAnswer = true;
  const sends = ledger.orderSends;
  const placed = await desk.place(preview.token);
  assert.equal(ledger.orderSends, sends + 1, "sent once");
  assert.ok(placed.orderId);
  assert.equal((await desk.snapshot(account.ctx, true)).positions.length, 1);
});

test("the Terminal's chart and book come from the account's own exchange", async (t) => {
  const { desk } = deskFor(t);
  const { account } = await desk.connect(keys("blofin"));
  // A Bybit or unknown account has no other exchange to read.
  assert.equal(desk.otherPublic("nobody:futures"), null);
  assert.equal(desk.otherPublic(null), null);
  const other = desk.otherPublic(account.ctx);
  assert.equal(other.exchange, "blofin");
  assert.equal(other.label, "BloFin");
  // The same reader is kept for the account's exchange and money kind.
  assert.equal(desk.otherPublic(account.ctx).market, other.market);
  assert.equal(typeof other.market.book, "function");
});
