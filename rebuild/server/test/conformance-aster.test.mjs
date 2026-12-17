import { AsterVenue } from "../src/execution/aster.ts";
import { fakeAster } from "./conformance/fake-aster.mjs";
import { runConformance } from "./conformance/suite.mjs";

// The real EIP-712 signer is tested in aster-signer.test.mjs; here a stub
// stands in so the suite checks only the trading behaviour.
const signer = { signer: "0x0000000000000000000000000000000000000001", sign: () => "0xsig" };

runConformance("Aster", () => {
  const { ledger, fetch } = fakeAster();
  return { ledger, adapter: new AsterVenue({ baseUrl: "http://fake.aster", fetch, signer }) };
});
