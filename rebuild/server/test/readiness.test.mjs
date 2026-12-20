// The exchange readiness machine: practice -> public-checked -> key-checked
// -> offered, back to practice when a check fails, and every move carries its
// evidence. The catalogue's histories must all replay.
import test from "node:test";
import assert from "node:assert/strict";
import { moveReadiness, readinessOf, replayReadiness, READINESS_HISTORY, isListed } from "../src/domain/readiness.ts";
import { venues } from "../src/domain/venues.ts";
import { setup } from "../src/http/routes/trade.ts";

test("only the next state, or back to practice, is allowed, and only with evidence", () => {
  const start = { state: "practice", history: [] };
  assert.match(moveReadiness(start, { state: "offered", on: "2026-12-21", evidence: "x" }), /cannot move to "offered"/);
  const checked = moveReadiness(start, { state: "public-checked", on: "2026-12-21", evidence: "PR 33" });
  assert.equal(checked.state, "public-checked");
  assert.match(moveReadiness(checked, { state: "key-checked", on: "2026-12-21", evidence: " " }), /needs the evidence/);
  const keyed = moveReadiness(checked, { state: "key-checked", on: "2026-12-21", evidence: "live-check evidence file" });
  assert.equal(moveReadiness(keyed, { state: "practice", on: "2026-12-22", evidence: "stop placement failed" }).state, "practice");
  assert.equal(moveReadiness(keyed, { state: "offered", on: "2026-12-22", evidence: "Owner's go" }).state, "offered");
});

test("every exchange's history replays, and only Bybit is offered today", () => {
  for (const venue of venues) {
    const history = READINESS_HISTORY[venue.id];
    assert.ok(history, `${venue.id} has a readiness history`);
    assert.equal(typeof replayReadiness(history), "object", `${venue.id}: ${replayReadiness(history)}`);
    if (venue.id !== "bybit") assert.equal(history[0].state, "practice", `${venue.id} starts at practice`);
  }
  assert.deepEqual(venues.filter((v) => readinessOf(v.id).state === "offered").map((v) => v.id), ["bybit"]);
  assert.equal(readinessOf("binance").state, "practice", "Binance blocks the cloud, so its prices were never read live");
  assert.equal(readinessOf("bitget").state, "public-checked");
});

test("the Accounts screen's list follows the machine", () => {
  assert.equal(isListed("practice", false), false);
  assert.equal(isListed("offered", false), true);
  const on = setup(true).exchanges;
  assert.deepEqual(on.filter((x) => x.preview).map((x) => x.id).sort(), ["aster", "binance", "bitget", "bitunix", "blofin", "weex"]);
  assert.ok(on.every((x) => x.ready && x.readinessWords));
  const off = setup(false).exchanges;
  assert.deepEqual(off.filter((x) => x.ready).map((x) => x.id), ["bybit"]);
  assert.equal(off.find((x) => x.id === "weex").readiness, "public-checked");
});
