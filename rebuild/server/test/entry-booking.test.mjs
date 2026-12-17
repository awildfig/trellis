import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { holdSubmit, resetHolds } from "../src/execution/holds.ts";
import { PositionEntryUnbooked } from "../src/execution/service.ts";
import { dispatch } from "../src/http/dispatch.ts";
import { runGates } from "../src/http/pipeline.ts";
import { PrintClaims, runTick } from "../src/runtime/tick.ts";
import { dealBookPath } from "../src/state/deals.ts";

const CONTEXT = "env:futures";
const BOT = "bot1";
const TIME = 1_800_000_000_000;
const SYMBOL = "BTCUSDT";
const ORDER = "fixture-order-42";
const CLIENT = "fixture-client-42";
const WAITS = ["catalogue", "rules", "plan", "callback", "reconcile"];

function openRow(symbol) {
  return {
    dealId: symbol, symbol, openedAt: TIME - 4_000,
    state: { side: "long", isOpen: true, baseSize: 1, quoteSpent: 25, avgEntry: 25, unknownPosition: symbol },
  };
}

function initialBook() {
  return {
    open: [openRow("ETHUSDT"), openRow("SOLUSDT"), openRow("ADAUSDT")],
    closed: [{ dealId: SYMBOL, symbol: SYMBOL, cycleId: SYMBOL + "@" + (TIME - 10_000), closedPnl: 3 }],
    realizedTotal: 3,
    pendingDropCleanup: ["XRPUSDT:short"],
    pendingCloseNotices: [{ id: "notice" }],
    retiredCleanupReceipts: [{ id: "retired" }],
    cleanupReceiptTransfers: [{ id: "transfer" }],
    unknownBookKey: { value: "retain" },
    lastNewEntryAt: TIME + 10,
  };
}

function fixture(t, {
  seed = true, botId = BOT, phase = "reconcile", change = () => {}, outcome = "fill",
  pairs = [SYMBOL], maxOpenPairs = 8, onVerdict = () => {},
} = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "wh-entry-booking-")));
  t.after(() => {
    resetHolds();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dataFile = join(dir, "liqhunter.json");
  const path = dealBookPath(dataFile, CONTEXT, botId);
  const ledger = join(dir, "pending-submits.json");
  const scope = { dataFile, context: CONTEXT, botId };
  const log = [], effects = [];
  fs.writeFileSync(dataFile, "{}\n");
  holdSubmit(dataFile, { slot: "unrelated-fixture-slot", clientId: "other", symbol: "XRPUSDT", kind: "mo", at: TIME });
  const holdBytes = fs.readFileSync(ledger);
  function write(document) {
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, JSON.stringify(document) + "\n");
  }
  if (seed) write(initialBook());
  const read = () => JSON.parse(fs.readFileSync(path, "utf8"));
  const settings = { contexts: { [CONTEXT]: {
    entry: { manualPairs: pairs, pairMode: "manual", entrySizeUsd: 50, maxOpenPairs, maxPerSide: 8 },
  } } };
  async function close(symbol) {
    const body = JSON.stringify({ ctx: CONTEXT, dealId: symbol });
    const request = new Request("http://127.0.0.1/api/deals/close", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });
    const config = { mode: "loopback", dataFile };
    const gate = runGates(request, config, body);
    assert.equal(gate.kind, "pass");
    const response = await dispatch(gate.ctx, { config, settings });
    assert.equal(response.status, 200, response.body);
    assert.equal(JSON.parse(response.body).ok, true);
    return read();
  }
  const h = { read, write, close, path, settings, log, effects, dataFile };
  async function wait(at) {
    if (at === phase) await change(h);
  }
  const execution = {
    async recoverPositionEntry() { return null; },
    venue() {
      return {
        venue: "fixture",
        async instruments() {
          await wait("catalogue");
          return pairs.map((symbol) => ({ symbol, market: "futures" }));
        },
        async marketRules() {
          await wait("rules");
          return null;
        },
      };
    },
    async plan() {
      await wait("plan");
      return {};
    },
    async submitPositionEntry(context, market, _plan, terms, book, beforeSend) {
      const state = await this.submit(null, null, null, { beforeSend });
      if (state.reconciliation.state.filledBase === 0) throw new Error("fixture remains unfilled");
      const receipt = { context, market, botId: BOT, venue: "fixture", symbol: SYMBOL, leg: "long",
        terms, clientId: CLIENT, orderId: ORDER, fill: { base: 0.5, quote: 50, avgPrice: 100 } };
      try {
        return { receipt, booking: book(receipt), cleanupPending: false };
      } catch (error) {
        throw new PositionEntryUnbooked(receipt, error);
      }
    },
    async submit(_account, _ticket, _plan, options) {
      await wait("callback");
      options.beforeSend();
      effects.push("synthetic-send");
      await wait("reconcile");
      if (outcome === "refused") throw new Error("fixture refused");
      return {
        orderId: ORDER, clientId: CLIENT,
        reconciliation: { state: { filledBase: outcome === "empty" ? 0 : 0.5, filledQuote: 50, avgPrice: 100 } },
      };
    },
  };
  const signal = { source: "bybit-usdt", symbol: SYMBOL, side: "long", sizeUsd: 50, price: 100, ts: TIME };
  const deps = {
    ...scope, settings, execution, now: () => TIME, monotonicNow: () => 8_000, claims: new PrintClaims(),
    log: (text) => log.push(text),
    engine: { async call() {
      await onVerdict(h);
      return { verdict: { kind: "enter", side: "long" } };
    } },
  };
  h.tick = (prints = [signal]) => runTick(deps, {
    watched: pairs, prints, marks: Object.fromEntries(pairs.map((symbol) => [symbol, 100])), bands: {},
  });
  h.signal = signal;
  h.checkOwnership = () => {
    assert.deepEqual(effects, ["synthetic-send"]);
    assert.deepEqual(fs.readFileSync(ledger), holdBytes);
    assert.equal(fs.readFileSync(dataFile, "utf8"), "{}\n");
  };
  h.restartRead = () => {
    const moduleUrl = new URL("../src/state/deals.ts", import.meta.url).href;
    const source = `import { readDealBook } from ${JSON.stringify(moduleUrl)};
      const book = readDealBook(...process.argv.slice(1));
      if (book.problems.length) throw new Error("restart could not read the book");
      console.log(JSON.stringify(book.document));`;
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", source, dataFile, CONTEXT, botId]));
  };
  return h;
}

for (const phase of WAITS) {
  test(`filled entry preserves a saved close during ${phase}`, async (t) => {
    let afterClose;
    const h = fixture(t, { phase, async change(state) { afterClose = await state.close("ETHUSDT"); } });
    const result = await h.tick();
    assert.equal(result.deals.length, 1);
    assert.equal(result.deals[0].symbol, SYMBOL);
    assert.equal(afterClose.realizedTotal, -22);
    assert.deepEqual(h.read(), { ...afterClose, open: [...afterClose.open, result.deals[0]] });
    assert.equal(h.read().lastNewEntryAt, TIME + 10);
    assert.deepEqual(h.restartRead(), h.read());
    h.checkOwnership();
  });
}

test("two acknowledged closes survive one reconciled fill", async (t) => {
  let afterCloses;
  const h = fixture(t, { async change(state) {
    await state.close("ETHUSDT");
    afterCloses = await state.close("SOLUSDT");
  } });
  const result = await h.tick();
  assert.equal(result.deals.length, 1);
  assert.deepEqual(afterCloses.closed.map(({ symbol }) => symbol), ["SOLUSDT", "ETHUSDT", SYMBOL]);
  assert.equal(afterCloses.realizedTotal, -47);
  assert.deepEqual(h.restartRead(), { ...afterCloses, open: [...afterCloses.open, result.deals[0]] });
  h.checkOwnership();
});

for (const outcome of ["empty", "refused"]) {
  test(`a saved close survives an ${outcome} fill outcome`, async (t) => {
    let afterClose;
    const h = fixture(t, { outcome, async change(state) { afterClose = await state.close("ETHUSDT"); } });
    assert.deepEqual((await h.tick()).deals, []);
    assert.deepEqual(h.restartRead(), afterClose);
    h.checkOwnership();
  });
}

test("proven initial and current absence permits a first book", async (t) => {
  const h = fixture(t, { seed: false });
  const result = await h.tick();
  assert.equal(result.deals.length, 1);
  assert.deepEqual(h.restartRead().open, result.deals);
  assert.equal(h.read().lastNewEntryAt, TIME);
  h.checkOwnership();
});

test("a book created during reconciliation retains the new distinct-symbol row", async (t) => {
  const current = initialBook();
  const h = fixture(t, { seed: false, change(state) { state.write(current); } });
  const result = await h.tick();
  assert.equal(result.deals.length, 1);
  assert.deepEqual(h.restartRead(), { ...current, open: [...current.open, result.deals[0]] });
  h.checkOwnership();
});

function assertUnbooked(result, h, reason) {
  assert.deepEqual(result.deals, []);
  assert.equal(result.attempts[0].stage, "fill");
  assert.match(result.attempts[0].reason, /filled but unbooked/);
  assert.ok(result.attempts[0].reason.includes(ORDER));
  assert.ok(result.attempts[0].reason.includes(CLIENT));
  assert.match(result.attempts[0].reason, reason);
  assert.ok(h.log.some((row) => row.includes(result.attempts[0].reason)));
  h.checkOwnership();
}

const conflicts = [
  ["competing symbol", /conflict/, (doc) => doc.open.push(openRow(" btcusdt "))],
  ["competing deal", /conflict/, (doc) => {
    doc.open.push({ ...openRow("DOGEUSDT"), dealId: SYMBOL });
  }],
  ["pending cleanup", /cleanup/, (doc) => doc.pendingDropCleanup.push("btcusdt#prior:short")],
  ["competing client identity", /conflict/, (doc) => {
    doc.open[0].state.openedWith = { clientId: CLIENT, orderId: "other-order", venue: "fixture" };
  }],
  ["competing order identity", /conflict/, (doc) => {
    const other = openRow(SYMBOL);
    other.state = { ...other.state, isOpen: false, openedWith: { clientId: "other-client", orderId: ORDER, venue: "fixture" } };
    other.dealId = "another-cycle";
    doc.open.push(other);
  }],
  ["a closed cycle of the same fill", /conflict/, (doc) => {
    doc.closed.push({ dealId: SYMBOL, symbol: SYMBOL, cycleId: SYMBOL + "@" + TIME });
  }],
];
for (const [name, expected, conflict] of conflicts) {
  test(`confirmed fill leaves ${name} intact`, async (t) => {
    let written;
    const h = fixture(t, { change(state) {
      const doc = state.read();
      conflict(doc);
      state.write(doc);
      written = fs.readFileSync(state.path);
    } });
    assertUnbooked(await h.tick(), h, expected);
    assert.deepEqual(fs.readFileSync(h.path), written);
    assert.deepEqual(h.restartRead(), h.read());
  });
}

test("the exact already booked fill is a no-op, including the book bytes", async (t) => {
  const sample = fixture(t, { seed: false });
  const [row] = (await sample.tick()).deals;
  let before;
  const h = fixture(t, { change(state) {
    const book = state.read();
    book.open.push(row);
    state.write(book);
    before = fs.readFileSync(state.path);
  } });
  const result = await h.tick();
  assert.deepEqual(result.deals, []);
  assert.equal(result.attempts[0].stage, "entered");
  assert.match(result.attempts[0].reason, /already booked/);
  assert.deepEqual(fs.readFileSync(h.path), before);
  h.checkOwnership();
});

for (const sameSymbol of [false, true]) {
  for (const exact of [false, true]) {
    const first = exact ? "already booked" : "newly booked";
    const second = sameSymbol ? "the closed symbol" : "another symbol";
    test(`a fill recorded as ${first} still counts when a distinct print arrives for ${second}`, async (t) => {
      const sample = fixture(t, { seed: false });
      const [row] = (await sample.tick()).deals;
      let verdicts = 0;
      let beforeSecond;
      let exactBytes;
      const h = fixture(t, {
        seed: false, pairs: [SYMBOL, "ETHUSDT"], maxOpenPairs: 2,
        change(state) {
          if (exact) {
            state.write({ open: [row], lastNewEntryAt: TIME });
            exactBytes = fs.readFileSync(state.path);
          }
        },
        async onVerdict(state) {
          if (++verdicts !== 2) return;
          if (exact) assert.deepEqual(fs.readFileSync(state.path), exactBytes);
          if (sameSymbol) await state.close(SYMBOL);
          beforeSecond = fs.readFileSync(state.path);
        },
      });
      const result = await h.tick([
        h.signal, { ...h.signal, symbol: sameSymbol ? SYMBOL : "ETHUSDT", sizeUsd: 51 },
      ]);
      assert.equal(verdicts, 2);
      assert.equal(result.attempts[0].stage, "entered");
      if (exact) assert.match(result.attempts[0].reason, /already booked/);
      assert.equal(result.attempts[1].stage, "gate-d");
      assert.equal(result.attempts[1].reason, sameSymbol ? "Entry already in flight" : "Max pairs open");
      assert.equal(result.deals.length, exact ? 0 : 1);
      h.checkOwnership();
      assert.deepEqual(fs.readFileSync(h.path), beforeSecond);
      assert.deepEqual(h.restartRead(), h.read());
    });
  }
}

for (const [name, fields, reason] of [
  ["an escaped duplicate history key", String.raw`"closed":[{"symbol":"OLD"}],"cl\u006fsed":[]`, /duplicate JSON key/],
  ["an escaped duplicate nested key", String.raw`"extra":[{"id":"saved","\u0069d":"other"}]`, /duplicate JSON key/],
  ["a rounded integer", '"extra":{"seq":9007199254740993}', /cannot be preserved/],
  ["a rounded decimal", '"extra":[0.1234567890123456789]', /cannot be preserved/],
  ["numeric overflow", '"extra":1e400', /cannot be preserved/],
  ["numeric underflow", '"extra":1e-400', /cannot be preserved/],
  ["negative zero", '"extra":-0', /cannot be preserved/],
  ["an object cleanup claim", '"pendingDropCleanup":[{"symbol":"BTCUSDT","side":"long"}]', /cleanup/],
  ["a null cleanup claim", '"pendingDropCleanup":["ETHUSDT:long",null]', /cleanup/],
  ["an empty cleanup claim", '"pendingDropCleanup":[":long"]', /cleanup/],
  ["invalid UTF-8", Buffer.from([0xff]), /valid JSON/],
]) {
  test(`a book with ${name} is left byte-for-byte intact after a confirmed fill`, async (t) => {
    const raw = typeof fields === "string" ? Buffer.from(`{${fields}}\n`) :
      Buffer.concat([Buffer.from('{"note":"'), fields, Buffer.from('"}\n')]);
    const h = fixture(t, { change(state) { fs.writeFileSync(state.path, raw); } });
    assertUnbooked(await h.tick(), h, reason);
    assert.deepEqual(fs.readFileSync(h.path), raw);
  });
}

test("valid legacy numbers, keys and string identities survive booking", async (t) => {
  const raw = String.raw`{"extra":[{"id":"9007199254740993","n":1.20},{"id":"peer","n":1e-6}],
    "pendingDropCleanup":["ETHUSDT#2:short"],"note":"A \"key\":1, \"key\":2; ] }"}`;
  const h = fixture(t, { change(state) { fs.writeFileSync(state.path, "\ufeff" + raw); } });
  const result = await h.tick();
  assert.equal(result.deals.length, 1);
  assert.deepEqual(h.restartRead(), { ...JSON.parse(raw), open: result.deals, lastNewEntryAt: TIME });
  h.checkOwnership();
});

test("a vanished book stays absent after a confirmed fill", async (t) => {
  const h = fixture(t, { change(state) { fs.unlinkSync(state.path); } });
  assertUnbooked(await h.tick(), h, /vanished/);
  assert.equal(fs.existsSync(h.path), false);
});

for (const [name, data] of [["bad JSON", "{"], ["bad row", '{"open":[false]}']]) {
  test(`a book with ${name} stays intact after a confirmed fill`, async (t) => {
    const h = fixture(t, { change(state) { fs.writeFileSync(state.path, data); } });
    assertUnbooked(await h.tick(), h, /could not be read/);
    assert.equal(fs.readFileSync(h.path, "utf8"), data);
  });
}

for (const failAt of ["readFileSync", "renameSync"]) {
  test(`a failed ${failAt} stays unbooked and does not trigger another send`, async (t) => {
    const original = fs[failAt];
    let faults = 0;
    const h = fixture(t, { change(state) {
      fs[failAt] = (path, ...args) => {
        const target = failAt === "readFileSync" ? path : args[0];
        if (target === state.path) {
          faults += 1;
          throw Object.assign(new Error("synthetic storage fault"), { code: "EACCES" });
        }
        return original(path, ...args);
      };
      syncBuiltinESMExports();
    } });
    const before = fs.readFileSync(h.path);
    let result;
    try {
      result = await h.tick([h.signal, { ...h.signal, ts: TIME - 1 }]);
    } finally {
      fs[failAt] = original;
      syncBuiltinESMExports();
    }
    assertUnbooked(result, h, /synthetic storage fault/);
    assert.equal(faults >= 1, true);
    assert.deepEqual(fs.readFileSync(h.path), before);
    assert.deepEqual((await h.tick()).attempts.map(({ stage }) => stage), ["duplicate"]);
    h.checkOwnership();
  });
}

test("an initial storage refusal does not masquerade as a first book", async (t) => {
  const h = fixture(t, { seed: false });
  const original = fs.readFileSync;
  fs.readFileSync = (path, ...args) => {
    if (path === h.path) throw Object.assign(new Error("synthetic initial read fault"), { code: "EACCES" });
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  let result;
  try {
    result = await h.tick();
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(result.deals, []);
  assert.deepEqual(result.attempts.map(({ stage }) => stage), ["gate-d"]);
  assert.deepEqual(h.effects, []);
  assert.equal(fs.existsSync(h.path), false);
});

test("a settings change after the send does not drop the confirmed fill", async (t) => {
  const h = fixture(t, { change(state) { delete state.settings.contexts[CONTEXT]; } });
  const result = await h.tick();
  assert.equal(result.deals.length, 1);
  assert.deepEqual(h.restartRead().open.at(-1), result.deals[0]);
  h.checkOwnership();
});
