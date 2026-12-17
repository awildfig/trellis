import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { dispatch } from "../src/http/dispatch.ts";
import { runGates } from "../src/http/pipeline.ts";
import { PrintClaims, runTick } from "../src/runtime/tick.ts";
import { loadSettings, saveSettings } from "../src/state/store.ts";

const CONTEXT = "env:futures";
const PEER = "peer:futures";
const SYMBOL = "BTCUSDT";
const T0 = 1_800_000_000_000;

function fixture(t, pairMode = "manual", botId = "bot1") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "wh-entry-recheck-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataFile = join(root, "liqhunter.json");
  const entry = {
    pairMode, manualPairs: pairMode === "manual" ? [SYMBOL] : ["ETHUSDT"],
    side: "both", maxOpenPairs: 2, maxPerSide: 2, entrySizeUsd: 50,
  };
  const original = { contexts: {
    [CONTEXT]: { entry, filters: { blacklist: [] } },
    [PEER]: { entry: { ...entry } },
  } };
  saveSettings(dataFile, original);
  const { settings } = loadSettings(dataFile);
  const published = [];
  const boundary = [];
  const calls = [];
  const execution = new Proxy({}, { get(_target, member) {
    if (member === "recoverPositionEntry") return async () => null;
    boundary.push(String(member));
    return () => { throw new Error("fixture stopped at the execution boundary"); };
  } });
  let time = 0;
  const deps = {
    context: CONTEXT, botId, settings, dataFile, execution, claims: new PrintClaims(),
    now: () => T0 + time, monotonicNow: () => 8_000 + time, log() {},
  };

  function print(side, at = 0) {
    return { source: "bybit-usdt", symbol: SYMBOL, side, ts: T0 + at,
      price: 58_500, sizeUsd: 58_500 };
  }

  function tick(signal, engine) {
    return runTick({ ...deps, engine }, {
      watched: [SYMBOL], prints: [signal], bands: {}, marks: { [SYMBOL]: 58_500 },
    });
  }

  async function request(method, id, document) {
    const config = { mode: "loopback", dataFile };
    const body = method === "PATCH" ? JSON.stringify({ contexts: { [id]: document } }) : "";
    const req = new Request("http://127.0.0.1/api/config?ctx=" + encodeURIComponent(id), {
      method, ...(method === "PATCH" ? { body, headers: { "content-type": "application/json" } } : {}),
    });
    const gate = runGates(req, config, body);
    assert.equal(gate.kind, "pass");
    const result = await dispatch(gate.ctx, { config, settings, onSettingsPublished: () => published.push(id) });
    return { status: result.status, body: JSON.parse(result.body) };
  }

  function deferred(signal) {
    const asked = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const outcome = tick(signal, { call(op, body) {
      calls.push({ op, body });
      asked.resolve();
      return answer.promise;
    } });
    return { asked: Promise.race([asked.promise, outcome.then(() => {
      throw new Error("tick finished before asking the engine");
    })]), answer, outcome };
  }

  function expectNoWrites() {
    assert.deepEqual(readdirSync(root), ["liqhunter.json"], "no deals or execution holds");
    return JSON.parse(readFileSync(dataFile, "utf8"));
  }

  return { dataFile, original, calls, boundary, published, request, deferred, print, tick, expectNoWrites,
    advance: (ms) => { time = ms; } };
}

const skipped = "fixture stopped at the execution boundary";
const stale = "Liquidation print is no longer fresh";
const cases = [
  { name: "long becomes disallowed", patch: { entry: { side: "short" } }, reason: "Shorts only (side filter)" },
  { name: "short becomes disallowed", side: "short", patch: { entry: { side: "long" } }, reason: "Longs only (side filter)" },
  { name: "selects eligibility using the verdict side", verdictSide: "short", patch: { entry: { side: "long" } },
    reason: "Longs only (side filter)" },
  { name: "normalized blacklist", patch: { filters: { blacklist: [" btcusdt "] } }, reason: "Blacklisted" },
  { name: "pair removed", patch: { entry: { manualPairs: ["ETHUSDT"] } },
    reason: "Not in this bot's pair list" },
  { name: "auto switches to manual without the pair", initialMode: "auto",
    patch: { entry: { pairMode: "manual" } }, reason: "Not in this bot's pair list" },
  { name: "exact context deleted", patch: null, reason: "Entry context no longer exists", deleted: true },
  { name: "sibling change", target: PEER, patch: { entry: { side: "short" } } },
  { name: "same values", patch: { entry: { side: "both" } } },
  { name: "write fails", patch: { entry: { side: "short" } }, failed: true },
  { name: "new volume floor applies to the captured turnover", patch: { filters: { minRolling24hVolumeUsdt: 100 } },
    reason: "24h volume unknown — volume gate fails closed" },
  { name: "eligible reply becomes stale", patch: { entry: { side: "both" } }, delay: 2_501, reason: stale },
  { name: "policy refusal precedes blacklist and staleness",
    patch: { entry: { side: "short" }, filters: { blacklist: [SYMBOL] } }, delay: 2_501,
    reason: "Shorts only (side filter)" },
  { name: "the other bot keeps its prior check", botId: "bot2", patch: { entry: { side: "short" } } },
];

for (const scenario of cases) {
  test(scenario.name, { timeout: 5_000 }, async (t) => {
    const h = fixture(t, scenario.initialMode, scenario.botId);
    const print = h.print(scenario.side ?? "long");
    const pending = h.deferred(print);
    await pending.asked;
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].op, "trigger");
    assert.equal(h.calls[0].body.side, print.side);
    assert.deepEqual(h.boundary, []);

    const stagedPath = h.dataFile + ".tmp";
    if (scenario.failed) mkdirSync(stagedPath);
    const saved = await h.request("PATCH", scenario.target ?? CONTEXT, scenario.patch);
    assert.equal(saved.status, scenario.failed ? 500 : 200);
    if (scenario.failed) {
      assert.equal(saved.body.ok, false);
      rmdirSync(stagedPath);
    }
    assert.deepEqual(h.published, scenario.failed ? [] : [scenario.target ?? CONTEXT]);
    const live = await h.request("GET", CONTEXT);
    const disk = h.expectNoWrites();
    assert.equal(live.status, scenario.deleted ? 409 : 200);
    if (scenario.deleted) assert.equal(disk.contexts[CONTEXT], undefined);
    else assert.deepEqual(live.body.contexts[CONTEXT], disk.contexts[CONTEXT]);
    if (scenario.target === PEER) assert.equal(disk.contexts[PEER].entry.side, "short");
    if (scenario.failed || scenario.target === PEER) {
      assert.deepEqual(disk.contexts[CONTEXT], h.original.contexts[CONTEXT]);
    }

    h.advance(scenario.delay ?? 10);
    const side = scenario.verdictSide ?? print.side;
    pending.answer.resolve({ verdict: { kind: "enter", side } });
    const result = await pending.outcome;
    assert.deepEqual(result.deals, []);
    assert.deepEqual(h.expectNoWrites(), disk);
    assert.deepEqual(h.boundary, scenario.reason ? [] : ["venue"]);
    assert.deepEqual(result.attempts, [
      { symbol: SYMBOL, side, stage: scenario.reason ? "gate-c" : "submit", reason: scenario.reason ?? skipped },
    ]);
  });
}

test("a refused print remains claimed and a distinct fresh print recovers", { timeout: 5_000 }, async (t) => {
  const h = fixture(t);
  const print = h.print("long");
  const pending = h.deferred(print);
  await pending.asked;
  assert.equal((await h.request("PATCH", CONTEXT, { entry: { side: "short" } })).status, 200);
  pending.answer.resolve({ verdict: { kind: "enter", side: "long" } });
  assert.equal((await pending.outcome).attempts[0].stage, "gate-c");
  assert.deepEqual(h.boundary, []);
  assert.equal((await h.request("PATCH", CONTEXT, { entry: { side: "both" } })).status, 200);

  const engine = { call(op, body) {
    h.calls.push({ op, body });
    return { verdict: { kind: "enter", side: "long" } };
  } };
  h.advance(20);
  const duplicate = await h.tick(print, engine);
  assert.equal(duplicate.attempts[0].stage, "duplicate");
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.boundary, []);
  const next = await h.tick(h.print("long", 20), engine);
  assert.deepEqual(next.attempts, [{ symbol: SYMBOL, side: "long", stage: "submit", reason: skipped }]);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.boundary, ["venue"]);
  assert.deepEqual([...duplicate.deals, ...next.deals], []);
  h.expectNoWrites();
});
