// The Hedge bot on the other six exchanges' practice copies: attach, a step
// opens as price moves against the trade, the step gets its own stop for just
// that step, price comes back through the stop and the step is closed on it,
// then the main trade closes and the hedge unwinds.
import test from "node:test";
import assert from "node:assert/strict";
import { adapterLegVenue, hedgesOn } from "../src/runtime/adapter-leg-venue.ts";
import { attachHedge, tickHedge } from "../src/runtime/hedge-runner.ts";
import { memoryStore } from "../src/runtime/json-store.ts";
import { HEDGE_DEFAULT } from "../src/domain/hedge-engine.ts";
import { SYMBOL, MARK } from "./conformance/ledger.mjs";
import { WeexVenue } from "../src/execution/weex.ts";
import { fakeWeex, WEEX_INSTRUMENT } from "./conformance/fake-weex.mjs";
import { BinanceVenue } from "../src/execution/binance.ts";
import { fakeBinance } from "./conformance/fake-binance.mjs";
import { AsterVenue } from "../src/execution/aster.ts";
import { fakeAster } from "./conformance/fake-aster.mjs";

import { BitgetVenue } from "../src/execution/bitget.ts";
import { fakeBitget } from "./conformance/fake-bitget.mjs";

import { BitunixVenue } from "../src/execution/bitunix.ts";
import { fakeBitunix } from "./conformance/fake-bitunix.mjs";

import { BlofinVenue } from "../src/execution/blofin.ts";
import { fakeBlofin } from "./conformance/fake-blofin.mjs";

const signer = { signer: "0x0000000000000000000000000000000000000001", sign: () => "0xsig" };

const EXCHANGES = {
  Binance: () => { const f = fakeBinance(); return { ledger: f.ledger, adapter: new BinanceVenue("key", "secret", { baseUrl: "http://fake.binance", fetch: f.fetch }) }; },
  Bitget: () => { const f = fakeBitget(); return { ledger: f.ledger, adapter: new BitgetVenue("key", "secret", "pass", { baseUrl: "http://fake.bitget", fetch: f.fetch }) }; },
  Bitunix: () => { const f = fakeBitunix(); return { ledger: f.ledger, adapter: new BitunixVenue("key", "secret", { baseUrl: "http://fake.bitunix", fetch: f.fetch }) }; },
  BloFin: () => { const f = fakeBlofin(); return { ledger: f.ledger, adapter: new BlofinVenue("key", "secret", "pass", { baseUrl: "http://fake.blofin", fetch: f.fetch }) }; },
  Aster: () => { const f = fakeAster(); return { ledger: f.ledger, adapter: new AsterVenue({ baseUrl: "http://fake.aster", fetch: f.fetch, signer }) }; },
  // WEEX has no call to change position mode: the account is set two-sided on WEEX itself.
  WEEX: () => { const f = fakeWeex(); f.ledger.positionMode = "hedge"; return { ledger: f.ledger, adapter: new WeexVenue("key", "secret", "pass", { baseUrl: "http://fake.weex", fetch: f.fetch, marketData: { instruments: async () => [WEEX_INSTRUMENT], freshEligiblePrice: async () => MARK } }) }; },
};

const CFG = {
  ...HEDGE_DEFAULT,
  levels: [{ distance: 2, size: 50 }, { distance: 4, size: 100 }],
  lockAt: 1, lockGap: 0.5, maxWithoutStop: 60, minStep: 10, safeZone: 0.4, sharedTarget: 0.5,
  trailAfter: 2, trailStep: 1, trailCooldownMs: 0,
};

for (const [name, make] of Object.entries(EXCHANGES)) {
  test(`${name}: a hedge step opens, gets its own stop, and closes on it`, async () => {
    const { adapter, ledger } = make();
    assert.equal(hedgesOn(adapter), true);
    const venue = adapterLegVenue(adapter, async (symbol) => ledger.marks.get(symbol) ?? null);
    const store = memoryStore();
    let now = Date.UTC(2026, 11, 20, 12, 0);
    const later = () => (now += 10_000);
    const record = await attachHedge("acct:futures", SYMBOL, venue, store, now);
    assert.equal(ledger.positionMode, "hedge", "the account went two-sided");

    ledger.positions.set(ledger.positionKey(SYMBOL, "long"), { symbol: SYMBOL, side: "long", size: 0.1, entry: MARK });
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.state, "watching");
    assert.equal(record.mainSide, "long");

    // 2.5% against the trade: step 1 hedges half of it.
    ledger.setMark(SYMBOL, MARK * 0.975);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.state, "hedging", JSON.stringify(record));
    assert.equal(record.legs.length, 1);
    assert.equal(ledger.position(SYMBOL, "short")?.size, 0.05);

    // The step is 1% in profit: its own stop goes on, for its size only.
    ledger.setMark(SYMBOL, MARK * 0.965);
    await tickHedge(record, CFG, venue, store, later());
    const leg = record.legs[0];
    assert.equal(leg.state, "protected", JSON.stringify(record));
    assert.ok(leg.stop > MARK * 0.965 && leg.stop < MARK * 0.975, `stop at ${leg.stop}`);
    const waiting = (await venue.openOrders(SYMBOL)).filter((o) => o.triggerPrice);
    assert.equal(waiting.length, 1, JSON.stringify(waiting));
    assert.ok(Math.abs(waiting[0].qty - 0.05) < 1e-9, JSON.stringify(waiting));
    if (!adapter.stepStops.noClientIds) assert.equal(waiting[0].clientId, leg.stopClientId);
    // A quiet round finds the stop still waiting and leaves it.
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs[0].stopClientId, leg.stopClientId);

    // Price comes back up through the stop: the exchange closes the step, not the whole short side.
    ledger.positions.get(ledger.positionKey(SYMBOL, "short")).size += 0.02; // a short opened by hand stays
    ledger.setMark(SYMBOL, Math.ceil(leg.stop + 10));
    assert.ok(Math.abs(ledger.position(SYMBOL, "short")?.size - 0.02) < 1e-9, "only the step was closed");
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs.length, 0, JSON.stringify(record));
    assert.equal(record.closed[0].closedBy, "Its stop closed it, keeping the profit.");
    assert.ok(record.closed[0].pnl > 0);
    assert.deepEqual((await venue.openOrders(SYMBOL)).filter((o) => o.triggerPrice), []);
  });
}

for (const [name, make] of Object.entries(EXCHANGES)) {
  test(`${name}: when the main trade closes, the hedge unwinds and its stop comes off`, async () => {
    const { adapter, ledger } = make();
    const venue = adapterLegVenue(adapter, async (symbol) => ledger.marks.get(symbol) ?? null);
    const store = memoryStore();
    let now = Date.UTC(2026, 11, 20, 12, 0);
    const later = () => (now += 10_000);
    const record = await attachHedge("acct:futures", SYMBOL, venue, store, now);
    ledger.positions.set(ledger.positionKey(SYMBOL, "long"), { symbol: SYMBOL, side: "long", size: 0.1, entry: MARK });
    await tickHedge(record, CFG, venue, store, later());
    ledger.setMark(SYMBOL, MARK * 0.975);
    await tickHedge(record, CFG, venue, store, later());
    ledger.setMark(SYMBOL, MARK * 0.965);
    await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs[0]?.state, "protected", JSON.stringify(record));

    // The main trade is closed elsewhere: the hedge has nothing left to protect.
    ledger.positions.delete(ledger.positionKey(SYMBOL, "long"));
    for (let i = 0; i < 4 && (record.legs.length || record.state === "unwinding"); i++) await tickHedge(record, CFG, venue, store, later());
    assert.equal(record.legs.length, 0, JSON.stringify(record));
    assert.equal(ledger.position(SYMBOL, "short"), null, "the hedge side is flat");
    assert.deepEqual((await venue.openOrders(SYMBOL)).filter((o) => o.triggerPrice), [], "no stop left waiting");
  });
}
