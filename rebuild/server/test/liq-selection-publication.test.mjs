import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENTRY_EXPIRY } from "../src/feed/freshness.ts";
import { LiqHub } from "../src/feed/liq.ts";
import { dispatch } from "../src/http/dispatch.ts";
import { runGates } from "../src/http/pipeline.ts";
import { ringSnapshotSource } from "../src/runtime/scheduler.ts";
import { loadSettings } from "../src/state/store.ts";

const epoch = 1_800_000_000_000;
const monoOrigin = 8_000;
const main = "env:futures";
const peer = "peer:futures";
const symbol = "BTCUSDT";
const bybit = "bybit-usdt";
const binance = "binance-usdt";
const usdc = "bybit-usdc";
const both = [bybit, binance];

function fixture(t, peerSources = both) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "wh-liq-selection-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataFile = join(root, "liqhunter.json");
  const doc = (liqSources) => ({ entry: { liqSources, pairMode: "manual", manualPairs: [symbol] } });
  writeFileSync(dataFile, JSON.stringify({ contexts: { [main]: doc(both), [peer]: doc(peerSources) } }));
  const { settings, settingsAvailableAtBoot } = loadSettings(dataFile);
  assert.ok(settingsAvailableAtBoot);
  const config = { mode: "loopback", dataFile };
  let clock = 0;
  const now = () => epoch + clock;
  const monotonicNow = () => monoOrigin + clock;
  const deny = () => assert.fail("Unexpected network access");
  const createHub = () => new LiqHub({ env: {}, now, monotonicNow, connect: deny, fetchBybit: deny, fetchPublic: deny });
  let hub = createHub();
  const snapshot = ringSnapshotSource(() => hub);
  const move = (ms) => { assert.ok(ms >= clock); clock = ms; };

  async function save(ms, sources, { context = main, status = 200 } = {}) {
    move(ms);
    const body = JSON.stringify({ contexts: { [context]: { entry: { liqSources: sources } } } });
    const req = new Request(`http://127.0.0.1/api/config?ctx=${encodeURIComponent(context)}`, {
      method: "PATCH", body, headers: { "Content-Type": "application/json" },
    });
    const gate = runGates(req, config, body);
    assert.equal(gate.kind, "pass");
    const response = await dispatch(gate.ctx, { config, settings, onSettingsPublished: snapshot.settingsPublished });
    assert.equal(response.status, status);
    const reply = JSON.parse(response.body);
    const stored = JSON.parse(readFileSync(dataFile, "utf8"));
    assert.deepEqual(stored.contexts, settings.contexts);
    if (status === 200) {
      assert.deepEqual(reply.contexts, stored.contexts);
      assert.deepEqual(stored.contexts[context].entry.liqSources, sources ?? undefined);
    } else {
      assert.equal(reply.ok, false);
    }
  }

  function receive(ms, lane, price, eventMs = ms) {
    move(ms);
    const timestamp = epoch + eventMs;
    const data = lane === binance
      ? { e: "forceOrder", o: { T: timestamp, s: symbol, S: "SELL", q: 1, p: price } }
      : { data: [{ T: timestamp, s: lane === usdc ? "BTCPERP" : symbol, S: "Buy", v: 1, p: price }] };
    assert.equal(hub.streamFor(lane).receive(data), 1);
  }

  function read(ms, context = main) {
    move(ms);
    const result = snapshot({ context, settings, botId: "bot1", now: now(), monotonicNow: monotonicNow() });
    assert.deepEqual(result.watched, [symbol]);
    return result.prints;
  }

  return { save, receive, read, blockSave: () => mkdirSync(dataFile + ".tmp"), replaceFeed: () => { hub = createHub(); } };
}

function print({ price, at, earliest = at, sources, count = 1, sizeUsd = price, expiry = earliest + 2500 }) {
  return {
    source: sources[0], sources, symbol, side: "long", ts: epoch + at, price, sizeUsd, printCount: count,
    timestampOrigin: "venue", venueTimestamp: epoch + earliest, [ENTRY_EXPIRY]: monoOrigin + expiry,
  };
}

function bufferOldGroup(f) {
  f.receive(100, bybit, 200);
  assert.deepEqual(f.read(100), []);
  assert.deepEqual(f.read(100, peer), []);
  f.receive(220, binance, 303);
  assert.deepEqual(f.read(220), []);
  assert.deepEqual(f.read(220, peer), []);
}

const oldGroup = print({ price: 303, at: 220, earliest: 100, sources: both, count: 2, sizeUsd: 503 });

for (const readFirst of [false, true]) {
  test(`a saved selection reads the next retained print once (read before the print: ${readFirst})`, async (t) => {
    const f = fixture(t);
    bufferOldGroup(f);
    await f.save(1399, [bybit]);
    if (readFirst) assert.deepEqual(f.read(1399), []);
    f.receive(1400, bybit, 104);
    const first = f.read(1400);
    t.diagnostic(JSON.stringify({ readFirst, first }));
    assert.deepEqual(first, [print({ price: 104, at: 1400, sources: [bybit] })]);
    assert.deepEqual(f.read(1400, peer), [oldGroup]);
    assert.deepEqual(f.read(1401), []);
    assert.deepEqual(f.read(2400, peer), [print({ price: 104, at: 1400, sources: [bybit] })]);
    assert.deepEqual(f.read(2401), []);
    assert.deepEqual(f.read(2401, peer), []);
  });
}

for (const lane of both) {
  for (const beforeSave of [true, false]) {
    test(`arrival order distinguishes ${lane} at the same local time (before save: ${beforeSave})`, async (t) => {
      const f = fixture(t, [lane]);
      assert.deepEqual(f.read(1300), []);
      assert.deepEqual(f.read(1300, peer), []);
      if (beforeSave) f.receive(1400, lane, 137, 1350);
      await f.save(1400, [lane]);
      if (!beforeSave) f.receive(1400, lane, 137, 1350);
      const expected = print({ price: 137, at: 1350, sources: [lane] });
      assert.deepEqual(f.read(1400, peer), [expected]);
      assert.deepEqual(f.read(1400), beforeSave ? [] : [expected]);
      assert.deepEqual(f.read(1401), []);
      assert.deepEqual(f.read(1401, peer), []);
    });
  }
}

test("removed, unselected and expired rows stay out of the recovered snapshot", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.read(1300), []);
  await f.save(1399, [bybit]);
  f.receive(1400, binance, 11);
  f.receive(1401, usdc, 12);
  assert.deepEqual(f.read(1401), []);

  await f.save(1402, both);
  assert.deepEqual(f.read(1402), []);
  await f.save(1403, [bybit]);
  f.receive(1404, bybit, 13);
  assert.deepEqual(f.read(3905), []);
  assert.deepEqual(f.read(3906), []);
});

for (const action of ["same set", "reordered", "switch back", "failed save"]) {
  test(`an old group survives a ${action} control`, async (t) => {
    const f = fixture(t);
    bufferOldGroup(f);
    if (action === "failed save") {
      f.blockSave();
      await f.save(1399, [bybit], { status: 500 });
    } else if (action === "switch back") {
      await f.save(1398, [bybit]);
      await f.save(1399, both);
    } else {
      await f.save(1399, action === "reordered" ? [...both].reverse() : both);
    }
    assert.deepEqual(f.read(1400), [oldGroup]);
    assert.deepEqual(f.read(1401), []);
  });
}

for (const readFirst of [false, true]) {
  test(`an old group still follows read and save ordering at 1400 (read first: ${readFirst})`, async (t) => {
    const f = fixture(t);
    bufferOldGroup(f);
    if (readFirst) assert.deepEqual(f.read(1400), [oldGroup]);
    await f.save(1400, [bybit]);
    assert.deepEqual(f.read(1400), []);
    assert.deepEqual(f.read(1401), []);
  });
}

test("only the latest effective save for each context defines its boundary", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.read(400), []);
  assert.deepEqual(f.read(400, peer), []);
  await f.save(500, [bybit]);
  f.receive(600, bybit, 11);
  f.receive(650, usdc, 12);
  await f.save(700, [bybit, usdc]);
  f.receive(800, bybit, 14);
  f.receive(810, usdc, 15);
  await f.save(850, [bybit], { context: peer });
  await f.save(900, [usdc, bybit]);
  f.receive(910, bybit, 16);
  assert.deepEqual(f.read(1400), [
    print({ price: 16, at: 910, earliest: 800, sources: [bybit], count: 2, sizeUsd: 30 }),
  ]);
  assert.deepEqual(f.read(1400, peer), [print({ price: 16, at: 910, sources: [bybit] })]);
  assert.deepEqual(f.read(1401), []);
  assert.deepEqual(f.read(1401, peer), []);
});

test("a lane removed by an intermediate save is not treated as continuously retained", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.read(400), []);
  await f.save(500, [binance]);
  await f.save(600, [bybit, usdc]);
  f.receive(800, bybit, 14);
  assert.deepEqual(f.read(1400), []);
  f.receive(1500, bybit, 16);
  assert.deepEqual(f.read(2400), [print({ price: 16, at: 1500, sources: [bybit] })]);
});

for (const lane of both) {
  for (const readRestoredSet of [false, true]) {
    test(`restoring the source set resets ${lane} continuity only after a read (${readRestoredSet})`, async (t) => {
      const f = fixture(t, [lane]);
      assert.deepEqual(f.read(400), []);
      assert.deepEqual(f.read(400, peer), []);
      await f.save(500, both.filter((source) => source !== lane));
      await f.save(600, [...both].reverse());
      if (readRestoredSet) assert.deepEqual(f.read(600), []);
      await f.save(700, [lane]);
      f.receive(800, lane, 14);
      const expected = [print({ price: 14, at: 800, sources: [lane] })];
      assert.deepEqual(f.read(800, peer), expected);
      assert.deepEqual(f.read(800), readRestoredSet ? expected : []);
      assert.deepEqual(f.read(801), []);
    });
  }
}

test("a failed second save leaves the previous successful boundary in place", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.read(1200), []);
  await f.save(1399, [bybit]);
  f.receive(1400, bybit, 104);
  f.blockSave();
  await f.save(1400, both, { status: 500 });
  assert.deepEqual(f.read(1400), [print({ price: 104, at: 1400, sources: [bybit] })]);
  assert.deepEqual(f.read(1401), []);
});

test("returning to a venue default uses the same lane selection for publication and the read", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.read(1200), []);
  await f.save(1399, null);
  f.receive(1400, bybit, 104);
  assert.deepEqual(f.read(1400), [print({ price: 104, at: 1400, sources: [bybit] })]);
  assert.deepEqual(f.read(1401), []);
});

test("first snapshots keep their normal cursor even after a save or feed replacement", async (t) => {
  const f = fixture(t);
  // A first-ever reader can pick up a fresh event already in its selected lane.
  f.receive(1200, bybit, 40);
  await f.save(1300, [bybit]);
  assert.deepEqual(f.read(1300), [print({ price: 40, at: 1200, sources: [bybit] })]);
  await f.save(1399, [bybit, binance]);
  f.replaceFeed();
  f.receive(1400, bybit, 50);
  assert.deepEqual(f.read(2400), [print({ price: 50, at: 1400, sources: [bybit] })]);
  assert.deepEqual(f.read(2401), []);
});
