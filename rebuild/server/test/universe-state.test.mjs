import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const north = "north:futures";
const south = "south:futures";
const bootTime = 1_800_000_000_000;
const policies = {
  [north]: { minRolling24hVolumeUsdt: 500, refreshMin: 10 },
  [south]: { maxRolling24hVolumeUsdt: 300, refreshMin: 70 },
};
const original = [["ALTOUSDT", 900], ["BIRCHUSDT", 600], ["COBALTUSDT", 260]];
const firstRecovery = [["ASPENUSDT", 900], ...original.slice(1)];
const lastRecovery = [["ASTERUSDT", 900], ...original.slice(1)];
const seed = JSON.parse(readFileSync(new URL("../src/state/seed-state.json", import.meta.url), "utf8"));

const fields = [
  "watched", "watchedCount", "universeCount", "refreshMin", "watchBudget", "lastUniverseRefresh",
  "nextUniverseRefresh", "refreshPending", "nativeUniverseWarmFailure", "filteredOut",
  "notSubscribed", "noLiqCoverage",
];
const nestedFields = ["watched", "lastUniverseRefresh", "refreshPending"];
const pick = (body, keys) => Object.fromEntries(keys.map((key) => [key, body[key]]));
const venueResponse = (list) => Response.json({ retCode: 0, result: { list } });

async function waitFor(ready) {
  const deadline = performance.now() + 5_000;
  while (!ready()) {
    assert.ok(performance.now() < deadline, "universe fixture timed out");
    await sleep(5);
  }
}

async function fixture(mode) {
  const ids = mode === "single" ? [south] : [north, south];
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-universe-state-")));
  const dataFile = join(root, "settings.json");
  const settings = {
    accounts: [], universalBlacklist: [],
    contexts: Object.fromEntries(ids.map((id) => [id, {
      entry: { pairMode: "auto" },
      filters: policies[id],
    }])),
  };
  const bytes = JSON.stringify(settings);
  writeFileSync(dataFile, bytes);
  const savedStat = statSync(dataFile, { bigint: true });
  Object.assign(process.env, {
    HOST: "127.0.0.1", PORT: "0", TRELLIS_DATA: dataFile,
    TRELLIS_ACCOUNTS: join(root, "absent-accounts.json"),
    TRELLIS_ENGINE_BIN: join(root, "absent-core"), TRELLIS_ENGINE_MAX_RESTARTS: "0",
    TRELLIS_OFFLINE: "0", TRELLIS_UNIVERSE: mode === "off" ? "0" : "1", UNIVERSE_MAX: "10", TRELLIS_LIQ_FEED: "0",
  });

  const localFetch = globalThis.fetch;
  const realNow = Date.now;
  const realInterval = globalThis.setInterval;
  const realLog = console.log;
  const gates = [];
  const polls = [];
  const calls = [];
  const logs = [];
  const samples = [];
  let clock = bootTime;
  let catalogue = original;

  Date.now = () => clock;
  // Keep the booted server's real callback and trigger it with a controlled clock.
  // There are no feed, band or trading tick timers in this process.
  globalThis.setInterval = (callback, interval, ...args) => {
    const timer = realInterval(callback, interval, ...args);
    if (interval === 30_000) polls.push({ timer, run: () => callback(...args) });
    return timer;
  };
  console.log = (line) => {
    if (String(line).startsWith("[universe ")) logs.push(line);
  };
  globalThis.fetch = async (target, options) => {
    const url = new URL(target);
    const path = url.pathname + url.search;
    calls.push(path);
    assert.equal(url.origin, "https://api.bybit.com");
    assert.equal(options?.method ?? "GET", "GET");
    switch (path) {
      case "/v5/market/instruments-info?category=linear&limit=1000": {
        const succeeds = await new Promise((release) => gates.push(release));
        if (!succeeds) return new Response("{}", { status: 503 });
        return venueResponse(catalogue.map(([symbol]) => ({
          symbol, quoteCoin: "USDT", baseCoin: symbol.slice(0, -4), status: "Trading",
          contractType: "LinearPerpetual", launchTime: "1600000000000",
        })));
      }
      case "/v5/market/tickers?category=linear":
        return venueResponse(catalogue.map(([symbol, turnover]) => ({
          symbol, turnover24h: String(turnover), lastPrice: "1", volume24h: "1000",
        })));
      case "/v5/market/instruments-info?category=spot":
      case "/v5/announcements/index?locale=en-US&type=delistings&limit=50":
        return venueResponse([]);
      default:
        throw new Error("Unexpected public request: " + path);
    }
  };

  let app;
  try {
    app = await import("../src/server.ts");
    if (!app.server.listening) await once(app.server, "listening");
    const { address, port } = app.server.address();
    assert.equal(address, "127.0.0.1");
    assert.equal(polls.length, mode === "off" ? 0 : 1);
    for (const poll of polls) clearInterval(poll.timer);
    assert.equal(gates.length, mode === "off" ? 0 : ids.length);

    async function get(context, status) {
      const url = new URL("/api/state", "http://127.0.0.1:" + port);
      if (context !== undefined) url.searchParams.set("ctx", context);
      const response = await localFetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, status);
      return response.json();
    }

    async function sample(label) {
      const contexts = {};
      for (const id of ids) {
        const body = await get(id, 200);
        const [row] = body.contexts;
        assert.deepEqual([body.ctx, body.runCtx, body.viewCtx, row.key], [id, id, id, id]);
        assert.equal(body.contexts.length, 1);
        assert.deepEqual(body.settings.contexts[id].filters, policies[id]);
        contexts[id] = { top: pick(body, fields), nested: pick(row, nestedFields) };
      }
      samples.push({ label, clock, contexts });
    }

    async function finish(gate, id, succeeds) {
      const count = logs.length;
      clock += 100;
      gates[gate](succeeds);
      await waitFor(() => logs.length === count + 1);
      assert.match(logs[count], succeeds
        ? new RegExp("^\\[universe " + id + "\\] refresh:")
        : new RegExp("^\\[universe " + id + "\\] (refresh failed:|Bybit's instrument list failed)"));
    }

    async function refresh(label, succeeds, rows = catalogue) {
      const nextGate = gates.length;
      catalogue = rows;
      clock += 11 * 60_000;
      polls[0].run();
      assert.equal(gates.length, nextGate + 1, "only north is due");
      await sample(label + "-pending");
      await finish(nextGate, north, succeeds);
      await sample(label);
    }

    await sample("initial");
    if (mode === "forward" || mode === "reverse") {
      const order = mode === "forward" ? [north, south] : [south, north];
      for (const id of order) {
        await finish(ids.indexOf(id), id, true);
        await sample(id);
      }
    } else if (mode === "recovery") {
      await finish(0, north, false);
      await sample("cold-failure");
      await finish(1, south, true);
      await sample("cold-peer");
      await refresh("cold-recovery", true, firstRecovery);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await refresh("warm-failure-" + attempt, false);
      }
      await refresh("warm-recovery", true, lastRecovery);
    } else if (mode === "single") {
      await finish(0, south, true);
      await sample(south);
    }

    const missing = await get(undefined, 400);
    const unknown = await get("gone:futures", 409);
    assert.deepEqual(missing, { ok: false, error: "State read requires an exact ctx.", ctx: null });
    assert.deepEqual(unknown, {
      ok: false, error: "State read refused: context gone:futures is not available anymore.", ctx: "gone:futures",
    });
  } finally {
    for (const { timer } of polls) clearInterval(timer);
    if (app) {
      await new Promise((done) => app.server.close(done));
      await app.engine.stop();
    }
    globalThis.fetch = localFetch;
    globalThis.setInterval = realInterval;
    console.log = realLog;
    Date.now = realNow;
  }

  assert.deepEqual(readdirSync(root).sort(), [".trellis-server.sqlite", "settings.json"]);
  assert.equal(readFileSync(dataFile, "utf8"), bytes);
  assert.equal(statSync(dataFile, { bigint: true }).mtimeNs, savedStat.mtimeNs);
  rmSync(root, { recursive: true, force: true });
  return { samples, calls, logs, filesUnchanged: true, refusals: [400, 409] };
}

function assertFacts(observed, { id, rows, at, failure }, message) {
  if (!at) {
    assert.deepEqual(observed, {
      top: {
        ...pick(seed, fields),
        lastUniverseRefresh: bootTime,
        nextUniverseRefresh: bootTime + seed.refreshMin * 60_000,
      },
      nested: { ...pick(seed.contexts[0], nestedFields), lastUniverseRefresh: bootTime },
    }, message);
    return;
  }

  const { top, nested } = observed;
  const isWatched = ([, volume]) => id === north ? volume >= 500 : volume <= 300;
  const watched = rows.filter(isWatched).map(([symbol]) => symbol);
  const excluded = rows.filter((row) => !isWatched(row)).map(([symbol]) => symbol);
  const { refreshMin } = policies[id];
  assert.deepEqual(top.watched, watched, message);
  assert.equal(top.watchedCount, watched.length, message);
  assert.equal(top.universeCount, rows.length, message);
  assert.equal(top.refreshMin, refreshMin, message);
  assert.equal(top.watchBudget, 10, message);
  assert.equal(top.lastUniverseRefresh, at, message);
  assert.equal(top.nextUniverseRefresh, at + refreshMin * 60_000, message);
  assert.equal(top.refreshPending, false, message);
  assert.deepEqual(top.filteredOut.map(({ symbol }) => symbol), excluded, message);
  assert.ok(top.filteredOut.every(({ reason }) => reason.length > 0), message);
  assert.deepEqual(top.notSubscribed, [], message);
  assert.deepEqual(top.noLiqCoverage, [], message);
  if (failure) {
    assert.deepEqual(pick(top.nativeUniverseWarmFailure, ["endpoint", "failures", "since", "lastAt"]), failure, message);
    assert.match(top.nativeUniverseWarmFailure.lastError, /503/, message);
  } else {
    assert.equal(top.nativeUniverseWarmFailure, null, message);
  }
  assert.deepEqual(nested, { watched, lastUniverseRefresh: at, refreshPending: false }, message);
}

if (process.argv[2] === "--fixture") {
  const receipt = await fixture(process.argv[3]);
  process.stdout.write(JSON.stringify(receipt) + "\n", () => process.exit(0));
} else {
  for (const mode of ["forward", "reverse", "recovery", "single", "off"]) {
    test("state universe facts: " + mode, (t) => {
      const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !/^(TRELLIS_|TRELLIS_|UNIVERSE_|MIN_TURNOVER$|NODE_OPTIONS$)/i.test(key)));
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--fixture", mode],
        { env, encoding: "utf8", timeout: 25_000 });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      const receipt = JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1));
      t.diagnostic(JSON.stringify(receipt));
      const facts = new Map();
      let firstWarmFailure;
      for (const { label, clock, contexts } of receipt.samples) {
        if (label === north || label === south) facts.set(label, { rows: original, at: clock });
        if (label === "cold-peer") facts.set(south, { rows: original, at: clock });
        if (label === "cold-recovery") facts.set(north, { rows: firstRecovery, at: clock });
        if (label === "warm-failure-1") firstWarmFailure = clock;
        if (label === "warm-failure-3") {
          facts.get(north).failure = {
            endpoint: "/v5/market/instruments-info", failures: 3, since: firstWarmFailure, lastAt: clock,
          };
        }
        if (label === "warm-recovery") facts.set(north, { rows: lastRecovery, at: clock });
        for (const [id, observed] of Object.entries(contexts)) {
          assertFacts(observed, { id, ...facts.get(id) }, mode + " / " + label + " / " + id);
        }
      }
      assert.deepEqual(receipt.refusals, [400, 409]);
      assert.equal(receipt.filesUnchanged, true);
      if (mode === "off") assert.deepEqual(receipt.calls, []);
    });
  }
}
