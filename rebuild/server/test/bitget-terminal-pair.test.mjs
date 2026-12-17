import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ExecutionService, submitSlot } from "../src/execution/service.ts";
import { heldSubmit, holdSubmit, releaseSubmit, resetHolds } from "../src/execution/holds.ts";

const context = "env:futures", symbol = "PAPERUSDT", clientId = "LQ1-en-fixture-1", orderId = "original-order";
const peer = { clientId: "peer-client", symbol: "ANOTHER", at: 2 };
const slot = submitSlot("env", "ticket", symbol, "ticket");
const order = (base, quote, average) => ({
  base: Number(base), quote: Number(quote), avgPrice: Number(average), execution: { base, quote, average },
});
const exact = order("0.3", "28.8", "96");
const unreadableValuation = { ...exact, avgPrice: undefined };
const different = order("0.6", "54", "90");
const progress = (fill) => ({ observedBase: fill.base, observedBaseText: fill.execution.base, observedQuoteText: fill.execution.quote });

function fixture(t, leg, { clientFill = unreadableValuation, fill, floor = progress(exact), read = exact }) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-bitget-terminal-")));
  t.after(() => { resetHolds(); rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, "config.json"), journal = join(dir, "pending-submits.json");
  const positionEntry = { context, accountId: "env", botId: "bot1", market: "futures", venue: "bitget", qty: 1,
    side: leg === "long" ? "buy" : "sell", leg, terms: { openedAt: 1, enteredOnPct: null, enteredOn: null,
      entrySizeUsd: 96, leverage: null, takerFeePct: .125, bookExisted: false } };
  const owned = { slot, clientId, orderId, token: "original-token", symbol, kind: "en", at: 1,
    positionEntry, clientFill: clientFill ?? undefined, fill, ...floor };
  writeFileSync(journal, JSON.stringify({ submits: { [slot]: owned, peer }, retained: true }));
  const before = JSON.parse(readFileSync(journal));
  const beforeBytes = readFileSync(journal);
  const reads = [], books = [];
  const deny = () => assert.fail("fixture attempted a second submit, client lookup or external call");
  const service = () => {
    const execution = new ExecutionService({ dataFile: file, accounts: { find: deny }, fetch: deny, env: {}, now: () => 1 });
    execution.venue = () => ({ venue: "bitget", placeOrder: deny, getOrderByClientId: deny,
      instruments: async () => [{ symbol, market: "futures" }],
      async getOrder(name, id, owner) {
        assert.deepEqual([name, id, owner.clientId, owner.leg, owner.side], [symbol, orderId, clientId, leg, positionEntry.side]);
        reads.push(id);
        return { status: "filled", filledBase: read.base, filledQuote: read.quote, avgPrice: read.avgPrice,
          orderQty: 1, positionExecution: read.execution };
      } });
    return execution;
  };
  const disk = () => JSON.parse(readFileSync(journal));
  return { disk, before, reads, books, beforeBytes, journal, file, recover: () => service().recoverPositionEntry(context, symbol, receipt => {
    assert.deepEqual(disk().submits[slot].clientFill, before.submits[slot].clientFill);
    assert.deepEqual(disk().submits.peer, peer);
    assert.equal(heldSubmit(file, "peer").clientId, peer.clientId);
    assert.deepEqual([receipt.clientId, receipt.orderId, receipt.leg, receipt.terms], [clientId, orderId, leg, positionEntry.terms]);
    books.push(receipt);
    return "booked";
  }) };
}

for (const side of ["long", "short"]) {
  const largerText = { ...exact, execution: { base: "0.4", quote: "38.4", average: "96" } };
  for (const [name, options] of [
    ["joint text mismatch with the larger reply", { fill: largerText, read: order("0.4", "38.4", "96") }],
    ["joint text mismatch with the original reply", { fill: largerText, read: exact }],
    ["numeric base mismatch", { fill: { ...exact, base: .4 } }],
    ["numeric quote mismatch", { fill: { ...exact, quote: 38.4 } }],
    ["exact base mismatch", { fill: { ...exact, execution: { ...exact.execution, base: "0.4" } } }],
    ["unreadable exact quote", { fill: { ...exact, execution: { ...exact.execution, quote: "unreadable" } } }],
    ["exact base above the reserved quantity", { fill: order("1.000000000000000001", "96.000000000000000096", "96") }],
    ["client-only numeric quote mismatch", { clientFill: { ...exact, quote: 38.4 } }],
    ["pinned mismatch alongside an intact client receipt", { clientFill: exact, fill: largerText }],
  ]) {
    test(`${side} Bitget preserves a damaged terminal receipt and its peer with ${name}`, async (t) => {
      const h = fixture(t, side, { clientFill: null, ...options });
      await assert.rejects(h.recover(), /saved Bitget terminal amounts.*reservation retained/);
      resetHolds();
      await assert.rejects(h.recover(), /saved Bitget terminal amounts.*reservation retained/);
      assert.deepEqual(readFileSync(h.journal), h.beforeBytes);
      assert.deepEqual([h.reads, h.books], [[], []]);
      assert.equal(heldSubmit(h.file, "peer").clientId, peer.clientId);
      const another = holdSubmit(h.file, { slot: "later-peer", clientId: "peer-next", symbol: "OTHER", kind: "mo", at: 3 });
      releaseSubmit(h.file, another);
      assert.deepEqual(h.disk().submits, h.before.submits);
    });
  }
}

for (const side of ["long", "short"]) {
  for (const [name, options, books, reads] of [
    ["missing average binds the original pair", { read: order("0.30", "28.80", "96") }, true, 1],
    ["bad cache needs a new valuation", { fill: { ...exact, avgPrice: 12 } }, true, 1],
    ["healthy pinned-only replay", { clientFill: null, fill: exact }, true, 0],
    ["pinned-only missing average needs a fresh valuation", { clientFill: null, fill: unreadableValuation }, true, 1],
    ["pinned-only invalid average needs a fresh valuation", { clientFill: null, fill: { ...exact, avgPrice: 12 } }, true, 1],
    ["missing exact pair remains held", { clientFill: { ...exact, execution: undefined } }, false, 0],
    ["conflicting cache with two damaged averages waits", { fill: { ...different, avgPrice: 12 } }, false, 0],
    ["equivalent numeric pair with extra exact digits conflicts", { fill: order("0.300000000000000001", "28.800000000000000096", "96") }, false, 0],
    ["fresh higher terminal conflicts despite lost average", { read: different }, false, 1],
    ["fresh lower terminal conflicts despite lost average", { read: order("0.2", "19.2", "96") }, false, 1],
    ["matching fresh terminal supersedes an obsolete partial", { floor: progress(different) }, true, 1],
    ["matching cache supersedes an obsolete partial", { floor: progress(different), fill: exact }, true, 0],
    ["conflicting fresh final cannot clear a higher floor", { floor: progress(different), read: different }, false, 1],
    ["one-sided higher floor keeps even matching cache held", { floor: progress(order("0.3", "30", "100")), fill: exact }, false, 0],
    ["incomparable higher floor keeps matching final held", { floor: progress(order("0.6", "24", "40")) }, false, 1],
    ["legacy base alone cannot establish an obsolete pair", { floor: { observedBase: .6 }, fill: exact }, false, 0],
  ]) {
    test(`${side} Bitget: ${name}`, async (t) => {
      const h = fixture(t, side, options);
      if (books) {
        assert.equal((await h.recover()).booking, "booked");
        assert.equal(h.disk().submits[slot], undefined);
        resetHolds();
        assert.equal(await h.recover(), null);
        assert.equal(h.books.length, 1);
      } else {
        await assert.rejects(h.recover(), /reservation retained/);
        assert.deepEqual(h.disk().submits, h.before.submits);
        assert.equal(h.books.length, 0);
      }
      assert.equal(h.reads.length, reads);
      assert.deepEqual(h.disk().submits.peer, peer);
    });
  }
}
