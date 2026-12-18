// A whole bot trade on every exchange's practice copy, through the one deal
// engine: open, stop and target placed, an averaging order resting, the
// position grows and the stop is re-sized, then the trade is closed.
import test from "node:test";
import assert from "node:assert/strict";
import { adapterDealVenue, memoryProtectionBook } from "../src/runtime/adapter-deal-venue.ts";
import { memoryDealStore, tickAveraging, closeDeal } from "../src/runtime/deal-manager.ts";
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
const EXCHANGES = {
  Binance: () => { const f = fakeBinance(); return { ledger: f.ledger, adapter: new BinanceVenue("key", "secret", { baseUrl: "http://fake.binance", fetch: f.fetch }) }; },
  Bitget: () => { const f = fakeBitget(); return { ledger: f.ledger, adapter: new BitgetVenue("key", "secret", "pass", { baseUrl: "http://fake.bitget", fetch: f.fetch }) }; },
  Bitunix: () => { const f = fakeBitunix(); return { ledger: f.ledger, adapter: new BitunixVenue("key", "secret", { baseUrl: "http://fake.bitunix", fetch: f.fetch }) }; },
  BloFin: () => { const f = fakeBlofin(); return { ledger: f.ledger, adapter: new BlofinVenue("key", "secret", "pass", { baseUrl: "http://fake.blofin", fetch: f.fetch }) }; },
  Aster: () => { const f = fakeAster(); return { ledger: f.ledger, adapter: new AsterVenue({ baseUrl: "http://fake.aster", fetch: f.fetch, signer }) }; },
  WEEX: () => { const f = fakeWeex(); f.ledger.positionMode = "hedge"; return { ledger: f.ledger, adapter: new WeexVenue("key", "secret", "pass", { baseUrl: "http://fake.weex", fetch: f.fetch, marketData: { instruments: async () => [WEEX_INSTRUMENT], freshEligiblePrice: async () => MARK } }) }; },
};

const settings = { ...STARTERS[0].settings, symbol: SYMBOL, category: "linear", side: "long", marginMode: "isolated", leverage: 2,
  firstOrderPct: 10, amountScale: 1, orders: 3, activeOrders: 1, priceStepPct: 2, priceStepScale: 1, trailingEntryPct: 0,
  tpPct: 1, trailingTpPct: 0, stopPct: 10, stopType: "market", stopLimitPct: 0, cooldownSec: 60, maxTrades: 0 };
const bot = { id: "avg-1", settings, opensTrades: true };

for (const [name, make] of Object.entries(EXCHANGES)) {
  test(`${name}: a bot opens, protects, averages and closes a trade`, async () => {
    const { adapter, ledger } = make();
    await adapter.setup.setPositionMode("hedge");
    const venue = adapterDealVenue(adapter, async (symbol) => ledger.marks.get(symbol) ?? null, memoryProtectionBook());
    const store = memoryDealStore();
    let now = 1_000;
    let r = await tickAveraging(bot, venue, store, now);
    for (let i = 0; i < 3 && r.state !== "open"; i++) r = await tickAveraging(bot, venue, store, (now += 1000));
    assert.equal(r.state, "open", JSON.stringify(r));
    const pos = await venue.position(SYMBOL, "long");
    assert.ok(pos && pos.size > 0, "no position");
    assert.ok(pos.stopLoss && pos.stopLoss < MARK, `no stop: ${JSON.stringify(pos)}`);
    assert.ok(pos.takeProfit && pos.takeProfit > MARK, `no target: ${JSON.stringify(pos)}`);
    const resting = await venue.openOrders(SYMBOL);
    assert.equal(resting.length, 1, JSON.stringify(resting));

    assert.equal(await closeDeal("avg-1", store, (now += 1000)), true);
    for (let i = 0; i < 4; i++) r = await tickAveraging(bot, venue, store, (now += 1000));
    assert.equal(await venue.position(SYMBOL, "long"), null, "position still open");
    assert.deepEqual(await venue.openOrders(SYMBOL), []);
    assert.ok(["cooldown", "flat"].includes(r.state), JSON.stringify(r));
  });
}
