/**
 * Things a real exchange or a real computer does that a simple stand-in does
 * not: Bybit's seven-day window on closed trades, a stop that has to be on the
 * position from the first fill, price steps that are not a power of ten, and a
 * data file that a crash or another program left unreadable.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BybitVenue } from "../src/execution/bybit.ts";
import { bybitDealVenue } from "../src/runtime/bybit-deal-venue.ts";
import { fileDealStore, memoryDealStore, tickAveraging } from "../src/runtime/deal-manager.ts";
import { fileStore } from "../src/runtime/json-store.ts";
import { floorTo, roundTo, stepDecimals } from "../src/runtime/leg-venue.ts";
import { STARTERS } from "../src/domain/averaging-bot.ts";
import { FAKE_KEY, FAKE_SECRET, startFakeBybit } from "./fake-bybit/server.mjs";

const DAY = 24 * 60 * 60 * 1000;

test("Bybit closed trades: a trade open for more than a week still finds its close", async () => {
  const fake = await startFakeBybit();
  try {
    const venue = new BybitVenue(FAKE_KEY, FAKE_SECRET, { baseUrl: fake.url, demo: true });
    const now = Date.now();
    const row = (ago, pnl) => ({
      symbol: "BTCUSDT", side: "Sell", qty: "0.01", closedSize: "0.01", avgEntryPrice: "50000", avgExitPrice: "50100",
      closedPnl: String(pnl), leverage: "3", orderId: `o-${ago}`, createdTime: String(now - ago), updatedTime: String(now - ago),
    });
    fake.state.closed.unshift(row(60_000, 1), row(10 * DAY, 2), row(19 * DAY, 4));
    // Asked from 20 days ago: every close since then, not only the first week after the start.
    const all = await venue.closedPnl({ symbol: "BTCUSDT", startTime: now - 20 * DAY });
    assert.deepEqual(all.map((t) => t.pnl), [1, 2, 4]);
    // The deal manager's read: the close a minute ago, for a trade opened 20 days ago.
    const deal = bybitDealVenue(venue, async () => 50_000);
    assert.equal(await deal.closedResult("BTCUSDT", "long", now - 15 * DAY), 3);
    // Every request stayed inside Bybit's seven-day limit (the stand-in refuses a longer one).
    const asked = fake.state.requests.filter((r) => r.path === "/v5/position/closed-pnl");
    assert.ok(asked.length >= 3);
    for (const r of asked) assert.ok(Number(r.params.endTime) - Number(r.params.startTime) < 7 * DAY);
    // With no start, Bybit's own default (the last seven days) is used.
    assert.deepEqual((await venue.closedPnl({ symbol: "BTCUSDT" })).map((t) => t.pnl), [1]);
  } finally {
    await fake.close();
  }
});

test("A bot's first order carries its stop, so the trade is never without one", async () => {
  const fake = await startFakeBybit();
  try {
    const venue = new BybitVenue(FAKE_KEY, FAKE_SECRET, { baseUrl: fake.url, demo: true });
    const mark = (await venue.openPositions("BTCUSDT"))[0]?.markPrice ?? 50_000;
    const deal = bybitDealVenue(venue, async () => mark);
    const settings = { ...STARTERS[0].settings, symbol: "BTCUSDT", side: "long", stopPct: 5, leverage: 3 };
    const store = memoryDealStore();
    await tickAveraging({ id: "bot-1", settings, opensTrades: true }, deal, store, Date.now());
    const entry = fake.state.requests.find((r) => r.path === "/v5/order/create");
    assert.ok(entry, "an entry order was sent");
    const stop = Number(entry.params.stopLoss);
    assert.ok(stop > 0, "the entry order carries a stop");
    assert.ok(Math.abs(stop - mark * 0.95) <= mark * 0.001, `stop ${stop} is 5% under ${mark}`);
    assert.equal(entry.params.slTriggerBy, "MarkPrice");
    // A closing order never carries one.
    const pos = (await venue.openPositions("BTCUSDT")).find((p) => p.size > 0);
    assert.ok(pos && pos.stopLoss, "the position holds the stop straight after the fill");
  } finally {
    await fake.close();
  }
});

test("Steps that are not a power of ten keep all their decimals", () => {
  assert.equal(stepDecimals(0.01), 2);
  assert.equal(stepDecimals(0.5), 1);
  assert.equal(stepDecimals(0.25), 2);
  assert.equal(stepDecimals(0.025), 3);
  assert.equal(stepDecimals(0.00005), 5);
  assert.equal(stepDecimals(1), 0);
  assert.equal(stepDecimals(100), 0);
  assert.equal(stepDecimals(0), 0);
  assert.equal(roundTo(10.74, 0.25), 10.75);
  assert.equal(floorTo(10.74, 0.25), 10.5);
  assert.equal(roundTo(0.1 + 0.2, 0.1), 0.3);
});

test("A data file that cannot be read is kept aside, never overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-hardening-"));
  const dataFile = join(dir, "trellis.json");
  writeFileSync(join(dir, "deals.json"), '{"bot-1": {"botId": "bot-1", "state": "open"');
  writeFileSync(join(dir, "grids.json"), "");
  const deals = fileDealStore(dataFile);
  assert.equal(deals.get("bot-1"), null);
  deals.put({ botId: "bot-2", state: "flat" });
  const grids = fileStore(dataFile, "grids.json");
  grids.put("g", { id: "g" });
  const names = readdirSync(dir);
  const aside = names.find((n) => n.startsWith("deals.json.unreadable-"));
  assert.ok(aside, "the unreadable deal book was kept");
  assert.match(readFileSync(join(dir, aside), "utf8"), /bot-1/);
  assert.ok(names.some((n) => n.startsWith("grids.json.unreadable-")));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "deals.json"), "utf8"))), ["bot-2"]);
  assert.ok(!names.some((n) => n.endsWith(".tmp")), "no temporary file is left behind");
  // And a good file is read back as it was written.
  assert.equal(fileDealStore(dataFile).get("bot-2").state, "flat");
  assert.equal(fileStore(dataFile, "grids.json").get("g").id, "g");
});

test("Binance and Aster: a trade open for more than a week still finds its close", async () => {
  const { BinanceVenue } = await import("../src/execution/binance.ts");
  const { AsterVenue } = await import("../src/execution/aster.ts");
  const { fakeBinance } = await import("./conformance/fake-binance.mjs");
  const { fakeAster } = await import("./conformance/fake-aster.mjs");
  const { SYMBOL } = await import("./conformance/ledger.mjs");
  const signer = { signer: "0x0000000000000000000000000000000000000001", sign: () => "0xsig" };
  const cases = [
    ["binance", fakeBinance(), (f) => new BinanceVenue("KEYbinance0001", "SECRET0000000001", { baseUrl: "http://fake.exchange", fetch: f.fetch })],
    ["aster", fakeAster(), (f) => new AsterVenue({ baseUrl: "http://fake.exchange", fetch: f.fetch, signer })],
  ];
  for (const [name, fake, build] of cases) {
    const adapter = build(fake);
    const now = Date.now();
    const { ledger } = fake;
    // Opened 12 days ago, closed a minute ago.
    ledger.fills.push(
      { id: "901", orderId: "801", symbol: SYMBOL, side: "buy", positionSide: "long", price: 100, qty: 2, realizedPnl: 0, at: now - 12 * DAY },
      { id: "902", orderId: "802", symbol: SYMBOL, side: "sell", positionSide: "long", price: 110, qty: 2, realizedPnl: 20, at: now - 60_000 },
    );
    ledger.closes.push({ id: "903", orderId: "802", symbol: SYMBOL, side: "long", qty: 2, entry: 100, exit: 110, pnl: 20, leverage: 3, at: now - 60_000 });
    const closes = await adapter.closedTrades(now - 13 * DAY);
    assert.equal(closes.length, 1, `${name}: the close is found`);
    assert.equal(closes[0].pnl, 20, `${name}: with the exchange's result`);
  }
});
