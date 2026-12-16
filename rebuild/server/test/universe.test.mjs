/**
 * The universe worker, offline.
 *
 * Two things are being proved here and they are different things:
 *
 *   1. the arithmetic and the rules, on a payload small enough to check by hand;
 *   2. the contract the state document depends on: `filteredOut + watched is the
 *      universe`, the watch budget truncates instead of refusing, and a failing
 *      refresh keeps the previous carve and only reports after three in a row.
 *
 * Nothing here touches the network. The live parity run is a separate, opt-in
 * harness (`harness/universe_live.ps1`) because it needs Bybit to answer.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  carveUniverse,
  clampRefreshMin,
  refreshMinFor,
  watchBudget,
  UniverseWorker,
  WARM_FAILURE_REPORT_AT,
} from "../src/feed/universe.ts";
import { buildStateDocument } from "../src/state/document.ts";
import { seedSettings } from "../src/state/store.ts";

const here = dirname(fileURLToPath(import.meta.url));
let checks = 0;
function ok(what, fn) {
  fn();
  checks += 1;
  console.log(`  ok ${what}`);
}

/** One instrument row in Bybit's shape, with only the fields the carve reads. */
function instrument(symbol, over = {}) {
  return {
    symbol,
    contractType: "LinearPerpetual",
    quoteCoin: "USDT",
    baseCoin: symbol.replace(/USDT$/, ""),
    status: "Trading",
    launchTime: "1600000000000",
    ...over,
  };
}

/** A ticker row: turnover is the sort key and the volume filters read it. */
function ticker(symbol, turnover24h) {
  return { symbol, turnover24h: String(turnover24h), lastPrice: "1", volume24h: "1000" };
}

function emptyFilters() {
  return {
    blacklist: [],
    excludeDelisting: false,
    excludeStTagged: false,
    excludedCategories: [],
    refreshMin: 60,
  };
}

// ---------------------------------------------------------------- refresh maths
ok("a refresh interval of 0 means never, and null means the default", () => {
  assert.equal(clampRefreshMin(0), 0);
  assert.equal(clampRefreshMin(-5), 0);
  assert.equal(clampRefreshMin(3), 10, "the floor is 10 minutes");
  assert.equal(clampRefreshMin(60), 60);
  assert.equal(refreshMinFor(undefined, {}), 60);
  assert.equal(refreshMinFor({ refreshMin: 0 }, {}), 0);
});

ok("the watch budget is a floor at 0 and refuses nonsense", () => {
  assert.equal(watchBudget({}), 0);
  assert.equal(watchBudget({ UNIVERSE_MAX: "120" }), 120);
  assert.equal(watchBudget({ UNIVERSE_MAX: "-3" }), 0);
  assert.equal(watchBudget({ UNIVERSE_MAX: "many" }), 0);
});

// ---------------------------------------------------------------- the carve
ok("the split adds up: filtered plus watched is the universe", () => {
  const payload = {
    instruments: [
      instrument("AAAUSDT"),
      instrument("BBBUSDT"),
      instrument("CCCUSDT", { status: "PreLaunch" }),
      instrument("DDDUSDT"),
      instrument("EEEUSDT"),
    ],
    tickers: [ticker("AAAUSDT", 900), ticker("BBBUSDT", 500), ticker("DDDUSDT", 100), ticker("EEEUSDT", 50)],
    announcements: [],
    spotInstruments: [],
  };
  const carve = carveUniverse({
    filters: { ...emptyFilters(), blacklist: ["EEEUSDT"] },
    payload: payload,
    now: 1_800_000_000_000,
  });
  assert.equal(carve.watched.length + carve.rejected.length + carve.noLiqCoverage.length, 5);
  assert.deepEqual([...carve.watched], ["AAAUSDT", "BBBUSDT", "DDDUSDT"], "turnover order, high to low");
  assert.deepEqual(
    carve.rejected.map((r) => r.filterKey).sort(),
    ["blacklist", "listingStatus"],
    "each refusal names the first rule it hit",
  );
});

ok("the budget truncates before it refuses, and the losers are named", () => {
  const payload = {
    instruments: ["AAAUSDT", "BBBUSDT", "CCCUSDT"].map((s) => instrument(s)),
    tickers: [ticker("AAAUSDT", 300), ticker("BBBUSDT", 200), ticker("CCCUSDT", 100)],
    announcements: [],
    spotInstruments: [],
  };
  const carve = carveUniverse({
    filters: emptyFilters(),
    payload: payload,
    cap: 2,
    now: 1_800_000_000_000,
  });
  assert.deepEqual([...carve.watched], ["AAAUSDT", "BBBUSDT"]);
  assert.equal(carve.unsubscribed.length, 1);
  assert.equal(carve.unsubscribed[0].symbol, "CCCUSDT");
  assert.equal(carve.rejected.length, 0, "a budget is not a refusal");
});

ok("a delisting announcement takes the pair out, and ST takes the spot base out", () => {
  const payload = {
    instruments: [instrument("AAAUSDT"), instrument("BBBUSDT"), instrument("CCCUSDT")],
    tickers: [ticker("AAAUSDT", 300), ticker("BBBUSDT", 200), ticker("CCCUSDT", 100)],
    announcements: ["AAAUSDT will be delisted on 20 December"],
    spotInstruments: [{ symbol: "BBBUSDT", baseCoin: "BBB", stTag: "1" }],
  };
  const carve = carveUniverse({
    filters: { ...emptyFilters(), excludeDelisting: true, excludeStTagged: true },
    payload: payload,
    now: 1_800_000_000_000,
  });
  assert.deepEqual([...carve.watched], ["CCCUSDT"]);
  const keys = carve.rejected.map((r) => r.filterKey).sort();
  assert.deepEqual(keys, ["excludeDelisting", "excludeStTagged"]);
});

// ---------------------------------------------------------------- the worker
ok("a failing refresh keeps the last carve and only reports after three", async () => {
  let calls = 0;
  let fail = false;
  const worker = new UniverseWorker({
    settingsFor: () => ({}),
    env: {},
    now: () => 1_800_000_000_000,
    log: () => {},
    fetchJson: async (url) => {
      calls += 1;
      if (fail) throw new Error(`boom ${url}`);
      if (url.includes("instruments-info")) {
        return { list: [instrument("AAAUSDT"), instrument("BBBUSDT")], nextPageCursor: "" };
      }
      if (url.includes("tickers")) return { list: [ticker("AAAUSDT", 200), ticker("BBBUSDT", 100)] };
      return { list: [] };
    },
  });

  const first = await worker.refresh("ctx");
  assert.ok(first, "a good refresh returns facts");
  assert.equal(first.universeCount, 2);
  assert.equal(first.watched.length, 2);

  fail = true;
  for (let attempt = 1; attempt <= WARM_FAILURE_REPORT_AT; attempt += 1) {
    const facts = await worker.refresh("ctx");
    assert.ok(facts, "a failed refresh never clears the carve");
    assert.equal(facts.universeCount, 2, "the previous carve survives");
    if (attempt < WARM_FAILURE_REPORT_AT) {
      assert.equal(facts.nativeUniverseWarmFailure, null, `quiet until failure ${WARM_FAILURE_REPORT_AT}`);
    } else {
      assert.ok(facts.nativeUniverseWarmFailure, "reported at the third consecutive failure");
      assert.equal(facts.nativeUniverseWarmFailure.failures, WARM_FAILURE_REPORT_AT);
    }
  }
  assert.ok(calls > 3);
});

// ---------------------------------------------------------------- the document
/** A settings document with one context, which a fresh seed does not have. */
function settingsWithContext() {
  const settings = seedSettings();
  const ctx = { id: "seedacct:futures", market: "futures", liqSources: ["bybit-usdt"] };
  return { settings: { ...settings, contexts: { [ctx.id]: ctx } }, ctx };
}

ok("the state document carries the live universe instead of the literal's zeros", () => {
  const { settings, ctx } = settingsWithContext();
  const facts = {
    watched: ["BTCUSDT", "ETHUSDT"],
    universeCount: 848,
    refreshMin: 60,
    lastUniverseRefresh: 1_796_962_302_625,
    nextUniverseRefresh: 1_796_965_902_625,
    refreshPending: false,
    nativeUniverseWarmFailure: null,
    filteredOut: [{ symbol: "CTCUSDT", reason: "delisting announced on Bybit", filterKey: "excludeDelisting", refSymbol: "CTCUSDT" }],
    notSubscribed: [],
    noLiqCoverage: [],
    watchBudget: 0,
  };
  const doc = buildStateDocument(settings, ctx, "test", join(here, "no-such-data.json"), null, facts);
  assert.deepEqual(doc.watched, ["BTCUSDT", "ETHUSDT"]);
  assert.equal(doc.watchedCount, 2);
  assert.equal(doc.universeCount, 848);
  assert.equal(doc.refreshMin, 60);
  assert.equal(doc.nextUniverseRefresh, 1_796_965_902_625);
  assert.equal(doc.lastUniverseRefresh, 1_796_962_302_625);
  assert.equal(doc.filteredOut.length, 1);
  assert.equal(doc.contexts[0].watched.length, 2);
});

ok("with no worker the document keeps what the literal says", () => {
  const { settings, ctx } = settingsWithContext();
  const doc = buildStateDocument(settings, ctx, "test", join(here, "no-such-data.json"), null, null);
  assert.equal(doc.universeCount, 0);
  assert.deepEqual(doc.watched, []);
});

// ---------------------------------------------------------------- live capture
ok("the captured live reference obeys the same split", () => {
  const capture = join(here, "..", "..", "..", "harness", "fixtures-state", "live-universe", "reference-state.json");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(capture, "utf8"));
  } catch {
    console.log("  skipped: harness/fixtures-state/live-universe/reference-state.json is not present");
    return;
  }
  const state = parsed.state;
  assert.equal(
    state.watched.length + state.filteredOut.length + state.notSubscribed.length + state.noLiqCoverage.length,
    state.universeCount,
    "the reference's own four lists add up to its universe",
  );
  assert.equal(state.watchedCount, state.watched.length);
  assert.equal(state.nextUniverseRefresh, state.lastUniverseRefresh + state.refreshMin * 60_000);
  assert.equal(state.refreshFloorMin, 10, "the floor this build clamps to");
});

console.log(`\n${checks} checks passed`);
