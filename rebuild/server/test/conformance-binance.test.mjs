import { BinanceVenue } from "../src/execution/binance.ts";
import { fakeBinance } from "./conformance/fake-binance.mjs";
import { runConformance } from "./conformance/suite.mjs";

runConformance("Binance", () => {
  const { ledger, fetch } = fakeBinance();
  return { ledger, adapter: new BinanceVenue("key", "secret", { baseUrl: "http://fake.binance", fetch }) };
});
