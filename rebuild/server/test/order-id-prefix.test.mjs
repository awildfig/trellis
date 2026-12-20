// New order ids carry the Trellis prefixes; ids made before the rename are
// still recognised, so orders already on an exchange are found after a restart.
import test from "node:test";
import assert from "node:assert/strict";
import { isProtectionId, newProtectionId } from "../src/execution/protection.ts";
import { mintClientId } from "../src/execution/service.ts";

test("new ids use the Trellis prefixes", () => {
  assert.match(newProtectionId(), /^trp-/);
  assert.match(mintClientId("en", 3), /^TR3-en-/);
});

test("protection ids made before the rename are still recognised", () => {
  const body = "A".repeat(32);
  assert.equal(isProtectionId(`trp-${body}`), true);
  assert.equal(isProtectionId(`xxx-${body}`), false);
  assert.equal(isProtectionId(`xyz-${body}`), false);
  assert.equal(isProtectionId(newProtectionId()), true);
});
