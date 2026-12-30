import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BitgetVenue } from "../src/execution/bitget.ts";
import { ExecutionService, submitSlot } from "../src/execution/service.ts";
import { finalPositionFill, positionFillProven, samePositionFill } from "../src/execution/position-entry.ts";
import { VenueSubmitError } from "../src/execution/types.ts";

const symbol = "PAPERUSDT";
const orderId = "928374650000000001";
const clientId = "TR1-en-fixture-1";
const market = "USDT-FUTURES";
const classicPath = "/api/v2/mix/order/detail";
const historyPath = "/api/v2/mix/order/orders-history";
const utaPath = "/api/v3/trade/order-info";

function rows(side, leg) {
  const owner = { symbol, orderId, clientOid: `BITGET#${clientId}`, side, posSide: leg, price: "96" };
  return {
    classic: { ...owner, productType: market, tradeSide: "open", state: "filled",
      size: "1", baseVolume: "0.3", priceAvg: "96", quoteVolume: "28.80" },
    uta: { ...owner, category: market, orderStatus: "filled",
      qty: "1", cumExecQty: "0.30", cumExecValue: "28.8", avgPrice: "96.00" },
  };
}

function fixture(mode, data, history = false, replace = (text) => text) {
  const calls = [];
  const parser = new BitgetVenue("synthetic", "synthetic", "synthetic", {
    mode, baseUrl: "http://127.0.0.1",
    fetch: async (url, { method }) => {
      const request = new URL(url), path = request.pathname;
      const client = request.searchParams.get("clientOid");
      calls.push(path);
      assert.equal(method, "GET");
      if (path === classicPath && client === clientId) {
        assert.equal(request.searchParams.get("productType"), market);
        return response(data.client ?? data.classic, replace);
      }
      assert.equal(request.searchParams.get("orderId"), orderId);
      if (path === classicPath && history) return new Response('{"code":"40768"}', { status: 404 });
      if (path === historyPath && history) return response({ entrustedList: data.history ?? [data.classic] }, replace);
      if (path === classicPath) return response(data.classic, replace);
      if (path === utaPath) return response(data.uta, replace);
      return assert.fail(`unexpected fixture request ${path}`);
    },
  });
  parser.ensureMarkets = async () => {};
  parser.signingTimestamp = async () => "1800000000000";
  parser.marketOf = () => ({ market: "futures" });
  parser.instruments = async () => [{ symbol, market: "futures" }];
  return { parser, calls };
}

function response(data, replace) {
  return new Response(replace(JSON.stringify({ code: "00000", data }).replaceAll(`"${orderId}"`, orderId)));
}

for (const [side, leg] of [["buy", "long"], ["sell", "short"]]) {
  const owner = { clientId, side, leg };
  for (const [mode, history] of [["classic", false], ["classic", true], ["uta", false]]) {
    const lane = mode === "classic" ? (history ? "Classic history" : "Classic detail") : "UTA";
    const base = rows(side, leg);
    const averageField = mode === "classic" ? "priceAvg" : "avgPrice";
    const quoteField = mode === "classic" ? "quoteVolume" : "cumExecValue";
    const baseField = mode === "classic" ? "baseVolume" : "cumExecQty";
    const marketField = mode === "classic" ? "productType" : "category";

    test(`Bitget ${lane} ${leg} rejects same-object duplicates in both member orders`, async () => {
      const cases = [
        ["clientOid", `BITGET#${clientId}`, "wrong-client"],
        [baseField, base[mode][baseField], "0.9"],
        [mode === "classic" ? "state" : "orderStatus", "filled", "cancelled"],
      ];
      for (const [field, value, other] of cases) {
        const alias = `"\\u${field.charCodeAt(0).toString(16).padStart(4, "0")}${field.slice(1)}"`;
        const member = `"${field}":${JSON.stringify(value)}`;
        for (const replacement of [
          `${member},${alias}:${JSON.stringify(value)}`,
          `${member},${alias}:${JSON.stringify(other)}`,
          `${alias}:${JSON.stringify(other)},${member}`,
        ]) {
          const parser = fixture(mode, base, history, (text) => text.replace(member, replacement)).parser;
          await assert.rejects(parser.getOrder(symbol, orderId, owner), /reply repeats/);
          if (mode === "classic" || field === "clientOid") {
            await assert.rejects(parser.getOrderByClientId(symbol, clientId, owner), /reply repeats/);
          }
        }
      }
    });

    for (const [label, patch] of [
      ["explicit average equal to order price", {}],
      ["only the execution quote", { [averageField]: undefined }],
      ["only the execution average", { [quoteField]: undefined }],
    ]) {
      test(`Bitget ${lane} ${leg} books with ${label}`, async () => {
        const { parser, calls } = fixture(mode, { ...base, [mode]: { ...base[mode], ...patch } }, history);
        const client = await parser.getOrderByClientId(symbol, clientId, owner);
        assert.equal(client.orderId, orderId);
        const fill = finalPositionFill(await parser.getOrder(symbol, orderId, owner), 1, "bitget");
        assert.equal(fill.quote, 28.8);
        assert.equal(fill.avgPrice, 96);
        assert.deepEqual(calls, [classicPath, ...(history ? [classicPath, historyPath] : [mode === "uta" ? utaPath : classicPath])]);
      });
    }

    for (const [label, patch] of [
      ["a client with another prefix", { clientOid: `OTHER#${clientId}` }],
      ["conflicting client fields", { clientOrderId: "different-client" }],
      ["missing client", { clientOid: undefined }],
      ["wrong market", { [marketField]: "USDC-FUTURES" }],
      ["wrong symbol", { symbol: "OTHERUSDT" }],
      ["wrong side", { side: side === "buy" ? "sell" : "buy" }],
      ["wrong leg", { posSide: leg === "long" ? "short" : "long" }],
      ["closing order", { tradeSide: "close" }],
      ["price only", { [averageField]: undefined, [quoteField]: undefined }],
      ["missing executed base", { [baseField]: undefined }],
      ["present invalid quote", { [quoteField]: "?" }],
      ["contradictory quote", { [quoteField]: "28.800000000000001" }],
    ]) {
      test(`Bitget ${lane} ${leg} rejects ${label}`, async () => {
        const { parser } = fixture(mode, { ...base, [mode]: { ...base[mode], ...patch } }, history);
        await assert.rejects(parser.getOrder(symbol, orderId, owner));
        const client = { ...base.classic, clientOrderId: "different-client" };
        const lost = fixture(mode, { ...base, client }, history);
        await assert.rejects(lost.parser.getOrderByClientId(symbol, clientId, owner), /identity/);
      });
    }

    test(`Bitget ${lane} ${leg} recovers an original bot entry once with clean evidence`, async (t) => {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "bitget-entry-fixture-")));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const dataFile = join(dir, "settings.json");
      const journal = join(dir, "pending-submits.json");
      const slot = submitSlot("env", "ticket", symbol, "ticket");
      const stored = () => JSON.parse(readFileSync(journal, "utf8")).submits;
      const peer = { clientId: "peer-entry" };
      writeFileSync(journal, JSON.stringify({ submits: { peer } }));
      const context = "env:futures";
      const sends = [];
      const deny = () => assert.fail("outside access attempted by a synthetic fixture");
      const boot = (data) => {
        const { parser } = fixture(mode, data, history);
        parser.placeOrder = async (request) => {
          request.beforeSend();
          sends.push(request.clientId);
          if (history) throw new VenueSubmitError("ambiguous", "synthetic lost acknowledgement");
          return { orderId };
        };
        const service = new ExecutionService({ dataFile, accounts: { find: deny }, fetch: deny, env: {}, now: () => 1 });
        service.venue = () => parser;
        return service;
      };
      const bad = { ...base, [mode]: { ...base[mode], [quoteField]: "?" } };
      const plan = { clientId, symbol, venue: "bitget", side, positionSide: leg, price: null,
        accountId: "env", qty: 1, type: "market" };
      const terms = { openedAt: 1, enteredOnPct: null, enteredOn: null, entrySizeUsd: 96, leverage: null,
        takerFeePct: 0.125, bookExisted: false };
      await assert.rejects(boot(bad).submitPositionEntry(context, "futures", plan, terms, deny, () => {}));
      const original = stored()[slot];
      await assert.rejects(boot(bad).recoverPositionEntry(context, symbol, deny));
      assert.equal(stored()[slot].token, original.token);
      const restarted = boot(base);
      const book = (receipt) => {
        assert.equal(receipt.orderId, orderId);
        assert.equal(receipt.clientId, clientId);
        assert.equal(receipt.leg, leg);
        assert.equal(receipt.terms.takerFeePct, 0.125);
        assert.equal(stored()[slot].fill.execution.quote, mode === "classic" ? "28.80" : "28.8");
        assert.deepEqual(stored().peer, peer);
        return "booked";
      };
      assert.equal((await restarted.recoverPositionEntry(context, symbol, book)).booking, "booked");
      assert.equal(await restarted.recoverPositionEntry(context, symbol, deny), null);
      assert.deepEqual(stored(), { peer });
      assert.deepEqual(sends, [clientId]);
    });
  }
}

test("Classic history may repeat the same field names in different rows", async () => {
  const owner = { clientId, side: "buy", leg: "long" };
  const base = rows(owner.side, owner.leg);
  const history = [{ ...base.classic, orderId: "another-order", clientOid: "another-client" }, base.classic];
  const { parser } = fixture("classic", { ...base, history }, true);
  assert.equal((await parser.getOrder(symbol, orderId, owner)).status, "filled");
});

for (const [mode, history] of [["classic", false], ["classic", true], ["uta", false]]) {
  test(`Bitget ${mode}${history ? " history" : ""} keeps wire valuation when its average is rounded`, async () => {
    const owner = { clientId, side: "buy", leg: "long" };
    const base = rows(owner.side, owner.leg);
    const data = {
      classic: { ...base.classic, baseVolume: "0.300", priceAvg: "96.12", quoteVolume: "28.837" },
      uta: { ...base.uta, cumExecQty: "0.300", avgPrice: "96.12", cumExecValue: "28.837" },
    };
    const { parser } = fixture(mode, data, history);
    const client = finalPositionFill((await parser.getOrderByClientId(symbol, clientId, owner)).state, 1, "bitget");
    const pinned = finalPositionFill(await parser.getOrder(symbol, orderId, owner), 1, "bitget");
    assert.deepEqual(pinned.execution, { base: "0.300", quote: "28.837", average: "96.12" });
    assert.ok(samePositionFill(client, pinned));
    assert.ok(positionFillProven("bitget", pinned));
    const contradictory = { ...data, [mode]: { ...data[mode], [mode === "classic" ? "quoteVolume" : "cumExecValue"]: "28.838" } };
    await assert.rejects(fixture(mode, contradictory, history).parser.getOrder(symbol, orderId, owner), /execution quote/);
  });
}
