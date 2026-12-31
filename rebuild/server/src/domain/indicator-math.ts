/**
 * The indicator maths behind the Strategy builder.
 *
 * Every indicator in the catalogue (`indicators.ts`) that reads candles is
 * computed here as a series: one value per candle, NaN until the window is
 * full. The same function serves the live check and the test on past prices,
 * so a rule cannot pass in one and fail in the other for a reason of maths.
 *
 * Liquidation indicators read the liquidation feed, not candles, so they are
 * not here: `computable(id)` says which ones are.
 *
 * Conventions: a candle's value is known when it closes. `len` and the other
 * parameters take the catalogue's defaults when not given.
 */

import { indicators } from "./indicators.ts";
import { isSmcIndicator, smcLookback, smcSeries } from "./smc.ts";
import { isTaIndicator, taLookback, taSeries } from "./ta-lib.ts";

export interface Bar {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  /** Traded volume in the base coin. Missing counts as 0. */
  readonly v?: number;
}

type Series = number[];
type Params = Record<string, number>;

/* ------------------------------------------------------------- building blocks */

const nan = (n: number): Series => new Array(n).fill(NaN);
const ok = (x: number) => Number.isFinite(x);

function sma(src: Series, len: number): Series {
  const out = nan(src.length);
  let sum = 0, count = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (!ok(x)) { sum = 0; count = 0; continue; }
    sum += x; count++;
    if (count > len) { sum -= src[i - len]; count = len; }
    if (count === len) out[i] = sum / len;
  }
  return out;
}

/** Exponential average seeded with the simple average of the first `len` values. */
function ema(src: Series, len: number, alpha = 2 / (len + 1)): Series {
  const out = nan(src.length);
  let prev = NaN, seed = 0, count = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (!ok(x)) continue;
    if (!ok(prev)) {
      seed += x; count++;
      if (count === len) { prev = seed / len; out[i] = prev; }
      continue;
    }
    prev = alpha * x + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

/** Wilder's average (RMA). */
const rma = (src: Series, len: number) => ema(src, len, 1 / len);

function wma(src: Series, len: number): Series {
  const out = nan(src.length);
  const denom = (len * (len + 1)) / 2;
  for (let i = len - 1; i < src.length; i++) {
    let sum = 0, good = true;
    for (let k = 0; k < len; k++) {
      const x = src[i - len + 1 + k];
      if (!ok(x)) { good = false; break; }
      sum += x * (k + 1);
    }
    if (good) out[i] = sum / denom;
  }
  return out;
}

function windowed(src: Series, len: number, fn: (values: number[]) => number): Series {
  const out = nan(src.length);
  for (let i = len - 1; i < src.length; i++) {
    const values = src.slice(i - len + 1, i + 1);
    if (values.every(ok)) out[i] = fn(values);
  }
  return out;
}

const stdev = (src: Series, len: number) => windowed(src, len, (v) => {
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
});
const highest = (src: Series, len: number) => windowed(src, len, (v) => Math.max(...v));
const lowest = (src: Series, len: number) => windowed(src, len, (v) => Math.min(...v));
const sum = (src: Series, len: number) => windowed(src, len, (v) => v.reduce((a, b) => a + b, 0));

const zip = (a: Series, b: Series, fn: (x: number, y: number) => number): Series => a.map((x, i) => (ok(x) && ok(b[i]) ? fn(x, b[i]) : NaN));
const pctGap = (price: Series, line: Series) => zip(price, line, (p, m) => (m === 0 ? NaN : ((p - m) / m) * 100));
const shift = (src: Series, n: number): Series => src.map((_, i) => (i - n >= 0 ? src[i - n] : NaN));
const change = (src: Series, n = 1) => zip(src, shift(src, n), (x, y) => x - y);

function trueRange(b: readonly Bar[]): Series {
  return b.map((bar, i) => (i === 0 ? bar.h - bar.l : Math.max(bar.h - bar.l, Math.abs(bar.h - b[i - 1].c), Math.abs(bar.l - b[i - 1].c))));
}

function rsiOf(src: Series, len: number): Series {
  const up = change(src).map((d) => (ok(d) ? Math.max(d, 0) : NaN));
  const down = change(src).map((d) => (ok(d) ? Math.max(-d, 0) : NaN));
  return zip(rma(up, len), rma(down, len), (u, d) => (d === 0 ? (u === 0 ? 50 : 100) : 100 - 100 / (1 + u / d)));
}

function stochOf(src: Series, hi: Series, lo: Series, len: number): Series {
  const hh = highest(hi, len), ll = lowest(lo, len);
  return src.map((x, i) => (ok(hh[i]) && ok(ll[i]) ? (hh[i] === ll[i] ? 50 : ((x - ll[i]) / (hh[i] - ll[i])) * 100) : NaN));
}

function dmi(b: readonly Bar[], len: number) {
  const plus: Series = [], minus: Series = [];
  b.forEach((bar, i) => {
    if (i === 0) { plus.push(NaN); minus.push(NaN); return; }
    const up = bar.h - b[i - 1].h, down = b[i - 1].l - bar.l;
    plus.push(up > down && up > 0 ? up : 0);
    minus.push(down > up && down > 0 ? down : 0);
  });
  const tr = rma(trueRange(b).map((x, i) => (i === 0 ? NaN : x)), len);
  const pdi = zip(rma(plus, len), tr, (p, t) => (t === 0 ? 0 : (p / t) * 100));
  const mdi = zip(rma(minus, len), tr, (m, t) => (t === 0 ? 0 : (m / t) * 100));
  const dx = zip(pdi, mdi, (p, m) => (p + m === 0 ? 0 : (Math.abs(p - m) / (p + m)) * 100));
  return { pdi, mdi, adx: rma(dx, len) };
}

function supertrend(b: readonly Bar[], len: number, mult: number): Series {
  const atr = rma(trueRange(b), len);
  const out = nan(b.length);
  let upper = NaN, lower = NaN, dirUp = true;
  for (let i = 0; i < b.length; i++) {
    if (!ok(atr[i])) continue;
    const mid = (b[i].h + b[i].l) / 2;
    const basicUp = mid + mult * atr[i], basicLo = mid - mult * atr[i];
    const prevClose = i > 0 ? b[i - 1].c : b[i].c;
    upper = !ok(upper) || basicUp < upper || prevClose > upper ? basicUp : upper;
    lower = !ok(lower) || basicLo > lower || prevClose < lower ? basicLo : lower;
    if (dirUp && b[i].c < lower) dirUp = false;
    else if (!dirUp && b[i].c > upper) dirUp = true;
    out[i] = dirUp ? lower : upper;
  }
  return out;
}

function psar(b: readonly Bar[], stepSize: number, max: number): Series {
  const out = nan(b.length);
  if (b.length < 2) return out;
  let up = b[1].c >= b[0].c;
  let sar = up ? b[0].l : b[0].h;
  let ep = up ? b[1].h : b[1].l;
  let af = stepSize;
  for (let i = 1; i < b.length; i++) {
    sar = sar + af * (ep - sar);
    if (up) {
      sar = Math.min(sar, b[i - 1].l, i > 1 ? b[i - 2].l : b[i - 1].l);
      if (b[i].l < sar) { up = false; sar = ep; ep = b[i].l; af = stepSize; }
      else if (b[i].h > ep) { ep = b[i].h; af = Math.min(max, af + stepSize); }
    } else {
      sar = Math.max(sar, b[i - 1].h, i > 1 ? b[i - 2].h : b[i - 1].h);
      if (b[i].h > sar) { up = true; sar = ep; ep = b[i].h; af = stepSize; }
      else if (b[i].l < ep) { ep = b[i].l; af = Math.min(max, af + stepSize); }
    }
    out[i] = sar;
  }
  return out;
}

function linreg(src: Series, len: number) {
  const slope = nan(src.length), value = nan(src.length);
  const xm = (len - 1) / 2;
  const sxx = Array.from({ length: len }, (_, k) => (k - xm) ** 2).reduce((a, c) => a + c, 0);
  for (let i = len - 1; i < src.length; i++) {
    const w = src.slice(i - len + 1, i + 1);
    if (!w.every(ok)) continue;
    const ym = w.reduce((a, c) => a + c, 0) / len;
    const sxy = w.reduce((a, y, k) => a + (k - xm) * (y - ym), 0);
    slope[i] = sxy / sxx;
    value[i] = ym + slope[i] * (len - 1 - xm);
  }
  return { slope, value };
}

/** Accumulation and distribution line. */
function adLine(b: readonly Bar[]): Series {
  let acc = 0;
  return b.map((bar) => {
    const range = bar.h - bar.l;
    acc += range === 0 ? 0 : (((bar.c - bar.l) - (bar.h - bar.c)) / range) * (bar.v ?? 0);
    return acc;
  });
}

function obvLine(b: readonly Bar[]): Series {
  let acc = 0;
  return b.map((bar, i) => {
    if (i > 0) acc += bar.c > b[i - 1].c ? (bar.v ?? 0) : bar.c < b[i - 1].c ? -(bar.v ?? 0) : 0;
    return acc;
  });
}

const zscoreOf = (src: Series, len: number) => {
  const m = sma(src, len), s = stdev(src, len);
  return src.map((x, i) => (ok(m[i]) && ok(s[i]) ? (s[i] === 0 ? 0 : (x - m[i]) / s[i]) : NaN));
};

/* --------------------------------------------------------------- the catalogue */

type Calc = (b: readonly Bar[], p: Params) => Series;

/**
 * One field of every candle, built once per candle list: formulas read these
 * inside per-candle callbacks, so rebuilding them each time would be quadratic.
 * The arrays are shared, so formulas only ever read them.
 */
function field(pick: (x: Bar) => number): (b: readonly Bar[]) => Series {
  const made = new WeakMap<readonly Bar[], Series>();
  return (b) => {
    let out = made.get(b);
    if (!out) { out = b.map(pick); made.set(b, out); }
    return out;
  };
}
const close = field((x) => x.c);
const high = field((x) => x.h);
const low = field((x) => x.l);
const vol = field((x) => x.v ?? 0);
const mid = field((x) => (x.h + x.l) / 2);
const typical = field((x) => (x.h + x.l + x.c) / 3);
const range = (x: Bar) => x.h - x.l;
const body = (x: Bar) => Math.abs(x.c - x.o);
const flag = (b: readonly Bar[], from: number, test: (i: number) => number): Series => b.map((_, i) => (i < from ? NaN : test(i)));

function hma(src: Series, len: number): Series {
  const half = wma(src, Math.max(1, Math.floor(len / 2)));
  const full = wma(src, len);
  return wma(zip(half, full, (a, c) => 2 * a - c), Math.max(1, Math.round(Math.sqrt(len))));
}

const awesome = (b: readonly Bar[]) => zip(sma(mid(b), 5), sma(mid(b), 34), (a, c) => a - c);

function macd(b: readonly Bar[], p: Params) {
  const line = zip(ema(close(b), p.fast), ema(close(b), p.slow), (a, c) => a - c);
  const signal = ema(line, p.signal ?? 9);
  return { line, hist: zip(line, signal, (a, c) => a - c) };
}

function keltner(b: readonly Bar[], len: number, mult: number) {
  const centre = ema(close(b), len);
  const atr = rma(trueRange(b), len);
  return { centre, upper: zip(centre, atr, (c, a) => c + mult * a), lower: zip(centre, atr, (c, a) => c - mult * a) };
}

function bollinger(b: readonly Bar[], len: number, mult: number) {
  const centre = sma(close(b), len), sd = stdev(close(b), len);
  return { centre, upper: zip(centre, sd, (c, s) => c + mult * s), lower: zip(centre, sd, (c, s) => c - mult * s) };
}

const CALC: Record<string, Calc> = {
  rsi: (b, p) => rsiOf(close(b), p.len),
  stoch_k: (b, p) => sma(stochOf(close(b), high(b), low(b), p.len), p.smooth),
  stoch_d: (b, p) => sma(sma(stochOf(close(b), high(b), low(b), p.len), p.smooth), p.dLen),
  stoch_rsi: (b, p) => { const r = rsiOf(close(b), p.rsiLen); return stochOf(r, r, r, p.len); },
  macd_hist: (b, p) => macd(b, p).hist,
  macd_line: (b, p) => macd(b, p).line,
  cci: (b, p) => {
    const tp = typical(b), m = sma(tp, p.len);
    const md = windowed(tp, p.len, (v) => { const a = v.reduce((x, y) => x + y, 0) / v.length; return v.reduce((x, y) => x + Math.abs(y - a), 0) / v.length; });
    return tp.map((x, i) => (ok(m[i]) && ok(md[i]) ? (md[i] === 0 ? 0 : (x - m[i]) / (0.015 * md[i])) : NaN));
  },
  willr: (b, p) => stochOf(close(b), high(b), low(b), p.len).map((x) => x - 100),
  uo: (b, p) => {
    const bp = b.map((x, i) => x.c - Math.min(x.l, i ? b[i - 1].c : x.l));
    const tr = trueRange(b);
    const avg = (n: number) => zip(sum(bp, n), sum(tr, n), (x, y) => (y === 0 ? 0 : x / y));
    const a = avg(p.a), m = avg(p.b), d = avg(p.d);
    return a.map((x, i) => (ok(x) && ok(m[i]) && ok(d[i]) ? (100 * (4 * x + 2 * m[i] + d[i])) / 7 : NaN));
  },
  roc: (b, p) => pctGap(close(b), shift(close(b), p.len)),
  di_diff: (b, p) => { const d = dmi(b, p.len); return zip(d.pdi, d.mdi, (x, y) => x - y); },
  adx: (b, p) => dmi(b, p.len).adx,
  ema_dist: (b, p) => pctGap(close(b), ema(close(b), p.len)),
  sma_dist: (b, p) => pctGap(close(b), sma(close(b), p.len)),
  wma_dist: (b, p) => pctGap(close(b), wma(close(b), p.len)),
  vwma_dist: (b, p) => pctGap(close(b), zip(sum(close(b).map((c, i) => c * vol(b)[i]), p.len), sum(vol(b), p.len), (x, y) => (y === 0 ? NaN : x / y))),
  vwap_dist: (b, p) => pctGap(close(b), zip(sum(typical(b).map((c, i) => c * vol(b)[i]), p.len), sum(vol(b), p.len), (x, y) => (y === 0 ? NaN : x / y))),
  ema_cross: (b, p) => pctGap(ema(close(b), p.fast), ema(close(b), p.slow)),
  supertrend_dist: (b, p) => pctGap(close(b), supertrend(b, p.len, p.mult)),
  psar_dist: (b, p) => pctGap(close(b), psar(b, p.step, p.max)),
  aroon_diff: (b, p) => b.map((_, i) => {
    if (i < p.len) return NaN;
    let hi = i, lo = i;
    for (let k = i - p.len; k <= i; k++) { if (b[k].h >= b[hi].h) hi = k; if (b[k].l <= b[lo].l) lo = k; }
    return (100 * (p.len - (i - hi))) / p.len - (100 * (p.len - (i - lo))) / p.len;
  }),
  bb_pctb: (b, p) => { const bb = bollinger(b, p.len, p.mult); return close(b).map((c, i) => (ok(bb.upper[i]) ? (bb.upper[i] === bb.lower[i] ? 0.5 : (c - bb.lower[i]) / (bb.upper[i] - bb.lower[i])) : NaN)); },
  bb_width: (b, p) => { const bb = bollinger(b, p.len, p.mult); return bb.centre.map((c, i) => (ok(c) && c !== 0 ? ((bb.upper[i] - bb.lower[i]) / c) * 100 : NaN)); },
  atr_pct: (b, p) => zip(rma(trueRange(b), p.len), close(b), (a, c) => (c === 0 ? NaN : (a / c) * 100)),
  vol_spike: (b, p) => zip(vol(b), shift(sma(vol(b), p.len), 1), (v, m) => (m === 0 ? NaN : v / m)),
  obv_slope: (b, p) => zip(change(obvLine(b), p.len), sma(vol(b), p.len), (d, m) => (m === 0 ? 0 : d / m)),
  mfi: (b, p) => {
    const tp = typical(b);
    const flow = tp.map((x, i) => x * vol(b)[i]);
    const pos = flow.map((f, i) => (i && tp[i] > tp[i - 1] ? f : 0));
    const neg = flow.map((f, i) => (i && tp[i] < tp[i - 1] ? f : 0));
    return zip(sum(pos, p.len), sum(neg, p.len), (x, y) => (y === 0 ? (x === 0 ? 50 : 100) : 100 - 100 / (1 + x / y)));
  },
  engulfing: (b) => flag(b, 1, (i) => {
    const a = b[i - 1], c = b[i];
    const top = Math.max(a.o, a.c), bottom = Math.min(a.o, a.c);
    if (a.c < a.o && c.c > c.o && c.c >= top && c.o <= bottom) return 1;
    if (a.c > a.o && c.c < c.o && c.o >= top && c.c <= bottom) return -1;
    return 0;
  }),
  pinbar: (b) => flag(b, 0, (i) => {
    const x = b[i], r = range(x);
    if (r === 0 || body(x) > r * 0.3) return 0;
    const lower = Math.min(x.o, x.c) - x.l, upper = x.h - Math.max(x.o, x.c);
    if (lower >= r * 0.6) return 1;
    if (upper >= r * 0.6) return -1;
    return 0;
  }),
  inside_bar: (b) => flag(b, 1, (i) => (b[i].h <= b[i - 1].h && b[i].l >= b[i - 1].l ? 1 : 0)),
  outside_bar: (b) => flag(b, 1, (i) => (b[i].h >= b[i - 1].h && b[i].l <= b[i - 1].l ? 1 : 0)),
  cmo: (b, p) => {
    const d = change(close(b));
    return zip(sum(d.map((x) => (ok(x) ? Math.max(x, 0) : NaN)), p.len), sum(d.map((x) => (ok(x) ? Math.max(-x, 0) : NaN)), p.len), (u, w) => (u + w === 0 ? 0 : ((u - w) / (u + w)) * 100));
  },
  trix: (b, p) => { const t = ema(ema(ema(close(b), p.len), p.len), p.len); return pctGap(t, shift(t, 1)); },
  ao: (b) => awesome(b),
  ac: (b) => { const a = awesome(b); return zip(a, sma(a, 5), (x, y) => x - y); },
  ppo: (b, p) => pctGap(ema(close(b), p.fast), ema(close(b), p.slow)),
  force_index: (b, p) => ema(change(close(b)).map((d, i) => d * vol(b)[i]), p.len),
  // The close half a window back against the average now: the trend drops out.
  dpo: (b, p) => pctGap(shift(close(b), Math.floor(p.len / 2) + 1), sma(close(b), p.len)),
  elder_bull: (b, p) => pctGap(high(b), ema(close(b), p.len)),
  elder_bear: (b, p) => pctGap(low(b), ema(close(b), p.len)),
  hma_dist: (b, p) => pctGap(close(b), hma(close(b), p.len)),
  dema_dist: (b, p) => { const e = ema(close(b), p.len); return pctGap(close(b), zip(e, ema(e, p.len), (x, y) => 2 * x - y)); },
  tema_dist: (b, p) => { const e1 = ema(close(b), p.len), e2 = ema(e1, p.len), e3 = ema(e2, p.len); return pctGap(close(b), e1.map((x, i) => 3 * x - 3 * e2[i] + e3[i])); },
  ichimoku_kijun: (b, p) => pctGap(close(b), zip(highest(high(b), p.kijunLen), lowest(low(b), p.kijunLen), (x, y) => (x + y) / 2)),
  ichimoku_tk: (b, p) => pctGap(
    zip(highest(high(b), p.tenkanLen), lowest(low(b), p.tenkanLen), (x, y) => (x + y) / 2),
    zip(highest(high(b), p.kijunLen), lowest(low(b), p.kijunLen), (x, y) => (x + y) / 2)),
  vortex_diff: (b, p) => {
    const vp = b.map((x, i) => (i ? Math.abs(x.h - b[i - 1].l) : NaN));
    const vm = b.map((x, i) => (i ? Math.abs(x.l - b[i - 1].h) : NaN));
    const tr = sum(trueRange(b).map((x, i) => (i ? x : NaN)), p.len);
    return zip(zip(sum(vp, p.len), tr, (x, y) => x / y), zip(sum(vm, p.len), tr, (x, y) => x / y), (x, y) => x - y);
  },
  keltner_pos: (b, p) => { const k = keltner(b, p.len, p.mult); return close(b).map((c, i) => (ok(k.upper[i]) ? (k.upper[i] === k.lower[i] ? 0 : ((c - k.centre[i]) / (k.upper[i] - k.centre[i]))) : NaN)); },
  keltner_width: (b, p) => { const k = keltner(b, p.len, p.mult); return k.centre.map((c, i) => (ok(c) && c !== 0 ? ((k.upper[i] - k.lower[i]) / c) * 100 : NaN)); },
  donchian_pos: (b, p) => stochOf(close(b), high(b), low(b), p.len),
  donchian_width: (b, p) => zip(zip(highest(high(b), p.len), lowest(low(b), p.len), (x, y) => x - y), close(b), (r, c) => (c === 0 ? NaN : (r / c) * 100)),
  stdev_pct: (b, p) => zip(stdev(close(b), p.len), sma(close(b), p.len), (s, m) => (m === 0 ? NaN : (s / m) * 100)),
  zscore: (b, p) => zscoreOf(close(b), p.len),
  choppiness: (b, p) => {
    const tr = sum(trueRange(b), p.len);
    const span = zip(highest(high(b), p.len), lowest(low(b), p.len), (x, y) => x - y);
    return zip(tr, span, (t, s) => (s <= 0 ? NaN : (100 * Math.log10(t / s)) / Math.log10(p.len)));
  },
  mass_index: (b, p) => { const r = b.map(range); const e1 = ema(r, 9), e2 = ema(e1, 9); return sum(zip(e1, e2, (x, y) => (y === 0 ? 1 : x / y)), p.sum); },
  cmf: (b, p) => {
    const mfv = b.map((x) => (range(x) === 0 ? 0 : (((x.c - x.l) - (x.h - x.c)) / range(x)) * (x.v ?? 0)));
    return zip(sum(mfv, p.len), sum(vol(b), p.len), (x, y) => (y === 0 ? 0 : x / y));
  },
  chaikin_osc: (b) => { const ad = adLine(b); return zip(ema(ad, 3), ema(ad, 10), (x, y) => x - y); },
  ad_slope: (b, p) => zip(change(adLine(b), p.len), sma(vol(b), p.len), (d, m) => (m === 0 ? 0 : d / m)),
  pvo: (b, p) => pctGap(ema(vol(b), p.fast), ema(vol(b), p.slow)),
  vol_roc: (b, p) => pctGap(vol(b), shift(vol(b), p.len)),
  hh_dist: (b, p) => pctGap(close(b), shift(highest(high(b), p.len), 1)),
  ll_dist: (b, p) => pctGap(close(b), shift(lowest(low(b), p.len), 1)),
  body_pct: (b) => b.map((x) => (x.o === 0 ? NaN : ((x.c - x.o) / x.o) * 100)),
  consec: (b) => {
    let run = 0;
    return b.map((x, i) => {
      if (i === 0) return NaN;
      const d = Math.sign(x.c - b[i - 1].c);
      run = d === 0 ? 0 : Math.sign(run) === d ? run + d : d;
      run = Math.max(-10, Math.min(10, run));
      return run;
    });
  },
  gap_pct: (b) => b.map((x, i) => (i && b[i - 1].c ? ((x.o - b[i - 1].c) / b[i - 1].c) * 100 : NaN)),
  tsi: (b, p) => {
    const d = change(close(b));
    const num = ema(ema(d, p.long), p.short), den = ema(ema(d.map(Math.abs), p.long), p.short);
    return zip(num, den, (x, y) => (y === 0 ? 0 : (x / y) * 100));
  },
  fisher: (b, p) => {
    const m = mid(b), hh = highest(m, p.len), ll = lowest(m, p.len);
    const out = nan(b.length);
    let value = 0, fish = 0;
    for (let i = 0; i < b.length; i++) {
      if (!ok(hh[i])) continue;
      const pos = hh[i] === ll[i] ? 0 : (m[i] - ll[i]) / (hh[i] - ll[i]) - 0.5;
      // Ehlers: 0.33 * 2 * (position - 0.5) + 0.67 * previous; `pos` is already position - 0.5.
      value = Math.max(-0.999, Math.min(0.999, 0.66 * pos + 0.67 * value));
      fish = 0.5 * Math.log((1 + value) / (1 - value)) + 0.5 * fish;
      out[i] = fish;
    }
    return out;
  },
  rvi: (b, p) => zip(sma(b.map((x) => x.c - x.o), p.len), sma(b.map(range), p.len), (x, y) => (y === 0 ? 0 : x / y)),
  kst: (b, p) => {
    const rc = (n: number) => pctGap(close(b), shift(close(b), n));
    const s = (n: number) => sma(rc(n), p.s);
    const a = s(p.r1), c = s(p.r2), d = s(p.r3), e = s(p.r4);
    return a.map((x, i) => x + 2 * c[i] + 3 * d[i] + 4 * e[i]);
  },
  coppock: (b, p) => wma(zip(pctGap(close(b), shift(close(b), p.r1)), pctGap(close(b), shift(close(b), p.r2)), (x, y) => x + y), p.wma),
  rsi_ma_diff: (b, p) => { const r = rsiOf(close(b), p.rsiLen); return zip(r, sma(r, p.maLen), (x, y) => x - y); },
  linreg_slope: (b, p) => zip(linreg(close(b), p.len).slope, close(b), (s, c) => (c === 0 ? NaN : (s / c) * 100)),
  linreg_dist: (b, p) => pctGap(close(b), linreg(close(b), p.len).value),
  median_dist: (b, p) => pctGap(close(b), windowed(close(b), p.len, (v) => { const s = [...v].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; })),
  ema_slope: (b, p) => { const e = ema(close(b), p.len); return pctGap(e, shift(e, p.bars)); },
  ribbon: (b) => {
    const lines = [8, 13, 21, 34, 55].map((n) => ema(close(b), n));
    return b.map((_, i) => {
      if (!lines.every((l) => ok(l[i]))) return NaN;
      let score = 0;
      for (let k = 0; k < 4; k++) score += lines[k][i] > lines[k + 1][i] ? 25 : lines[k][i] < lines[k + 1][i] ? -25 : 0;
      return score;
    });
  },
  atr_ratio: (b, p) => zip(rma(trueRange(b), p.fast), rma(trueRange(b), p.slow), (x, y) => (y === 0 ? NaN : x / y)),
  squeeze_on: (b, p) => {
    const bb = bollinger(b, p.bbLen, p.bbMult), k = keltner(b, p.kcLen, p.kcMult);
    return bb.upper.map((u, i) => (ok(u) && ok(k.upper[i]) ? (u < k.upper[i] && bb.lower[i] > k.lower[i] ? 1 : 0) : NaN));
  },
  stdev_rank: (b, p) => {
    const s = stdev(close(b), p.len);
    return s.map((x, i) => {
      if (!ok(x) || i < p.rank - 1) return NaN;
      const w = s.slice(i - p.rank + 1, i + 1).filter(ok);
      return (w.filter((y) => y < x).length / w.length) * 100;
    });
  },
  vol_zscore: (b, p) => zscoreOf(vol(b), p.len),
  eom: (b, p) => sma(b.map((x, i) => {
    if (!i || !(x.v ?? 0) || range(x) === 0) return i ? 0 : NaN;
    const move = (x.h + x.l) / 2 - (b[i - 1].h + b[i - 1].l) / 2;
    return (move * range(x) * 1e6) / (x.v ?? 1) / ((x.h + x.l) / 2);
  }), p.len),
  upvol_share: (b, p) => zip(sum(b.map((x) => (x.c > x.o ? x.v ?? 0 : 0)), p.len), sum(vol(b), p.len), (x, y) => (y === 0 ? 50 : (x / y) * 100)),
  obv_zscore: (b, p) => zscoreOf(obvLine(b), p.len),
  doji: (b, p) => b.map((x) => (range(x) === 0 ? 1 : body(x) <= (range(x) * p.bodyMaxPct) / 100 ? 1 : 0)),
  hammer: (b, p) => b.map((x) => {
    const lower = Math.min(x.o, x.c) - x.l, upper = x.h - Math.max(x.o, x.c);
    return range(x) > 0 && lower >= p.ratio * Math.max(body(x), range(x) * 0.02) && upper <= body(x) + range(x) * 0.1 ? 1 : 0;
  }),
  shooting_star: (b, p) => b.map((x) => {
    const lower = Math.min(x.o, x.c) - x.l, upper = x.h - Math.max(x.o, x.c);
    return range(x) > 0 && upper >= p.ratio * Math.max(body(x), range(x) * 0.02) && lower <= body(x) + range(x) * 0.1 ? 1 : 0;
  }),
  marubozu: (b, p) => b.map((x) => (range(x) > 0 && body(x) >= (range(x) * p.bodyMinPct) / 100 ? Math.sign(x.c - x.o) : 0)),
  three_soldiers: (b, p) => flag(b, p.n - 1, (i) => {
    for (let k = i - p.n + 1; k <= i; k++) {
      const x = b[k];
      if (!(x.c > x.o && range(x) > 0 && body(x) >= (range(x) * p.minBodyPct) / 100)) return 0;
      if (k > i - p.n + 1 && !(x.c > b[k - 1].c)) return 0;
    }
    return 1;
  }),
  three_crows: (b, p) => flag(b, p.n - 1, (i) => {
    for (let k = i - p.n + 1; k <= i; k++) {
      const x = b[k];
      if (!(x.c < x.o && range(x) > 0 && body(x) >= (range(x) * p.minBodyPct) / 100)) return 0;
      if (k > i - p.n + 1 && !(x.c < b[k - 1].c)) return 0;
    }
    return 1;
  }),
  wick_upper: (b) => b.map((x) => (range(x) === 0 ? 0 : ((x.h - Math.max(x.o, x.c)) / range(x)) * 100)),
  wick_lower: (b) => b.map((x) => (range(x) === 0 ? 0 : ((Math.min(x.o, x.c) - x.l) / range(x)) * 100)),
  range_pct: (b) => b.map((x) => (x.c === 0 ? NaN : (range(x) / x.c) * 100)),
  nr7: (b, p) => flag(b, p.n - 1, (i) => {
    const r = range(b[i]);
    for (let k = i - p.n + 1; k < i; k++) if (range(b[k]) <= r) return 0;
    return 1;
  }),
  tweezer_bottom: (b, p) => flag(b, 1, (i) => {
    const a = b[i - 1], c = b[i];
    return a.c < a.o && c.c > c.o && Math.abs(a.l - c.l) <= (Math.min(a.l, c.l) * p.tolPct) / 100 ? 1 : 0;
  }),
  tweezer_top: (b, p) => flag(b, 1, (i) => {
    const a = b[i - 1], c = b[i];
    return a.c > a.o && c.c < c.o && Math.abs(a.h - c.h) <= (Math.max(a.h, c.h) * p.tolPct) / 100 ? 1 : 0;
  }),
  close_pos: (b) => b.map((x) => (range(x) === 0 ? 50 : ((x.c - x.l) / range(x)) * 100)),
};

const byId = new Map(indicators.map((item) => [item.id as string, item as any]));

/** True when the indicator reads candles, so it can be checked live and on past prices. */
export function computable(id: string): boolean {
  return Object.hasOwn(CALC, id) || isSmcIndicator(id) || isTaIndicator(id);
}

/** Each parameter at the value given, or the catalogue's default, kept inside its range. */
export function paramsFor(id: string, given: Record<string, unknown> = {}): Params {
  const out: Params = {};
  for (const param of (byId.get(id)?.params ?? []) as { key: string; def: number; min?: number; max?: number; int?: boolean; choices?: [number, string][] }[]) {
    let value = Number(given[param.key]);
    if (!Number.isFinite(value)) value = param.def;
    if (param.min !== undefined) value = Math.max(param.min, value);
    if (param.max !== undefined) value = Math.min(param.max, value);
    if (param.choices && !param.choices.some(([choice]) => choice === value)) value = param.def;
    out[param.key] = param.int ? Math.round(value) : value;
  }
  return out;
}

/** The indicator's value on every candle; NaN where it is not ready. */
export function series(id: string, bars: readonly Bar[], given?: Record<string, unknown>, stepMs = 0): number[] {
  const params = paramsFor(id, given);
  if (isSmcIndicator(id)) return smcSeries(id, bars, params, stepMs);
  if (isTaIndicator(id)) return taSeries(id, bars, params, stepMs);
  const calc = CALC[id];
  return Object.hasOwn(CALC, id) ? calc(bars, params) : nan(bars.length);
}

/** Candles needed before the indicator settles, a generous estimate used for how much history to read. */
export function warmup(id: string, given?: Record<string, unknown>): number {
  const params = paramsFor(id, given);
  if (isSmcIndicator(id)) return smcLookback(id, params);
  if (isTaIndicator(id)) return Math.max(60, taLookback(id, params) * 4 + 20);
  const values = Object.values(params).filter((x) => x >= 1);
  const longest = values.length ? Math.max(...values) : 1;
  return Math.ceil(Math.max(60, longest * 4 + 10));
}
