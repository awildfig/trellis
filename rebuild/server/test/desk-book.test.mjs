// The desk's book: averaging deals, grids and hedges laid over the state
// document, so the Dashboard, My bots and Deals show what the exchange holds.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deskBook, overlayBook, ownerOf } from "../src/state/desk-book.ts";
import { dealStoreFor } from "../src/runtime/deal-manager.ts";
import { gridStoreFor, newGridRecord } from "../src/runtime/grid-runner.ts";

const CTX = "acct:futures";
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "trellis-book-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataFile = join(root, "trellis.json");
  const settings = { contexts: { [CTX]: { averagingBots: {
    "avg-1": { name: "SOL ladder", enabled: true, settings: { symbol: "SOLUSDT", side: "long", orders: 18 } },
    "avg-2": { name: "Idle", enabled: false, settings: { symbol: "XRPUSDT", side: "short", orders: 5 } },
  } } } };
  dealStoreFor(dataFile).put({
    botId: "avg-1", seq: 2, state: "open", symbol: "SOLUSDT", side: "long", account: CTX, cycleBalance: 1000, firstPrice: 200,
    filled: 3, pending: {}, trailPeak: null, entryArmed: false, entryExtreme: null, protectFailures: 0, nextAllowed: 0, doneTrades: 1,
    openedAt: 5000, startedAt: 1000, updatedAt: 6000, note: null, history: [{ state: "open", at: 5000 }],
    trades: [{ seq: 1, symbol: "SOLUSDT", side: "long", openedAt: 1000, closedAt: 4000, orders: 2, entry: 190, pnl: 12.5 }],
  });
  const account = { label: "Demo", exchange: "bybit", kind: "demo", equity: 1010, usdtEquity: 1010, walletBalance: 1000, marginMode: "REGULAR_MARGIN", readAt: 7000,
    positions: [{ symbol: "SOLUSDT", side: "long", size: 4, avgPrice: 198, markPrice: 201, unrealisedPnl: 12, stopLoss: null, takeProfit: 200 }] };
  return { dataFile, settings, account };
}

test("an averaging bot's open trade and closed trades are in the book, priced from the exchange", (t) => {
  const { dataFile, settings, account } = setup(t);
  const book = deskBook(dataFile, settings, CTX, account);
  assert.deepEqual(book.bots.map((b) => [b.id, b.type, b.running]), [["avg-1", "averaging", true], ["avg-2", "averaging", false]]);
  assert.equal(book.open.length, 1);
  const row = book.open[0];
  assert.deepEqual([row.botId, row.pair, row.side, row.size, row.entry, row.mark, row.pnl, row.ordersFilled, row.ordersTotal, row.target],
    ["avg-1", "SOLUSDT", "long", 4, 198, 201, 12, 3, 18, 200]);
  assert.deepEqual(book.closed.map((c) => [c.botId, c.closedPnl, c.closedAt]), [["avg-1", 12.5, 4000]]);
  // With the exchange unread the trade is still listed, without figures it cannot know.
  const blind = deskBook(dataFile, settings, CTX, null).open[0];
  assert.equal(blind.size, null);
  assert.equal(blind.entry, 200);
});

test("the overlay replaces unset-up slots with real bots, counts results and unblocks a market with a key", (t) => {
  const { dataFile, settings, account } = setup(t);
  const document = {
    bots: [{ id: "bot1", created: false }, { id: "tv", created: false }], positions: [], closed: [], openCount: 0, maxOpen: 0,
    dayPnl: 0, pnl: { netProfit: 0, closedTrades: 0, winRate: 0 }, best: null, worst: null, avgDurMs: 0,
    tradingBlocked: { sentence: "No exchange account is connected" }, hedgeStubbed: true, contexts: [{ key: CTX, venue: null }],
  };
  overlayBook(document, deskBook(dataFile, settings, CTX, account), account, { keyStored: true, hedgeRunning: true }, 5000);
  assert.deepEqual(document.bots.map((b) => b.id), ["avg-1", "avg-2"]);
  assert.equal(document.positions.length, 1);
  assert.equal(document.openCount, 1);
  assert.equal(document.tradingBlocked, undefined);
  assert.equal(document.hedgeStubbed, false);
  assert.equal(document.equity, 1010);
  assert.deepEqual([document.pnl.netProfit, document.pnl.closedTrades, document.pnl.winRate, document.dayPnl, document.best], [12.5, 1, 100, 12.5, 12.5]);
  assert.deepEqual([document.contexts[0].venue, document.contexts[0].botsRunning, document.contexts[0].deals], ["Bybit Demo", 1, 1]);
  // No key stored: the block stays and hedging says it waits.
  const locked = { bots: [], tradingBlocked: { sentence: "x" }, contexts: [{}] };
  overlayBook(locked, deskBook(dataFile, { contexts: {} }, CTX, null), null, { keyStored: false, hedgeRunning: true });
  assert.ok(locked.tradingBlocked);
  assert.equal(locked.hedgeStubbed, true);
});

test("a position is named after the bot or grid that owns it", (t) => {
  const { dataFile, settings } = setup(t);
  assert.equal(ownerOf(dataFile, settings, CTX, "SOLUSDT", "long"), "SOL ladder");
  assert.equal(ownerOf(dataFile, settings, CTX, "SOLUSDT", "short"), null);
  const grid = newGridRecord(CTX, { symbol: "ETHUSDT", lower: 3000, upper: 3300, levels: 6, spacing: "arithmetic", direction: "neutral", orderQuote: 20, leverage: 3, stopPct: 5 }, "", 0);
  gridStoreFor(dataFile).put(grid.id, grid);
  assert.equal(ownerOf(dataFile, settings, CTX, "ETHUSDT", "short"), "ETHUSDT grid");
  assert.equal(ownerOf(dataFile, settings, "other:futures", "ETHUSDT", "short"), null);
});
