/**
 * Manual trading on Bybit, end to end against the small practice Bybit in
 * test/fake-bybit. No key and no internet are needed.
 *
 * What this proves: a key is checked before it is kept and a key that can
 * withdraw is refused; the order sent is the one previewed; a stop and target
 * go on the position; a lost answer is settled by looking the order up, never
 * by sending it again; a stop that will not set is reported; closing works;
 * and every request to Bybit carries the broker ID.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import { startFakeBybit } from "./fake-bybit/server.mjs";
import { TradingDesk, TradeRefusal } from "../src/trading/desk.ts";
import { onStep, parseRules } from "../src/execution/bybit.ts";
import { loadAccountStore } from "../src/state/account-store.ts";
import { seedSettings } from "../src/state/store.ts";

let bybit;
before(async () => { bybit = await startFakeBybit(); });
after(async () => { await bybit.close(); });

function freshDesk() {
  const dir = mkdtempSync(join(tmpdir(), "desk-bybit-"));
  const dataFile = join(dir, "trellis.json");
  const accounts = loadAccountStore({ dataFile, env: {} });
  const settings = seedSettings();
  const desk = new TradingDesk({ accounts, settings, dataFile, bybitBaseUrl: bybit.url, sleep: async () => {} });
  return { dir, dataFile, accounts, settings, desk };
}

async function connected(kind = "demo") {
  const env = freshDesk();
  const { account } = await env.desk.connect({ exchange: "bybit", kind, apiKey: bybit.key, apiSecret: bybit.secret });
  return { ...env, ctx: account.ctx };
}

async function refusalOf(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof TradeRefusal, `expected a TradeRefusal, got ${error}`);
    return error;
  }
  assert.fail("expected a refusal");
}

beforeEach(() => bybit.reset());

describe("rounding onto Bybit's steps", () => {
  test("floors sizes and rounds prices without float dust", () => {
    assert.equal(onStep(0.0047961, "0.001"), "0.004");
    assert.equal(onStep(1234.56789, "0.01", "nearest"), "1234.57");
    assert.equal(onStep(0.41237499, "0.00001", "nearest"), "0.41237");
    assert.equal(onStep(0.3, "0.1"), "0.3");
    assert.equal(onStep(17, "1"), "17");
  });
  test("only live USDT perpetuals become trading rules", () => {
    assert.equal(parseRules({ symbol: "BTCUSD", contractType: "InversePerpetual", quoteCoin: "USD", priceFilter: { tickSize: "0.5" }, lotSizeFilter: { qtyStep: "1" } }), null);
    const rules = parseRules({ symbol: "BTCUSDT", contractType: "LinearPerpetual", quoteCoin: "USDT", status: "Trading", priceFilter: { tickSize: "0.10" }, lotSizeFilter: { qtyStep: "0.001", minOrderQty: "0.001", minNotionalValue: "5" }, leverageFilter: { maxLeverage: "100" } });
    assert.equal(rules.qtyStepText, "0.001");
    assert.equal(rules.maxLeverage, 100);
  });
});

describe("connecting an account", () => {
  test("a Demo key is checked, sealed and shown on every screen", async () => {
    const { desk, accounts, settings, dir, dataFile } = freshDesk();
    const { account, check } = await desk.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret });
    assert.equal(account.kind, "demo");
    assert.equal(check.equity, 10_000);
    assert.equal(check.permissionsChecked, false, "Bybit Demo does not describe keys");
    const stored = readFileSync(accounts.path, "utf8");
    assert.ok(!stored.includes(bybit.key) && !stored.includes(bybit.secret), "the key is never written in plain text");
    // Windows has no POSIX file modes; elsewhere only the owner may read the secret.
    if (process.platform !== "win32") assert.equal(statSync(join(dir, "install.secret")).mode & 0o777, 0o600);
    assert.equal(settings.accounts[0].venue, "bybit");
    const context = settings.contexts[account.ctx];
    assert.ok(context, "the account gets its own market");
    for (const slot of Object.values(context.botSlots ?? {})) assert.equal(slot.enabled, false, "a new account never inherits a running bot");
    assert.equal(context.averagingBots, undefined, "averaging bots stay on the account they were made on");
    assert.ok(JSON.parse(readFileSync(dataFile, "utf8")).accounts.length === 1, "the settings file is saved");
    assert.equal(desk.list().length, 1);
  });

  test("the same key twice is refused", async () => {
    const { desk } = await connected();
    const again = await refusalOf(desk.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret }));
    assert.equal(again.code, "key-already-connected");
  });

  test("a wrong secret is refused with a plain reason", async () => {
    const { desk } = freshDesk();
    const error = await refusalOf(desk.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: "WRONGSECRET0000000000" }));
    assert.equal(error.code, "key-refused");
    assert.match(error.message, /did not accept this key/);
  });

  test("a real key that can withdraw is refused", async () => {
    bybit.state.demo = false;
    bybit.state.keyPermissions = { ContractTrade: ["Order", "Position"], Wallet: ["AccountTransfer", "Withdraw"] };
    const error = await refusalOf(freshDesk().desk.connect({ exchange: "bybit", kind: "real", apiKey: bybit.key, apiSecret: bybit.secret }));
    assert.equal(error.code, "key-can-withdraw");
  });

  test("a read-only key and a key without contract orders are refused", async () => {
    bybit.state.demo = false;
    bybit.state.readOnly = 1;
    assert.equal((await refusalOf(freshDesk().desk.connect({ exchange: "bybit", kind: "real", apiKey: bybit.key, apiSecret: bybit.secret }))).code, "key-read-only");
    bybit.state.readOnly = 0;
    bybit.state.keyPermissions = { Spot: ["SpotTrade"] };
    assert.equal((await refusalOf(freshDesk().desk.connect({ exchange: "bybit", kind: "real", apiKey: bybit.key, apiSecret: bybit.secret }))).code, "key-cannot-trade");
  });

  test("a real key Bybit will not describe is not kept", async () => {
    bybit.state.demo = true; // the fake refuses the key-info read
    const error = await refusalOf(freshDesk().desk.connect({ exchange: "bybit", kind: "real", apiKey: bybit.key, apiSecret: bybit.secret }));
    assert.equal(error.code, "key-unchecked");
  });

  test("a good real key is kept, with a note when it is not tied to an address", async () => {
    bybit.state.demo = false;
    const { check } = await freshDesk().desk.connect({ exchange: "bybit", kind: "real", apiKey: bybit.key, apiSecret: bybit.secret });
    assert.equal(check.permissionsChecked, true);
    assert.match(check.notes.join(" "), /not tied to an internet address/);
  });

  test("other exchanges are not offered yet", async () => {
    const error = await refusalOf(freshDesk().desk.connect({ exchange: "binance", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret }));
    assert.equal(error.code, "exchange-not-ready");
  });

  test("disconnecting deletes the key and the market", async () => {
    const { desk, accounts, settings, ctx } = await connected();
    await desk.remove(ctx.split(":")[0]);
    assert.equal(accounts.list().length, 0);
    assert.equal(settings.accounts.length, 0);
    assert.equal(settings.contexts[ctx], undefined);
  });
});

describe("trading by hand", () => {
  test("preview, then place: the order sent is the one previewed, with stop and target on the position", async () => {
    const { desk, ctx } = await connected();
    const preview = await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "usdt", size: 500, leverage: 3, stop: 99_000, target: 109_000 });
    assert.equal(preview.qty, "0.004");
    assert.equal(preview.rounded, true);
    assert.equal(preview.positionMode, "one-way");
    const placed = await desk.place(preview.token);
    assert.equal(placed.filledQty, 0.004);
    assert.equal(placed.protection.ok, true);
    const sent = bybit.state.orders[0];
    assert.equal(sent.qty, "0.004");
    assert.equal(sent.stopLoss, "99000.00");
    assert.equal(sent.takeProfit, "109000.00");
    assert.equal(sent.slTriggerBy, "MarkPrice");
    assert.equal(bybit.state.leverage.BTCUSDT, 3);
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.positions[0].stopLoss, 99_000);
    assert.equal(snapshot.positions[0].owner, "Terminal");
    await assert.rejects(desk.place(preview.token), (error) => error.code === "preview-gone", "a preview is used once");
  });

  test("every request to Bybit carries the broker ID", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "short", type: "market", sizeMode: "qty", size: 0.5, leverage: 5 })).token);
    assert.ok(bybit.state.requests.length > 5);
    for (const request of bybit.state.requests) assert.equal(request.referer, "Jf000991", `${request.path} carried the broker ID`);
  });

  test("a lost answer is settled by looking the order up, never by sending it twice", async () => {
    const { desk, ctx } = await connected();
    const preview = await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "usdt", size: 300, leverage: 3 });
    bybit.state.dropNextCreate = true;
    const placed = await desk.place(preview.token);
    assert.ok(placed.orderId.startsWith("fake-"));
    const creates = bybit.state.requests.filter((r) => r.path === "/v5/order/create");
    assert.equal(creates.length, 1, "exactly one order was sent");
    const journal = desk.journalFor(ctx);
    assert.match(journal[0].message, /found on Bybit by its id/);
  });

  test("a refusal is reported in plain words and journalled", async () => {
    const { desk, ctx } = await connected();
    const preview = await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "usdt", size: 300, leverage: 3 });
    bybit.state.rejectNextCreate = [110007, "ab not enough for new order"];
    const error = await refusalOf(desk.place(preview.token));
    assert.equal(error.code, "order-refused");
    assert.match(error.message, /not enough free margin/);
    assert.equal(desk.journalFor(ctx)[0].outcome, "refused");
  });

  test("a stop that will not set is reported, and the position can be closed", async () => {
    const { desk, ctx } = await connected();
    bybit.state.ignoreAttachedStop = true;
    bybit.state.failTradingStop = true;
    const placed = await desk.place((await desk.preview({ ctx, symbol: "SOLUSDT", side: "long", type: "market", sizeMode: "usdt", size: 200, leverage: 2, stop: 200 })).token);
    assert.equal(placed.protection.ok, false);
    assert.match(placed.protection.message, /stop is not on Bybit/);
    const closed = await desk.close({ ctx, symbol: "SOLUSDT", side: "long" });
    assert.equal(closed.qty, "0.9");
    assert.equal((await desk.snapshot(ctx, true)).positions.length, 0);
  });

  test("edit the stop, close half, then close the rest; Bybit books the result", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.01, leverage: 3, stop: 100_000 })).token);
    await desk.protect({ ctx, symbol: "BTCUSDT", side: "long", stop: 102_000, target: 110_000 });
    let position = (await desk.snapshot(ctx, true)).positions[0];
    assert.equal(position.stopLoss, 102_000);
    assert.equal(position.takeProfit, 110_000);
    bybit.state.marks.BTCUSDT = 105_250.5;
    await desk.close({ ctx, symbol: "BTCUSDT", side: "long", fraction: 0.5 });
    position = (await desk.snapshot(ctx, true)).positions[0];
    assert.equal(position.size, 0.005);
    await desk.close({ ctx, symbol: "BTCUSDT", side: "long" });
    const trades = await desk.closedTrades(ctx);
    assert.equal(trades.length, 2);
    assert.ok(Math.abs(trades.reduce((sum, t) => sum + t.pnl, 0) - 10) < 1e-6, "0.01 BTC up 1,000 is +10 USDT");
  });

  test("checks before sending: wrong-side stop, too small, too much leverage, not enough margin", async () => {
    const { desk, ctx } = await connected();
    const base = { ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "usdt", size: 500, leverage: 3 };
    assert.equal((await refusalOf(desk.preview({ ...base, stop: 110_000 }))).code, "stop-wrong-side");
    assert.equal((await refusalOf(desk.preview({ ...base, side: "short", target: 110_000 }))).code, "target-wrong-side");
    assert.equal((await refusalOf(desk.preview({ ...base, size: 50 }))).code, "below-minimum");
    assert.equal((await refusalOf(desk.preview({ ...base, stopPct: 150 }))).code, "stop-too-far");
    assert.equal((await refusalOf(desk.preview({ ...base, side: "short", targetPct: 100 }))).code, "target-too-far");
    assert.equal((await refusalOf(desk.preview({ ...base, leverage: 500 }))).code, "leverage-range");
    assert.equal((await refusalOf(desk.preview({ ...base, size: 100_000 }))).code, "not-enough-margin");
    assert.equal(bybit.state.orders.length, 0, "nothing was sent");
  });

  test("hedge accounts get the right leg; one-way accounts are warned before reducing", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "market", sizeMode: "qty", size: 1, leverage: 3 })).token);
    const opposite = await desk.preview({ ctx, symbol: "ETHUSDT", side: "short", type: "market", sizeMode: "qty", size: 0.5, leverage: 3 });
    assert.match(opposite.warnings.join(" "), /One-way mode\. This order reduces your 1 ETH long first\./);

    bybit.reset();
    bybit.state.hedge = true;
    const hedged = await connected();
    await hedged.desk.place((await hedged.desk.preview({ ctx: hedged.ctx, symbol: "ETHUSDT", side: "short", type: "market", sizeMode: "qty", size: 1, leverage: 3 })).token);
    assert.equal(bybit.state.orders[0].positionIdx, 2);
  });

  test("a limit order waits, shows as an open order, and can be cancelled", async () => {
    const { desk, ctx } = await connected();
    const placed = await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "limit", price: 100_000.04, sizeMode: "qty", size: 0.002, leverage: 3, stop: 98_000 })).token);
    assert.equal(placed.resting, true);
    assert.equal(bybit.state.orders[0].price, "100000.00");
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.orders.length, 1);
    await desk.cancel({ ctx, symbol: "BTCUSDT", orderId: snapshot.orders[0].orderId });
    assert.equal((await desk.snapshot(ctx, true)).orders.length, 0);
    const opened = desk.journalFor(ctx).find((entry) => entry.kind === "open");
    assert.equal(opened.outcome, "cancelled");
    assert.deepEqual(opened.history.map((step) => step.state), ["sending", "placed", "cancelled"]);
  });

  test("close everything cancels orders and closes every position", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3 })).token);
    await desk.place((await desk.preview({ ctx, symbol: "XRPUSDT", side: "short", type: "market", sizeMode: "qty", size: 100, leverage: 3 })).token);
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3 })).token);
    const result = await desk.closeAll(ctx);
    assert.deepEqual(result.problems, []);
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.positions.length, 0);
    assert.equal(snapshot.orders.length, 0);
  });
});

describe("lifecycles", () => {
  test("an order only moves along the listed arrows", async () => {
    const { ORDER, CONNECTION, begin, move, IllegalMove, isFinal } = await import("../src/trading/lifecycle.ts");
    const order = begin(ORDER, 1);
    move(ORDER, order, "refused", 2);
    assert.ok(isFinal(ORDER, order.state));
    assert.throws(() => move(ORDER, order, "filled", 3), IllegalMove);
    const lost = begin(ORDER, 1);
    move(ORDER, lost, "unknown", 2);
    move(ORDER, lost, "placed", 3);
    assert.deepEqual(lost.history.map((step) => step.state), ["sending", "unknown", "placed"]);
    const link = begin(CONNECTION, 1);
    assert.throws(() => move(CONNECTION, link, "key-problem", 2), IllegalMove);
  });

  test("a filled market order records its path in the journal", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3 })).token);
    const opened = desk.journalFor(ctx).find((entry) => entry.kind === "open");
    assert.deepEqual(opened.history.map((step) => step.state), ["sending", "placed", "filled"]);
  });

  test("an account connects, loses its key, comes back, and disconnects", async () => {
    const { desk, ctx, accounts } = await connected();
    const id = ctx.replace(/:futures$/, "");
    const stateOf = () => accounts.find(id).connection.state;
    assert.equal(stateOf(), "connected");
    bybit.state.keyRevoked = true;
    const refusal = await refusalOf(desk.snapshot(ctx, true));
    assert.equal(refusal.code, "key-problem");
    assert.equal(stateOf(), "key-problem");
    assert.equal(desk.list()[0].connection, "key-problem");
    bybit.state.keyRevoked = false;
    await desk.snapshot(ctx, true);
    assert.equal(stateOf(), "connected");
    assert.deepEqual(accounts.find(id).connection.history.map((step) => step.state), ["checking", "connected", "key-problem", "connected"]);
    await desk.remove(id);
    assert.equal(desk.list().length, 0);
  });
});

describe("review fixes", () => {
  test("a market order Bybit cancels without trading is not reported as filled", async () => {
    const { desk, ctx } = await connected();
    bybit.state.cancelNextMarket = true;
    const preview = await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3 });
    const refusal = await refusalOf(desk.place(preview.token));
    assert.equal(refusal.code, "order-not-filled");
    assert.equal(desk.journalFor(ctx)[0].outcome, "cancelled");
  });

  test("a close Bybit cancels leaves the position and says so", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3 })).token);
    bybit.state.cancelNextMarket = true;
    const refusal = await refusalOf(desk.close({ ctx, symbol: "BTCUSDT", side: "long" }));
    assert.equal(refusal.code, "close-not-filled");
    assert.equal((await desk.snapshot(ctx, true)).positions.length, 1);
  });

  test("an older stop on the position does not count as the new one", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3, stop: 99_000 })).token);
    bybit.state.ignoreAttachedStop = true;
    const placed = await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3, stop: 102_000 })).token);
    assert.equal(placed.protection.ok, true);
    assert.equal(placed.protection.stop, 102_000);
  });

  test("two connects at once both keep their keys", async () => {
    const env = freshDesk();
    const results = await Promise.allSettled([
      env.desk.connect({ exchange: "bybit", kind: "demo", apiKey: bybit.key, apiSecret: bybit.secret, label: "One" }),
      env.desk.connect({ exchange: "bybit", kind: "real", apiKey: bybit.key, apiSecret: bybit.secret, label: "Two" }),
    ]);
    const kept = env.accounts.read().accounts.length;
    const fulfilled = results.filter((result) => result.status === "fulfilled").length;
    assert.equal(kept, fulfilled);
    assert.equal(env.settings.accounts.length, fulfilled);
  });

  test("a percent stop is measured from the price read at preview", async () => {
    const { desk, ctx } = await connected();
    const preview = await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3, stopPct: 5, targetPct: 10 });
    const entry = Number(preview.referencePrice);
    assert.ok(entry > 0);
    assert.ok(Math.abs(Number(preview.stop) / entry - 0.95) < 0.001);
    assert.ok(Math.abs(Number(preview.target) / entry - 1.10) < 0.001);
  });

  test("close everything reports a close it could not confirm", async () => {
    const env = await connected();
    await env.desk.place((await env.desk.preview({ ctx: env.ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.002, leverage: 3 })).token);
    // Every fill lookup fails from here on.
    const venue = env.desk.venues.get(env.ctx.replace(/:futures$/, "")).venue;
    venue.getOrder = async () => { throw new Error("lookup failed"); };
    const result = await env.desk.closeAll(env.ctx);
    assert.deepEqual(result.closed, []);
    assert.equal(result.problems.length, 1);
  });

  test("close everything reports a close that only partly traded", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.01, leverage: 3 })).token);
    bybit.state.partialNextMarket = true;
    const result = await desk.closeAll(ctx);
    assert.deepEqual(result.closed, []);
    assert.match(result.problems.join(" "), /only 0.005 of 0.01 was closed/);
    assert.equal((await desk.snapshot(ctx, true)).positions.length, 1);
  });

  test("a Bybit plan shows the size and price the adapter sends", async () => {
    const { stageNumber } = await import("../src/execution/service.ts");
    const qty = stageNumber({ venue: "bybit", value: 0.0029, what: "quantity", symbol: "BTCUSDT", step: 0.001, stepText: "0.001" });
    const price = stageNumber({ venue: "bybit", value: 100000.04, what: "price", symbol: "BTCUSDT", step: 0.1, stepText: "0.10" });
    assert.equal(qty.text, "0.002");
    assert.equal(price.text, "100000.00");
    assert.equal(qty.changed, true);
  });

  test("every page of open orders is read", async () => {
    const { desk, ctx } = await connected();
    for (let i = 0; i < 55; i += 1) {
      bybit.state.orders.push({ symbol: "ETHUSDT", side: "Buy", orderType: "Limit", qty: "0.1", price: String(2000 + i), positionIdx: 0,
        orderId: `seed-${i}`, orderLinkId: `seed-${i}`, orderStatus: "New", cumExecQty: "0", cumExecValue: "0", avgPrice: "", createdTime: String(Date.now()) });
    }
    assert.equal((await desk.snapshot(ctx, true)).orders.length, 55);
  });

  test("closed trades read every page of the last seven days", async () => {
    const { desk, ctx } = await connected();
    const now = Date.now();
    for (let i = 0; i < 230; i += 1) {
      bybit.state.closed.push({ symbol: "BTCUSDT", side: "Sell", qty: "0.001", closedSize: "0.001", avgEntryPrice: "100000", avgExitPrice: "100100",
        closedPnl: "0.1", leverage: "3", orderId: `old-${i}`, createdTime: String(now - i * 60_000), updatedTime: String(now - i * 60_000) });
    }
    bybit.state.closed.push({ symbol: "BTCUSDT", side: "Sell", qty: "0.001", closedSize: "0.001", avgEntryPrice: "1", avgExitPrice: "1",
      closedPnl: "99", leverage: "3", orderId: "too-old", createdTime: String(now - 9 * 24 * 3600_000), updatedTime: String(now - 9 * 24 * 3600_000) });
    const closed = await desk.closedTrades(ctx);
    assert.equal(closed.length, 230);
  });

  test("close everything reports orders Bybit did not cancel", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3 })).token);
    bybit.state.cancelAllFails = true;
    const result = await desk.closeAll(ctx);
    assert.match(result.problems.join(" "), /Open orders/);
    assert.match(result.problems.join(" "), /1 open order is still on Bybit/);
  });

  test("a cancel Bybit has not finished is reported as not yet done", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3 })).token);
    const orderId = (await desk.snapshot(ctx, true)).orders[0].orderId;
    bybit.state.slowCancel = true;
    const result = await desk.cancel({ ctx, symbol: "ETHUSDT", orderId });
    assert.equal(result.cancelled, false);
    assert.equal(result.pending, true);
    assert.equal(desk.journalFor(ctx).find((e) => e.kind === "open").outcome, "placed");
  });

  test("close everything closes a position that a late fill opened", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3 })).token);
    bybit.state.fillOnCancelAll = true;
    const result = await desk.closeAll(ctx);
    assert.deepEqual(result.problems, []);
    assert.deepEqual(result.closed, ["ETHUSDT long"]);
    assert.equal((await desk.snapshot(ctx, true)).positions.length, 0);
  });

  test("a limit order that fills later is shown as filled after the next read", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3 })).token);
    assert.equal(desk.journalFor(ctx)[0].outcome, "placed");
    bybit.fillResting();
    await desk.snapshot(ctx, true);
    const entry = desk.journalFor(ctx).find((e) => e.kind === "open");
    assert.equal(entry.outcome, "filled");
    assert.equal(entry.filledQty, 0.1);
  });

  test("a limit order that fills later gets the stop it was previewed with", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "market", sizeMode: "qty", size: 0.1, leverage: 3, stop: 2800 })).token);
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3, stop: 2900 })).token);
    bybit.state.ignoreAttachedStop = true;
    bybit.fillResting();
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.positions[0].stopLoss, 2900);
  });

  test("an older order's stop does not replace a newer one when both fill", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3, stop: 2800 })).token);
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3001, sizeMode: "qty", size: 0.1, leverage: 3, stop: 2900 })).token);
    bybit.fillResting();
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.positions[0].stopLoss, 2900);
  });

  test("orders Bybit cannot find do not keep older ones from being brought up to date", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3 })).token);
    for (let i = 0; i < 5; i++) {
      bybit.state.swallowCreates = 1;
      const preview = await desk.preview({ ctx, symbol: "BTCUSDT", side: "long", type: "market", sizeMode: "usdt", size: 300, leverage: 3 });
      await desk.place(preview.token).catch(() => {});
    }
    assert.equal(desk.journalFor(ctx).filter((e) => e.outcome === "unknown").length, 5);
    bybit.fillResting();
    await desk.snapshot(ctx, true);
    await desk.snapshot(ctx, true);
    const entry = desk.journalFor(ctx).find((e) => e.kind === "open" && e.symbol === "ETHUSDT");
    assert.equal(entry.outcome, "filled");
  });

  test("a limit order that fills while being cancelled still gets its stop", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3, stop: 2900 })).token);
    const orderId = (await desk.snapshot(ctx, true)).orders[0].orderId;
    bybit.state.ignoreAttachedStop = true;
    bybit.state.fillOnCancel = true;
    const result = await desk.cancel({ ctx, symbol: "ETHUSDT", orderId });
    assert.equal(result.filledQty, 0.1);
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.positions[0].stopLoss, 2900);
  });

  test("a newer target does not cancel the check of an older stop", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3, stop: 2800 })).token);
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3001, sizeMode: "qty", size: 0.1, leverage: 3, target: 4500 })).token);
    bybit.state.ignoreAttachedStop = true;
    bybit.fillResting();
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.positions[0].stopLoss, 2800);
    assert.equal(snapshot.positions[0].takeProfit, 4500);
  });

  test("a stop check that fails once is tried again on the next read", async () => {
    const { desk, ctx } = await connected();
    await desk.place((await desk.preview({ ctx, symbol: "ETHUSDT", side: "long", type: "limit", price: 3000, sizeMode: "qty", size: 0.1, leverage: 3, stop: 2900 })).token);
    bybit.state.ignoreAttachedStop = true;
    bybit.fillResting();
    bybit.state.failSymbolPositionReads = 1;
    await desk.snapshot(ctx, true);
    const entry = desk.journalFor(ctx).find((e) => e.kind === "open");
    assert.equal(entry.outcome, "filled");
    assert.equal(entry.protectionPending, true);
    const snapshot = await desk.snapshot(ctx, true);
    assert.equal(snapshot.positions[0].stopLoss, 2900);
    assert.equal(desk.journalFor(ctx).find((e) => e.kind === "open").protectionPending, false);
  });
});
