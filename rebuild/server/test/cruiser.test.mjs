import assert from "node:assert/strict";
import { test } from "node:test";
import { CRUISER, CruiserSignalBook } from "../src/domain/cruiser.ts";
import { averagingSplits, validateAveraging } from "../src/domain/averaging-bot.ts";
import { averagingRuns } from "../src/runtime/bot-runner.ts";
import { cruiserMarkets, CruiserFeed } from "../src/runtime/cruiser-feed.ts";
import { cruiserSettings } from "../src/runtime/cruiser-preset.ts";
import { memoryDealStore } from "../src/runtime/deal-manager.ts";

const minute = CRUISER.minuteMs;
const start = 1_800_000_000_000;
const setup = 1032;
const wave = [];
let close = 100;
for (let i = 0; i < 13 * 95; i++) {
  const open = close, offset = i % 95;
  if (offset < 65 || offset >= 84) close = 100;
  else if (offset < 82) close = open * 1.007;
  else close = open * (offset === 82 ? .986 : .94);
  wave.push({ t: start + i * minute, o: open, h: Math.max(open, close) * 1.0005,
    l: Math.min(open, close) * .9995, c: close, v: offset === 82 ? 1000 : 100 });
}

test("Cruiser matches the short-reversal reference and refuses gaps", () => {
  const book = new CruiserSignalBook();
  const signals = wave.flatMap((bar) => book.observe(bar) ?? []);
  assert.equal(book.completedShadowTrades, 13);
  assert.deepEqual(signals.map(({ at }) => (at - start) / minute - 1), [setup, 1127, 1222]);
  assert.ok(Math.abs(signals[0].limit - 111.0140417015941) < 1e-10);
  assert.ok(Math.abs(signals[0].stop - 112.45058572376604) < 1e-10);
  assert.throws(() => book.observe({ ...wave[0], t: wave.at(-1).t + 2 * minute }), /consecutive/);
  assert.throws(() => book.observe({ ...wave[0], t: wave.at(-1).t + minute, v: Infinity }), /consecutive/);
  const settings = cruiserSettings("BTCUSDT");
  assert.deepEqual(validateAveraging(settings), []);
  assert.equal(settings.orders, 1);
  assert.equal(settings.leverage, 10);
  assert.equal(settings.marginMode, "cross");
  assert.equal(settings.firstOrderPct, 2);
  assert.deepEqual(averagingSplits(settings).map(({ pct, share }) => [pct, share]), [[.5, 25], [1, 25], [2, 25]]);
  assert.equal(settings.tpPct, 5);
});

const instrument = (symbol, extras) => ({ symbol, status: "Trading", settleCoin: "USDT", contractType: "LinearPerpetual",
  launchTime: String(start), leverageFilter: { maxLeverage: "50" }, ...extras });
test("the complete cursor-paged universe excludes other Bybit contracts without dropping low-leverage perps", async () => {
  const call = [];
  const fetch = async (url) => {
    const params = new URL(url).searchParams;
    assert.equal(params.get("category"), "linear");
    call.push(params.get("cursor"));
    if (params.has("cursor")) return { list: [instrument("NEWUSDT", { leverageFilter: { maxLeverage: "5" } })] };
    return { nextPageCursor: "next", list: [instrument("BTCUSDT"), instrument("ETHUSDC", { settleCoin: "USDC" }),
      instrument("LATEUSDT", { status: "PreLaunch" }), instrument("DATEDUSDT", { contractType: "LinearFutures" })] };
  };
  const markets = await cruiserMarkets("https://fixture.invalid", fetch);
  assert.deepEqual(call, [null, "next"]);
  assert.deepEqual(markets.map(({ symbol, supportsLeverage }) => [symbol, supportsLeverage]), [["BTCUSDT", true], ["NEWUSDT", false]]);
  await assert.rejects(cruiserMarkets("https://fixture.invalid", async () => ({ nextPageCursor: "same", list: [] })), /repeated page cursor/);
  await assert.rejects(cruiserMarkets("https://fixture.invalid", async () => ({})), /incomplete/);
});

test("live scanner is local opt-in, never emits history and invalidates stale, paused and delisted setups", async () => {
  let now = wave[setup].t + 1000, reads = 0, census = 0;
  const market = (symbol, supportsLeverage) => ({ symbol, listedAt: start, supportsLeverage });
  let rows = [market("BTCUSDT", true), market("ETHUSDT", true), market("LOWUSDT", false)];
  const feed = new CruiserFeed({
    now: () => now,
    census: async () => { census++; return rows; },
    bars: async (_symbol, category, interval, from, to) => {
      reads++;
      assert.equal(category, "linear");
      assert.equal(interval, 1);
      return wave.filter(({ t }) => t >= from && t < to);
    },
  });
  await feed.poll();
  assert.equal(reads + census, 0);
  feed.setActive(true);
  await feed.poll();
  assert.equal(feed.status().ready, 3);
  assert.deepEqual(feed.candidates(), []);
  now += minute;
  await feed.poll();
  const active = feed.candidates();
  assert.deepEqual(active.map(({ symbol }) => symbol), ["BTCUSDT", "ETHUSDT"]);
  const ctx = "bybit-one:futures";
  const config = { accounts: [{ contextId: ctx, venue: "bybit" }], contexts: { [ctx]: {
    averagingBots: { example: { starter: "cruiser", enabled: true, state: "running", cruiserEnabledAt: start } },
  } } };
  const store = memoryDealStore();
  const get = () => averagingRuns(config, store, () => config, undefined,
    { now: () => now, cruiserFeed: feed, cruiserMayScan: (account) => account === ctx }).get(ctx) ?? [];
  const runs = get();
  assert.deepEqual(runs.map(({ id }) => id), ["example:BTCUSDT", "example:ETHUSDT"]);
  assert.ok(runs.every((run) => run.stillOpens()));
  config.contexts[ctx].averagingBots.example.enabled = false;
  config.contexts[ctx].averagingBots.example.state = "paused";
  assert.ok(runs.every((run) => !run.stillOpens()));
  store.put({ botId: runs[0].id, symbol: "BTCUSDT", account: ctx, state: "open" });
  assert.deepEqual(get().map(({ id, opensTrades }) => [id, opensTrades]), [["example:BTCUSDT", false]]);
  feed.setActive(false);
  assert.deepEqual(feed.candidates(), []);
  assert.equal(feed.isCurrent(active[0].symbol, active[0].signal), false);
  rows = [market("ETHUSDT", true)];
  now = wave[1127].t + minute + 1000;
  feed.setActive(true);
  await feed.poll();
  assert.equal(feed.status().markets, 1);
  assert.deepEqual(feed.candidates(), [], "catch-up must never trade a missed setup");
  now = wave[1221].t + minute + 1000;
  await feed.poll();
  now += minute;
  await feed.poll();
  const current = feed.candidates();
  assert.deepEqual(current.map(({ symbol }) => symbol), ["ETHUSDT"]);
  now += minute;
  assert.deepEqual(feed.candidates(), []);
});
