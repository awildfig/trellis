import assert from "node:assert/strict";
import { test } from "node:test";

import { rankTopTen, TOP_TEN, TopTenPaper, topTenRecovery } from "../src/domain/top-ten.ts";
import { backtestTopTen } from "../src/domain/top-ten-replay.ts";
import { replayTopTenTape } from "../src/domain/top-ten-tape.ts";

const base = Date.UTC(2026, 10, 1, 1, 15);
const market = { symbol: "BTCUSDT", qtyStep: .001, priceStep: .01 };
const config = { ...market, startingEquity: 300_000, feeBps: 6.5 };
const plan = (side) => ({ side, reference: 3000, trigger: 3000 });

for (const side of ["long", "short"]) test(`Top Ten ${side}: fixed scale, last-fill ladder and basket target`, () => {
  const paper = new TopTenPaper(config);
  let at = base;
  const tick = (price, extras = {}) => paper.observe({ at: at += 3000, price, ...extras }, true);
  const sign = side === "long" ? 1 : -1;
  assert.equal(tick(3000, { preparation: plan(side) }).kind, "prepared");
  assert.deepEqual(tick(3000), { kind: "seed", id: "BTCUSDT:1", entries: 1, price: 3000, target: 3000 + sign * 15 });
  for (const [i, change] of [26, 52, 58].entries()) {
    const price = 3000 - sign * change;
    assert.equal(tick(price).kind, "recovery-pending");
    assert.equal(tick(price).entries, i + 2);
  }
  const basket = paper.checkpoint().basket;
  assert.equal(basket.scale, 1);
  assert.equal(basket.average, 3000 - sign * 34);
  assert.equal(basket.baseQty, .1);
  assert.equal(basket.target, 3000 - sign * 19);
  assert.equal(topTenRecovery(basket), 3000 - sign * 64);
});

test("a gap arms only one recovery and a subsequent target cancels it across checkpoint restore", () => {
  const paper = new TopTenPaper(config);
  paper.observe({ at: base, price: 3000, preparation: plan("long") }, true);
  paper.observe({ at: base + 1000, price: 3000 }, true);
  assert.equal(paper.observe({ at: base + 2000, price: 2800 }, true).kind, "recovery-pending");
  assert.equal(paper.checkpoint().basket.entries, 1);
  const restarted = new TopTenPaper(config, JSON.parse(JSON.stringify(paper.checkpoint())));
  assert.equal(restarted.observe({ at: base + 2000, price: 2800 }, false).kind, "ignored");
  assert.equal(restarted.observe({ at: base + 3000, receivedAt: base + 40_000, price: 2800 }, false).kind, "ignored");
  const exit = restarted.observe({ at: base + 4000, price: 3015 }, false);
  assert.equal(exit.kind, "exit");
  assert.equal(exit.entries, 1);
  assert.equal(restarted.checkpoint().fills, 1);
  assert.equal(restarted.checkpoint().basket, null);
  assert.equal(restarted.observe({ at: base + 5000, price: 3000, preparation: plan("long") }, true).kind, "no-change");
  assert.equal(restarted.observe({ at: base + 6000, price: 3000, preparation: plan("long") }, true).kind, "prepared");
});

test("Top Ten records one fill per recovery through 250 and refuses entry 251", () => {
  const paper = new TopTenPaper(config);
  let at = base;
  const tick = (price, preparation) => paper.observe({ at: at += 1000, price, preparation }, true);
  tick(3000, plan("long"));
  tick(3000);
  for (let entries = 2; entries <= TOP_TEN.maxEntries; entries++) {
    const before = paper.checkpoint().basket;
    const price = topTenRecovery(before);
    assert.equal(tick(price).kind, "recovery-pending");
    assert.equal(tick(price).entries, entries);
    if ([10, 50, 100, 219, 250].includes(entries)) assert.equal(paper.checkpoint().peakEntries, entries);
  }
  const capped = paper.checkpoint().basket;
  assert.equal(tick(topTenRecovery(capped) - 10).kind, "no-change");
  assert.equal(paper.checkpoint().fills, 250);
});

test("fees, funding and equity reconcile; tiny equity and session boundaries refuse seeds", () => {
  const tooSmall = new TopTenPaper({ ...config, startingEquity: 1 });
  assert.equal(tooSmall.observe({ at: base - 1000, price: 3000, preparation: plan("long") }, true).kind, "no-change");
  assert.equal(tooSmall.observe({ at: base, price: 3000, preparation: plan("long") }, true).kind, "seed-refused");
  const paper = new TopTenPaper(config);
  paper.observe({ at: base, price: 3000, preparation: plan("short") }, true);
  paper.observe({ at: base + 1000, price: 3000 }, true);
  paper.fund(base + 2000, .001);
  paper.fund(base + 2000, .001);
  const exit = paper.observe({ at: base + 3000, price: 2985 }, false);
  assert.ok(Math.abs(exit.net - (1.5 + .3 - .1 * (3000 + 2985) * .00065)) < 1e-10);
  assert.ok(Math.abs(paper.equity - config.startingEquity - exit.net) < 1e-9);
});

const ranked = (asset, capUsd, extras = {}) => ({ asset, capUsd, stablecoin: false, market: null, ...extras });

test("rank first, drop stablecoins, preserve missing-rank slots and manage held baskets after rotation", () => {
  const rows = [ranked("USD", 10000, { stablecoin: true }), ranked("BTC", 950, { market }),
    ...Array.from({ length: 9 }, (_, i) => ranked(`NoPerp${i}`, 900 - i)),
    ranked("ETH", 100, { market: { ...market, symbol: "ETHUSDT" } })];
  assert.deepEqual(rankTopTen({ at: base, rows }).map(({ asset }) => asset), ["BTC", ...rows.slice(2, 11).map((row) => row.asset)]);
  const events = [
    { type: "ranking", at: base, rows },
    { type: "quote", symbol: "BTCUSDT", at: base, price: 3000, preparation: plan("long") },
    { type: "quote", symbol: "ETHUSDT", at: base, price: 3000, preparation: plan("long") },
    { type: "quote", symbol: "BTCUSDT", at: base + 1000, price: 3000 },
    { type: "ranking", at: base + 2000, rows: rows.filter(({ asset }) => asset !== "BTC") },
    { type: "quote", symbol: "BTCUSDT", at: base + 2000, price: 2974 },
    { type: "market", symbol: "BTCUSDT", at: base + 3000, available: false },
    { type: "quote", symbol: "BTCUSDT", at: base + 4000, price: 2700 },
    { type: "market", symbol: "BTCUSDT", at: base + 5000, available: true },
    { type: "quote", symbol: "BTCUSDT", at: base + 6000, price: 3015 },
    { type: "quote", symbol: "ETHUSDT", at: base + 3602000, price: 3000, preparation: plan("long") },
  ];
  const replay = replayTopTenTape({ ...config, markets: [market, { ...market, symbol: "ETHUSDT" }], events });
  assert.equal(replay.rankings[0].unsupported.length, 9);
  assert.deepEqual(replay.decisions.map(({ kind }) => kind), ["prepared", "seed", "recovery-pending", "exit"]);
  assert.equal(replay.markets[0].fills, 1);
  assert.equal(replay.markets[1].fills, 0);
});

test("historical replay refuses price and funding gaps and spends no time on unverified cash returns", () => {
  const start = Date.UTC(2026, 10, 1), minute = 60_000, end = start + 2 * minute;
  const bars = Array.from({ length: 24 * 60 + 2 }, (_, i) => [start + (i - 24 * 60) * minute, 3000, 3001, 2999, 3000, 8]);
  const study = { ...config, start, end, markets: [{ ...market, bars, funding: [[start, 0]] }] };
  const history = backtestTopTen(study);
  assert.equal(history.universe, "fixed-panel");
  assert.deepEqual(history.runs.map(({ netPct, fills }) => [netPct, fills]), [[0, 0], [0, 0], [0, 0], [0, 0]]);
  assert.throws(() => backtestTopTen({ ...study, markets: [{ ...study.markets[0], funding: [] }] }), /funding/);
  bars.at(-1)[0] += minute;
  assert.throws(() => backtestTopTen(study), /missing or invalid candle/);
});

test("a rank change retires an unfilled seed even if rank returns before the next quote", () => {
  const rows = [ranked("BTC", 1, { market })];
  const tape = replayTopTenTape({ ...config, markets: [market], events: [
    { type: "ranking", at: base, rows },
    { type: "quote", symbol: "BTCUSDT", at: base, price: 3000, preparation: plan("long") },
    { type: "ranking", at: base + 1000, rows: [] },
    { type: "ranking", at: base + 2000, rows },
    { type: "quote", symbol: "BTCUSDT", at: base + 3000, price: 3000 },
  ] });
  assert.deepEqual(tape.decisions.map(({ kind }) => kind), ["prepared", "cancelled"]);
  assert.equal(tape.markets[0].fills, 0);
});

function drainStudy(exit) {
  const start = Date.UTC(2026, 10, 1), minute = 60_000;
  const warm = start - 1440 * minute, seedEnd = base + minute, end = seedEnd + 3 * minute;
  const bars = Array.from({ length: (end - warm) / minute }, (_, index) => {
    const at = warm + index * minute;
    if (at === base) return [at, 100, 102, 100, 100, 8];
    if (at === seedEnd && exit) return [at, 100, 103, 98, 100, 8];
    return [at, 100, 100, 100, 100, 8];
  });
  return {
    ...config, start, seedEnd, end,
    markets: [{ ...market, bars, funding: [[start, 0], [seedEnd, .001]] }],
  };
}

test("historical run-off collects funding and stops once the last basket closes", () => {
  const study = drainStudy(true);
  const result = backtestTopTen(study, [250]);
  for (const run of result.runs) {
    assert.equal(run.runOff.cutoff.openBaskets, 1);
    assert.equal(run.runOff.cutoff.closedBaskets, 0);
    assert.equal(run.runOff.closedDuringRunOff, 1);
    assert.equal(run.closes, 1);
    assert.equal(run.openBaskets, 0);
    assert.equal(run.fills, 1);
    assert.ok(run.markets[0].funding > 0);
    assert.equal(Date.parse(run.runOff.flatAt) >= study.seedEnd && Date.parse(run.runOff.flatAt) < study.end, true);
    assert.ok(Math.abs(run.runOff.closedReturnPct - run.netPct) < 1e-9);
  }
});

test("run-off leaves unrealised P&L outside closed return when the quote history ends first", () => {
  const study = drainStudy(false);
  for (const run of backtestTopTen(study, [250]).runs) {
    assert.equal(run.runOff.cutoff.openBaskets, 1);
    assert.equal(run.openBaskets, 1);
    assert.equal(run.runOff.closedReturnPct, 0);
    assert.equal(run.runOff.flatAt, null);
    assert.equal(run.runOff.closedDuringRunOff, 0);
    assert.notEqual(run.netPct, run.runOff.closedReturnPct);
  }
  assert.throws(() => backtestTopTen({ ...study, seedEnd: study.end + 60_000 }), /seed cutoff/);
});

test("new signals cannot seed another market while an earlier basket is running off", () => {
  const study = drainStudy(false);
  const first = study.markets[0];
  const second = {
    ...first, symbol: "ETHUSDT",
    bars: first.bars.map(([at, open, high, low, close, volume]) =>
      [at, 100, at === study.seedEnd ? 102 : 100, 100, 100, volume]),
  };
  for (const run of backtestTopTen({ ...study, markets: [first, second] }, [250]).runs) {
    assert.equal(run.fills, 1);
    assert.equal(run.markets[1].fills, 0);
    assert.equal(run.openBaskets, 1);
  }
});

test("an already-open basket can recover during run-off before closing at its revised target", () => {
  const study = drainStudy(false);
  study.markets[0].bars = study.markets[0].bars.map((bar) => {
    if (bar[0] === study.seedEnd) return [bar[0], 100, 103, 100, 100, 8];
    if (bar[0] === study.seedEnd + 60_000) return [bar[0], 100, 100, 98, 98, 8];
    return bar;
  });
  for (const run of backtestTopTen(study, [250]).runs) {
    assert.equal(run.peakEntries, 2);
    assert.equal(run.fills, 2);
    assert.equal(run.openBaskets, 0);
    assert.equal(run.runOff.closedDuringRunOff, 1);
    assert.ok(Date.parse(run.runOff.flatAt) >= study.seedEnd + 60_000);
  }
});
