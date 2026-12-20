import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WeexVenue } from "../src/execution/weex.ts";
import { ExecutionService, submitSlot } from "../src/execution/service.ts";
import { resetHolds } from "../src/execution/holds.ts";
import { VenueSubmitError } from "../src/execution/types.ts";

const symbol = "PAPERUSDT";
const orderId = "928374650000000001";
const clientId = "TR1-en-fixture-1";
const order = { symbol, orderId, clientOrderId: clientId, status: "FILLED",
  origQty: "1", executedQty: "1", avgPrice: "96", cumQuote: "96" };
const detailPath = "/capi/v3/order";
const openPath = "/capi/v3/openOrders";
const historyPath = "/capi/v3/order/history";

function fixture({ detail, open = [], history = [], ack, replace = (text) => text }) {
  const calls = [];
  const parser = new WeexVenue("synthetic", "synthetic", "synthetic", {
    baseUrl: "http://127.0.0.1",
    fetch: async (url, { method }) => {
      const request = new URL(url);
      const path = request.pathname;
      if (path === "/capi/v3/account/accountConfig") return new Response(JSON.stringify({ dualSidePosition: true }));
      calls.push(path);
      if (method === "POST") {
        assert.equal(path, detailPath);
        assert.ok(ack);
        return new Response(replace(JSON.stringify({ code: "0", data: ack }).replaceAll(`"${orderId}"`, orderId), path));
      }
      assert.equal(method, "GET");
      assert.ok([detailPath, openPath, historyPath].includes(path));
      if (path === detailPath) assert.equal(request.searchParams.get("orderId"), orderId);
      else assert.equal(request.searchParams.get("symbol"), symbol);
      const supplied = path === detailPath ? detail : path === openPath ? open : history;
      const data = typeof supplied === "function" ? supplied(Number(request.searchParams.get("page"))) : supplied;
      return new Response(replace(JSON.stringify({ code: "0", data }).replaceAll(`"${orderId}"`, orderId), path));
    },
  });
  parser.signingTimestamp = async () => "1800000000000";
  parser.assertEntryAllowed = async () => {};
  return { parser, calls };
}

for (const [side, leg] of [["buy", "long"], ["sell", "short"]]) {
  const owner = { clientId, side, leg };
  const row = { ...order, side: side.toUpperCase(), positionSide: leg.toUpperCase() };

  test(`WEEX ${leg} proves an overlapping pair across multiple readable pages without taking list amounts`, async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({
      ...row, clientOrderId: "peer-" + i, orderId: "peer-order-" + i,
    }));
    const { parser, calls } = fixture({
      open: (page) => page ? [row] : first, history: [{ ...row, status: "NEW", executedQty: "0" }],
    });
    const mapping = await parser.getOrderByClientId(symbol, clientId, owner);
    assert.equal(mapping.orderId, orderId);
    assert.equal(mapping.state.filledBaseStated, false);
    assert.equal(mapping.state.status, "resting");
    assert.deepEqual(calls, [openPath, openPath, historyPath]);
  });

  for (const [label, open, history] of [
    ["source competition", [row], [{ ...row, orderId: "another" }]],
    ["reverse owner", [{ ...row, clientOrderId: "another" }], [row]],
    ["invalid list", { rows: [row] }, [row]],
    ["repeated page", Array.from({ length: 100 }, () => row), []],
  ]) {
    test(`WEEX ${leg} refuses ownership when lists have ${label}`, async () => {
      const { parser } = fixture({ open, history });
      await assert.rejects(parser.getOrderByClientId(symbol, clientId, owner), /ownership|identities/);
    });
  }

  test(`WEEX ${leg} acknowledges the exact ID and treats contradictory or repeated ACK echoes as ambiguous`, async () => {
    const request = { ...owner, positionSide: leg, symbol, qty: 1, type: "market", exactOrderId: true };
    assert.equal((await fixture({ ack: { orderId } }).parser.placeOrder(request)).orderId, orderId);
    assert.equal((await fixture({ ack: row }).parser.placeOrder(request)).orderId, orderId);
    const repeat = (text) => text.replace('"clientOrderId":', '"\\u0063lientOrderId":"peer","clientOrderId":');
    for (const parser of [
      fixture({ ack: { ...row, clientOrderId: "wrong" } }).parser,
      fixture({ ack: row, replace: repeat }).parser,
    ]) {
      await assert.rejects(parser.placeOrder(request), (error) => error instanceof VenueSubmitError && error.outcome === "ambiguous");
    }
  });

  for (const path of ["open", "history"]) {
    test(`WEEX ${leg} bot client lookup through ${path} can pin a lossless ID for detail`, async () => {
      const { parser, calls } = fixture({ [path]: [row], detail: { ...row, clientOrderId: undefined } });
      const found = await parser.getOrderByClientId(symbol, clientId, owner);
      assert.equal(found.orderId, orderId);
      assert.equal(found.state.weexOwnership.source, "complete-lists");
      const detail = await parser.getOrder(symbol, found.orderId, { ...owner, weexOwnership: found.state.weexOwnership });
      assert.equal(detail.weexOwnership.source, "complete-lists");
      assert.deepEqual(calls, [openPath, historyPath, detailPath]);
    });
  }

  test(`WEEX ${leg} acknowledged order needs independent ownership when detail omits the client`, async () => {
    const detail = { ...row, clientOrderId: undefined };
    const absent = fixture({ detail });
    await assert.rejects(absent.parser.getOrder(symbol, orderId, owner), /independently verified/);
    const owned = fixture({ detail, history: [row] });
    assert.equal((await owned.parser.getOrder(symbol, orderId, owner)).weexOwnership.source, "complete-lists");
    assert.deepEqual(owned.calls, [detailPath, openPath, historyPath]);
  });

  for (const [label, patch] of [
    ["a different order", { orderId: "another" }],
    ["an order alias conflict", { id: "another" }],
    ["a different symbol", { symbol: "OTHERUSDT" }],
    ["no symbol", { symbol: undefined }],
    ["a conflicting client alias", { newClientOrderId: "another" }],
    ["a wrong side", { side: side === "buy" ? "SELL" : "BUY" }],
    ["an opposite leg", { holdSide: leg === "long" ? "SHORT" : "LONG" }],
  ]) {
    test(`WEEX ${leg} bot detail rejects ${label}`, async () => {
      const { parser } = fixture({ detail: { ...row, ...patch } });
      await assert.rejects(parser.getOrder(symbol, orderId, {
        ...owner, weexOwnership: { ...owner, orderId, symbol, source: "complete-lists" },
      }), /identity/);
      assert.equal((await parser.getOrder(symbol, orderId)).status, "filled");
    });
  }

  for (const path of ["open", "history"]) {
    for (const rows of [
      [{ ...row, symbol: "OTHERUSDT" }],
      [{ ...row, origClientOrderId: "other" }],
      [{ ...row, id: "other" }],
      [row, { ...row, orderId: "another" }],
    ]) {
      test(`WEEX ${leg} ${path} rejects ambiguous bot client rows ${JSON.stringify(rows)}`, async () => {
        const { parser } = fixture({ [path]: rows, detail: row });
        await assert.rejects(parser.getOrderByClientId(symbol, clientId, owner), /identity|identities/);
      });
    }
  }

  for (const lost of [false, true]) {
    test(`WEEX ${leg} ${lost ? "lost" : "acknowledged"} entry holds then books exactly once across service restarts`, async (t) => {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "weex-entry-fixture-")));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const dataFile = join(dir, "settings.json");
      const journal = join(dir, "pending-submits.json");
      const slot = submitSlot("env", "ticket", symbol, "ticket");
      const stored = () => JSON.parse(readFileSync(journal, "utf8")).submits;
      const peer = { clientId: "peer-entry" };
      writeFileSync(journal, JSON.stringify({ submits: { peer } }));
      const context = "env:futures";
      const calls = [];
      const deny = () => assert.fail("outside access attempted by a synthetic fixture");
      const boot = (rows) => {
        const { parser } = fixture(rows);
        parser.instruments = async () => [{ symbol, market: "futures" }];
        parser.placeOrder = async (request) => {
          request.beforeSend();
          calls.push(request.clientId);
          if (lost) throw new VenueSubmitError("ambiguous", "synthetic lost acknowledgement");
          return { orderId };
        };
        const service = new ExecutionService({ dataFile, accounts: { find: deny }, fetch: deny, env: {}, now: () => 1 });
        service.venue = () => parser;
        return service;
      };
      const book = (receipt) => {
        assert.equal(receipt.orderId, orderId);
        assert.equal(receipt.clientId, clientId);
        assert.equal(receipt.leg, leg);
        assert.equal(receipt.terms.takerFeePct, 0.125);
        assert.deepEqual(stored().peer, peer);
        assert.equal(stored()[slot].fill.weexOwnership.source, "complete-lists");
        return "booked";
      };
      const wrong = { ...row, symbol: "OTHERUSDT" };
      const first = boot({ detail: wrong, open: [wrong] });
      const plan = { clientId, symbol, venue: "weex", side, positionSide: leg, price: null,
        accountId: "env", qty: 1, type: "market" };
      const terms = { openedAt: 1, enteredOnPct: null, enteredOn: null, entrySizeUsd: 96, leverage: null,
        takerFeePct: 0.125, bookExisted: false };
      await assert.rejects(first.submitPositionEntry(context, "futures", plan, terms, deny, () => {}));
      const original = stored()[slot];
      assert.equal(original.clientId, clientId);
      assert.equal(original.orderId, lost ? undefined : orderId);
      const unreadable = boot({ detail: { ...row, clientOrderId: "another" }, history: [row] });
      await assert.rejects(unreadable.recoverPositionEntry(context, symbol, deny));
      assert.equal(stored()[slot].token, original.token);
      const clean = boot({ detail: { ...row, clientOrderId: undefined }, history: [row] });
      assert.equal((await clean.recoverPositionEntry(context, symbol, book)).booking, "booked");
      assert.equal(await clean.recoverPositionEntry(context, symbol, deny), null);
      assert.deepEqual(stored(), { peer });
      assert.deepEqual(calls, [clientId]);
    });
  }

  test(`WEEX ${leg} preserves numeric wire digits and records whether the quote was supplied`, async () => {
    const detail = { ...row, executedQty: "0.8", cumQuote: "76.80000000000000999" };
    const supplied = fixture({ detail, replace: (text) => text.replace('"76.80000000000000999"', '76.80000000000000999') });
    const exact = await supplied.parser.getOrder(symbol, orderId, owner);
    assert.deepEqual(exact.weexExecution, { base: "0.8", quote: "76.80000000000000999", average: "96", quoteSource: "supplied" });
    assert.equal((await supplied.parser.getOrder(symbol, orderId)).weexExecution, undefined);
    const derived = fixture({ detail: { ...detail, cumQuote: undefined } });
    assert.deepEqual((await derived.parser.getOrder(symbol, orderId, owner)).weexExecution,
      { base: "0.8", quote: "76.8", average: "96", quoteSource: "derived" });
    const repeated = fixture({ detail, replace: (text) => text.replace('"cumQuote":', '"cumQuote":"76.8","cumQuote":') });
    await assert.rejects(repeated.parser.getOrder(symbol, orderId, owner), /repeats.*field/);
  });

  for (const fault of ["compatible", "known", "before", "landed", "live"]) {
    const agrees = fault === "compatible";
    test(`WEEX ${leg} legacy quote holds its own evidence through ${fault}`, async (t) => {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "weex-legacy-amount-")));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const dataFile = join(dir, "settings.json");
      const journal = join(dir, "pending-submits.json");
      const context = "env:futures";
      const slot = submitSlot("env", "ticket", symbol, "ticket");
      const peer = { clientId: "peer-entry" };
      const legacy = { base: 0.8, quote: agrees ? 76.8 : 0.8 * 96, avgPrice: 96, identityVerified: true };
      const owner = { slot, symbol, clientId, orderId, at: 1, kind: "en", token: "original-token",
        clientOrderVerified: true, fill: legacy,
        positionEntry: { context, accountId: "env", venue: "weex", market: "futures", botId: "bot1", qty: 1, side, leg,
          terms: { openedAt: 1, enteredOnPct: null, enteredOn: null, entrySizeUsd: 96, leverage: null,
            takerFeePct: 0.125, bookExisted: false } },
      };
      writeFileSync(journal, JSON.stringify({ submits: { peer, [slot]: owner } }));
      const deny = () => assert.fail("a held or booked original should not send a replacement");
      const { parser, calls } = fixture({ detail: { ...row, executedQty: "0.8", cumQuote: "76.80" } });
      const boot = (parser) => {
        parser.instruments = async () => [{ symbol, market: "futures" }];
        parser.placeOrder = deny;
        const exec = new ExecutionService({ dataFile, fetch: deny, accounts: { find: deny }, env: {} });
        exec.venue = () => parser;
        return exec;
      };
      const exec = boot(parser);
      const slots = () => JSON.parse(readFileSync(journal, "utf8")).submits;
      if (agrees) {
        const book = (receipt) => {
          assert.equal(receipt.clientId, clientId);
          assert.equal(receipt.orderId, orderId);
          assert.equal(receipt.fill.quote, 76.8);
          return "booked";
        };
        assert.equal((await exec.recoverPositionEntry(context, symbol, book)).booking, "booked");
        assert.equal(await exec.recoverPositionEntry(context, symbol, deny), null);
        assert.deepEqual(slots(), { peer });
      } else {
        const rename = fs.renameSync;
        let faults = 0;
        if (["before", "landed", "live"].includes(fault)) {
          fs.renameSync = (from, to) => {
            if (to === journal && JSON.parse(readFileSync(from, "utf8")).submits[slot]?.weexQuoteConflict) {
              faults++;
              if (fault === "landed") rename(from, to);
              throw Error("isolated quote conflict save failure");
            }
            return rename(from, to);
          };
          syncBuiltinESMExports();
        }
        try {
          await assert.rejects(exec.recoverPositionEntry(context, symbol, deny),
            fault === "before" || fault === "live" ? /could not be saved and verified/ : /older receipt lacks exact execution provenance/);
        } finally {
          fs.renameSync = rename;
          syncBuiltinESMExports();
        }
        if (fault === "live") {
          await assert.rejects(exec.recoverPositionEntry(context, symbol, deny), /older receipt lacks exact execution provenance/);
        }
        assert.equal(faults, fault === "before" || fault === "live" ? 2 : fault === "landed" ? 1 : 0);
        const held = slots()[slot];
        assert.deepEqual(held.fill, legacy);
        assert.deepEqual(slots().peer, peer);
        if (fault === "before") {
          assert.equal(held.pendingResult.operation, "order-read");
          assert.equal(held.weexQuoteConflict, undefined);
        } else {
          assert.deepEqual(held.weexQuoteConflict.exactRead.weexExecution,
            { base: "0.8", quote: "76.80", average: "96", quoteSource: "supplied" });
          assert.deepEqual([held.weexQuoteConflict.token, held.weexQuoteConflict.clientId, held.weexQuoteConflict.orderId],
            [owner.token, clientId, orderId]);
        }
        for (const next of [{ cumQuote: undefined }, { cumQuote: "76.80000000000000999" },
          { cumQuote: "76.80000000000001" }, { clientOrderId: "unrelated" }]) {
          resetHolds();
          const attempted = fixture({ detail: { ...row, executedQty: "0.8", ...next } });
          await assert.rejects(boot(attempted.parser).recoverPositionEntry(context, symbol, deny), /reservation retained/i);
          assert.deepEqual(attempted.calls, []);
          assert.deepEqual(slots(), { peer, [slot]: held });
        }
      }
      assert.deepEqual(calls, [detailPath]);
    });
  }
}
