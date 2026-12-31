/** Shared indicator series and causal Smart Money Concepts, with no exchange access. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { indicators } from "../src/domain/indicators.ts";
import { computable, paramsFor, series, warmup } from "../src/domain/indicator-math.ts";
import { firesOn, validateStrategy } from "../src/domain/strategy.ts";
import { taLookback } from "../src/domain/ta-lib.ts";

const MIN = 60_000;
const bars = (values) => values.map(([o, h, l, c], i) => ({ t: i * MIN, o, h, l, c, v: 100 + i }));
const ta = indicators.filter((indicator) => indicator.id.startsWith("ta_"));
const smc = indicators.filter((indicator) => indicator.id.startsWith("smc_"));

test("the official library reads aligned numeric, multi-output and candle pattern series", () => {
  const rising = bars([[1, 2, 1, 1], [2, 3, 2, 2], [3, 4, 3, 3], [4, 5, 4, 4], [5, 6, 5, 5]]);
  assert.deepEqual(series("ta_sma", rising, { optInTimePeriod: 3 }), [NaN, NaN, 2, 3, 4]);
  assert.deepEqual(series("ta_sma", rising.slice(0, 2), { optInTimePeriod: 3 }), [NaN, NaN]);
  assert.deepEqual(series("ta_atr", rising, { optInTimePeriod: 2 }), [NaN, NaN, 2, 2, 2]);
  assert.equal(taLookback("ta_sma", paramsFor("ta_sma", { optInTimePeriod: 3 })), 2);
  assert.equal(series("ta_bbands_1", rising, { optInTimePeriod: 3 }).at(-1), 4);
  assert.ok(series("ta_bbands_0", rising, { optInTimePeriod: 3 }).at(-1) > 4);
  assert.ok(series("ta_bbands_2", rising, { optInTimePeriod: 3 }).at(-1) < 4);

  const engulfing = bars([[10, 12, 9, 11], [10, 11, 8, 9], [8, 12, 7, 11]]);
  assert.deepEqual(series("ta_cdlengulfing", engulfing), [NaN, NaN, 100]);
  const gap = [{ ...rising[0] }, { ...rising[1] }, ...rising.slice(2).map((bar) => ({ ...bar, t: bar.t + MIN }))];
  assert.deepEqual(series("ta_sma", gap, { optInTimePeriod: 3 }), [NaN, NaN, NaN, NaN, 4]);
  const withoutVolume = rising.map(({ v, ...value }) => value);
  assert.ok(series("ta_mfi", withoutVolume, { optInTimePeriod: 2 }).every(Number.isNaN));
});

test("every advertised TA-Lib output computes on candles and preserves the prefix", () => {
  const wave = Array.from({ length: 1200 }, (_, i) => {
    const c = 0.55 + Math.sin(i / 7) * 0.2 + Math.cos(i / 15) * 0.05;
    const o = c + Math.sin(i / 2) * 0.007;
    return [o, Math.max(o, c) + 0.01 + Math.abs(Math.sin(i)) * 0.01, Math.min(o, c) - 0.01, c];
  });
  const candles = bars(wave);
  assert.ok(ta.length >= 250 && ta.filter(({ id }) => id.startsWith("ta_cdl")).length === 61);
  assert.equal(new Set(indicators.map(({ id }) => id)).size, indicators.length);
  for (const { id } of ta) {
    assert.equal(computable(id), true, id);
    const params = paramsFor(id);
    const lookback = taLookback(id, params);
    assert.ok(lookback >= 0 && warmup(id) >= lookback, id);
    const whole = series(id, candles);
    const prefix = series(id, candles.slice(0, 850));
    assert.ok(whole.some(Number.isFinite), id);
    assert.ok(whole.slice(0, lookback).every(Number.isNaN), id);
    for (const [i, value] of prefix.entries()) {
      assert.ok(Object.is(value, whole[i]) || Math.abs(value - whole[i]) <= 1e-9 * Math.max(1, Math.abs(value)), `${id} revised candle ${i}`);
    }
  }
  for (const id of ["ta_add", "ta_maxindex", "ta_obv", "ta_zigzag", "ta_correl"]) assert.equal(computable(id), false, id);
});

test("TA-Lib parameter choices are validated, and saved native rules keep their IDs", () => {
  const rule = (ind, params) => ({ long: [{ conditions: [{ ind, tf: "15m", op: "gt", value: 0, params }] }] });
  assert.equal(validateStrategy(rule("ta_ma", { optInMAType: 1, optInTimePeriod: 4 })).ok, true);
  assert.match(validateStrategy(rule("ta_ma", { optInMAType: 999 })).errors[0], /supported/);
  assert.match(validateStrategy(rule("ta_ma", { optInTimePeriod: 3000 })).errors[0], /between/);
  assert.equal(validateStrategy(rule("rsi", { len: 14 })).ok, true);
  assert.equal(computable("liq_count"), false);
});

test("SMC detects confirmed swings, a sweep, structure break and the first valid order block retest", () => {
  const candles = bars([
    [10, 11, 9, 10], [10, 14, 10, 13], [12, 12, 8, 9],
    [9, 13, 9, 11], [11, 15, 10, 13], [13, 14, 11, 12],
    [13, 17, 13, 16], [16, 16, 12, 13], [13, 14, 10, 12],
    [12, 14, 10, 13], [13, 14, 7, 7.5],
  ]);
  const p = { strength: 1, history: 20 };
  assert.deepEqual(series("smc_swing", candles, p).slice(0, 4), [NaN, NaN, -1, 1]);
  assert.equal(series("smc_sweep", candles, p)[4], -1, "wick above the swing and a close back below");
  assert.equal(series("smc_bos", candles, p)[6], 1, "first close through the next confirmed high");
  assert.equal(series("smc_ob", candles, p)[6], 1, "only identified on the break, not the earlier red candle");
  assert.equal(series("smc_ob_retest", candles, p)[7], 1);
  assert.equal(series("smc_ob_retest", candles, p)[8], 0, "same block is never counted twice");
  assert.equal(series("smc_choch", candles, p)[10], -1, "opposite direction to the last break");
  assert.equal(series("smc_bos", candles, p)[10], 0, "a first opposite break is named separately");
});

test("equal levels and a gap fill are only reported on the candle that confirms the event", () => {
  const eq = bars([
    [10, 11, 9, 10], [10, 15, 10, 13], [12, 12, 8, 9],
    [9, 15.01, 9, 14], [12, 13, 10, 11], [11, 15.1, 10, 14],
  ]);
  assert.equal(series("smc_equal_levels", eq, { strength: 1 })[4], -1);
  assert.equal(series("smc_pool_sweep", eq, { strength: 1 })[5], -1);

  const gap = bars([
    [10, 11, 9, 10], [10, 15, 10, 14], [14, 16, 13, 15],
    [15, 15, 12, 13], [13, 14, 10, 12], [12, 13, 10, 11],
  ]);
  assert.deepEqual(series("smc_fvg", gap).slice(0, 3), [NaN, NaN, 1]);
  assert.deepEqual(series("smc_fvg_fill", gap).slice(2), [0, 0, 1, 0]);

  const interrupted = gap.map((bar, i) => ({ ...bar, t: bar.t + (i > 1 ? MIN : 0) }));
  assert.ok(Number.isNaN(series("smc_fvg", interrupted)[2]), "a missing candle cannot form one side of a gap");

  const groups = [{ conditions: [{ ind: "smc_fvg", tf: "1m", op: "gt", value: 0, params: {} }] }];
  assert.deepEqual(firesOn(groups, gap, 1).slice(0, 3), [false, false, true]);
});

test("SMC never uses the future and forgets expired levels when live history rolls", () => {
  const prices = Array.from({ length: 1500 }, (_, i) => {
    const centre = 100 + i / 1000 + Math.sin(i * 1.67) * 10 + Math.cos(i / 10) * 8;
    return [centre + Math.cos(i), centre + 2, centre - 2, centre + Math.sin(i)];
  });
  const fit = bars(prices);
  for (const { id } of smc) {
    const whole = series(id, fit);
    for (const length of [32, 541, 841, 1199]) {
      assert.deepEqual(series(id, fit.slice(0, length)), whole.slice(0, length), id);
      const read = warmup(id) + 2;
      assert.deepEqual(series(id, fit.slice(Math.max(0, length - read), length)).at(-1), whole[length - 1], id);
    }
  }
});

test("a leading time gap cannot poison later consecutive candles", () => {
  const candles = bars([
    [8, 9, 8, 9], [10, 11, 9, 10], [10, 15, 10, 14], [14, 16, 13, 15],
  ]).map((bar, i) => ({ ...bar, t: bar.t + (i ? 4 * MIN : 0) }));
  assert.deepEqual(series("ta_sma", candles, { optInTimePeriod: 3 }, MIN), [NaN, NaN, NaN, 13]);
  assert.deepEqual(series("smc_fvg", candles, {}, MIN), [NaN, NaN, NaN, 1]);
  const groups = [{ conditions: [{ ind: "smc_fvg", tf: "1m", op: "gt", value: 0, params: {} }] }];
  assert.deepEqual(firesOn(groups, candles, 1), [false, false, false, true]);
});
