// Measures the ready-made bots on real past prices, year by year, with the same
// replay the desk uses. Prints what docs/verification/READY-MADE-BOTS.md records.
//
//   node --experimental-strip-types scripts/check-ready-made-bots.mjs [COIN ...]
//
// Prices come from Bitget's public market data and funding from Aster's, because
// Bybit refuses many cloud regions. Both reach back to January 2023. Read-only, no key.
// Downloads are kept in the system's temporary folder, so a second run is quick.
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STARTERS } from "../rebuild/server/src/domain/averaging-bot.ts";
import { aggregate, readyStrategy } from "../rebuild/server/src/domain/strategy.ts";
import { prepareTest } from "../rebuild/server/src/runtime/strategy-test.ts";

const DAY = 86_400_000, M15 = 900_000;
const END = Math.floor(Date.now() / DAY) * DAY;
const FROM = Date.UTC(2023, 0, 1);
const coins = process.argv.slice(2).length ? process.argv.slice(2) : ["BTC", "ETH", "SOL", "XRP", "BNB", "DOGE", "LINK", "ADA", "HYPE"];
const cache = join(tmpdir(), "trellis-ready-made");
mkdirSync(cache, { recursive: true });

async function read(url, pick) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      const rows = pick(await response.json());
      if (Array.isArray(rows)) return rows;
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (attempt >= 6) throw new Error(`${url}: ${error.message}`);
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

async function history(coin) {
  const file = join(cache, `${coin}-${END}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const rows = new Map();
  const ends = [];
  for (let end = END; end > FROM; end -= 200 * M15) ends.push(end);
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < ends.length) {
      const end = ends[next++];
      for (const r of await read(`https://api.bitget.com/api/v2/mix/market/history-candles?symbol=${coin}USDT&productType=USDT-FUTURES&granularity=15m&endTime=${end}&limit=200`, (b) => b.data)) {
        rows.set(+r[0], { t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] });
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }));
  const funding = [];
  for (let since = FROM; ;) {
    const page = await read(`https://fapi.asterdex.com/fapi/v1/fundingRate?symbol=${coin}USDT&limit=1000&startTime=${since}`, (b) => b);
    funding.push(...page.map((x) => ({ t: x.fundingTime, rate: +x.fundingRate })));
    if (page.length < 1000) break;
    since = page.at(-1).fundingTime + 1;
  }
  const out = { bars: [...rows.values()].filter((b) => b.t < END).sort((a, b) => a.t - b.t), funding };
  writeFileSync(file, JSON.stringify(out));
  return out;
}

const PERIODS = [["2023 (from Mar)", Date.UTC(2023, 2, 1), Date.UTC(2024, 0, 1)], ["2024", Date.UTC(2024, 0, 1), Date.UTC(2025, 0, 1)],
  ["2025", Date.UTC(2025, 0, 1), Date.UTC(2026, 0, 1)], ["2026", Date.UTC(2026, 0, 1), Math.min(END, Date.UTC(2027, 0, 1))], ["last 90 days", END - 90 * DAY, END]];
const settings = { ...STARTERS[0].settings };
const def = readyStrategy(settings.strategyId).def;
console.log(["coin", ...PERIODS.map((p) => p[0]), "deepest dip, 2026", "90-day stretches in profit"].join(" | "));
for (const coin of coins) {
  const { bars, funding } = await history(coin);
  const frames = { 60: aggregate(bars, 15, 60), 240: aggregate(bars, 15, 240), 1440: aggregate(bars, 15, 1440) };
  const source = async (_symbol, _category, minutes, from, to) => frames[minutes].filter((b) => b.t >= from && b.t + minutes * 60_000 <= to);
  const paid = async (_symbol, _category, from, to) => funding.filter((f) => f.t >= from && f.t <= to);
  // Every period starts flat, and its indicators are settled on the prices before it.
  const run = async (from, to) => (bars[0].t > from - 50 * DAY ? null
    : (await prepareTest({ ...settings, symbol: `${coin}USDT` }, def, source, to, { days: (to - from) / DAY, funding: paid })).replay());
  const cells = [];
  for (const [, from, to] of PERIODS) cells.push(await run(from, to));
  let good = 0, all = 0;
  for (let from = Date.UTC(2023, 2, 1); from + 90 * DAY <= END; from += 15 * DAY) {
    const r = await run(from, from + 90 * DAY);
    if (r) { all++; if (r.returnPct > 0) good++; }
  }
  console.log([coin, ...cells.map((r) => (r ? `${r.returnPct > 0 ? "+" : ""}${r.returnPct.toFixed(1)}%` : "-")), cells[3] ? `-${cells[3].maxDrawdownPct.toFixed(0)}%` : "-", `${good} of ${all}`].join(" | "));
}
