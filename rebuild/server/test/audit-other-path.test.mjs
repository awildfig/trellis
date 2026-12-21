// The path every bot and every manual order takes on the six exchanges besides
// Bybit, when things go wrong: lost answers, refused stops, an exchange that is
// a moment behind, a trade the exchange closes itself, restarts, slow accounts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterDealVenue, memoryProtectionBook } from "../src/runtime/adapter-deal-venue.ts";
import { memoryDealStore, orderId, tickAveraging } from "../src/runtime/deal-manager.ts";
import { runOnce, startBotRunner } from "../src/runtime/bot-runner.ts";
import { lastReconciliation, reconcile, resetReconciliation } from "../src/runtime/bot-safety.ts";
import { createStartGate, fileSignalStore, memorySignalStore, receiveAlert } from "../src/runtime/start-gate.ts";
import { fileProtectionBook, readOtherAccount } from "../src/trading/other-venues.ts";
import { otherCancel, otherClose, otherCloseAll, otherPlace, otherProtect } from "../src/trading/other-terminal.ts";
import { VenueSubmitError } from "../src/execution/types.ts";
import { STARTERS } from "../src/domain/averaging-bot.ts";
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
const at = (f) => ({ baseUrl: "http://fake.exchange", fetch: f.fetch });
const EXCHANGES = {
  Binance: () => { const f = fakeBinance(); return [f, new BinanceVenue("key", "secret", at(f))]; },
  Bitget: () => { const f = fakeBitget(); return [f, new BitgetVenue("key", "secret", "pass", at(f))]; },
  Bitunix: () => { const f = fakeBitunix(); return [f, new BitunixVenue("key", "secret", at(f))]; },
  BloFin: () => { const f = fakeBlofin(); return [f, new BlofinVenue("key", "secret", "pass", at(f))]; },
  Aster: () => { const f = fakeAster(); return [f, new AsterVenue({ ...at(f), signer })]; },
  WEEX: () => { const f = fakeWeex(); f.ledger.positionMode = "hedge"; return [f, new WeexVenue("key", "secret", "pass", { ...at(f), marketData: { instruments: async () => [WEEX_INSTRUMENT], freshEligiblePrice: async () => MARK } })]; },
};

/** An exchange with one open long, a view of it, and counters around its stop calls. */
async function withLong(name, book = memoryProtectionBook()) {
  const [fake, adapter] = EXCHANGES[name]();
  const calls = { place: 0, cancel: 0 };
  const real = { ...adapter.conditionals };
  const hooks = { place: null, read: null };
  adapter.conditionals.place = async (intent, before) => { calls.place += 1; return hooks.place ? hooks.place(intent, () => real.place(intent, before)) : real.place(intent, before); };
  adapter.conditionals.read = async (intent, expected) => (hooks.read ? hooks.read(intent, () => real.read(intent, expected)) : real.read(intent, expected));
  adapter.conditionals.cancel = async (intent, identity) => { calls.cancel += 1; return real.cancel(intent, identity); };
  const ledger = fake.ledger;
  const mark = async (symbol) => ledger.marks.get(symbol) ?? null;
  const venue = adapterDealVenue(adapter, mark, book);
  await venue.setLeverage(SYMBOL, 2);
  await venue.place({ symbol: SYMBOL, leg: "long", side: "buy", type: "market", qty: 0.01, clientId: "tr-aaaaaaaa-1-e" });
  const stops = async () => (await adapter.setup.openOrders(SYMBOL)).filter((o) => o.conditional).map((o) => o.triggerPrice).sort();
  return { adapter, ledger, venue, book, calls, hooks, stops, mark };
}
const refused = () => new VenueSubmitError("rejected", "the exchange refused the stop");
const lost = () => new VenueSubmitError("ambiguous", "timed out");

for (const name of Object.keys(EXCHANGES)) {
  test(`${name}: a refused new stop puts the old one back, and an unchanged stop is never taken off`, async () => {
    const x = await withLong(name);
    await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000, takeProfit: 55_000 });
    // Only the target changes: the stop is left alone.
    const cancels = x.calls.cancel;
    await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000, takeProfit: 56_000 });
    assert.equal(x.calls.cancel, cancels + 1, "only the target was replaced");
    x.hooks.place = async (intent, send) => { if (intent.triggerPrice === 46_000) throw refused(); return send(); };
    await assert.rejects(x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 46_000 }), /refused/);
    assert.deepEqual(await x.stops(), [45_000, 56_000], "the position is never left without its stop");
    assert.equal((await x.venue.position(SYMBOL, "long")).stopLoss, 45_000);
  });

  test(`${name}: a stop whose answer was lost is found again, not doubled`, async () => {
    const x = await withLong(name);
    let blind = true;
    // The exchange takes the stop, the answer is lost, and it cannot be read for a moment either.
    x.hooks.place = async (intent, send) => { if (blind) { await send(); throw lost(); } return send(); };
    x.hooks.read = async (_intent, read) => { if (blind) throw new Error("timed out"); return read(); };
    await assert.rejects(x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 }), /timed out/);
    assert.equal(x.book.get(`${SYMBOL}|long|stop-loss`).algoId, "", "written down before it was sent");
    blind = false;
    // A restart: a new view on the same book.
    const again = adapterDealVenue(x.adapter, x.mark, x.book);
    assert.equal((await again.position(SYMBOL, "long")).stopLoss, 45_000);
    await again.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
    assert.deepEqual(await x.stops(), [45_000]);
  });

  test(`${name}: a trade the exchange closed leaves no target behind to act on the next one`, async () => {
    const x = await withLong(name);
    await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000, takeProfit: 55_000 });
    let read = await readOtherAccount(x.adapter, x.mark, x.book, name);
    assert.deepEqual([read.positions[0].stopLoss, read.positions[0].takeProfit], [45_000, 55_000]);
    x.ledger.positions.clear(); // the stop fired, or it was closed on the exchange
    read = await readOtherAccount(x.adapter, x.mark, x.book, name);
    assert.deepEqual(await x.stops(), []);
    assert.deepEqual(read.orders, [], "and the screen does not list what was just removed");
    assert.deepEqual(x.book.keys(), []);
  });
}

test("one empty position answer never takes a live stop off", async () => {
  const x = await withLong("Binance");
  await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
  const positions = x.adapter.positions.bind(x.adapter);
  let blank = 1;
  x.adapter.positions = async () => (blank-- > 0 ? [] : positions());
  assert.equal((await x.venue.position(SYMBOL, "long")).stopLoss, 45_000);
  blank = 1;
  await readOtherAccount(x.adapter, x.mark, x.book, "Binance");
  assert.deepEqual(await x.stops(), [45_000]);
});

test("a stop removed on the exchange is no longer shown as protecting the position", async () => {
  const x = await withLong("Binance");
  await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
  await x.adapter.setup.cancelAll(SYMBOL);
  assert.equal((await readOtherAccount(x.adapter, x.mark, x.book, "Binance")).positions[0].stopLoss, null);
});

test("when the remembered stops are lost, our own old stop is cleared out of the way", async () => {
  const x = await withLong("Binance");
  await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
  // Binance holds one whole-side stop (-4130), so the second is refused while the first is there.
  x.hooks.place = async (_intent, send) => { if ((await x.stops()).length) throw refused(); return send(); };
  const fresh = adapterDealVenue(x.adapter, x.mark, memoryProtectionBook());
  await fresh.protect({ symbol: SYMBOL, leg: "long", stopLoss: 46_000 });
  assert.deepEqual(await x.stops(), [46_000]);
});

test("asking for a stop with no position is refused, never reported as done", async () => {
  const x = await withLong("Binance");
  x.ledger.positions.clear();
  await assert.rejects(x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 }), /no open long/);
});

test("a stop that cannot be read does not hide the position from a close", async () => {
  const x = await withLong("Binance");
  await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
  x.hooks.read = async () => { throw new Error("stop status is unreadable"); };
  const pos = await x.venue.position(SYMBOL, "long");
  assert.equal(pos.size, 0.01);
  assert.equal(pos.stopLoss, 45_000);
});

/* ------------------------------------------------------ trading by hand */

function handAccount(x) {
  const rows = [];
  let n = 0;
  const host = {
    now: () => Date.now(), sleep: async () => {}, maxOrderUsdt: () => null,
    refuse: (status, code, message) => Object.assign(new Error(message), { status, code }),
    entry: (fields) => ({ id: `cdo${++n}`, at: Date.now(), outcome: "sending", ...fields }),
    journal: (entry) => { if (!rows.includes(entry)) rows.push(entry); },
    advance: (entry, to) => { entry.outcome = to; if (!rows.includes(entry)) rows.push(entry); },
  };
  return { host, rows, account: { accountId: "a", ctx: "a:futures", label: "A", name: "Binance", kind: "demo", adapter: x.adapter, mark: x.mark, book: x.book, deal: x.venue } };
}

test("close everything: a close the exchange refuses keeps the position's stop", async () => {
  const x = await withLong("Binance");
  const { account, host } = handAccount(x);
  await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
  await x.adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "limit", price: 48_000, qty: 0.01, clientId: "cdo-rest" });
  const place = x.adapter.placeOrder.bind(x.adapter);
  x.adapter.placeOrder = async () => { throw refused(); };
  const answer = await otherCloseAll(account, host);
  assert.deepEqual(answer.closed, []);
  assert.ok(answer.problems.some((line) => /still open/.test(line)), answer.problems.join(" "));
  assert.deepEqual(await x.stops(), [45_000], "still protected");
  assert.equal((await x.adapter.setup.openOrders(SYMBOL)).filter((o) => !o.conditional).length, 0, "nothing can still open");
  x.adapter.placeOrder = place;
  const done = await otherCloseAll(account, host);
  assert.deepEqual(done, { closed: [`${SYMBOL} long`], problems: [] });
  assert.deepEqual(await x.adapter.setup.openOrders(SYMBOL), []);
});

test("a refused stop change says which stop is still on, and a close that traded nothing is not 'filled'", async () => {
  const x = await withLong("Binance");
  const { account, host, rows } = handAccount(x);
  await x.venue.protect({ symbol: SYMBOL, leg: "long", stopLoss: 45_000 });
  x.hooks.place = async (intent, send) => { if (intent.triggerPrice === 46_000) throw refused(); return send(); };
  await assert.rejects(otherProtect(account, host, { symbol: SYMBOL, side: "long", stop: 46_000 }), (e) => /still has the earlier stop at 45000/.test(e.message) && !/open without/.test(e.message));
  assert.equal(rows.at(-1).unprotected, false);
  x.adapter.placeOrder = async () => ({ orderId: "1" });
  x.adapter.getOrder = async () => ({ status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0 });
  await assert.rejects(otherClose(account, host, { symbol: SYMBOL, side: "long" }), (e) => e.code === "close-not-filled");
  assert.equal(rows.at(-1).outcome, "cancelled");
});

test("a new trade by hand waits for the exchange to show it, and starts without an old trade's target", async () => {
  const x = await withLong("Binance");
  const { account, host } = handAccount(x);
  await x.venue.protect({ symbol: SYMBOL, leg: "long", takeProfit: 55_000 });
  x.ledger.positions.clear();
  const positions = x.adapter.positions.bind(x.adapter);
  let behind = 0;
  x.adapter.positions = async () => (behind-- > 0 ? [] : positions());
  const place = x.adapter.placeOrder.bind(x.adapter);
  x.adapter.placeOrder = async (order) => { const placed = await place(order); behind = 2; return placed; };
  const plan = { other: true, accountId: "a", ctx: "a:futures", symbol: SYMBOL, side: "long", type: "market", qty: 0.01, leverage: 2, stop: 45_000, postOnly: false, expiresAt: Infinity };
  const result = await otherPlace(account, host, plan);
  assert.equal(result.protection.ok, true, result.protection.message);
  assert.deepEqual(await x.stops(), [45_000]);
});

test("cancelling an order that had partly traded says so", async () => {
  const x = await withLong("Binance");
  const { account, host } = handAccount(x);
  x.adapter.cancelOrder = async () => {};
  x.adapter.getOrder = async () => ({ status: "gone", filledBase: 0.004, filledQuote: 200, avgPrice: 50_000 });
  const answer = await otherCancel(account, host, { symbol: SYMBOL, orderId: "77" });
  assert.equal(answer.filledQty, 0.004);
  assert.match(answer.message, /traded 0.004/);
});

/* ------------------------------------------------------------- bot deals */

const settings = { ...STARTERS[0].settings, symbol: SYMBOL, category: "linear", side: "long", marginMode: "isolated", leverage: 2,
  firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 2, priceStepScale: 1, trailingEntryPct: 0,
  tpPct: 1, trailingTpPct: 0, stopPct: 10, stopType: "market", stopLimitPct: 0, cooldownSec: 60, maxTrades: 0 };
const bot = { id: "avg-1", settings, opensTrades: true };

function botOn(name) {
  const [fake, adapter] = EXCHANGES[name]();
  const venue = adapterDealVenue(adapter, async (symbol) => fake.ledger.marks.get(symbol) ?? null);
  return { ledger: fake.ledger, adapter, venue, store: memoryDealStore() };
}

test("a fill reported before its position is not taken for a closed trade", async () => {
  const { adapter, venue, store } = botOn("Binance");
  const positions = adapter.positions.bind(adapter);
  let behind = true;
  adapter.positions = async () => (behind ? [] : positions());
  let r = await tickAveraging(bot, venue, store, 1_000);
  assert.equal(r.state, "unprotected", JSON.stringify(r));
  assert.equal(store.get("avg-1").doneTrades, 0);
  behind = false;
  r = await tickAveraging(bot, venue, store, 6_000);
  assert.equal(r.state, "open", JSON.stringify(r));
  assert.ok((await venue.position(SYMBOL, "long")).stopLoss);
});

test("an entry whose lookup fails still gets its stop once the position shows", async () => {
  const { venue, store } = botOn("Binance");
  const blind = { ...venue, lookup: async () => { throw new Error("order status is unreadable"); } };
  const r = await tickAveraging(bot, blind, store, 1_000);
  assert.ok(["open", "unprotected"].includes(r.state), JSON.stringify(r));
  assert.ok((await venue.position(SYMBOL, "long")).stopLoss);
});

test("an open trade that lost its stop and cannot get another is closed", async () => {
  const { adapter, venue, store } = botOn("Binance");
  let now = 1_000;
  let r = await tickAveraging(bot, venue, store, now);
  assert.equal(r.state, "open");
  await adapter.conditionals.cancel({ symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: [...(await adapter.setup.openOrders(SYMBOL))].find((o) => o.type === "STOP_MARKET").clientId, triggerPrice: 45_000, qty: 0 },
    { algoId: (await adapter.setup.openOrders(SYMBOL)).find((o) => o.type === "STOP_MARKET").orderId }).catch(() => {});
  const place = adapter.conditionals.place;
  adapter.conditionals.place = async (intent) => { if (intent.kind === "stop-loss") throw refused(); return place(intent); };
  for (let i = 0; i < 3; i++) r = await tickAveraging(bot, venue, store, (now += 5_000));
  assert.equal(r.state, "closing", JSON.stringify(r));
  for (let i = 0; i < 2; i++) r = await tickAveraging(bot, venue, store, (now += 5_000));
  assert.equal(r.state, "cooldown");
  assert.equal(await venue.position(SYMBOL, "long"), null);
});

test("a target that cannot be placed never closes a trade whose stop is on", async () => {
  const { adapter, venue, store } = botOn("Binance");
  const place = adapter.conditionals.place;
  adapter.conditionals.place = async (intent) => { if (intent.kind === "take-profit") throw refused(); return place(intent); };
  let r;
  for (let i = 0; i < 6; i++) r = await tickAveraging(bot, venue, store, 1_000 + i * 5_000);
  assert.equal(r.state, "unprotected", JSON.stringify(r));
  assert.ok((await venue.position(SYMBOL, "long")).stopLoss);
});

test("an averaging order whose answer was lost is given time before it can be sent again", async () => {
  const { venue, store } = botOn("Binance");
  const sent = [];
  const id = orderId("avg-1", 1, "a1");
  const flaky = { ...venue,
    place: async (order) => { sent.push(order.clientId); if (order.clientId === id) throw lost(); return venue.place(order); } };
  await tickAveraging(bot, flaky, store, 1_000);
  await tickAveraging(bot, flaky, store, 6_000);
  await tickAveraging(bot, flaky, store, 11_000);
  assert.equal(sent.filter((x) => x === id).length, 1);
  await tickAveraging(bot, flaky, store, 40_000);
  await tickAveraging(bot, flaky, store, 45_000);
  assert.equal(sent.filter((x) => x === id).length, 2, "and is sent again once it is clearly not there");
});

/* ------------------------------------------------- runner, alerts, checks */

const saved = (...ctxs) => ({ contexts: Object.fromEntries(ctxs.map((ctx) => [ctx, { averagingBots: { [`avg-${ctx}`]: { enabled: true, settings } } }])) });

test("an account that hangs or cannot be opened never holds up the others", async () => {
  const { venue } = botOn("Binance");
  let healthy = 0;
  const watched = { ...venue, rules: async (s) => { healthy += 1; return venue.rules(s); } };
  let hung = 0;
  const hanging = { ...venue, rules: () => { hung += 1; return new Promise(() => {}); } };
  const stop = startBotRunner({ settings: () => saved("slow", "broken", "good"), store: memoryDealStore(), intervalMs: 20,
    venueFor: (ctx) => { if (ctx === "broken") throw new Error("the key could not be opened"); return ctx === "slow" ? hanging : watched; } });
  const until = Date.now() + 5_000;
  while (healthy < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  stop();
  assert.ok(healthy >= 3, `the healthy account had ${healthy} rounds`);
  assert.equal(hung, 1, "the slow account is never run twice at once");
});

test("an account that cannot be opened does not stop the others' position check", async () => {
  resetReconciliation();
  await reconcile(["broken", "good"], (ctx) => { if (ctx === "broken") throw new Error("no key"); return { positions: async () => [{ symbol: SYMBOL, side: "long", size: 1 }] }; }, memoryDealStore(), 5);
  assert.equal(lastReconciliation().unmanaged.length, 1);
  resetReconciliation();
});

test("an alert is marked used before its order is sent, so a crash cannot use it twice", async () => {
  const signals = memorySignalStore();
  const alertSettings = { ...settings, startWhen: "alert" };
  const row = { id: "avg-main", running: true, hasTrade: false, settings: alertSettings };
  receiveAlert(signals, row, "avg-main", { secret: signals.secret("avg-main"), action: "open" }, 1_000);
  const { venue } = botOn("Binance");
  let atSend = null;
  const watching = { ...venue, place: async (order) => { atSend ??= signals.alerts("avg-main")[0].state; return venue.place(order); } };
  const gate = createStartGate({ settings: () => ({}), signals, bars: async () => [] });
  await runOnce({ settings: () => ({ contexts: { main: { averagingBots: { "avg-main": { enabled: true, settings: alertSettings } } } } }), venueFor: () => watching, store: memoryDealStore(), gate, now: () => 2_000 });
  assert.equal(atSend, "taken");
});

test("damaged alert and stop files are kept aside, never silently replaced", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "signals.json"), "{ half");
  writeFileSync(join(dir, "protection.json"), "[]");
  fileSignalStore(join(dir, "trellis.json")).secret("avg-1");
  fileProtectionBook(join(dir, "trellis.json"), "a").put("k", { clientId: "c", algoId: "1", triggerPrice: 1, qty: 1 });
  const kept = readdirSync(dir).filter((f) => /unreadable/.test(f)).map((f) => f.split(".")[0]).sort();
  assert.deepEqual(kept, ["protection", "signals"]);
});

test("candles that are missing the newest one are asked for again, not kept for the whole period", async () => {
  const minute = 60_000;
  const start = 1_000 * minute;
  const doc = { strategies: { dip: { name: "Dip", def: { long: [{ conditions: [{ ind: "rsi", tf: "1m", op: "lt", value: 30, params: {} }] }], short: [] } } } };
  let asked = 0;
  const upTo = (newest) => Array.from({ length: 400 }, (_, i) => ({ t: newest - (399 - i) * minute, o: 100, h: 101, l: 99, c: 100, v: 1 }));
  // The first answer comes a moment after the candle closed and does not have it yet.
  const gate = createStartGate({ settings: () => doc, signals: memorySignalStore(), bars: async () => { asked += 1; return upTo(asked === 1 ? start - 2 * minute : start - minute); } });
  const row = { id: "b", settings: { ...settings, startWhen: "rules", strategyId: "dip" } };
  for (const ms of [1_000, 6_000, 11_000]) await gate.allows(row, start + ms);
  assert.equal(asked, 2, "asked again once, then kept");
});

test("a forced-close burst does not open a trade while the feed is reconnecting", async () => {
  const feed = { up: false, live: () => feed.up, recent: () => [{ symbol: SYMBOL, side: "long", sizeUsd: 100_000, ts: 9_000 }] };
  const gate = createStartGate({ settings: () => ({}), signals: memorySignalStore(), bars: async () => [], liquidations: () => feed });
  const liq = { id: "b", settings: { ...settings, startWhen: "liquidation", liqMinUsd: 50_000, liqWindowSec: 30 } };
  assert.equal(await gate.allows(liq, 10_000), false);
  feed.up = true;
  assert.equal(await gate.allows(liq, 10_000), true);
});
