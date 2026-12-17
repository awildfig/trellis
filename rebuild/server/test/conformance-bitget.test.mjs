import { BitgetVenue } from "../src/execution/bitget.ts";
import { fakeBitget } from "./conformance/fake-bitget.mjs";
import { runConformance } from "./conformance/suite.mjs";

runConformance("Bitget", () => {
  const { ledger, fetch } = fakeBitget();
  return { ledger, adapter: new BitgetVenue("key", "secret", "pass", { baseUrl: "http://fake.bitget", fetch }) };
});
