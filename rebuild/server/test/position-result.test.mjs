import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ExecutionService, submitSlot } from "../src/execution/service.ts";
import { validPositionProgress } from "../src/execution/position-entry.ts";
import { ExecutionRefusal, VenueRefusal } from "../src/execution/types.ts";
import {
  armPositionResult, checkPositionResult, heldSubmit, holdSubmit, positionSlot, releaseSubmit, resetHolds, settlePositionResult,
} from "../src/execution/holds.ts";

const orderId = "original-order";
const slot = "synthetic-slot";
const exactFill = { base: 1, quote: 96, avgPrice: 96, execution: { base: "1", quote: "96" } };

function fixture(t, { venue = "binance", leg = "long" } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "cd-result-checkpoint-")));
  t.after(() => { resetHolds(); fs.rmSync(dir, { recursive: true, force: true }); });
  const dataFile = join(dir, "settings.json"), journal = join(dir, "pending-submits.json");
  const peer = holdSubmit(dataFile, { slot: "peer", clientId: "peer-client", at: 1, kind: "mo", symbol: "PEER" });
  const owner = holdSubmit(dataFile, { slot, clientId: "TR1-en-fixture-1", at: 1, kind: "en", symbol: "PAPERUSDT",
    positionEntry: { context: "env:futures", accountId: "env", market: "futures", venue, botId: "bot1",
      qty: 1, side: leg === "long" ? "buy" : "sell", leg, terms: { openedAt: 1, enteredOnPct: null, enteredOn: null,
        entrySizeUsd: 96, leverage: null, takerFeePct: 0.125, bookExisted: false } },
  });
  return { dataFile, journal, owner, peer };
}

function weexResultFixture(t, leg) {
  const result = fixture(t, { venue: "weex", leg });
  const { dataFile, owner } = result;
  const { side } = owner.positionEntry;
  const pinned = settlePositionResult(dataFile, armPositionResult(dataFile, owner, "submit"), { orderId });
  const weexOwnership = { source: "detail-client", symbol: owner.symbol, orderId, clientId: owner.clientId, side, leg };
  return { ...result, pinned, weexOwnership };
}

for (const leg of ["long", "short"]) {
  const progress = { observedBase: 0.81, observedBaseText: "0.810", observedQuoteText: "81.00" };
  for (const [name, supplied, roundedFinal] of [
    ["numeric base mismatch", { observedBase: 0.82 }],
    ["exact base-only mismatch", { observedBase: 0.81, observedBaseText: "0.810000000000000001" }],
    ["exact quote-only mismatch", { ...progress, observedQuoteText: "81.000000000000000001" }],
    ["exact pair mismatch", { observedBase: 0.82, observedBaseText: "0.82", observedQuoteText: "82" }],
    ["exact pair mismatch below numeric precision", {
      ...progress, observedBaseText: "0.810000000000000001", observedQuoteText: "81.000000000000000001",
    }],
    ["unproved exact base", { observedBase: 0.81, observedBaseText: "0.81" }, true],
    ["unproved exact pair", progress, true],
  ]) {
    test(`WEEX same read refuses ${name} for ${leg}`, (t) => {
      const { dataFile, journal, pinned, peer, weexOwnership } = weexResultFixture(t, leg);
      const checkpoint = armPositionResult(dataFile, pinned, "order-read");
      const fill = { base: 0.81, quote: 81, avgPrice: 100, weexOwnership };
      const exact = { ...fill, weexExecution: { base: "0.81", quote: "81", quoteSource: "supplied", average: "100" } };
      const before = fs.readFileSync(journal);
      assert.throws(() => settlePositionResult(dataFile, checkpoint, { fill: roundedFinal ? fill : exact, ...supplied }),
        /WEEX final and progress amounts disagree/);
      assert.deepEqual(fs.readFileSync(journal), before);
      assert.deepEqual(heldSubmit(dataFile, slot), checkpoint);
      assert.throws(() => checkPositionResult(dataFile, checkpoint), /result was lost/);
      const settled = settlePositionResult(dataFile, checkpoint, { fill: exact, ...progress });
      assert.equal(settled.token, checkpoint.token);
      assert.equal(settled.pendingResult, undefined);
      assert.deepEqual(settled.fill, exact);
      assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
    });
  }

  test(`WEEX corrected proof cannot settle against a changed token for ${leg}`, (t) => {
    const { dataFile, journal, pinned, peer, weexOwnership } = weexResultFixture(t, leg);
    const checkpoint = armPositionResult(dataFile, pinned, "order-read");
    const fill = { base: 0.81, quote: 81, avgPrice: 100, weexOwnership,
      weexExecution: { base: "0.81", quote: "81", quoteSource: "supplied", average: "100" } };
    assert.throws(() => settlePositionResult(dataFile, checkpoint, {
      fill, ...progress, observedQuoteText: "81.01",
    }), /WEEX final and progress amounts disagree/);
    const replacement = JSON.parse(fs.readFileSync(journal));
    replacement.submits[slot].token = "different-token";
    replacement.submits[slot].pendingResult.token = "different-token";
    fs.writeFileSync(journal, JSON.stringify(replacement));
    const changed = fs.readFileSync(journal);
    assert.throws(() => settlePositionResult(dataFile, checkpoint, { fill, ...progress }), /checkpoint changed/);
    assert.deepEqual(fs.readFileSync(journal), changed);
    assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
  });

  test(`WEEX joins matching derived final and progress after growth for ${leg}`, (t) => {
    const { dataFile, pinned, weexOwnership } = weexResultFixture(t, leg);
    const advanced = settlePositionResult(dataFile, armPositionResult(dataFile, pinned, "order-read"), {
      observedBase: 0.7, observedBaseText: "0.7", observedQuoteText: "67.2", weexOwnership,
    });
    assert.equal(advanced.fill, undefined);
    const fill = { base: 0.8, quote: 0.8 * 96, avgPrice: 96, weexOwnership,
      weexExecution: { base: "0.8", quote: "76.8", quoteSource: "derived", average: "96" } };
    const settled = settlePositionResult(dataFile, armPositionResult(dataFile, advanced, "order-read"), {
      fill, observedBase: 0.8, observedBaseText: "0.800", observedQuoteText: "76.80",
    });
    assert.equal(settled.pendingResult, undefined);
    assert.deepEqual(settled.fill, fill);
    assert.equal(settled.observedQuoteText, "76.80");
  });

  for (const [name, supplied] of [
    ["absent progress", {}],
    ["numeric-only progress", { observedBase: 0.81 }],
    ["exact base without quote", { observedBase: 0.81, observedBaseText: "0.810" }],
  ]) {
    test(`WEEX permits ${name} alongside a final for ${leg}`, (t) => {
      const { dataFile, journal, pinned, weexOwnership } = weexResultFixture(t, leg);
      const fill = { base: 0.81, quote: 81, avgPrice: 100, weexOwnership,
        weexExecution: { base: "0.81", quote: "81", quoteSource: "supplied", average: "100" } };
      const checkpoint = armPositionResult(dataFile, pinned, "order-read");
      assert.deepEqual(settlePositionResult(dataFile, checkpoint, { fill, ...supplied }).fill, fill);
      // An older journal can contain independently valid amounts from different observations.
      const document = JSON.parse(fs.readFileSync(journal));
      Object.assign(document.submits[slot], { observedBase: 0.82, observedBaseText: "0.82", observedQuoteText: "82" });
      fs.writeFileSync(journal, JSON.stringify(document));
      assert.deepEqual(heldSubmit(dataFile, slot), document.submits[slot]);
    });
  }

  for (const [name, priorBase, exactClient] of [
    ["absent", undefined, false],
    ["lower", 0.5, false],
    ["same", 0.8, false],
    ["lower with exact client receipt", 0.5, true],
  ]) {
    test(`WEEX checks retained terminal precision when ${leg} progress is ${name}`, (t) => {
      const { dataFile, journal, pinned, peer, weexOwnership } = weexResultFixture(t, leg);
      const rounded = { base: 0.8, quote: 80, avgPrice: 100, weexOwnership };
      const fill = { ...rounded, weexExecution: { base: "0.8", quote: "80", average: "100", quoteSource: "supplied" } };
      // Install the legacy stored shape. The end-to-end fixture separately uses the original writer.
      const document = JSON.parse(fs.readFileSync(journal));
      document.submits[slot] = {
        ...pinned, fill: rounded, clientFill: exactClient ? fill : { base: 0.8, quote: 80, avgPrice: 100, identityVerified: true },
        ...(priorBase === undefined ? {} : { observedBase: priorBase }),
      };
      fs.writeFileSync(journal, JSON.stringify(document));
      const checkpoint = armPositionResult(dataFile, heldSubmit(dataFile, slot), "order-read");
      const rec = { fill, observedBase: 0.8, observedBaseText: "0.80", observedQuoteText: "80.00" };
      if (exactClient) {
        const settled = settlePositionResult(dataFile, checkpoint, rec);
        assert.deepEqual(settled.fill, fill);
        assert.deepEqual(settled.clientFill, fill);
      } else {
        const before = fs.readFileSync(journal);
        assert.throws(() => settlePositionResult(dataFile, checkpoint, rec), /older WEEX terminal receipts lack exact/);
        assert.deepEqual(fs.readFileSync(journal), before);
        assert.deepEqual(heldSubmit(dataFile, slot), checkpoint);
        assert.throws(() => checkPositionResult(dataFile, checkpoint), /result was lost/);
        settlePositionResult(dataFile, checkpoint, {});
        assert.deepEqual(heldSubmit(dataFile, slot), document.submits[slot]);
      }
      assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
    });
  }
}

function withHooks(overrides, action) {
  const originals = Object.fromEntries(Object.keys(overrides).map((name) => [name, fs[name]]));
  for (const [name, hook] of Object.entries(overrides)) fs[name] = (...args) => hook(originals[name], ...args);
  syncBuiltinESMExports();
  try { return action(); } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }
}

function withFailedSaves(journal, action) {
  let attempts = 0;
  withHooks({
    renameSync(rename, from, to) {
      if (to === journal) {
        attempts++;
        throw Error("injected save failure");
      }
      return rename(from, to);
    },
  }, action);
  assert.equal(attempts, 2);
}

for (const [operation, proof] of [
  ["submit", { orderId }],
  ["client-read", { orderId, observedBase: 0.4 }],
  ["order-read", { fill: exactFill }],
]) {
  test(`retained ${operation} proposal settles against current peers without changing its result`, (t) => {
    const { dataFile, journal, owner, peer } = fixture(t);
    const before = operation === "order-read"
      ? settlePositionResult(dataFile, armPositionResult(dataFile, owner, "submit"), { orderId }) : owner;
    const checkpoint = armPositionResult(dataFile, before, operation);
    assert.deepEqual(heldSubmit(dataFile, slot), checkpoint);
    withFailedSaves(journal, () => assert.throws(() => settlePositionResult(dataFile, checkpoint, proof), /saved and verified/));
    const updatedPeer = holdSubmit(dataFile, { slot: "later-peer", clientId: "later-peer-client", at: 2, kind: "mo", symbol: "OTHER" });
    assert.throws(() => releaseSubmit(dataFile, checkpoint), /reservation changed/);
    const recovered = checkPositionResult(dataFile, checkpoint);
    assert.equal(recovered.pendingResult, undefined);
    assert.deepEqual(recovered, { ...before, ...proof });
    assert.deepEqual(heldSubmit(dataFile, slot), recovered);
    assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
    assert.deepEqual(heldSubmit(dataFile, updatedPeer.slot), updatedPeer);
  });
}

test("a vanished in-memory proposal leaves its exact slot blocked after restart", (t) => {
  const { dataFile, journal, owner } = fixture(t);
  const checkpoint = armPositionResult(dataFile, owner, "submit");
  withFailedSaves(journal, () => assert.throws(() => settlePositionResult(dataFile, checkpoint, { orderId })));
  resetHolds(); // A newly booted process has no unsaved acknowledgement.
  const stored = heldSubmit(dataFile, slot);
  assert.deepEqual(stored, checkpoint);
  assert.throws(() => checkPositionResult(dataFile, stored), /previous submit result was lost/);
  assert.throws(() => armPositionResult(dataFile, stored, "client-read"), /cannot be armed/);
});

test("a retained proposal refuses a different checkpoint without changing the disk", (t) => {
  const { dataFile, journal, owner } = fixture(t);
  const checkpoint = armPositionResult(dataFile, owner, "client-read");
  withFailedSaves(journal, () => assert.throws(() => settlePositionResult(dataFile, checkpoint, { orderId })));
  const document = JSON.parse(fs.readFileSync(journal, "utf8"));
  document.submits[slot].pendingResult.id = "different-valid-checkpoint";
  const bytes = JSON.stringify(document);
  fs.writeFileSync(journal, bytes);
  assert.throws(() => checkPositionResult(dataFile, heldSubmit(dataFile, slot)), /checkpoint changed/);
  assert.equal(fs.readFileSync(journal, "utf8"), bytes);
});

test("a committed result is recognized after failed post-rename verification without writing again", (t) => {
  const { dataFile, journal, owner } = fixture(t);
  const checkpoint = armPositionResult(dataFile, owner, "submit");
  let renamed = 0, failed = false;
  const result = withHooks({
    renameSync(rename, from, to) {
      if (to === journal) renamed++;
      return rename(from, to);
    },
    readFileSync(read, path, ...args) {
      if (path === journal && renamed && !failed) {
        failed = true;
        throw Error("injected readback error after rename");
      }
      return read(path, ...args);
    },
  }, () => settlePositionResult(dataFile, checkpoint, { orderId }));
  assert.equal(failed, true);
  assert.equal(renamed, 1);
  assert.equal(result.orderId, orderId);
  assert.deepEqual(checkPositionResult(dataFile, result), result);
});

test("a completed ambiguous submit can proceed to a distinct client lookup checkpoint", (t) => {
  const { dataFile, owner } = fixture(t);
  const acknowledgedUnknown = settlePositionResult(dataFile, armPositionResult(dataFile, owner, "submit"), {});
  assert.deepEqual(acknowledgedUnknown, owner);
  assert.equal(armPositionResult(dataFile, acknowledgedUnknown, "client-read").pendingResult.operation, "client-read");
});

test("a structurally invalid proposed position result never replaces the peer-readable journal", (t) => {
  const { dataFile, journal, owner, peer } = fixture(t);
  const pinned = settlePositionResult(dataFile, armPositionResult(dataFile, owner, "submit"), { orderId });
  const pending = armPositionResult(dataFile, pinned, "order-read");
  const bytes = fs.readFileSync(journal);
  let replacements = 0;
  withHooks({
    renameSync(rename, from, to) {
      if (to === journal) replacements++;
      return rename(from, to);
    },
  }, () => {
    const fill = { ...exactFill, base: 2, quote: 192, execution: { base: "2", quote: "192" } };
    assert.throws(() => settlePositionResult(dataFile, pending, { fill }), /invalid ownership or fill evidence/);
  });
  assert.equal(replacements, 0);
  assert.deepEqual(fs.readFileSync(journal), bytes);
  assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
  assert.deepEqual(heldSubmit(dataFile, slot), pending);
});

test("a separately proven pinned terminal can repair obsolete higher partial progress", (t) => {
  const { dataFile, journal, owner, peer } = fixture(t);
  const clientFill = { base: 0.8, quote: 76.8, avgPrice: 96 };
  const proven = { ...clientFill, execution: { base: "0.8", quote: "76.80" } };
  const pinned = settlePositionResult(dataFile, armPositionResult(dataFile, owner, "client-read"), { orderId, clientFill });
  const poisoned = settlePositionResult(dataFile, armPositionResult(dataFile, pinned, "order-read"), {
    observedBase: 0.9, observedBaseText: "0.9", observedQuoteText: "86.40",
  });
  const pending = armPositionResult(dataFile, poisoned, "order-read");
  const before = fs.readFileSync(journal);
  assert.throws(() => settlePositionResult(dataFile, pending, {
    fill: { ...exactFill, base: 0.7, quote: 67.2, execution: { base: "0.7", quote: "67.2" } },
    observedBase: 0.7, observedBaseText: "0.7", observedQuoteText: "67.2",
  }), /original submission reservation changed/);
  assert.deepEqual(fs.readFileSync(journal), before);
  const fixed = settlePositionResult(dataFile, pending, {
    fill: proven, observedBase: 0.8, observedBaseText: "0.8", observedQuoteText: "76.80",
  });
  assert.deepEqual(fixed.clientFill, clientFill);
  assert.deepEqual(fixed.fill, proven);
  assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
});

for (const operation of ["submit", "client-read", "order-read"]) {
  test(`a landed ${operation} arm can be verified once before anything dispatches`, (t) => {
    const { dataFile, journal, owner } = fixture(t);
    const before = operation === "order-read"
      ? settlePositionResult(dataFile, armPositionResult(dataFile, owner, "submit"), { orderId }) : owner;
    let writes = 0;
    let checked = 0;
    const after = withHooks({
      renameSync(rename, from, to) {
        const result = rename(from, to);
        if (to === journal && ++writes === 1) throw Error("rename landed before error");
        return result;
      },
    }, () => armPositionResult(dataFile, before, operation, operation === "submit" ? () => { checked++; } : undefined));
    assert.equal(writes, 1);
    assert.equal(checked, operation === "submit" ? 1 : 0);
    assert.deepEqual(positionSlot(dataFile, slot), after);
    resetHolds();
    assert.throws(() => checkPositionResult(dataFile, heldSubmit(dataFile, slot)), /previous .* result was lost/);
  });

  test(`an untouched failed ${operation} arm leaves the exact prior record`, (t) => {
    const { dataFile, journal, owner } = fixture(t);
    const before = operation === "order-read"
      ? settlePositionResult(dataFile, armPositionResult(dataFile, owner, "submit"), { orderId }) : owner;
    const bytes = fs.readFileSync(journal);
    withHooks({ renameSync(rename, from, to) {
      if (to === journal) throw Error("pre-replacement failure");
      return rename(from, to);
    } }, () => assert.throws(() => armPositionResult(dataFile, before, operation),
      operation === "submit" ? /reservation was unchanged/ : /exact checkpoint was not verified/));
    assert.deepEqual(fs.readFileSync(journal), bytes);
  });
}

test("a readable, settled definite release retires only its own in-memory proposal", (t) => {
  const { dataFile, journal, owner, peer } = fixture(t);
  const armed = armPositionResult(dataFile, owner, "submit");
  let failedReads = 0;
  let renamed = false;
  withHooks({
    renameSync(rename, from, to) {
      const result = rename(from, to);
      if (to === journal) renamed = true;
      return result;
    },
    readFileSync(read, path, ...args) {
      if (path === journal && renamed && failedReads < 2) { failedReads++; throw Error("failed verification"); }
      return read(path, ...args);
    },
  }, () => assert.throws(() => settlePositionResult(dataFile, armed, null), /cannot be read/));
  assert.equal(failedReads, 2);
  assert.equal(positionSlot(dataFile, slot), null);
  const { token, pendingResult, ...rest } = armed;
  const later = holdSubmit(dataFile, { ...rest, clientId: "TR1-en-fixture-2" });
  const ack = settlePositionResult(dataFile, armPositionResult(dataFile, later, "submit"), { orderId });
  assert.equal(positionSlot(dataFile, slot).token, ack.token);
  assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
});

for (const clientId of ["TR1-en-fixture-1", "TR1-en-fixture-2"]) {
  for (const check of ["slot", "replacement", "stale"]) {
    test(`a retained release lets the distinct durable owner continue through ${check} (${clientId})`, (t) => {
      const { dataFile, journal, owner, peer } = fixture(t);
      const armed = armPositionResult(dataFile, owner, "submit");
      withFailedSaves(journal, () => assert.throws(() => settlePositionResult(dataFile, armed, null), /saved and verified/));
      const document = JSON.parse(fs.readFileSync(journal, "utf8"));
      const replacement = { ...owner, token: "different-durable-token", clientId, orderId, observedBase: 0.4 };
      document.submits[slot] = replacement;
      const bytes = JSON.stringify(document);
      fs.writeFileSync(journal, bytes);
      if (check === "slot") assert.deepEqual(positionSlot(dataFile, slot), replacement);
      if (check === "replacement") assert.deepEqual(checkPositionResult(dataFile, replacement), replacement);
      if (check === "stale") assert.throws(() => checkPositionResult(dataFile, armed), /original position result owner changed/);
      assert.equal(fs.readFileSync(journal, "utf8"), bytes);
      assert.deepEqual(checkPositionResult(dataFile, replacement), replacement);
      assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
      const reading = armPositionResult(dataFile, replacement, "order-read");
      assert.deepEqual(settlePositionResult(dataFile, reading, { fill: exactFill }).fill, exactFill);
    });
  }
}

for (const kind of ["same token", "no token", "unreadable"]) {
  test(`a retained release refuses the uncertain ${kind} replacement`, (t) => {
    const { dataFile, journal, owner } = fixture(t);
    const armed = armPositionResult(dataFile, owner, "submit");
    withFailedSaves(journal, () => assert.throws(() => settlePositionResult(dataFile, armed, null), /saved and verified/));
    const document = JSON.parse(fs.readFileSync(journal, "utf8"));
    const row = document.submits[slot];
    if (kind === "same token") row.positionEntry.terms.entrySizeUsd = 97;
    if (kind === "no token") document.submits[slot] = { clientId: "legacy-peer" };
    const bytes = kind === "unreadable" ? "{broken" : JSON.stringify(document);
    fs.writeFileSync(journal, bytes);
    const reason = /checkpoint changed|no verifiable owner token|journal cannot be read/;
    assert.throws(() => positionSlot(dataFile, slot), reason);
    assert.throws(() => checkPositionResult(dataFile, armed), reason);
    assert.equal(fs.readFileSync(journal, "utf8"), bytes);
  });
}

test("an unsafe writer sidecar refuses without creating the journal", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "cd-unavailable-writer-")));
  t.after(() => { resetHolds(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(join(dir, "pending-submits.json.writer.sqlite"));
  assert.throws(() => holdSubmit(join(dir, "settings.json"), {
    slot, clientId: "inert-client", symbol: "PAPERUSDT", kind: "mo", at: 1,
  }), /writer is busy or unavailable/);
  assert.equal(fs.existsSync(join(dir, "pending-submits.json")), false);
});

test("a recovered arm rejects a stale send callback and unarms only the exact owned marker", (t) => {
  const { dataFile, journal, owner, peer } = fixture(t);
  let landed = false;
  withHooks({
    renameSync(rename, from, to) {
      const result = rename(from, to);
      if (to === journal && !landed) { landed = true; throw Error("rename landed before error"); }
      return result;
    },
  }, () => assert.throws(() => armPositionResult(dataFile, owner, "submit", () => { throw Error("stale signal"); }), /stale signal/));
  assert.deepEqual(positionSlot(dataFile, slot), owner);
  assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
});

test("exact progress accepts equality and two-sided growth, and legacy progress supplies only its base", () => {
  for (const [base, quote] of [["0.30", "28.80"], ["1", "90"]]) {
    assert.equal(validPositionProgress("0.3", "28.8", base, quote), true);
  }
  for (const [base, quote] of [["0.3", "30"], ["0.6", "28.8"], ["1", "28"], ["0.3", "28.800000000000000001"]]) {
    assert.equal(validPositionProgress("0.3", "28.8", base, quote), false);
  }
  assert.equal(validPositionProgress("0.3", undefined, "0.3", "30"), true);
  assert.equal(validPositionProgress("0.3", undefined, "0.299", "30"), false);
});

for (const venue of ["binance", "bitget"]) {
  test(`a ${venue} cached fill that contradicts an earlier exact pair leaves the original hold and its peer intact`, async (t) => {
    const { dataFile, journal, owner, peer } = fixture(t);
    const originalSlot = submitSlot("env", "ticket", owner.symbol, "ticket");
    const document = JSON.parse(fs.readFileSync(journal, "utf8"));
    const old = document.submits[slot];
    delete document.submits[slot];
    document.submits[originalSlot] = {
      ...old, slot: originalSlot, orderId, positionEntry: { ...old.positionEntry, venue },
      observedBase: 0.3, observedBaseText: "0.3", observedQuoteText: "28.8",
      fill: { base: 0.3, quote: 30, avgPrice: 100, execution: { base: "0.3", quote: "30", average: "100" } },
    };
    const bytes = JSON.stringify(document);
    fs.writeFileSync(journal, bytes);
    const deny = () => assert.fail("a contradictory cache should not read or book another amount");
    const execution = new ExecutionService({ dataFile, accounts: { find: deny }, fetch: deny, env: {}, now: () => 1 });
    execution.venue = () => ({ venue, instruments: deny, getOrder: deny });
    await assert.rejects(execution.recoverPositionEntry("env:futures", owner.symbol, deny), /saved fill contradicts/);
    assert.equal(fs.readFileSync(journal, "utf8"), bytes);
    assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
  });
}

test("a proven absent first submit arm performs no order read and a later independent client can enter", async (t) => {
  const { dataFile, journal, owner, peer } = fixture(t);
  const original = owner.positionEntry;
  const activeSlot = submitSlot("env", "ticket", owner.symbol, "ticket");
  const sends = [], reads = [], books = [];
  const service = new ExecutionService({ dataFile, accounts: {}, env: {}, now: () => 1 });
  service.venue = () => ({
    venue: "binance",
    async placeOrder(request) {
      request.beforeSend();
      sends.push(request.clientId);
      return { orderId };
    },
    async getOrderByClientId() { assert.fail("a proven no-send reached client lookup"); },
    async getOrder(symbol, id) {
      reads.push([symbol, id]);
      return { status: "filled", filledBase: 1, filledQuote: 96, avgPrice: 96, positionExecution: exactFill.execution };
    },
  });
  const plan = { ...original, accountId: "env", symbol: owner.symbol, positionSide: original.leg,
    clientId: "TR1-en-fixture-1", type: "market", price: null };
  const book = (receipt) => { books.push(receipt.clientId); return "booked"; };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === journal && JSON.parse(fs.readFileSync(from, "utf8")).submits[activeSlot]?.pendingResult?.operation === "submit") {
      throw Error("the first arm replacement never happened");
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(service.submitPositionEntry(original.context, original.market, plan, original.terms, book, () => {}),
      /Order was not dispatched/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(heldSubmit(dataFile, activeSlot), null);
  assert.deepEqual([sends, reads, books], [[], [], []]);
  const next = { ...plan, clientId: "TR1-en-fixture-2" };
  await service.submitPositionEntry(original.context, original.market, next, original.terms, book, () => {});
  assert.deepEqual(sends, [next.clientId]);
  assert.deepEqual(reads, [[owner.symbol, orderId]]);
  assert.deepEqual(books, [next.clientId]);
  assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
});

for (const side of ["long", "short"]) {
  for (const mode of ["final-read", "undo-before", "undo-landed", "release-readback", "changed-token", "changed-terms",
    "wrong-marker", "unreadable", "guard-passed"]) {
    test(`${side} first submit: ${mode} only releases an exactly proven unused reservation`, async (t) => {
      const { dataFile, journal, owner, peer } = fixture(t);
      const initial = { ...owner.positionEntry, leg: side, side: side === "long" ? "buy" : "sell" };
      const activeSlot = submitSlot("env", "ticket", owner.symbol, "ticket");
      const oldClient = "TR1-en-first-1", laterClient = "TR1-en-next-2";
      const sends = [], reads = [], books = [];
      const laterPeer = { clientId: "late-peer", symbol: "ANOTHER", at: 3 };
      let guardCount = 0, landed = false, rollbackFault = false, checked = false;
      let failureRead = false, original, marker, replacement;
      const read = fs.readFileSync, rename = fs.renameSync;
      const journalData = () => JSON.parse(read(journal, "utf8"));
      const policyRefused = mode.startsWith("undo-");
      const clears = ["final-read", "undo-before", "undo-landed", "release-readback"].includes(mode);
      const call = new ExecutionService({ dataFile, accounts: {}, env: {}, now: () => 1 });
      call.venue = () => ({
        venue: "binance",
        async placeOrder(request) {
          try {
            request.beforeSend();
          } catch (error) {
            if (mode === "undo-landed") assert.throws(request.beforeSend, /fixture policy revoked/);
            if (mode === "wrong-marker") assert.throws(request.beforeSend, /Reservation cleanup pending/);
            throw error;
          }
          sends.push(request.clientId);
          if (mode === "guard-passed" && request.clientId === oldClient) {
            replacement = journalData().submits[activeSlot];
            assert.equal(replacement.pendingResult.operation, "submit");
            assert.deepEqual(replacement.positionEntry.terms, initial.terms);
            request.beforeSend();
          }
          return { orderId };
        },
        async getOrderByClientId() { assert.fail("a failed guard must not use client lookup"); },
        async getOrder(symbol, id) {
          reads.push([symbol, id]);
          return { status: "filled", filledBase: 1, filledQuote: 96, avgPrice: 96, positionExecution: exactFill.execution };
        },
      });
      const submit = (clientId, guard) => call.submitPositionEntry(initial.context, initial.market, {
        ...initial, positionSide: side, symbol: owner.symbol, clientId, type: "market", price: null,
      }, initial.terms, (receipt) => { books.push(receipt); return "booked"; }, guard);
      fs.renameSync = (from, to) => {
        if (to !== journal || mode === "guard-passed") return rename(from, to);
        const next = JSON.parse(read(from, "utf8")).submits[activeSlot];
        if (!landed && next?.pendingResult?.operation === "submit") {
          original = journalData().submits[activeSlot];
          marker = next;
          landed = true;
          rename(from, to);
          throw Error("first checkpoint replacement reported an error after landing");
        }
        if (landed && policyRefused && !rollbackFault && next && !next.pendingResult) {
          rollbackFault = true;
          assert.deepEqual(next, original);
          if (mode === "undo-landed") rename(from, to);
          throw Error("fixture rollback replacement failure");
        }
        if (mode === "release-readback" && !next) {
          rename(from, to);
          failureRead = true;
          return;
        }
        return rename(from, to);
      };
      fs.readFileSync = (path, ...args) => {
        if (path === journal && checked && mode === "unreadable") throw Error("persistent read failure");
        if (path === journal && failureRead) {
          failureRead = false;
          throw Error("final verification read failure");
        }
        return read(path, ...args);
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(submit(oldClient, () => {
          if (++guardCount !== 2) return;
          if (mode === "guard-passed") throw Error("approval revoked after an earlier guard passed");
          assert.deepEqual(journalData().submits[activeSlot], marker);
          assert.deepEqual({ ...marker, pendingResult: undefined }, { ...original, pendingResult: undefined });
          assert.deepEqual(original.positionEntry.terms, initial.terms);
          const document = journalData();
          document.submits.later = laterPeer;
          if (mode === "changed-token") document.submits[activeSlot].token = document.submits[activeSlot].pendingResult.token = "another-token";
          if (mode === "changed-terms") document.submits[activeSlot].positionEntry.terms.entrySizeUsd = 97;
          if (mode === "wrong-marker") document.submits[activeSlot].pendingResult.id = "different-marker";
          replacement = document.submits[activeSlot];
          fs.writeFileSync(journal, JSON.stringify(document));
          checked = true;
          if (policyRefused) throw Error("fixture policy revoked");
          failureRead = true;
        }), policyRefused ? /fixture policy revoked.*Order was not dispatched/ :
          clears || mode === "changed-token" ? /Order was not dispatched/ : /reservation retained|cleanup pending/);
      } finally {
        fs.renameSync = rename;
        fs.readFileSync = read;
        syncBuiltinESMExports();
      }
      assert.equal(guardCount, 2);
      assert.equal(rollbackFault, policyRefused);
      assert.deepEqual(sends, mode === "guard-passed" ? [oldClient] : []);
      assert.deepEqual([reads, books], [[], []]);
      assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
      if (mode !== "guard-passed") assert.deepEqual(journalData().submits.later, laterPeer);
      if (clears || mode === "unreadable") {
        if (mode === "unreadable") assert.deepEqual(journalData().submits[activeSlot], replacement);
        else assert.equal(heldSubmit(dataFile, activeSlot), null);
        if (mode === "final-read") resetHolds();
        await submit(laterClient, () => {});
        assert.deepEqual(sends, [laterClient]);
        assert.deepEqual(reads, [[owner.symbol, orderId]]);
        assert.deepEqual(books.map(receipt => [receipt.clientId, receipt.leg, receipt.terms]), [[laterClient, side, initial.terms]]);
      } else {
        assert.deepEqual(journalData().submits[activeSlot], replacement);
        await assert.rejects(submit(laterClient, () => {}), /slot is held|original position result checkpoint changed/);
        assert.deepEqual([reads, books], [[], []]);
      }
      assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
    });
  }
}

for (const mode of ["first policy", "rechecked policy", "typed local adapter", "unknown adapter"]) {
  for (const admission of ["direct", "recovery"]) {
    test(`a busy journal preserves the ${mode} boundary through ${admission}`, async (t) => {
      const { dataFile, journal, owner, peer } = fixture(t);
      const context = owner.positionEntry.context;
      const active = submitSlot("env", "ticket", owner.symbol, "ticket");
      const first = "TR1-en-original-1", next = "TR1-en-later-2";
      const unknown = mode === "unknown adapter";
      const adapterRefusal = mode.endsWith("adapter");
      const sends = [], lookups = [], booked = [];
      let writer, guardCalls = 0, failedArm = false;
      const lock = () => {
        writer = new DatabaseSync(journal + ".writer.sqlite");
        writer.exec("BEGIN IMMEDIATE");
      };
      t.after(() => writer?.close());
      const exec = new ExecutionService({ dataFile, env: {}, accounts: {}, now: () => 1 });
      exec.venue = () => ({ venue: "binance", instruments: async () => [{ symbol: owner.symbol, market: "futures" }],
        async placeOrder(request) {
          if (request.clientId === first && adapterRefusal) {
            lock();
            throw unknown ? new Error("fixture lost result") : new VenueRefusal("fixture local sizing refusal");
          }
          try { request.beforeSend(); } catch (error) {
            assert.throws(request.beforeSend, /fixture policy refused/);
            throw error;
          }
          sends.push(request.clientId);
          return { orderId };
        },
        async getOrderByClientId(_symbol, client) { lookups.push(client); return null; },
        async getOrder() {
          return { status: "filled", orderQty: 1, filledBase: 1, filledQuote: 96, avgPrice: 96, positionExecution: exactFill.execution };
        },
      });
      const submit = (clientId, guard = () => {}) => exec.submitPositionEntry(context, "futures", {
        ...owner.positionEntry, clientId, symbol: owner.symbol, positionSide: owner.positionEntry.leg, price: null, type: "market",
      }, owner.positionEntry.terms, (receipt) => { booked.push(receipt.clientId); return "booked"; }, guard);
      const recover = () => exec.recoverPositionEntry(context, owner.symbol, () => assert.fail("the original must not book"));
      const rename = fs.renameSync;
      if (mode === "rechecked policy") {
        fs.renameSync = (from, to) => {
          if (to === journal && !failedArm && JSON.parse(fs.readFileSync(from, "utf8")).submits[active]?.pendingResult) {
            failedArm = true;
            rename(from, to);
            throw Error("first checkpoint landed before an error");
          }
          return rename(from, to);
        };
        syncBuiltinESMExports();
      }
      try {
        const busy = unknown ? (error) => /writer is busy/.test(error.cause?.message) : /writer is busy/;
        await assert.rejects(submit(first, () => {
          guardCalls++;
          if (mode === "first policy" || guardCalls === 2) {
            lock();
            throw new ExecutionRefusal(409, "fixture policy refused");
          }
        }), unknown ? busy : /fixture (?:policy refused|local sizing refusal).*cleanup pending/);
        const held = heldSubmit(dataFile, active);
        assert.equal(held.clientId, first);
        assert.equal(held.pendingResult?.operation, mode === "rechecked policy" ? "submit" : undefined);
        for (let attempt = 0; attempt < 2; attempt++) {
          await assert.rejects(unknown ? recover() : admission === "recovery" ? recover() : submit(next), busy);
          assert.deepEqual(heldSubmit(dataFile, active), held);
        }
        assert.deepEqual([sends, lookups, booked], [[], [], []]);
      } finally {
        fs.renameSync = rename;
        syncBuiltinESMExports();
        writer?.close();
        writer = undefined;
      }
      if (unknown) {
        await assert.rejects(recover(), /awaiting exchange truth/);
        assert.deepEqual(lookups, [first]);
        await assert.rejects(submit(next), /slot is held/);
        assert.deepEqual([sends, booked], [[], []]);
      } else {
        if (admission === "recovery") assert.equal(await recover(), null);
        await submit(next);
        assert.deepEqual([sends, lookups, booked], [[next], [], [next]]);
      }
      assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
    });
  }
}

test("an unsaved legacy precision conflict cannot be bypassed after a process loses the exact result", (t) => {
  const { dataFile, journal, owner, peer } = fixture(t);
  const clientFill = { base: 0.8, quote: 76.8, avgPrice: 96 };
  const pinned = settlePositionResult(dataFile, armPositionResult(dataFile, owner, "client-read"), { orderId, clientFill });
  const checkpoint = armPositionResult(dataFile, pinned, "order-read");
  const exactRead = { ...clientFill, execution: { base: "0.800000000000000001", quote: "76.800000000000000096", average: "96" } };
  const result = { legacyPrecision: { orderId, clientId: owner.clientId, exactRead } };
  withFailedSaves(journal, () => assert.throws(() => settlePositionResult(dataFile, checkpoint, result), /saved and verified/));
  resetHolds();
  assert.throws(() => checkPositionResult(dataFile, heldSubmit(dataFile, slot)), /previous order-read result was lost/);
  assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
  assert.deepEqual(heldSubmit(dataFile, slot), checkpoint);
});

test("a live retry preserves the exact conflicting amount instead of reading a replacement", (t) => {
  const { dataFile, journal, owner, peer } = fixture(t);
  const clientFill = { base: 0.8, quote: 76.8, avgPrice: 96 };
  const pinned = settlePositionResult(dataFile, armPositionResult(dataFile, owner, "client-read"), { orderId, clientFill });
  const checkpoint = armPositionResult(dataFile, pinned, "order-read");
  const exactRead = { ...clientFill, execution: { base: "0.800000000000000001", quote: "76.800000000000000096", average: "96" } };
  const legacyPrecision = { orderId, clientId: owner.clientId, exactRead };
  assert.throws(() => settlePositionResult(dataFile, checkpoint, { legacyPrecision: { ...legacyPrecision, orderId: "unrelated" } }),
    /original submission reservation changed/);
  withFailedSaves(journal, () => assert.throws(() => settlePositionResult(dataFile, checkpoint, { legacyPrecision })));
  const verified = checkPositionResult(dataFile, checkpoint);
  assert.deepEqual(verified.legacyPrecision, legacyPrecision);
  assert.deepEqual(verified.clientFill, clientFill);
  assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
});

for (const shape of ["client", "pinned", "both"]) {
  for (const exactFloor of [false, true]) {
    test(`a lower Binance decimal ${exactFloor ? "respects exact progress" : "persists a normalized collision"} with ${shape} evidence`, async (t) => {
      const { dataFile, journal, owner, peer } = fixture(t);
      const active = submitSlot("env", "ticket", owner.symbol, "ticket");
      const document = JSON.parse(fs.readFileSync(journal, "utf8"));
      const legacy = { base: 0.8, quote: 80, avgPrice: 100 };
      const original = { ...owner, slot: active, orderId, observedBase: 0.8,
        ...(exactFloor ? { observedBaseText: "0.8", observedQuoteText: "80" } : {}),
        ...(shape !== "pinned" ? { clientFill: legacy } : {}),
        ...(shape !== "client" ? { fill: legacy } : {}) };
      document.submits[active] = original;
      fs.writeFileSync(journal, JSON.stringify(document));
      const exact = { base: "0.799999999999999999", quote: "79.999999999999999900", average: "100" };
      const seen = [];
      const deny = () => assert.fail("fixture performed an unexpected lookup or send");
      const service = () => {
        const execution = new ExecutionService({ dataFile, env: {}, accounts: { find: deny }, fetch: deny, now: () => 1 });
        execution.venue = () => ({ venue: "binance", placeOrder: deny, getOrderByClientId: deny,
          instruments: async () => [{ symbol: owner.symbol, market: "futures" }],
          async getOrder(symbol, id, originalRead) {
            assert.deepEqual([symbol, id, originalRead.clientId, originalRead.leg, originalRead.requireLeg],
              [owner.symbol, orderId, owner.clientId, owner.positionEntry.leg, true]);
            seen.push(id);
            return { status: "filled", orderQty: 1, filledBase: 0.8, filledQuote: 80, avgPrice: 100,
              positionExecution: seen.length === 1 ? exact : { base: "0.8", quote: "80", average: "100" } };
          } });
        return execution;
      };
      await assert.rejects(service().recoverPositionEntry("env:futures", owner.symbol, deny), /retained/i);
      const conflict = heldSubmit(dataFile, active);
      assert.deepEqual(conflict.clientFill, original.clientFill);
      assert.deepEqual(conflict.fill, original.fill);
      assert.deepEqual(conflict.legacyPrecision?.exactRead.execution, exactFloor ? undefined : exact);
      assert.deepEqual(heldSubmit(dataFile, peer.slot), peer);
      resetHolds();
      if (exactFloor) {
        assert.equal((await service().recoverPositionEntry("env:futures", owner.symbol, () => "booked")).receipt.fill.base, .8);
        assert.equal(seen.length, 2);
      } else {
        await assert.rejects(service().recoverPositionEntry("env:futures", owner.symbol, deny), /retained/i);
        assert.equal(seen.length, 1);
        assert.deepEqual(heldSubmit(dataFile, active), conflict);
      }
    });
  }
}
