/**
 * The Hedge bot and Grids when the exchange misbehaves the way real ones do:
 * lost answers, part fills, a stop that fires as it is being cancelled, reads
 * that are older than a fill, refusals, a crash between writing an order down
 * and hearing about it, and two rounds at once.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { startFakeBybit } from "./fake-bybit/server.mjs";
import { fakeBitunix } from "./conformance/fake-bitunix.mjs";
import { SYMBOL, MARK } from "./conformance/ledger.mjs";
import { BitunixVenue } from "../src/execution/bitunix.ts";
import { adapterLegVenue } from "../src/runtime/adapter-leg-venue.ts";
import { TradingDesk } from "../src/trading/desk.ts";
import { loadAccountStore } from "../src/state/account-store.ts";
import { seedSettings } from "../src/state/store.ts";
import { fileStore, memoryStore } from "../src/runtime/json-store.ts";
import { HEDGE_DEFAULT } from "../src/domain/hedge-engine.ts";
import { attachHedge, closeHedgeSteps, hedgeKey, hedgeStoreFor, runHedgesOnce, startHedgeRunner, tickHedge } from "../src/runtime/hedge-runner.ts";
import { gridStoreFor, newGridRecord, restartGrid, startGridRunner, stopGrid, tickGrid } from "../src/runtime/grid-runner.ts";
import { hedgeGridRoutes } from "../src/http/routes/hedge-grids.ts";

let bybit;
before(async () => { bybit = await startFakeBybit(); });
after(async () => { await bybit.close(); });
beforeEach(() => bybit.reset());

let clock = Date.UTC(2026, 11, 21, 12, 0);
const now = () => clock;
const later = (ms = 4_000) => { clock += ms; return clock; };

async function connected() {
  const dataFile = join(mkdtempSync(join(tmpdir(), "trellis-audit-")), "trellis.json");
  const accounts = loadAccountStore({ dataFile, env: {} });
  const settings = seedSettings();
  const desk = new TradingDesk({ accounts, settings, dataFile, bybitBaseUrl: bybit.url, sleep: async () => {}, now });
  const { account } = await desk.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret });
  return { desk, dataFile, settings, ctx: account.ctx, venue: desk.legVenue(account.ctx), store: memoryStore() };
}

/** The same venue with some calls replaced; each replacement gets the real one. */
const bent = (venue, changes) => Object.assign(Object.create(venue), Object.fromEntries(
  Object.entries(changes).map(([name, make]) => [name, make(venue[name].bind(venue))])));
const refusal = (message) => Object.assign(new Error(message), { outcome: "rejected" });
const put = (symbol, side, size, avg) => { bybit.state.positions[`${symbol}|${side === "long" ? 1 : 2}`] = { size, avg, side, created: Date.now() }; };
const short = () => bybit.state.positions["BTCUSDT|2"]?.size ?? 0;
const long = () => bybit.state.positions["BTCUSDT|1"]?.size ?? 0;
const stops = () => bybit.state.orders.filter((o) => o.orderStatus === "Untriggered");
const resting = () => bybit.state.orders.filter((o) => o.orderStatus === "New");

const CFG = {
  ...HEDGE_DEFAULT, levels: [{ distance: 2, size: 50 }, { distance: 6, size: 100 }],
  lockAt: 1, lockGap: 0.5, maxWithoutStop: 60, minStep: 10, safeZone: 0.4, sharedTarget: 0.5,
  trailAfter: 2, trailStep: 1, trailCooldownMs: 0,
};

/** A 0.1 BTC long at 100 000, hedged with one 0.05 step at 97 500. */
async function hedged() {
  const c = await connected();
  const record = await attachHedge(c.ctx, "BTCUSDT", c.venue, c.store, now());
  bybit.state.marks.BTCUSDT = 100_000;
  put("BTCUSDT", "long", 0.1, 100_000);
  const tick = (venue = c.venue, cfg = CFG) => tickHedge(record, cfg, venue, c.store, later());
  await tick();
  bybit.setMark("BTCUSDT", 97_500);
  await tick();
  assert.equal(record.legs[0]?.state, "open");
  return { ...c, record, tick };
}

/** ...and in profit, with its stop at 97 012.5. */
async function guarded() {
  const c = await hedged();
  bybit.setMark("BTCUSDT", 96_400);
  await c.tick();
  assert.equal(c.record.legs[0].state, "protected");
  return c;
}

describe("hedge: stops", () => {
  test("a stop whose answer is lost is found again, not placed twice", async () => {
    const { record, venue, tick } = await hedged();
    bybit.setMark("BTCUSDT", 96_400);
    await tick(bent(venue, { place: (real) => async (order) => { await real(order); throw new Error("socket hang up"); } }));
    assert.equal(stops().length, 1);
    await tick();
    await tick();
    assert.equal(stops().length, 1, "one stop for one step");
    assert.equal(record.legs[0].state, "protected");
    assert.equal(record.legs[0].stopClientId, stops()[0].orderLinkId);
  });

  test("two rounds at once place one stop", async () => {
    const { record, venue, store } = await hedged();
    bybit.setMark("BTCUSDT", 96_400);
    const at = later();
    await Promise.all([tickHedge(record, CFG, venue, store, at), tickHedge(record, CFG, venue, store, at)]);
    assert.equal(stops().length, 1);
  });

  test("a stop that fires while the step is being closed is not followed by a second close", async () => {
    const { record, venue, store, tick } = await guarded();
    bybit.state.positions["BTCUSDT|2"].size = 0.12; // 0.07 opened by hand on the same side
    closeHedgeSteps(record, store, now());
    await tick(bent(venue, { cancel: (real) => async (...args) => { bybit.setMark("BTCUSDT", 97_100); return real(...args); } }));
    await tick();
    assert.equal(short(), 0.07, "the coins opened by hand are untouched");
    assert.equal(record.closed.at(-1).closedBy, "Its stop closed it, keeping the profit.");
    assert.equal(record.state, "watching");
  });

  test("a stop that cannot be moved leaves the one before it standing", async () => {
    const { record, venue, tick } = await guarded();
    const before = record.legs[0].stopClientId;
    bybit.setMark("BTCUSDT", 94_500); // far enough past the stop to move it
    await tick(bent(venue, { place: (real) => async (order) => { if (order.trigger) throw refusal("too many conditional orders"); return real(order); } }));
    assert.equal(record.legs[0]?.state, "protected", record.note);
    assert.equal(record.legs[0].stopClientId, before);
    assert.equal(short(), 0.05);
    assert.match(record.note, /stays/);
  });

  test("an old stop that will not cancel is tried again until it is gone", async () => {
    const { record, venue, tick } = await guarded();
    bybit.setMark("BTCUSDT", 94_500);
    await tick(bent(venue, { cancel: () => async () => { throw new Error("timeout"); } }));
    assert.equal(stops().length, 2);
    await tick(venue, { ...CFG, trail: false });
    assert.equal(stops().length, 1);
    assert.equal(stops()[0].orderLinkId, record.legs[0].stopClientId);
  });

  test("after price comes back to a stop, the next step waits as it does on a stop fill", async () => {
    const { record, venue, tick } = await guarded();
    bybit.state.marks.BTCUSDT = 97_100; // the mark is past the stop but the exchange has not fired it
    await tick(venue);
    await tick(venue);
    assert.equal(short(), 0);
    assert.ok(record.safeZone > 0, "no new step at the same price");
  });

  test("Bitunix: a stop that had just fired when it was cancelled is still counted as filled", async () => {
    const f = fakeBitunix();
    const adapter = new BitunixVenue("key", "secret", { baseUrl: "http://fake.bitunix", fetch: f.fetch });
    const venue = adapterLegVenue(adapter, async (symbol) => f.ledger.marks.get(symbol) ?? null);
    await venue.useHedgeMode(SYMBOL);
    f.ledger.positions.set(f.ledger.positionKey(SYMBOL, "short"), { symbol: SYMBOL, side: "short", size: 0.05, entry: MARK });
    const { orderId } = await venue.place({
      symbol: SYMBOL, side: "buy", leg: "short", type: "market", qty: 0.05, reduceOnly: true,
      trigger: { price: MARK + 100, direction: "rise" }, clientId: "th-abcdef-1",
    });
    f.ledger.setMark(SYMBOL, MARK + 200);
    await venue.cancel(SYMBOL, orderId);
    assert.equal((await venue.lookup(SYMBOL, "th-abcdef-1", now()))?.status, "filled");
  });
});

describe("hedge: closing", () => {
  test("a close that fills in part is followed by a close of the rest", async () => {
    const { record, store, tick } = await hedged();
    closeHedgeSteps(record, store, now());
    bybit.state.partialNextMarket = true;
    await tick();
    assert.equal(short(), 0.025);
    await tick();
    await tick();
    assert.equal(short(), 0);
    assert.equal(record.closed.at(-1).qty, 0.05);
    assert.equal(record.state, "watching");
  });

  test("closing the steps by hand does not open them again at the same price", async () => {
    const { record, store, tick } = await hedged();
    closeHedgeSteps(record, store, now());
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(short(), 0);
    bybit.setMark("BTCUSDT", 97_000);
    await tick();
    assert.equal(short(), 0.05, "it hedges again when price moves further against the trade");
  });

  test("a step closed by hand while the hedge is closing does not keep it closing for ever", async () => {
    const { record, store, tick } = await hedged();
    closeHedgeSteps(record, store, now());
    delete bybit.state.positions["BTCUSDT|2"];
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(record.state, "watching");
    assert.equal(record.legs.length, 0);
  });

  test("the shared target sends the main trade's close again when it never arrived", async () => {
    const { record, venue, tick } = await hedged();
    bybit.setMark("BTCUSDT", 104_000); // main +400, hedge -325
    const cfg = { ...CFG, sharedTarget: 0.3 };
    await tick(bent(venue, { place: (real) => async (order) => { if (order.leg === "long") throw new Error("timeout"); return real(order); } }), cfg);
    await tick(venue, cfg);
    assert.equal(record.state, "unwinding", "not finished while the main trade is open");
    later(20_000);
    await tick(venue, cfg);
    await tick(venue, cfg);
    assert.equal(long(), 0);
    assert.equal(record.state, "waiting");
  });

  test("a main trade the exchange would not close is not called closed", async () => {
    const { record, venue, tick } = await hedged();
    bybit.setMark("BTCUSDT", 104_000);
    const cfg = { ...CFG, sharedTarget: 0.3 };
    const no = bent(venue, { place: (real) => async (order) => { if (order.leg === "long") throw refusal("not now"); return real(order); } });
    await tick(no, cfg);
    await tick(no, cfg);
    assert.equal(record.state, "watching");
    assert.match(record.note, /refused \(not now\), so it is still open/);
  });
});

describe("hedge: what the exchange holds", () => {
  test("a pair read just before a fill does not make a new step look closed", async () => {
    const { record, venue, tick } = await hedged();
    record.legs[0].state = "opening"; // its answer was lost
    let reads = 0;
    await tick(bent(venue, { legs: (real) => async (symbol) => (await real(symbol)).filter((l) => l.side === "long" || reads++ > 0) }));
    assert.equal(record.legs[0]?.state, "open");
    assert.equal(record.closed.length, 0);
  });

  test("closing part of a step by hand leaves the rest hedged, with a stop of its size", async () => {
    const { record, tick } = await guarded();
    bybit.state.positions["BTCUSDT|2"].size = 0.03;
    await tick();
    await tick();
    await tick();
    assert.equal(record.legs[0]?.qty, 0.03);
    assert.equal(record.legs[0].state, "protected");
    assert.deepEqual(stops().map((o) => Number(o.qty)), [0.03]);
  });

  test("starting again never reuses an order id, and a passed read failure is forgotten", async () => {
    const { ctx, venue } = await connected();
    const one = await attachHedge(ctx, "BTCUSDT", venue, memoryStore(), now());
    const store = memoryStore();
    const two = await attachHedge(ctx, "BTCUSDT", venue, store, now());
    assert.notEqual(one.hid, two.hid);
    const options = { settings: () => ({}), configFor: () => CFG, store, now };
    await runHedgesOnce({ ...options, venueFor: () => bent(venue, { price: () => async () => { throw new Error("no answer"); } }) });
    assert.match(two.note, /Could not read/);
    await runHedgesOnce({ ...options, venueFor: () => venue });
    assert.equal(two.note, null);
  });
});

describe("hedge: reducing a still-open main trade", () => {
  const marketCloses = () => bybit.state.requests.filter((r) => r.path === "/v5/order/create" && r.params.reduceOnly && r.params.triggerPrice === undefined);

  test("the hedge keeps its ratio and replaces its stop before taking the old one off", async () => {
    const { record, tick } = await guarded();
    const [oldStop] = stops();
    const start = bybit.state.requests.length;
    bybit.state.positions["BTCUSDT|1"].size = 0.06;
    bybit.setMark("BTCUSDT", 92_000); // past the next opening step on an ordinary round
    await tick();
    assert.equal(long(), 0.06);
    assert.equal(short(), 0.03);
    assert.equal(record.legs[0].qty, 0.03);
    assert.equal(record.legs[0].state, "protected");
    assert.equal(record.legs[0].takenQty, 0.02);
    assert.ok(Math.abs(record.cycleRealized - 110) < 1e-9);
    assert.deepEqual(stops().map((o) => Number(o.qty)), [0.03]);
    const writes = bybit.state.requests.slice(start).filter((r) => ["/v5/order/create", "/v5/order/cancel"].includes(r.path));
    assert.deepEqual(writes.map((r) => r.path), ["/v5/order/create", "/v5/order/create", "/v5/order/cancel"]);
    assert.equal(writes[0].params.positionIdx, 2);
    assert.equal(writes[0].params.reduceOnly, true);
    assert.ok(writes[1].params.triggerPrice);
    assert.equal(writes[2].params.orderId, oldStop.orderId);
  });

  test("a partly filled reduction with a lost answer is recovered once after restarting", async () => {
    const { dataFile, record, venue } = await guarded();
    const disk = () => fileStore(dataFile, "hedges.json");
    disk().put(record.key, record);
    const tick = async () => {
      const store = disk();
      await tickHedge(store.get(record.key), CFG, venue, store, later());
      return disk().get(record.key);
    };
    bybit.state.positions["BTCUSDT|1"].size = 0.06;
    bybit.state.partialNextMarket = true;
    bybit.state.dropNextCreate = true;
    const sent = await tick();
    assert.ok(sent.shrink.order.clientId);
    assert.equal(short(), 0.04);
    assert.deepEqual(stops().map((o) => Number(o.qty)), [0.05]);

    const settled = await tick();
    assert.equal(settled.shrink.order, undefined);
    assert.equal(settled.legs[0].takenQty, 0.01);
    assert.equal(settled.legs[0].qty, 0.04);
    assert.deepEqual(stops().map((o) => Number(o.qty)), [0.04]);
    assert.equal(marketCloses().length, 1, "reconciliation does not resend the reduction");

    const resized = await tick();
    assert.equal(short(), 0.03);
    assert.equal(long(), 0.06);
    assert.equal(resized.legs[0].qty, 0.03);
    assert.equal(resized.legs[0].takenQty, 0.02);
    assert.deepEqual(stops().map((o) => Number(o.qty)), [0.03]);
    assert.deepEqual(marketCloses().map((r) => Number(r.params.qty)), [0.02, 0.01]);

    delete bybit.state.positions["BTCUSDT|1"];
    await tick();
    const closed = await tick();
    assert.equal(short(), 0, "a fully closed main trade still unwinds the hedge");
    assert.equal(closed.state, "waiting");
    assert.equal(stops().length, 0);
    assert.ok(marketCloses().every((r) => r.params.positionIdx === 2));
  });

  test("if resizing a stop is refused, the original still covers the smaller step", async () => {
    const { record, venue, tick } = await guarded();
    const [old] = stops();
    bybit.state.positions["BTCUSDT|1"].size = 0.06;
    await tick(bent(venue, { place: (real) => async (order) => {
      if (order.trigger) throw refusal("cannot hold two conditional orders");
      return real(order);
    } }));
    assert.equal(short(), 0.03);
    assert.equal(record.legs[0].qty, 0.03);
    assert.deepEqual(stops().map((o) => o.orderId), [old.orderId]);
    await tick();
    assert.deepEqual(stops().map((o) => Number(o.qty)), [0.03]);
  });

  test("a stale smaller main reading does not persist a reduction for the recovered size", async () => {
    const { record, venue, tick } = await guarded();
    let first = true;
    await tick(bent(venue, { legs: (real) => async (symbol) => {
      const legs = await real(symbol);
      if (!first) return legs;
      first = false;
      return legs.map((leg) => leg.side === "long" ? { ...leg, size: 0.06 } : leg);
    } }));
    await tick();
    assert.equal(long(), 0.1);
    assert.equal(short(), 0.05);
    assert.equal(record.shrink, null);
    assert.deepEqual(marketCloses(), []);
  });

  test("an unprotected step can lock in profit when the exchange refuses a reduction", async () => {
    const { record, venue, tick } = await hedged();
    bybit.state.positions["BTCUSDT|1"].size = 0.06;
    bybit.setMark("BTCUSDT", 96_400);
    await tick(bent(venue, { place: (real) => async (order) => {
      if (order.reduceOnly && !order.trigger) throw refusal("reduction refused");
      return real(order);
    } }));
    assert.equal(long(), 0.06);
    assert.equal(short(), 0.05);
    assert.equal(record.shrink.retry.failures, 1);
    assert.equal(record.legs[0].state, "protected");
    assert.deepEqual(stops().map((order) => Number(order.qty)), [0.05]);
  });

  test("a reduction never seen by the exchange can be retried after the lookup window", async () => {
    const { record, store, venue, tick } = await guarded();
    bybit.state.positions["BTCUSDT|1"].size = 0.06;
    bybit.state.swallowCreates = 1;
    await tick();
    const lostId = record.shrink.order.clientId;
    await tick();
    assert.equal(record.shrink.order.clientId, lostId);
    assert.equal(short(), 0.05);
    await tickHedge(record, CFG, venue, store, later(20_001));
    assert.equal(record.shrink.order, undefined);
    assert.equal(record.shrink.retry, undefined);
    await tick();
    assert.equal(short(), 0.03);
    assert.notEqual(marketCloses().at(-1).params.orderLinkId, lostId);
    assert.deepEqual(stops().map((order) => Number(order.qty)), [0.03]);
  });
});

test("definitive step refusals back off across restarts while an unknown submission is checked next round", async () => {
  const { dataFile, venue, ctx } = await connected();
  const disk = () => fileStore(dataFile, "hedges.json");
  const record = await attachHedge(ctx, "BTCUSDT", venue, disk(), now());
  bybit.state.marks.BTCUSDT = 100_000;
  put("BTCUSDT", "long", 0.1, 100_000);
  const tick = async (when, atVenue = venue) => {
    const store = disk();
    await tickHedge(store.get(record.key), CFG, atVenue, store, when);
    return disk().get(record.key);
  };
  await tick(now());
  bybit.setMark("BTCUSDT", 97_500);
  let attempts = 0;
  const denied = bent(venue, { place: () => async () => { attempts += 1; throw refusal("margin refused"); } });
  let at = later();
  for (const [index, delay] of [5000, 10000, 20000, 40000, 60000, 60000].entries()) {
    const state = await tick(at, denied);
    assert.equal(state.stepRetry.at, at + delay);
    assert.equal(attempts, index + 1);
    await tick(at + delay - 1, denied);
    assert.equal(attempts, index + 1, "a restart does not erase the wait");
    at += delay;
  }

  bybit.state.dropNextCreate = true;
  const waiting = await tick(at);
  assert.equal(waiting.legs[0].state, "opening");
  const found = await tick(at + 1);
  assert.equal(found.legs[0].state, "open");
  assert.equal(found.stepRetry, null);
  assert.equal(short(), 0.05);
  assert.equal(bybit.state.requests.filter((r) => r.path === "/v5/order/create").length, 1);
});

const SPEC = { symbol: "BTCUSDT", lower: 95_000, upper: 105_000, levels: 5, spacing: "arithmetic", direction: "neutral", orderQuote: 200, leverage: 3, stopPct: 3 };

async function grid(spec = SPEC) {
  const c = await connected();
  bybit.state.marks.BTCUSDT = 101_000;
  const record = newGridRecord(c.ctx, spec, "", now());
  c.store.put(record.id, record);
  const tick = (venue = c.venue, halted = false) => tickGrid(record, venue, c.store, later(), halted);
  return { ...c, record, tick };
}

describe("grids: orders", () => {
  test("two rounds at once place each order once", async () => {
    const { tick } = await grid();
    await Promise.all([tick(), tick()]);
    assert.deepEqual(resting().map((o) => `${o.side}@${o.price}`).sort(), ["Buy@95000.0", "Buy@97500.0", "Sell@105000.0"]);
  });

  test("a crash while an order is being sent does not send it again", async () => {
    const { record, venue, store, tick } = await grid();
    let saved = null;
    await tick(bent(venue, { place: (real) => async (order) => { saved ??= structuredClone(store.get(record.id)); return real(order); } }));
    // Trellis died after the first order left: only what was written down survives.
    bybit.state.orders.splice(1);
    await tickGrid(saved, venue, store, later());
    assert.equal(new Set(resting().map((o) => o.price)).size, resting().length, "one order per line");
  });

  test("a step that filled in part takes profit on what it holds", async () => {
    const { record, tick } = await grid();
    await tick();
    const cell = record.cells.find((c) => c.entry === 97_500);
    const order = resting().find((o) => o.orderLinkId === cell.clientId);
    Object.assign(order, { orderStatus: "PartiallyFilledCanceled", cumExecQty: "0.002", avgPrice: "97500" });
    put("BTCUSDT", "long", 0.002, 97_500);
    bybit.state.marks.BTCUSDT = 98_000;
    await tick();
    await tick();
    assert.equal(record.state, "running", record.note);
    assert.equal(Number(resting().find((o) => o.side === "Sell" && o.price === "100000.0")?.qty), 0.002);
    // The exit fills in part too: the rest gets another exit.
    const exit = resting().find((o) => o.orderLinkId === cell.clientId);
    Object.assign(exit, { orderStatus: "PartiallyFilledCanceled", cumExecQty: "0.001", avgPrice: "100000" });
    put("BTCUSDT", "long", 0.001, 97_500);
    await tick();
    assert.equal(cell.trips, 0);
    assert.equal(Number(resting().find((o) => o.orderLinkId === cell.clientId).qty), 0.001);
    bybit.setMark("BTCUSDT", 100_500);
    await tick();
    assert.equal(cell.trips, 1);
    assert.ok(Math.abs(cell.profit - 5) < 1e-6, String(cell.profit));
  });

  test("a starting order that fills in part is not read as closed outside the grid", async () => {
    const { record, tick } = await grid({ ...SPEC, direction: "long" });
    bybit.state.partialNextMarket = true;
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(record.state, "running", record.note);
  });

  test("an exit that fills during a round does not stop the grid", async () => {
    const { record, venue, tick } = await grid();
    await tick();
    bybit.setMark("BTCUSDT", 97_000);
    await tick();
    let reads = 0;
    await tick(bent(venue, { legs: (real) => async (symbol) => { if (reads++ === 1) bybit.setMark("BTCUSDT", 100_500); return real(symbol); } }));
    await tick();
    assert.equal(record.state, "running", record.note);
    assert.equal(record.trips, 1);
  });
});

describe("grids: stopping", () => {
  test("it is not stopped while an order it cancelled is still resting", async () => {
    const { record, store, tick } = await grid();
    await tick();
    stopGrid(record, store, now(), "You stopped it.");
    bybit.state.slowCancel = true;
    await tick();
    assert.equal(resting().length, 1);
    assert.equal(record.state, "stopping");
    bybit.setMark("BTCUSDT", 94_000); // it may even fill before the next round
    await tick();
    await tick();
    await tick();
    assert.equal(record.state, "stopped");
    assert.equal(resting().length, 0);
    assert.equal(long() + short(), 0);
  });

  for (const [how, spoil] of [["never arrived", () => { bybit.state.swallowCreates = 1; }], ["filled in part", () => { bybit.state.partialNextMarket = true; }]]) {
    test(`a close that ${how} is sent again`, async () => {
      const { record, store, tick } = await grid();
      await tick();
      bybit.setMark("BTCUSDT", 97_000);
      await tick();
      stopGrid(record, store, now(), "You stopped it.");
      spoil();
      await tick();
      assert.ok(long() > 0);
      later(20_000);
      await tick();
      await tick();
      assert.equal(long(), 0);
      assert.equal(record.state, "stopped");
    });
  }

  test("a grid waiting for you still closes at its stop line", async () => {
    const { record, tick } = await grid();
    await tick();
    bybit.setMark("BTCUSDT", 97_000);
    await tick();
    record.state = "attention";
    bybit.setMark("BTCUSDT", 92_000);
    await tick();
    await tick();
    assert.equal(record.state, "stopped");
    assert.equal(long(), 0);
  });

  test("carrying on after a refused setup starts the grid instead of running empty", async () => {
    const { record, venue, store, tick } = await grid();
    await tick(bent(venue, { setLeverage: () => async () => { throw refusal("no"); } }));
    assert.equal(record.state, "attention");
    restartGrid(record, store, now());
    await tick();
    assert.equal(record.state, "running");
    assert.equal(resting().length, 3);
  });
});

describe("the buttons keep the same rules", () => {
  const call = async (c, path, body) => {
    const route = hedgeGridRoutes.find((r) => r.method === "POST" && r.path === path);
    const answer = await route.handle({ method: "POST", body: JSON.stringify({ ctx: c.ctx, ...body }), url: new URL(`http://desk${path}`) },
      { settings: c.settings, trading: c.desk, config: { dataFile: c.dataFile } });
    return JSON.parse(answer.body);
  };
  let stopRunners = [];
  before(() => {
    // Only so the routes see a runner going; it has nothing to look after.
    const idle = { venueFor: () => null, store: memoryStore(), intervalMs: 3_600_000 };
    stopRunners = [startGridRunner(idle), startHedgeRunner({ ...idle, settings: () => ({}), configFor: () => CFG })];
  });
  after(() => stopRunners.forEach((stop) => stop()));

  test("a grid made while bots are stopped places nothing", async () => {
    const c = await connected();
    bybit.state.marks.BTCUSDT = 101_000;
    c.settings.botsHalted = true;
    const made = await call(c, "/api/grids/create", { spec: SPEC });
    assert.equal(made.ok, true, made.error);
    assert.equal(bybit.state.orders.length, 0);
  });

  test("pressing create twice makes one grid", async () => {
    const c = await connected();
    bybit.state.marks.BTCUSDT = 101_000;
    const answers = await Promise.all([1, 2].map(() => call(c, "/api/grids/create", { spec: SPEC })));
    assert.equal(answers.filter((a) => a.ok).length, 1);
    assert.equal(gridStoreFor(c.dataFile).all().length, 1);
  });

  test("a stopped grid does not start again on a pair that has a trade open", async () => {
    const c = await connected();
    const record = { ...newGridRecord(c.ctx, SPEC, "", now()), state: "stopped" };
    gridStoreFor(c.dataFile).put(record.id, record);
    bybit.state.hedgeSymbols.BTCUSDT = true;
    put("BTCUSDT", "long", 0.01, 100_000);
    const answer = await call(c, "/api/grids/restart", { gridId: record.id });
    assert.equal(answer.ok, false);
    assert.match(answer.error, /already has a trade/);
  });

  test("Check now opens no hedge step while bots are stopped", async () => {
    const c = await connected();
    const store = hedgeStoreFor(c.dataFile);
    await attachHedge(c.ctx, "BTCUSDT", c.venue, store, Date.now());
    c.settings.contexts[c.ctx].hedge = { ...CFG };
    c.settings.botsHalted = true;
    bybit.state.marks.BTCUSDT = 97_500;
    put("BTCUSDT", "long", 0.1, 100_000);
    const answer = await call(c, "/api/hedge-attach/retry-stops", { symbol: "BTCUSDT" });
    assert.equal(answer.ok, true, answer.error);
    assert.equal(store.get(hedgeKey(c.ctx, "BTCUSDT")).legs.length, 0);
    assert.equal(short(), 0);
  });
});
