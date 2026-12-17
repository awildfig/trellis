/**
 * The tick, end to end: a print becomes an engine decision, an order, and a deal
 * row.
 *
 * This is the first test in the tree that crosses all three finished halves at
 * once. It spawns the real `rebuild/engine/currents-engine` (no fake core), points the
 * rebuilt execution service at `harness/fake-venue/server.mjs` through the host
 * override an operator actually uses (`CURRENTS_BINANCE_REST`, spec/execution.md
 * 4.1), and drives `runTick` directly. Nothing is stubbed between the print and
 * the row:
 *
 *   1. a fresh liquidation print arrives and Gate A passes;
 *   2. the `trigger` frame is built the way spec/payloads.md §3 describes and the
 *      real core answers `enter`;
 *   3. the configured notional becomes a base quantity, priced by the venue's own
 *      step, and the order is submitted through the execution service;
 *   4. the fake venue acknowledges it, the service reads it back, and the deal
 *      book holds one row with the side, size and symbol that were ordered;
 *   5. the venue's own ledger is read to check the acknowledgement against the
 *      venue rather than against the client that received it.
 *
 * Three refusals are covered because each one is a different way to lose money:
 * the engine says no (no order at all), the venue says no (no deal row, and the
 * problem is logged), and the same signal arrives twice in one window (one order,
 * not two). The clock is injected so none of this depends on timing luck.
 *
 * Run from the repository root:
 *
 *     node --test rebuild/server/test/runtime-tick.test.mjs
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync, realpathSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { DEFAULT_CREDENTIALS, startFakeVenue } from "../../../harness/fake-venue/server.mjs";
import { AccountStore, sealCredential } from "../src/state/account-store.ts";
import { readDealBook } from "../src/state/deals.ts";
import { EngineClient, defaultEngineBinary, loadEngineConfig } from "../src/engine/index.ts";
import { ExecutionService, submitSlot } from "../src/execution/service.ts";
import { heldSubmit, holdSubmit } from "../src/execution/holds.ts";
import { LiqHub } from "../src/feed/liq.ts";
import { fileSnapshotSource, ringSnapshotSource, startTickScheduler } from "../src/runtime/scheduler.ts";
import { PrintClaims, readEntrySettings, runTick, triggerRequest } from "../src/runtime/tick.ts";

const here = dirname(fileURLToPath(import.meta.url));
const BINARY = defaultEngineBinary();
const SECRET = "tick-harness-secret";
const CONTEXT = "env:futures";
const BOT = "bot1";
const SYMBOL = "BTCUSDT";
/** The fake venue's catalogue price for BTCUSDT, and the fill price of a market. */
const VENUE_MARK = 60_000;

let venue;
let venueUrl;
let engine;
let accountsFile;
const roots = [];

function tempRoot(label) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `cd-tick-${label}-`)));
  roots.push(dir);
  return dir;
}

/** The one account every case trades: `env` on Binance. */
function writeAccountStore(path) {
  const salt = randomBytes(16).toString("hex");
  new AccountStore({ path, secret: SECRET }).write({
    salt,
    activeId: "env",
    accounts: [
      {
        id: "env",
        exchange: "binance",
        label: "Fake binance",
        markets: ["futures"],
        apiKeyEnc: sealCredential(SECRET, salt, DEFAULT_CREDENTIALS.apiKey),
        apiSecretEnc: sealCredential(SECRET, salt, DEFAULT_CREDENTIALS.apiSecret),
        apiPassphraseEnc: sealCredential(SECRET, salt, DEFAULT_CREDENTIALS.passphrase),
      },
    ],
  });
}

/** A context document with a liq-scalper slot and a dollar-sized entry. */
function settingsDocument(overrides = {}) {
  return {
    contexts: {
      [CONTEXT]: {
        botSlots: { [BOT]: { created: true, enabled: true, name: "Liq Scalper" } },
        entry: {
          entrySizeUsd: 600,
          sizeType: "dollar",
          leverage: 10,
          minLiqUsd: 300,
          longBandPct: 2,
          shortBandPct: 2,
          side: "both",
          pairMode: "manual",
          manualPairs: [SYMBOL],
          vwmaPeriod: 5,
          vwmaTimeframe: "1m",
          liqSources: ["bybit-usdt"],
          minEntryIntervalSec: 0,
          maxOpenPairs: 2,
          maxPerSide: 2,
          ...overrides.entry,
        },
        filters: { blacklist: [], ...overrides.filters },
        strategy: { takerFeePct: 0 },
      },
    },
  };
}

/** A band cache record: VWAP 60,000 with a 2% long edge, ready at `at`. */
function band(at, overrides = {}) {
  return {
    symbol: SYMBOL,
    ready: true,
    long: 0.02,
    short: 0.02,
    candles: 5,
    target: 7,
    computedAt: at,
    cfgKey: "1m|1m|5|2|2|2|2|0",
    vwap: 60_000,
    staleReason: null,
    ...overrides,
  };
}

/** A 250,000-dollar long liquidation at `at`, the notional Gate A needs. */
function liqPrint(at, overrides = {}) {
  return {
    source: "bybit-usdt",
    symbol: SYMBOL,
    side: "long",
    sizeUsd: 250_000,
    price: 58_500,
    ts: at,
    triggers: true,
    ...overrides,
  };
}

/** A fresh case: its own data file, deal book and execution service. */
function harness({ entry, settings, fetch } = {}) {
  const root = tempRoot("case");
  const dataFile = join(root, "desk.json");
  const execution = new ExecutionService({
    accounts: new AccountStore({ path: accountsFile, secret: SECRET }),
    dataFile,
    env: { ...process.env, CURRENTS_BINANCE_REST: venueUrl },
    requestTimeoutMs: 5000,
    fetch,
  });
  const logs = [];
  return {
    root,
    dataFile,
    execution,
    settings: settings ?? settingsDocument({ entry }),
    logs,
  };
}

function depsOf(caseState, at, extra = {}) {
  return {
    context: CONTEXT,
    botId: BOT,
    settings: caseState.settings,
    dataFile: caseState.dataFile,
    engine,
    execution: caseState.execution,
    now: () => at,
    log: (line) => caseState.logs.push(line),
    ...extra,
  };
}

function snapshot({ prints = [], bands = {}, marks = { [SYMBOL]: 58_500 }, watched = [SYMBOL] } = {}) {
  return { watched, prints, bands, marks };
}

async function ledger() {
  const answer = await fetch(`${venueUrl}/__state`);
  assert.equal(answer.status, 200);
  return answer.json();
}

async function resetVenue() {
  await fetch(`${venueUrl}/__reset`, { method: "POST" });
}

async function armReject() {
  await fetch(`${venueUrl}/__reject-next`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ venue: "binance" }),
  });
}

function openRows(caseState) {
  return readDealBook(caseState.dataFile, CONTEXT, BOT).open;
}

async function waitForTicks(scheduler, count = 2) {
  const target = scheduler.ticks + count;
  const deadline = performance.now() + 5_000;
  while (scheduler.ticks < target && performance.now() < deadline) await delay(5);
  assert.equal(scheduler.lastError, null);
  assert.ok(scheduler.ticks >= target, "scheduler did not finish the replay ticks");
}

before(async () => {
  assert.ok(existsSync(BINARY), `the rebuilt core is missing at ${BINARY}; build it first`);
  venue = await startFakeVenue();
  venueUrl = venue.url;

  const root = tempRoot("accounts");
  accountsFile = join(root, "accounts.json");
  writeAccountStore(accountsFile);

  engine = new EngineClient(
    loadEngineConfig({
      binary: BINARY,
      deadlineMs: 15_000,
      handshakeTimeoutMs: 30_000,
      restartBackoffMs: 100,
      maxRestarts: 1,
    }),
  );
  engine.start();
  await engine.ready(30_000);
});

after(async () => {
  if (engine) await engine.stop();
  if (venue) await venue.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("scheduler feed replay sends only the fresh qualifying group to the loopback venue", async (t) => {
  await resetVenue();
  const at = 1_700_000_000_000;
  let wall = at;
  let mono = 0;
  let posts = 0;
  let expireInPreflight = false;
  let expiredInPreflight = false;
  const advance = (ms) => {
    assert.ok(ms >= mono);
    wall = at + ms;
    mono = ms;
  };
  const caseState = harness({
    entry: { liqSources: ["binance-usdt", "bybit-inverse"] },
    fetch: async (url, init) => {
      assert.equal(new URL(url).origin, venueUrl, "all execution must stay on loopback");
      const path = new URL(url).pathname;
      if (path === "/fapi/v1/order" && init?.method === "POST") posts += 1;
      const response = await fetch(url, init);
      if (path === "/fapi/v1/accountConfig" && expireInPreflight) {
        expireInPreflight = false;
        expiredInPreflight = true;
        wall -= 1;
        mono = 4601;
      }
      return response;
    },
  });
  const hub = new LiqHub({ env: {}, now: () => wall, monotonicNow: () => mono });
  const seen = [];
  const scheduler = startTickScheduler({
    tickMs: 2,
    settings: caseState.settings,
    dataFile: caseState.dataFile,
    execution: caseState.execution,
    engine: { call: async (op, body) => {
      assert.equal(op, "trigger");
      assert.equal(body.symbol, SYMBOL);
      assert.equal(body.mark, 58_500);
      assert.equal(body.vwap, 60_000);
      seen.push(body.sizeUsd);
      return { verdict: { kind: body.sizeUsd >= body.minLiqUsd ? "enter" : "skip", side: body.side } };
    } },
    source: ringSnapshotSource(() => hub, {
      bands: () => ({ [SYMBOL]: band(at) }),
      marks: () => ({ [SYMBOL]: 58_500 }),
    }),
    now: () => wall,
    monotonicNow: () => mono,
    log: (line) => caseState.logs.push(line),
  });
  t.after(() => scheduler.stop());

  const binance = (time, qty) => hub.streamFor("binance-usdt").receive({
    e: "forceOrder", o: { T: time, s: SYMBOL, S: "SELL", p: "58500", q: qty },
  });
  const inverse = (time, qty) => hub.streamFor("bybit-inverse").receive({
    data: [{ T: time, s: "XBTUSD", S: "Buy", p: "58500", v: qty }],
  });
  assert.equal(hub.streamFor("bybit-usdt").receive({
    data: [{ T: at, s: SYMBOL, S: "Buy", p: "58500", v: "1" }],
  }), 1); // Valid but unselected.
  assert.equal(binance(null, "5"), 1); // Observation timestamp.
  assert.ok(hub.ring.ingest({
    source: "binance-usdt", nativeSymbol: SYMBOL, side: "long", ts: at, sizeUsd: 500, price: 58_500,
  }, wall)); // Tape-only synthetic.
  assert.ok(hub.ring.ingest({
    source: "binance-usdt", nativeSymbol: SYMBOL, side: "long", ts: at,
    sizeUsd: 501, price: 58_500, timestampOrigin: "venue", triggers: false,
  }, wall, "binance-usdt"));
  assert.equal(binance(at - 2501, "5"), 1);
  assert.equal(binance(at, "0.001"), 1); // Admissible, but the engine refuses the size.
  await waitForTicks(scheduler);
  assert.deepEqual(seen, []);
  advance(1400);
  await waitForTicks(scheduler);
  assert.deepEqual(seen, [58.5]);
  assert.equal(posts, 0);
  assert.equal((await ledger()).orders.length, 0);
  assert.equal(openRows(caseState).length, 0);

  advance(2100);
  assert.equal(inverse(wall, "900"), 1);
  advance(2500);
  assert.equal(binance(wall, "0.01"), 1);
  expireInPreflight = true;
  advance(3400);
  await waitForTicks(scheduler);
  assert.deepEqual(seen, [58.5, 1485]);
  assert.equal(expiredInPreflight, true);
  assert.ok(caseState.logs.some((line) => line.includes("Liquidation print is no longer fresh")));
  assert.equal(posts, 0);
  assert.equal((await ledger()).orders.length, 0);
  assert.equal(openRows(caseState).length, 0);

  advance(5100);
  assert.equal(inverse(wall, "900"), 1);
  advance(5500);
  assert.equal(binance(wall, "0.01"), 1);
  assert.equal(binance(wall, "0.01"), 0); // Duplicate raw frame.
  await waitForTicks(scheduler);
  assert.equal(posts, 0);
  advance(6400);
  await waitForTicks(scheduler, 3);
  assert.deepEqual(seen, [58.5, 1485, 1485]);
  const state = await ledger();
  assert.equal(posts, 1);
  assert.equal(state.orders.length, 1);
  assert.equal(state.orders[0].symbol, SYMBOL);
  assert.equal(state.orders[0].positionSide, "long");
  assert.equal(state.fills.length, 1);
  assert.equal(openRows(caseState).length, 1);
  t.diagnostic("source replay: rejected, stale, synthetic and expired at preflight = 0 order POSTs. Fresh grouped BTCUSDT = 1 POST, 1 fill, 1 deal.");
});

test("an inverse context cannot send a routed USDT order", async () => {
  await resetVenue();
  const at = Date.now();
  const context = "env:inverse";
  const settings = settingsDocument({ entry: { liqSources: ["bybit-inverse"] } });
  settings.contexts[context] = settings.contexts[CONTEXT];
  const caseState = harness({ settings });
  const hub = new LiqHub({ env: {}, now: () => at, monotonicNow: () => 0 });
  assert.equal(hub.streamFor("bybit-inverse").receive({
    data: [{ T: at, s: "XBTUSD", S: "Buy", p: "58500", v: "900" }],
  }), 1);
  const source = ringSnapshotSource(() => hub, {
    bands: () => ({ [SYMBOL]: band(at) }),
    marks: () => ({ [SYMBOL]: 58_500 }),
  });
  const input = source({ context, botId: BOT, settings, now: at, monotonicNow: 0 });
  assert.equal(input.prints[0].symbol, SYMBOL);
  const outcome = await runTick(depsOf(caseState, at, {
    context,
    monotonicNow: () => 0,
    engine: { call: async () => ({ verdict: { kind: "enter", side: "long" } }) },
  }), input);
  assert.match(outcome.attempts[0].reason, /not a verified inverse instrument/);
  assert.equal((await ledger()).orders.length, 0);
  assert.equal(readDealBook(caseState.dataFile, context, BOT).open.length, 0);
});

test("an unscoped signal file is claimed once across active contexts", async (t) => {
  await resetVenue();
  const at = Date.now();
  const settings = settingsDocument();
  settings.contexts["env:usdc"] = structuredClone(settings.contexts[CONTEXT]);
  const caseState = harness({ settings });
  const file = join(caseState.root, "signals.json");
  writeFileSync(file, JSON.stringify(snapshot({ prints: [liqPrint(at)], bands: { [SYMBOL]: band(at) } })));
  let decisions = 0;
  const scheduler = startTickScheduler({
    tickMs: 2, settings, dataFile: caseState.dataFile, execution: caseState.execution,
    engine: { call: async () => {
      decisions += 1;
      return { verdict: { kind: "enter", side: "long" } };
    } },
    source: fileSnapshotSource(file), now: () => at, monotonicNow: () => 0, log: () => {},
  });
  t.after(() => scheduler.stop());
  await waitForTicks(scheduler);
  scheduler.stop();
  assert.equal(decisions, 1);
  assert.equal((await ledger()).orders.length, 1);
  assert.equal(openRows(caseState).length, 1);
  assert.equal(readDealBook(caseState.dataFile, "env:usdc", BOT).open.length, 0);
});

test("scheduler submits an OKX liquidation only with its original local route proof", async (t) => {
  await resetVenue();
  const at = 1_700_000_000_000;
  let posts = 0;
  const caseState = harness({
    entry: { liqSources: ["okx-inverse"] },
    fetch: (url, init) => {
      assert.equal(new URL(url).origin, venueUrl, "all execution must stay on loopback");
      if (new URL(url).pathname === "/fapi/v1/order" && init?.method === "POST") posts += 1;
      return fetch(url, init);
    },
  });
  const hub = new LiqHub({
    env: {}, now: () => at, monotonicNow: () => 0, log: () => {},
    connect: () => ({ close() {} }),
    fetchBybit: async () => ({ list: [] }),
    fetchPublic: async (url) => url.includes("exchangeInfo")
      ? { symbols: [{ symbol: "BTCUSD_PERP", contractSize: 100 }] }
      : { data: [{ instId: "BTC-USD-SWAP", ctVal: "100", ctType: "inverse" }] },
  });
  hub.start();
  t.after(() => hub.stop());
  // Let the injected contract catalogue resolve before replaying a socket frame.
  await new Promise(setImmediate);
  const source = ringSnapshotSource(() => hub, {
    bands: () => ({ [SYMBOL]: band(at) }),
    marks: () => ({ [SYMBOL]: 58_500 }),
  });
  let copySignals = true;
  let decisions = 0;
  const scheduler = startTickScheduler({
    tickMs: 2,
    settings: caseState.settings,
    dataFile: caseState.dataFile,
    execution: caseState.execution,
    engine: { call: async () => {
      decisions += 1;
      return { verdict: { kind: "enter", side: "long" } };
    } },
    source: async (input) => {
      const snap = await source(input);
      if (!copySignals) return snap;
      return { ...snap, prints: snap.prints.flatMap((signal) => [
        JSON.parse(JSON.stringify(signal)),
        { ...signal, src: "binance-usdt" },
        { ...signal, sources: [...signal.sources, "binance-usdt"] },
        { ...signal, timestampOrigin: "venue", venueTimestamp: at },
      ]) };
    },
    now: () => at,
    monotonicNow: () => 0,
    log: (line) => caseState.logs.push(line),
  });
  t.after(() => scheduler.stop());
  const replay = (px) => hub.streamFor("okx-inverse").receive({
    arg: { channel: "liquidation-orders" },
    data: [{ instId: "BTC-USD-SWAP", details: [{ ts: at + 12_000, side: "sell", sz: "12", bkPx: px }] }],
  });
  assert.equal(replay("58501"), 1);
  await waitForTicks(scheduler);
  assert.equal(decisions, 0);
  assert.equal(posts, 0);
  assert.equal((await ledger()).orders.length, 0);
  copySignals = false;
  assert.equal(replay("58500"), 1);
  await waitForTicks(scheduler);
  const state = await ledger();
  assert.equal(decisions, 1);
  assert.equal(posts, 1);
  assert.equal(state.orders.length, 1);
  assert.equal(state.fills.length, 1);
  assert.equal(openRows(caseState).length, 1);
  t.diagnostic("OKX replay: four copied or annotated signals = 0 decisions and POSTs. Original locally bound signal = 1 decision, POST, fill and deal.");
});

describe("the trigger frame", () => {
  test("carries fractions, the collapsed size mode and the bot id on both keys", () => {
    const at = 1_790_000_000_000;
    const entry = readEntrySettings(
      settingsDocument({ entry: { liqSizeMode: "both", shortBandPct: 5 } }),
      CONTEXT,
    );
    const body = triggerRequest({
      context: CONTEXT,
      botId: BOT,
      symbol: SYMBOL,
      print: liqPrint(at),
      band: band(at),
      entry,
      now: at,
      marks: { [SYMBOL]: 58_500 },
    });

    // spec/payloads.md §3: `contextKey` and `botId` are both the bot id (:9874).
    assert.equal(body.contextKey, BOT);
    assert.equal(body.botId, BOT);
    assert.equal(body.symbol, SYMBOL);
    // `configRevision` is the cache key and `inputRevision` is key@computedAt.
    assert.equal(body.configRevision, "1m|1m|5|2|2|2|2|0");
    assert.equal(body.inputRevision, `1m|1m|5|2|2|2|2|0@${at}`);
    assert.equal(body.observedAtMs, at);
    // entry-gate.md: `trigger` band widths are fractions, and the two widths are
    // not interchangeable (2% long, 5% short).
    assert.deepEqual(body.band, { ready: true, long: 0.02, short: 0.05, candles: 5, target: 7 });
    // entry-gate.md: `liqSizeMode: "both"` is refused by the core, so it is
    // collapsed before sending, and the threshold stays null without a table.
    assert.equal(body.liqSizeMode, "percentile");
    assert.equal(body.liqSizeThreshold, null);
    assert.equal(body.liqSizePercentile, 90);
    assert.equal(body.sizeUsd, 250_000);
    assert.equal(body.minLiqUsd, 300);
    assert.equal(body.vwap, 60_000);
    assert.equal(body.mark, 58_500);
    assert.equal(body.staleWired, true);
    assert.equal(body.staleReason, null);
  });

  test("a band that is not ready sends null and a zero mark, which the core words", () => {
    const at = 1_790_000_000_000;
    const body = triggerRequest({
      context: CONTEXT,
      botId: BOT,
      symbol: SYMBOL,
      print: liqPrint(at),
      band: band(at, { ready: false }),
      entry: readEntrySettings(settingsDocument(), CONTEXT),
      now: at,
      marks: { [SYMBOL]: 58_500 },
    });
    // A not-ready band is not a malformed request: the core refuses it with its
    // own sentence (entry-gate.md, ladder row 7), and :9859 zeroes the mark.
    assert.equal(body.band.ready, false);
    assert.equal(body.vwap, null);
    assert.equal(body.mark, 0);
  });
});

describe("a signal that trades", () => {
  test("a verdict that arrives after 2.5 seconds never reaches the venue", async () => {
    const at = Date.now();
    let now = at;
    const caseState = harness();
    const deps = depsOf(caseState, at, {
      now: () => now,
      engine: { call: async () => {
        now += 2609;
        return { verdict: { kind: "enter", side: "long" } };
      } },
      execution: { recoverPositionEntry: async () => null, venue: () => assert.fail("stale verdict reached the venue") },
    });
    const outcome = await runTick(deps, snapshot({ prints: [liqPrint(at)] }));
    assert.equal(outcome.attempts[0].stage, "gate-c");
    assert.match(outcome.attempts[0].reason, /no longer fresh/);
  });

  test("expiry during order planning refuses submission even when wall time moves back", async () => {
    const at = Date.now();
    let now = at + 100;
    let monotonicNow = 100;
    const deps = depsOf(harness(), at, {
      now: () => now,
      monotonicNow: () => monotonicNow,
      engine: { call: async () => ({ verdict: { kind: "enter", side: "long" } }) },
      execution: {
        recoverPositionEntry: async () => null,
        venue: () => ({
          instruments: async () => [{ symbol: SYMBOL, market: "futures" }],
          marketRules: async () => null,
        }),
        plan: async () => {
          now = at + 1;
          monotonicNow += 2501;
          return {};
        },
        submitPositionEntry: async () => assert.fail("stale order reached submission"),
      },
    });
    const outcome = await runTick(deps, snapshot({ prints: [liqPrint(at)] }));
    assert.equal(outcome.attempts[0].stage, "stale");
    assert.match(outcome.attempts[0].reason, /no longer fresh/);
  });

  test("the send guard clears its hold when a print expires during the venue's preflight", async () => {
    await resetVenue();
    const at = Date.now();
    let monotonicNow = 100;
    let expiredDuringPreflight = false;
    const caseState = harness({
      fetch: async (url, init) => {
        const reply = await fetch(url, init);
        if (new URL(url).pathname === "/fapi/v1/accountConfig" && !expiredDuringPreflight) {
          expiredDuringPreflight = true;
          monotonicNow += 2501;
        }
        return reply;
      },
    });
    const deps = depsOf(caseState, at, { monotonicNow: () => monotonicNow });
    const signal = snapshot({ prints: [liqPrint(at)], bands: { [SYMBOL]: band(at) } });
    const expired = await runTick(deps, signal);
    assert.equal(expiredDuringPreflight, true);
    assert.match(expired.attempts[0].reason, /no longer fresh/);
    assert.equal((await ledger()).orders.length, 0);
    const next = await runTick(deps, signal);
    assert.equal(next.deals.length, 1);
    assert.equal((await ledger()).orders.length, 1);
  });

  test("a redirect cannot replay an order after expiry and the original ID is held", async (t) => {
    await resetVenue();
    let monotonicNow = 100;
    let targetPosts = 0;
    let attemptedId;
    let lookups = 0;
    const redirect = createServer((request, response) => {
      if (request.url === "/target") {
        targetPosts++;
        response.writeHead(200).end("{}");
      } else {
        monotonicNow += 2501;
        response.writeHead(307, { location: "/target" }).end();
      }
    });
    redirect.listen(0, "127.0.0.1");
    t.after(() => new Promise((resolve) => redirect.close(resolve)));
    await once(redirect, "listening");
    const at = Date.now();
    const caseState = harness({
      fetch: async (url, init) => {
        const destination = new URL(url);
        if (destination.pathname === "/fapi/v1/order" && init.method === "POST") {
          attemptedId = destination.searchParams.get("newClientOrderId");
          return fetch(`http://127.0.0.1:${redirect.address().port}/order`, init);
        }
        if (destination.searchParams.get("origClientOrderId") === attemptedId) lookups++;
        return fetch(url, init);
      },
    });
    const signal = snapshot({ prints: [liqPrint(at)], bands: { [SYMBOL]: band(at) } });
    const deps = depsOf(caseState, at, { monotonicNow: () => monotonicNow });
    const outcome = await runTick(deps, signal);
    assert.equal(outcome.deals.length, 0);
    assert.equal(targetPosts, 0);
    assert.ok(lookups >= 1);
    const account = ExecutionService.accountOfContext(CONTEXT);
    const slot = submitSlot(account, "ticket", SYMBOL, "ticket");
    assert.ok(attemptedId);
    assert.equal(heldSubmit(caseState.dataFile, slot)?.clientId, attemptedId);
  });

  test("two sends to the same slot start only one ambiguous order lookup", async () => {
    await resetVenue();
    let beginLookup;
    let releaseLookup;
    const lookupStarted = new Promise((resolve) => { beginLookup = resolve; });
    const blockedLookup = new Promise((resolve) => { releaseLookup = resolve; });
    const caseState = harness({
      fetch: async (url, init) => {
        if (new URL(url).searchParams.has("origClientOrderId")) {
          beginLookup();
          await blockedLookup;
        }
        return fetch(url, init);
      },
    });
    const account = ExecutionService.accountOfContext(CONTEXT);
    const slot = submitSlot(account, "ticket", SYMBOL, "ticket");
    const clientId = "LQ1-en-fixture-0000000000";
    holdSubmit(caseState.dataFile, { slot, clientId, symbol: SYMBOL, kind: "mo", at: Date.now() });
    const request = { symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: 0.01 };
    const plan = await caseState.execution.plan(account, request, clientId);
    const first = caseState.execution.submit(account, request, plan);
    try {
      await lookupStarted;
      await assert.rejects(
        caseState.execution.submit(account, request, plan),
        (error) => error.status === 409 && error.held && /already being resolved/.test(error.message),
      );
      assert.equal((await ledger()).orders.length, 0);
    } finally {
      releaseLookup();
      await assert.rejects(first, (error) => error.held === true);
    }
    assert.equal(heldSubmit(caseState.dataFile, slot)?.clientId, clientId);
  });

  test("one print becomes one decision, one order and one deal row", async () => {
    await resetVenue();
    const at = Date.now();
    const caseState = harness();
    const outcome = await runTick(
      depsOf(caseState, at),
      snapshot({ prints: [liqPrint(at)], bands: { [SYMBOL]: band(at) } }),
    );

    assert.equal(outcome.considered, 1);
    assert.equal(outcome.deals.length, 1);
    assert.equal(outcome.attempts.length, 1);

    // The attempt carries the engine's own sentence, which is the feed row's
    // `result` and therefore part of the contract (spec/entry-gate.md).
    assert.equal(outcome.attempts[0].stage, "entered");
    assert.equal(
      outcome.attempts[0].reason,
      "Optimized band: liq -2.50% from VWAP · band 2.00%",
    );

    // The row: side, size and symbol, from spec/bot-engine.md §1.2.
    const row = outcome.deals[0];
    assert.equal(row.dealId, SYMBOL);
    assert.equal(row.symbol, SYMBOL);
    assert.equal(row.openedAt, at);
    assert.equal(row.enteredOnPct, -2.5);
    assert.equal(row.leverage, 10);
    assert.equal(row.state.side, "long");
    assert.equal(row.state.isOpen, true);
    assert.equal(row.state.baseSize, 0.01);
    assert.equal(row.state.avgEntry, VENUE_MARK);
    assert.equal(row.state.quoteSpent, 600);

    // The book on disk is the same row, and the cooldown clock moved (§4.2).
    const book = readDealBook(caseState.dataFile, CONTEXT, BOT);
    assert.equal(book.open.length, 1);
    assert.equal(book.open[0].state.baseSize, 0.01);
    assert.equal(book.document.lastNewEntryAt, at);

    // The venue's own ledger, not the client's word for it: one filled buy for
    // 0.01 BTC on the long leg, priced at the venue's mark.
    const state = await ledger();
    assert.equal(state.orders.length, 1);
    const order = state.orders[0];
    assert.equal(order.symbol, SYMBOL);
    assert.equal(order.side, "buy");
    assert.equal(order.positionSide, "long");
    assert.equal(order.qty, 0.01);
    assert.equal(order.state, "filled");
    assert.match(order.clientId, /^LQ1-en-/);
    assert.equal(state.fills.length, 1);
    assert.equal(state.positions.length, 1);
    assert.equal(state.positions[0].key, `binance|${SYMBOL}|long`);
    assert.equal(state.positions[0].size, 0.01);
    assert.equal(caseState.logs.filter((line) => line.includes("entered")).length, 1);
  });

  test("a percent-sized entry reads equity from the venue before it sizes", async () => {
    await resetVenue();
    const at = Date.now();
    // 1% of the fake venue's 10,000 USDT equity is 100 USDT, which floors to
    // 0.001 BTC at 58,500. The arithmetic is spec/bot-engine.md §2.1.
    const caseState = harness({ entry: { sizeType: "percent", entrySizeUsd: 1 } });
    const outcome = await runTick(
      depsOf(caseState, at),
      snapshot({ prints: [liqPrint(at)], bands: { [SYMBOL]: band(at) } }),
    );
    assert.equal(outcome.deals.length, 1);
    assert.equal(outcome.deals[0].state.baseSize, 0.001);
    assert.equal(outcome.deals[0].state.openedWith.entrySizeUsd, 100);
  });
});

describe("the signal file an install without a feed reads", () => {
  test("each tick re-reads it, and a missing file is an empty tick rather than a throw", () => {
    const root = tempRoot("signal");
    const file = join(root, "snapshot.json");
    writeFileSync(
      file,
      JSON.stringify({
        watched: [SYMBOL],
        prints: [liqPrint(1)],
        bands: { [SYMBOL]: band(2) },
        marks: { [SYMBOL]: 58_500 },
        volume24h: { [SYMBOL]: 1_000_000_000 },
      }),
    );
    const lines = [];
    const source = fileSnapshotSource(file, (line) => lines.push(line));

    const first = source();
    assert.deepEqual(first.watched, [SYMBOL]);
    assert.equal(first.prints.length, 1);
    assert.equal(first.bands[SYMBOL].vwap, 60_000);
    assert.equal(first.marks[SYMBOL], 58_500);
    assert.equal(first.volume24h[SYMBOL], 1_000_000_000);

    // A replaced file is what the next tick sees, with no restart between.
    writeFileSync(file, JSON.stringify({ watched: ["ETHUSDT"], prints: [], bands: {} }));
    const second = source();
    assert.deepEqual(second.watched, ["ETHUSDT"]);
    assert.equal(second.prints.length, 0);
    assert.equal(second.marks, undefined);

    // A missing file is the empty snapshot plus one sentence, never a throw: a
    // tick that throws is a bug, and a producer between writes is not one.
    unlinkSync(file);
    const empty = source();
    assert.deepEqual(empty.watched, []);
    assert.equal(empty.prints.length, 0);
    assert.equal(lines.length, 1);
  });
});

describe("a refusal leaves no deal", () => {
  test("the engine says no, so no order is placed", async () => {
    await resetVenue();
    const at = Date.now();
    const caseState = harness();
    // 59,900 is inside the 2% band around a 60,000 VWAP (58,800 to 61,200).
    const outcome = await runTick(
      depsOf(caseState, at),
      snapshot({ prints: [liqPrint(at)], bands: { [SYMBOL]: band(at) }, marks: { [SYMBOL]: 59_900 } }),
    );

    assert.equal(outcome.considered, 1);
    assert.equal(outcome.deals.length, 0);
    assert.equal(outcome.attempts[0].stage, "engine");
    assert.match(outcome.attempts[0].reason, /^Inside band \(/);
    assert.equal(openRows(caseState).length, 0);
    const state = await ledger();
    assert.equal(state.orders.length, 0);
    assert.equal(state.fills.length, 0);
  });

  test("the venue refuses the order: no row, and the problem is logged", async () => {
    await resetVenue();
    await armReject();
    const at = Date.now();
    const caseState = harness();
    const outcome = await runTick(
      depsOf(caseState, at),
      snapshot({ prints: [liqPrint(at)], bands: { [SYMBOL]: band(at) } }),
    );

    assert.equal(outcome.considered, 1);
    assert.equal(outcome.deals.length, 0);
    assert.equal(outcome.attempts[0].stage, "submit");
    assert.ok(outcome.attempts[0].reason.length > 0);
    // The refusal is a definite one, so the submit hold was released and the
    // next signal is free to try again (spec/execution.md 8.3-8.4).
    assert.equal(openRows(caseState).length, 0);
    assert.ok(
      caseState.logs.some((line) => line.includes("order refused")),
      `expected a logged refusal, got:\n${caseState.logs.join("\n")}`,
    );
    const state = await ledger();
    assert.equal(state.fills.length, 0);
    assert.equal(state.positions.length, 0);
  });

  test("the same signal twice is one order, in one tick and across two", async () => {
    await resetVenue();
    const at = Date.now();
    const caseState = harness();
    const claims = new PrintClaims();
    const print = liqPrint(at);
    const caseSnapshot = snapshot({ prints: [print, print], bands: { [SYMBOL]: band(at) } });

    // Twice in one ring: the second is claimed, not decided (§1.1).
    const first = await runTick(depsOf(caseState, at, { claims }), caseSnapshot);
    assert.equal(first.considered, 1);
    assert.equal(first.deals.length, 1);
    assert.equal(first.attempts.filter((attempt) => attempt.stage === "duplicate").length, 1);

    // And again on the next tick with the same ledger and the same print: the
    // claim is what refuses it, not the position (both would, and the stage says
    // which one did).
    const second = await runTick(depsOf(caseState, at, { claims }), caseSnapshot);
    assert.equal(second.considered, 0);
    assert.equal(second.deals.length, 0);
    assert.equal(second.attempts[0].stage, "duplicate");

    assert.equal(openRows(caseState).length, 1);
    const state = await ledger();
    assert.equal(state.orders.length, 1);
    assert.equal(state.fills.length, 1);
  });
});
