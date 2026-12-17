import { BybitVenue } from "../src/execution/bybit.ts";
import { fakeBybit } from "./conformance/fake-bybit.mjs";
import { runConformance } from "./conformance/suite.mjs";

runConformance("Bybit", () => {
  const { ledger, fetch } = fakeBybit();
  return { ledger, adapter: new BybitVenue("key", "secret", { baseUrl: "http://fake.bybit", fetch }) };
});
