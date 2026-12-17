import { BlofinVenue } from "../src/execution/blofin.ts";
import { fakeBlofin } from "./conformance/fake-blofin.mjs";
import { runConformance } from "./conformance/suite.mjs";

runConformance("BloFin", () => {
  const { ledger, fetch } = fakeBlofin();
  return { ledger, adapter: new BlofinVenue("key", "secret", "pass", { baseUrl: "http://fake.blofin", fetch }) };
});
