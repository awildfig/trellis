import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { heldSubmit, holdSubmit, resetHolds } from "../src/execution/holds.ts";
import { ExecutionService, submitSlot } from "../src/execution/service.ts";
import { VenueSubmitError } from "../src/execution/types.ts";
import { dispatch } from "../src/http/dispatch.ts";
import { setBotTradingReady } from "../src/http/routes/bot-builder.ts";
import { runGates } from "../src/http/pipeline.ts";
import { PrintClaims, runTick } from "../src/runtime/tick.ts";
import { contextsToTick, startTickScheduler } from "../src/runtime/scheduler.ts";
import { loadSettings, saveSettings } from "../src/state/store.ts";

// These checks are about the scheduler, with exchange-side protection in place,
// so a settings save may switch a slot back on.
setBotTradingReady(true);

const CONTEXT = "env:futures";
const PEER = "peer:futures";
const SYMBOL = "BTCUSDT";
const TIME = 1_800_000_000_000;
const INERT = "fixture stopped after the final guard";
const STALE = "Liquidation print is no longer fresh";
const SLOT_REFUSAL = "Scheduled bot slot is no longer enabled";

function fixture(t, scenario, point) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-entry-presend-")));
  t.after(() => {
    resetHolds();
    rmSync(root, { recursive: true, force: true });
  });
  const dataFile = join(root, "trellis.json");
  const ledger = join(root, "pending-submits.json");
  const entry = {
    pairMode: scenario.mode ?? "manual", manualPairs: scenario.mode === "auto" ? ["ETHUSDT"] : [SYMBOL],
    side: "both", maxOpenPairs: 2, maxPerSide: 2, entrySizeUsd: 50,
  };
  saveSettings(dataFile, { contexts: {
    [CONTEXT]: { entry, filters: { blacklist: [] }, ...(scenario.slot && { botSlots: { bot1: scenario.slot } }) },
    [PEER]: { entry, ...(scenario.peerSlot && { botSlots: { bot1: { enabled: true } } }) },
  } });
  const { settings } = loadSettings(dataFile);
  const original = structuredClone(settings.contexts[CONTEXT]);
  const staged = dataFile + ".tmp";
  const slot = submitSlot("env", "ticket", SYMBOL, "ticket");
  const peerSlot = submitSlot("peer", "ticket", SYMBOL, "ticket");
  const peerHold = holdSubmit(dataFile, { slot: peerSlot, clientId: "peer-id", symbol: SYMBOL, kind: "mo", at: TIME });
  const oldHold = scenario.oldHold
    ? holdSubmit(dataFile, { slot, clientId: "old-id", symbol: SYMBOL, at: TIME,
      ...(scenario.ownedHold ? { kind: "en", positionEntry: {
      botId: "bot1", accountId: "env", context: CONTEXT, market: "futures", venue: "binance",
      side: "buy", leg: "long", qty: 0.001, terms: { openedAt: TIME, enteredOnPct: null, enteredOn: null,
        entrySizeUsd: 50, leverage: 2, takerFeePct: 0.1, bookExisted: false },
    } } : { kind: "mo" }) })
    : null;
  const beforeHold = readFileSync(ledger);
  const publish = [], reached = [], lookups = [], callbacks = [], allowed = [], transport = [], decisions = [];
  let time = 0;
  let transitionCount = 0;
  let rulesReads = 0;

  async function request(method, id, document) {
    const config = { mode: "loopback", dataFile };
    const body = method === "PATCH" ? JSON.stringify({ contexts: { [id]: document } }) : "";
    const req = new Request("http://127.0.0.1/api/config?ctx=" + encodeURIComponent(id), {
      method, ...(method === "PATCH" ? { body, headers: { "content-type": "application/json" } } : {}),
    });
    const gate = runGates(req, config, body);
    assert.equal(gate.kind, "pass");
    const answer = await dispatch(gate.ctx, { config, settings, onSettingsPublished: () => publish.push(id) });
    return { status: answer.status, body: JSON.parse(answer.body) };
  }

  async function transition(at) {
    reached.push(at);
    if (at !== point || transitionCount > 0) return;
    transitionCount++;
    time = scenario.expired ? 2_501 : 10;
    const id = scenario.target ?? CONTEXT;
    const before = readFileSync(dataFile);
    if (scenario.failed) mkdirSync(staged);
    let save;
    try {
      save = await request("PATCH", id, scenario.patch);
    } finally {
      if (scenario.failed) rmdirSync(staged);
    }
    assert.equal(save.status, scenario.failed ? 500 : 200);
    assert.deepEqual(publish, scenario.failed ? [] : [id]);
    if (scenario.restore) assert.equal((await request("PATCH", CONTEXT, scenario.restore)).status, 200);
    const get = await request("GET", CONTEXT);
    assert.equal(get.status, scenario.patch === null ? 409 : 200);
    if (get.status === 200) assert.deepEqual(get.body.contexts[CONTEXT], settings.contexts[CONTEXT]);
    assert.deepEqual(loadSettings(dataFile).settings.contexts, settings.contexts);
    if (scenario.failed) assert.deepEqual(readFileSync(dataFile), before);
    if (scenario.failed || scenario.target) assert.deepEqual(settings.contexts[CONTEXT], original);
  }

  const adapter = {
    label: "inert fixture",
    venue: "binance",
    async instruments() {
      await transition("catalogue");
      return [{ symbol: SYMBOL, market: "futures" }];
    },
    async marketRules() {
      if (++rulesReads === 1) await transition("rules");
      return { qtyStep: 0.00001, qtyStepText: "0.00001", minQty: 0.00001, minNotional: 1 };
    },
    async getOrderByClientId(symbol, id) {
      lookups.push({ symbol, id });
      await transition("held lookup");
      throw new Error("no account or venue exists in the fixture");
    },
    async placeOrder(input) {
      const onDisk = JSON.parse(readFileSync(ledger, "utf8")).submits[slot];
      assert.equal(heldSubmit(dataFile, slot).clientId, input.clientId);
      assert.equal(onDisk.token, heldSubmit(dataFile, slot).token);
      callbacks.push(input.positionSide);
      await transition("callback");
      input.beforeSend();
      allowed.push(input.positionSide);
      throw new VenueSubmitError("rejected", INERT);
    },
  };
  function forbiddenTransport() {
    transport.push("attempt");
    throw new Error("external access attempted");
  }
  const service = new ExecutionService({
    accounts: { find: forbiddenTransport }, dataFile, env: {}, fetch: forbiddenTransport, now: () => TIME + time,
  });
  service.venue = (id) => { assert.equal(id, "env"); return adapter; };
  const plan = service.plan.bind(service);
  service.plan = async (...args) => {
    const order = await plan(...args);
    await transition("planned");
    return order;
  };
  const deps = {
    context: CONTEXT, botId: scenario.botId ?? "bot1", settings, dataFile, execution: service,
    now: () => TIME + time, monotonicNow: () => 8_000 + time, log() {}, claims: new PrintClaims(),
    engine: { async call(op, body) {
      decisions.push({ op, body });
      if (point === "worker") await transition("worker");
      return { verdict: { kind: "enter", side: scenario.verdict ?? "long" } };
    } },
  };
  function print(at) {
    return { source: "bybit-usdt", symbol: SYMBOL, side: "long", ts: TIME + at, price: 58_500, sizeUsd: 58_500 };
  }
  function snapshot(signal) {
    return { watched: [SYMBOL], prints: [signal], bands: {}, marks: { [SYMBOL]: 58_500 },
      ...(scenario.turnover !== undefined && { volume24h: { [SYMBOL]: scenario.turnover } }) };
  }
  function tick(signal, slotCheck) {
    return runTick(slotCheck ? { ...deps, hasScheduledSlot: () => contextsToTick(settings).includes(CONTEXT) } : deps,
      snapshot(signal));
  }
  function scheduler() {
    const setInterval = globalThis.setInterval;
    let fire, loop, signal;
    try {
      globalThis.setInterval = (callback) => {
        fire = callback;
        return { unref() {} };
      };
      loop = startTickScheduler({
        ...deps, tickMs: 1, source({ context }) {
          reached.push("snapshot:" + context);
          return { ...snapshot(signal), prints: context === CONTEXT ? [signal] : [] };
        },
      });
    } finally {
      globalThis.setInterval = setInterval;
    }
    t.after(() => loop.stop());
    return async (next) => {
      signal = next;
      const count = loop.ticks + 1;
      fire();
      for (let i = 0; i < 30 && loop.ticks < count; i++) await nextTurn();
      assert.equal(loop.ticks, count);
      assert.equal(loop.lastError, null);
    };
  }
  function checkHoldState(expectedCallbackCount, expectedAllowedCount, expectedLookups = []) {
    assert.deepEqual(transport, []);
    assert.deepEqual(lookups, expectedLookups);
    assert.equal(callbacks.length, expectedCallbackCount);
    assert.equal(allowed.length, expectedAllowedCount);
    assert.deepEqual(readdirSync(root).sort(), ["pending-submits.json", "pending-submits.json.writer.sqlite", "trellis.json"]);
    const written = readFileSync(ledger);
    // A completed lookup settles its on-disk checkpoint even when it finds no order.
    if (expectedCallbackCount === 0 && expectedLookups.length === 0) assert.deepEqual(written, beforeHold);
    assert.deepEqual(JSON.parse(written).submits, JSON.parse(beforeHold).submits);
    // Drop the in-process cache and reload the persisted holds.
    resetHolds();
    assert.deepEqual(heldSubmit(dataFile, peerSlot), peerHold);
    assert.deepEqual(heldSubmit(dataFile, slot), oldHold);
  }
  function readAfterRestart() {
    const moduleUrl = new URL("../src/execution/holds.ts", import.meta.url).href;
    const script = `import { heldSubmit } from ${JSON.stringify(moduleUrl)};
      const [dataFile, slot, peerSlot] = process.argv.slice(1);
      console.log(JSON.stringify([heldSubmit(dataFile, slot), heldSubmit(dataFile, peerSlot)]));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script, dataFile, slot, peerSlot]);
    assert.deepEqual(JSON.parse(out), [oldHold, peerHold]);
  }
  return { tick, scheduler, print, request, checkHoldState, readAfterRestart, decisions, reached,
    transitionCount: () => transitionCount, advance: (ms) => { time = ms; } };
}

const blocks = [
  { name: "long disallowed", patch: { entry: { side: "short" } }, reason: "Shorts only (side filter)" },
  { name: "short verdict disallowed on a long print", verdict: "short", patch: { entry: { side: "long" } },
    reason: "Longs only (side filter)" },
  { name: "normalized blacklist", patch: { filters: { blacklist: [" btcusdt "] } }, reason: "Blacklisted" },
  { name: "manual list excludes pair", patch: { entry: { manualPairs: ["ETHUSDT"] } },
    reason: "Not in this bot's pair list" },
  { name: "auto switches to manual without pair", mode: "auto", patch: { entry: { pairMode: "manual" } },
    reason: "Not in this bot's pair list" },
  { name: "context deleted", patch: null, reason: "Entry context no longer exists" },
];
const controls = [
  { name: "sibling save", target: PEER, patch: { entry: { side: "short" } } },
  { name: "unchanged value", patch: { entry: { side: "both" } } },
  { name: "failed settings save", failed: true, patch: { entry: { side: "short" } } },
  { name: "stale with unchanged policy", expired: true, patch: { entry: { side: "both" } }, reason: STALE },
];

function expected(scenario, point) {
  return { symbol: SYMBOL, side: scenario.verdict ?? "long",
    stage: scenario.expired && point !== "callback" ? "stale" : "submit",
    reason: scenario.reason ?? INERT };
}

for (const point of ["catalogue", "rules", "planned", "callback"]) {
  for (const scenario of [...controls, ...blocks]) {
    test(point + ": " + scenario.name, async (t) => {
      const h = fixture(t, scenario, point);
      const result = await h.tick(h.print(0));
      assert.deepEqual(result.deals, []);
      assert.equal(h.transitionCount(), 1);
      assert.equal(h.decisions.length, 1);
      assert.equal(h.decisions[0].body.side, "long");
      assert.deepEqual(h.reached.slice(0, 3), ["catalogue", "rules", "planned"]);
      assert.deepEqual(result.attempts, [expected(scenario, point)]);
      h.checkHoldState(Number(!scenario.reason || point === "callback"), Number(!scenario.reason));
    });
  }
}

test("after planning, refusal leaves a previous order hold completely untouched", async (t) => {
  const scenario = { ...blocks[0], oldHold: true };
  const h = fixture(t, scenario, "planned");
  const result = await h.tick(h.print(0));
  assert.deepEqual(result.deals, []);
  assert.deepEqual(result.attempts, [expected(scenario, "planned")]);
  h.checkHoldState(0, 0);
});

test("after a final refusal, only a distinct fresh print reaches the inert send boundary", async (t) => {
  const scenario = blocks[0];
  const h = fixture(t, scenario, "callback");
  const first = h.print(0);
  assert.deepEqual((await h.tick(first)).attempts, [expected(scenario, "callback")]);
  h.checkHoldState(1, 0);
  h.readAfterRestart();
  assert.equal((await h.request("PATCH", CONTEXT, { entry: { side: "both" } })).status, 200);
  h.advance(20);
  assert.equal((await h.tick(first)).attempts[0].stage, "duplicate");
  assert.equal(h.decisions.length, 1);
  const later = await h.tick(h.print(20));
  assert.deepEqual(later.deals, []);
  assert.deepEqual(later.attempts, [expected({}, "callback")]);
  assert.equal(h.decisions.length, 2);
  h.checkHoldState(2, 1);
});

test("the other bot keeps its existing pre-send policy", async (t) => {
  const h = fixture(t, { ...blocks[0], botId: "bot2" }, "callback");
  const result = await h.tick(h.print(0));
  assert.deepEqual(result.deals, []);
  assert.deepEqual(result.attempts, [expected({}, "callback")]);
  h.checkHoldState(1, 1);
});

for (const change of [
  { name: "cap", patch: { entry: { maxOpenPairs: 0 } } },
  { name: "disablement", patch: { botSlots: { bot1: { enabled: false } } } },
]) {
  test(change.name + " retains snapshot behavior", async (t) => {
    const h = fixture(t, change, "callback");
    assert.deepEqual((await h.tick(h.print(0))).attempts, [expected({}, "callback")]);
    h.checkHoldState(1, 1);
  });
}

const disableSlot = { botSlots: { bot1: { enabled: false } } };
const removeSlot = { botSlots: { bot1: null } };
const enableSlot = { botSlots: { bot1: { enabled: true } } };

for (const point of ["worker", "catalogue", "rules", "planned", "callback"]) {
  for (const [name, patch] of [["disable", disableSlot], ["remove", removeSlot]]) {
    test(`scheduled ${point}: ${name} the exact slot`, async (t) => {
      const h = fixture(t, { slot: { enabled: true }, patch }, point);
      await h.scheduler()(h.print(0));
      assert.equal(h.transitionCount(), 1);
      assert.equal(h.decisions.length, 1);
      if (point === "worker") assert.deepEqual(h.reached, ["snapshot:" + CONTEXT, "worker"]);
      h.checkHoldState(Number(point === "callback"), 0);
      if (point === "callback") h.readAfterRestart();
    });
  }
}

for (const scenario of [
  { name: "same value", patch: enableSlot },
  { name: "sibling", target: PEER, peerSlot: true, patch: disableSlot },
  { name: "failed save", failed: true, patch: disableSlot },
  { name: "re-enabled before check", patch: disableSlot, restore: enableSlot },
  { name: "truthy slot without enabled", slot: { created: true }, patch: { entry: { side: "both" } } },
]) {
  test("scheduled control: " + scenario.name, async (t) => {
    const h = fixture(t, { slot: { enabled: true }, ...scenario }, "callback");
    await h.scheduler()(h.print(0));
    assert.equal(h.transitionCount(), 1);
    h.checkHoldState(1, 1);
  });
}

for (const point of ["worker", "planned", "callback"]) {
  for (const scenario of [
    { name: "missing context", patch: null, reason: "Entry context no longer exists" },
    { name: "slot above side", patch: { ...disableSlot, entry: { side: "short" } }, reason: SLOT_REFUSAL },
    { name: "slot collides with freshness", patch: disableSlot, expired: true,
      reason: point === "worker" ? SLOT_REFUSAL : STALE },
  ]) {
    test(`slot refusal priority at ${point}: ${scenario.name}`, async (t) => {
      const h = fixture(t, { slot: { enabled: true }, ...scenario }, point);
      const result = await h.tick(h.print(0), true);
      const stage = point === "worker" ? "gate-c" : scenario.expired && point === "planned" ? "stale" : "submit";
      assert.deepEqual(result.deals, []);
      assert.deepEqual(result.attempts, [{ symbol: SYMBOL, side: "long", stage, reason: scenario.reason }]);
      h.checkHoldState(Number(point === "callback"), 0);
    });
  }
}

test("an early scheduled slot refusal leaves the previous hold and avoids its lookup", async (t) => {
  const h = fixture(t, { slot: { enabled: true }, patch: disableSlot, oldHold: true }, "planned");
  await h.scheduler()(h.print(0));
  h.checkHoldState(0, 0);
});

test("a sibling hold and an existing attempt's lookup survive a later slot change", async (t) => {
  const h = fixture(t, { slot: { enabled: true }, patch: disableSlot, oldHold: true, ownedHold: true }, "held lookup");
  await h.scheduler()(h.print(0));
  assert.equal(h.transitionCount(), 1);
  h.checkHoldState(0, 0, [{ symbol: SYMBOL, id: "old-id" }]);
  h.readAfterRestart();
});

test("re-enabling a scheduled slot requires a distinct fresh print", async (t) => {
  const h = fixture(t, { slot: { enabled: true }, patch: disableSlot }, "callback");
  const schedule = h.scheduler();
  const first = h.print(0);
  await schedule(first);
  h.checkHoldState(1, 0);
  await schedule(first);
  assert.equal(h.reached.filter((at) => at === "snapshot:" + CONTEXT).length, 1);
  assert.equal((await h.request("PATCH", CONTEXT, enableSlot)).status, 200);
  h.advance(20);
  await schedule(first);
  assert.equal(h.decisions.length, 1);
  await schedule(h.print(20));
  assert.equal(h.decisions.length, 2);
  h.checkHoldState(2, 1);
});

const raisedVolumeFloor = { filters: { minRolling24hVolumeUsdt: 2_000_000 } };

for (const point of ["worker", "catalogue", "rules", "planned", "callback"]) {
  for (const verdict of ["long", "short"]) {
    for (const [volume, turnover, reason] of [
      ["unknown", undefined, "24h volume unknown — volume gate fails closed"],
      ["below the minimum", 1_000_000, "24h volume $1.0M below min $2.0M"],
    ]) {
      test(`volume ${point}: updated minimum refuses ${verdict} with ${volume} turnover`, async (t) => {
        const h = fixture(t, { verdict, turnover, patch: raisedVolumeFloor }, point);
        const result = await h.tick(h.print(0));
        assert.deepEqual(result.deals, []);
        assert.equal(h.transitionCount(), 1);
        assert.deepEqual(result.attempts, [
          { symbol: SYMBOL, side: verdict, stage: point === "worker" ? "gate-c" : "submit", reason },
        ]);
        h.checkHoldState(Number(point === "callback"), 0);
        if (point === "callback") h.readAfterRestart();
      });
    }
  }
}

for (const scenario of [
  { name: "equality", turnover: 2_000_000 },
  { name: "sibling save", target: PEER },
  { name: "rejected save", failed: true },
  { name: "restored minimum", restore: { filters: { minRolling24hVolumeUsdt: 0 } } },
  { name: "bot2", botId: "bot2" },
]) {
  test("volume: allows " + scenario.name, async (t) => {
    const h = fixture(t, { ...scenario, patch: raisedVolumeFloor }, "callback");
    const result = await h.tick(h.print(0));
    assert.equal(h.transitionCount(), 1);
    assert.deepEqual(result.attempts, [{ symbol: SYMBOL, side: "long", stage: "submit", reason: INERT }]);
    h.checkHoldState(1, 1);
  });
}

test("volume: final freshness refusal precedes a newly raised minimum", async (t) => {
  const h = fixture(t, { expired: true, patch: raisedVolumeFloor }, "callback");
  const result = await h.tick(h.print(0));
  assert.deepEqual(result.attempts, [{ symbol: SYMBOL, side: "long", stage: "submit", reason: STALE }]);
  h.checkHoldState(1, 0);
});
