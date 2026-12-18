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
