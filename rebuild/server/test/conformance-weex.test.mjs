import { WeexVenue } from "../src/execution/weex.ts";
import { fakeWeex, WEEX_INSTRUMENT } from "./conformance/fake-weex.mjs";
import { runConformance } from "./conformance/suite.mjs";
import { MARK } from "./conformance/ledger.mjs";

runConformance("WEEX", () => {
  const { ledger, fetch } = fakeWeex();
  const marketData = { instruments: async () => [WEEX_INSTRUMENT], freshEligiblePrice: async () => MARK };
  return { ledger, adapter: new WeexVenue("key", "secret", "pass", { baseUrl: "http://fake.weex", fetch, marketData }) };
}, { switchesPositionMode: false });
