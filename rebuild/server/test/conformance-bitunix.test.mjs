import { BitunixVenue } from "../src/execution/bitunix.ts";
import { fakeBitunix } from "./conformance/fake-bitunix.mjs";
import { runConformance } from "./conformance/suite.mjs";

runConformance("Bitunix", () => {
  const { ledger, fetch } = fakeBitunix();
  return { ledger, adapter: new BitunixVenue("key", "secret", { baseUrl: "http://fake.bitunix", fetch, sleep: async () => {} }) };
});
