import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { heldSubmit, holdSubmit, releaseSubmit } from "../src/execution/holds.ts";
import { finalPositionFill } from "../src/execution/position-entry.ts";

const filled = { status: "filled", filledBase: 0.2, filledQuote: 19, avgPrice: 95 };

test("a final fill uses executed quote or executed quantity times a proven average", () => {
  assert.deepEqual(finalPositionFill(filled, 1, "binance"), { base: 0.2, quote: 19, avgPrice: 95 });
  assert.deepEqual(finalPositionFill({ ...filled, filledQuote: 0 }, 0.5, "binance"), { base: 0.2, quote: 19, avgPrice: 95 });
  assert.deepEqual(finalPositionFill({ ...filled, avgPrice: 0 }, 1, "binance"), { base: 0.2, quote: 19, avgPrice: 95 });
});

test("unproved, non-final and contradictory order reads have no booking amounts", () => {
  for (const state of [
    null,
    { ...filled, status: "partial" },
    { ...filled, status: "resting", filledBase: 0, filledQuote: 0, avgPrice: 0 },
    { ...filled, status: "gone" },
    { ...filled, filledBase: 1.1 },
    { ...filled, filledBaseStated: false },
    { ...filled, orderQty: 0.5 },
    { ...filled, avgPrice: 0, filledQuote: 0 },
    { ...filled, filledQuote: Infinity },
    { ...filled, avgPrice: 1e308, filledQuote: 0, filledBase: 2 },
  ]) assert.equal(finalPositionFill(state, state?.avgPrice === 1e308 ? 3 : 1, "binance"), null);
  for (const venue of ["bitget", "blofin", "bitunix"]) {
    assert.equal(finalPositionFill({ ...filled, orderPrice: 95 }, 1, venue), null);
  }
});

const journalEntries = [
  ["an escaped duplicate slot", String.raw`{"submits":{"peer":{"clientId":"one"},"p\u0065er":{"clientId":"two"}}}`],
  ["a duplicate envelope", '{"submits":{"peer":{"clientId":"one"}},"submits":{}}'],
  ["an unreadable entry", '{"submits":{"peer":false}}'],
  ["an unrepresentable legacy number", '{"submits":{"peer":{"clientId":"one","extra":1e400}}}'],
  ["an invalid position receipt", '{"submits":{"peer":{"clientId":"one","positionEntry":null}}}'],
];

for (const [label, bytes] of journalEntries) {
  test(`a shared journal refuses ${label} without changing its bytes`, (t) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "wh-entry-journal-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const data = join(dir, "settings.json");
    const journal = join(dir, "pending-submits.json");
    writeFileSync(journal, bytes);
    assert.throws(() => heldSubmit(data, "peer"), /journal cannot be read/);
    assert.throws(() => holdSubmit(data, { slot: "own", symbol: "BTCUSDT", kind: "mo", clientId: "new", at: 1 }),
      /journal cannot be read/);
    assert.equal(readFileSync(journal, "utf8"), bytes);
  });
}

test("a legacy peer and unrelated journal fields survive reserve and release with a stale owner", (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "wh-entry-journal-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "settings.json");
  const journal = join(dir, "pending-submits.json");
  const peer = { clientId: "old-id", note: { future: true } };
  writeFileSync(journal, JSON.stringify({ submits: { peer }, extra: ["keep"] }));
  const order = { slot: "own", symbol: "BTCUSDT", kind: "mo", clientId: "specific-id", at: 1 };
  const first = holdSubmit(data, order);
  releaseSubmit(data, first);
  const second = holdSubmit(data, order);
  releaseSubmit(data, first);
  assert.equal(heldSubmit(data, "own").token, second.token);
  releaseSubmit(data, second);
  const disk = JSON.parse(readFileSync(journal, "utf8"));
  assert.deepEqual(disk.submits, { peer });
  assert.deepEqual(disk.extra, ["keep"]);
});
