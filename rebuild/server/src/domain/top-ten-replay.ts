import { rankTopTen, TOP_TEN, TopTenPaper, topTenSeedWindow, validTopTenMarket } from "./top-ten.ts";
import type { TopTenMarket, TopTenPreparation, TopTenRanking } from "./top-ten.ts";

const minute = 60_000;
const profilePeriod = 15 * minute;
const rows = 48;
const fundingMaxGap = 8 * 60 * minute;

type Minute = readonly [number, number, number, number, number, number];
type Funding = readonly [number, number];

export interface TopTenHistory extends TopTenMarket {
  /** Open UTC timestamp, open, high, low, close and base volume. */
  bars: readonly Minute[];
  funding: readonly Funding[];
}

export interface TopTenReplayInput {
  start: number;
  end: number;
  /** Stop preparing or filling seeds here and keep managing held baskets through end. */
  seedEnd?: number;
  startingEquity: number;
  feeBps: number;
  markets: readonly TopTenHistory[];
  /** Optional recorded hourly USD market-cap snapshots. A missing tape is a fixed panel. */
  rankings?: readonly TopTenRanking[];
}

export type TopTenPricePath = "high-first" | "low-first";

interface VolumeBar {
  low: number;
  high: number;
  close: number;
  volume: number;
}

/** Causal 96 × 15m proxy. A minute's volume becomes known at its close. */
class VolumeProfile {
  private at = -1;
  private readonly closed: VolumeBar[] = [];
  private current: VolumeBar | null = null;

  observe(at: number, price: number, volume: number): void {
    const bucket = Math.floor(at / profilePeriod);
    if (bucket !== this.at) {
      if (this.current) this.closed.push(this.current);
      if (this.closed.length >= TOP_TEN.profileBars) this.closed.shift();
      this.at = bucket;
      this.current = { low: price, high: price, close: price, volume };
    } else {
      const bar = this.current!;
      bar.low = Math.min(bar.low, price);
      bar.high = Math.max(bar.high, price);
      bar.close = price;
      bar.volume += volume;
    }
  }

  preparation(price: number): TopTenPreparation | undefined {
    if (this.closed.length !== TOP_TEN.profileBars - 1 || !this.current) return;
    let low = this.current.low, high = this.current.high;
    for (const bar of this.closed) {
      low = Math.min(low, bar.low);
      high = Math.max(high, bar.high);
    }
    if (high === low) return;
    const width = (high - low) / rows;
    const weights = new Float64Array(rows);
    let total = 0;
    for (const bar of [...this.closed, this.current]) {
      // OHLC does not tell us where volume traded inside a candle.
      const midpoint = (bar.low + bar.high + bar.close) / 3;
      weights[Math.min(rows - 1, Math.floor((midpoint - low) / width))] += bar.volume;
      total += bar.volume;
    }
    if (!total) return;
    let centre = 0;
    for (let i = 1; i < rows; i++) if (weights[i] > weights[centre]) centre = i;
    let lower = centre, upper = centre, covered = weights[centre];
    while (covered < total * TOP_TEN.valueArea && (lower > 0 || upper < rows - 1)) {
      if (lower > 0 && (upper === rows - 1 || weights[lower - 1] >= weights[upper + 1])) covered += weights[--lower];
      else covered += weights[++upper];
    }
    const floor = low + lower * width, ceiling = low + (upper + 1) * width;
    if (price < floor) return { side: "long", reference: price, trigger: floor };
    if (price > ceiling) return { side: "short", reference: price, trigger: ceiling };
  }
}

function validBar(bar: Minute, at: number): boolean {
  if (!Array.isArray(bar) || bar.length !== 6 || bar[0] !== at) return false;
  const [, open, high, low, close, volume] = bar;
  return [open, high, low, close, volume].every(Number.isFinite) && low > 0 && volume >= 0
    && low <= Math.min(open, close) && high >= Math.max(open, close);
}

function validate(input: TopTenReplayInput): void {
  if (!Number.isSafeInteger(input.start) || !Number.isSafeInteger(input.end) || input.start < profilePeriod * TOP_TEN.profileBars
    || input.start % profilePeriod || input.end % minute || input.end <= input.start
    || !Number.isFinite(input.startingEquity) || input.startingEquity <= 0
    || !Number.isFinite(input.feeBps) || input.feeBps < 0 || !Array.isArray(input.markets) || !input.markets.length) {
    throw new Error("Invalid Top Ten replay dates, fees, equity or markets.");
  }
  if (input.seedEnd !== undefined && (!Number.isSafeInteger(input.seedEnd) || input.seedEnd % minute
    || input.seedEnd <= input.start || input.seedEnd > input.end)) {
    throw new Error("The Top Ten seed cutoff must be a minute inside the scored window.");
  }
  const symbols = new Set<string>();
  const warm = input.start - profilePeriod * TOP_TEN.profileBars;
  const size = (input.end - warm) / minute;
  for (const market of input.markets) {
    if (!validTopTenMarket(market) || symbols.has(market.symbol)) throw new Error("Invalid or duplicate Top Ten history market.");
    symbols.add(market.symbol);
    if (!Array.isArray(market.bars) || market.bars.length !== size) {
      throw new Error(`${market.symbol} needs the complete minute window and one day of warm-up.`);
    }
    for (let i = 0; i < size; i++) {
      if (!validBar(market.bars[i], warm + i * minute)) throw new Error(`${market.symbol} has a missing or invalid candle at ${warm + i * minute}.`);
    }
    let last = input.start;
    if (!Array.isArray(market.funding) || !market.funding.length) throw new Error(`${market.symbol} needs historical funding.`);
    for (const [i, point] of market.funding.entries()) {
      if (!Array.isArray(point) || point.length !== 2) throw new Error(`${market.symbol} has an invalid funding row.`);
      const [at, rate] = point;
      if (!Number.isSafeInteger(at) || at % minute || at < last || (i > 0 && at === last)
        || at >= input.end || at - last > fundingMaxGap || !Number.isFinite(rate)) {
        throw new Error(`${market.symbol} has missing, duplicate or invalid funding.`);
      }
      last = at;
    }
    if (input.end - last > fundingMaxGap) throw new Error(`${market.symbol} has incomplete funding.`);
  }
  let lastRanking = -1;
  if (input.rankings !== undefined && (!Array.isArray(input.rankings) || !input.rankings.length)) {
    throw new Error("Top Ten needs a ranking tape or an explicitly fixed panel.");
  }
  for (const ranking of input.rankings ?? []) {
    if (ranking.at <= lastRanking || ranking.at >= input.end) throw new Error("Top Ten rankings must be ordered inside the replay.");
    rankTopTen(ranking);
    lastRanking = ranking.at;
  }
}

export interface TopTenMarketResult {
  symbol: string;
  endingEquity: number;
  netPct: number;
  realised: number;
  openMarkedNet: number;
  fees: number;
  funding: number;
  closed: number;
  wins: number;
  fills: number;
  peakEntries: number;
  openEntries: number;
  refusedSeeds: number;
}

interface RunOff {
  cutoff: { openBaskets: number; closedBaskets: number; closedNet: number };
  closedNet: number;
  closedReturnPct: number;
  closedDuringRunOff: number;
  flatAt: string | null;
}

interface TopTenRun {
  path: TopTenPricePath;
  maxEntries: number;
  endingEquity: number;
  netPct: number;
  maxDrawdownPct: number;
  staleRankMinutes: number;
  unsupportedRankEvents: number;
  uncoveredRankEvents: number;
  closes: number;
  fills: number;
  peakEntries: number;
  openBaskets: number;
  markets: TopTenMarketResult[];
  runOff?: RunOff;
}

export interface TopTenReplayReport {
  kind: "top-ten-paper";
  start: string;
  endExclusive: string;
  seedEndExclusive?: string;
  universe: "fixed-panel" | "recorded-market-cap";
  startingEquityPerMarket: number;
  feeBpsPerFill: number;
  scoredMinuteBars: number;
  assumptions: string[];
  runs: TopTenRun[];
}

/** Reuse the quote-driven core for both intraminute price-order assumptions. */
function run(input: TopTenReplayInput, path: TopTenPricePath, maxEntries: number): TopTenRun {
  const accounts = input.markets.map((market) => ({
    market, funding: 0, profile: new VolumeProfile(),
    paper: new TopTenPaper({ symbol: market.symbol, qtyStep: market.qtyStep, priceStep: market.priceStep, startingEquity: input.startingEquity, feeBps: input.feeBps, maxEntries }),
  }));
  const rankings = input.rankings?.map((snapshot) => ({ at: snapshot.at, rows: rankTopTen(snapshot) }));
  let rankIndex = 0, activeRank: { at: number; symbols: Set<string> } | null = null;
  const bySymbol = new Map(input.markets.map((market) => [market.symbol, market]));
  let staleRankMinutes = 0, unsupportedRankEvents = 0, uncoveredRankEvents = 0;
  const startCash = input.startingEquity * accounts.length;
  let equity = startCash, highWater = startCash, maxDrawdownPct = 0;
  const seedEnd = input.seedEnd ?? input.end;
  let openCount = 0, closedCount = 0, closedNet = 0, flatAt: number | null = null;
  let cutoff: RunOff["cutoff"] | undefined;

  function refreshRanking(at: number): void {
    while (rankings && rankIndex < rankings.length && rankings[rankIndex].at <= at) {
      const snapshot = rankings[rankIndex++];
      const symbols = new Set<string>();
      for (const { market } of snapshot.rows) {
        if (!market) {
          unsupportedRankEvents++;
        } else {
          const history = bySymbol.get(market.symbol);
          if (history?.qtyStep === market.qtyStep && history.priceStep === market.priceStep) symbols.add(market.symbol);
          else uncoveredRankEvents++;
        }
      }
      for (const { market, paper } of accounts) {
        if (!symbols.has(market.symbol)) paper.cancelPreparation(snapshot.at);
      }
      activeRank = { at: snapshot.at, symbols };
    }
  }

  function rankAllows(at: number, symbol?: string): boolean {
    return !rankings || !!activeRank && at - activeRank.at < TOP_TEN.rankFreshMs
      && (symbol === undefined || activeRank.symbols.has(symbol));
  }

  const offsets = [0, 15_000, 35_000, 59_999];
  for (let index = 0; index < accounts[0].market.bars.length; index++) {
    const minuteAt = accounts[0].market.bars[index][0];
    if (minuteAt === seedEnd) {
      cutoff = { openBaskets: openCount, closedBaskets: closedCount, closedNet };
      for (const { paper } of accounts) paper.cancelPreparation(seedEnd);
      if (openCount === 0) {
        flatAt = seedEnd;
        break;
      }
    }
    if (minuteAt >= input.start && minuteAt < seedEnd) {
      refreshRanking(minuteAt);
      if (!rankAllows(minuteAt)) staleRankMinutes++;
    }
    for (const account of accounts) {
      const funding = account.market.funding[account.funding];
      if (funding?.[0] === minuteAt) {
        account.paper.fund(funding[0], funding[1]);
        account.funding++;
      }
    }
    for (let part = 0; part < offsets.length; part++) {
      const at = minuteAt + offsets[part];
      const scoring = at >= input.start, seeding = at < seedEnd;
      if (scoring && seeding) refreshRanking(at);
      for (const { market, profile, paper } of accounts) {
        const [, open, high, low, close, volume] = market.bars[index];
        const price = part === 0 ? open : part === 3 ? close : (part === 1) === (path === "high-first") ? high : low;
        if (seeding) profile.observe(at, price, part === 3 ? volume : 0);
        if (!scoring) continue;
        const maySeed = seeding && rankAllows(at, market.symbol);
        const preparation = maySeed && paper.canPrepare && topTenSeedWindow(at) ? profile.preparation(price) : undefined;
        const preparedAt = paper.seedPreparedAt;
        const cancelSeed = preparedAt !== null && Math.floor(at / profilePeriod) !== Math.floor(preparedAt / profilePeriod);
        const decision = paper.observe({ at, price, preparation, cancelSeed }, maySeed);
        if (decision.kind === "seed") openCount++;
        else if (decision.kind === "exit") {
          openCount--;
          closedCount++;
          closedNet += decision.net;
          if (!seeding && openCount === 0) flatAt = at;
        }
      }
      if (flatAt !== null) break;
    }
    if (minuteAt >= input.start) {
      equity = accounts.reduce((sum, account) => sum + account.paper.equity, 0);
      highWater = Math.max(highWater, equity);
      maxDrawdownPct = Math.max(maxDrawdownPct, 100 * (highWater - equity) / highWater);
    }
    if (flatAt !== null) break;
  }

  // If the input ends exactly at the cutoff, there is no following candle.
  cutoff ??= { openBaskets: openCount, closedBaskets: closedCount, closedNet };
  const runOff = input.seedEnd === undefined ? undefined : {
    cutoff,
    closedNet,
    closedReturnPct: 100 * closedNet / startCash,
    closedDuringRunOff: closedCount - cutoff.closedBaskets,
    flatAt: flatAt !== null ? new Date(flatAt).toISOString() : openCount === 0 ? new Date(seedEnd).toISOString() : null,
  };
  const markets = accounts.map(({ market, paper }) => {
    const s = paper.checkpoint(), endingEquity = paper.equity;
    return {
      symbol: market.symbol, endingEquity, netPct: 100 * (endingEquity / input.startingEquity - 1),
      realised: s.realised, openMarkedNet: endingEquity - input.startingEquity - s.realised,
      fees: s.fees, funding: s.funding, closed: s.closed, wins: s.wins, fills: s.fills,
      peakEntries: s.peakEntries, openEntries: s.basket?.entries ?? 0, refusedSeeds: s.refusedSeeds,
    };
  });
  return {
    path, maxEntries, endingEquity: equity, netPct: 100 * (equity / startCash - 1), maxDrawdownPct, staleRankMinutes, unsupportedRankEvents, uncoveredRankEvents,
    closes: markets.reduce((sum, market) => sum + market.closed, 0),
    fills: markets.reduce((sum, market) => sum + market.fills, 0),
    peakEntries: Math.max(...markets.map((market) => market.peakEntries)),
    openBaskets: markets.filter((market) => market.openEntries).length, markets, ...(runOff ? { runOff } : {}),
  };
}

export function backtestTopTen(input: TopTenReplayInput, caps: readonly number[] = [50, 250]): TopTenReplayReport {
  validate(input);
  if (!caps.length || caps.some((cap) => !Number.isInteger(cap) || cap < 1 || cap > TOP_TEN.maxEntries)
    || new Set(caps).size !== caps.length) throw new Error("Invalid Top Ten backtest entry caps.");
  return {
    kind: "top-ten-paper",
    start: new Date(input.start).toISOString(), endExclusive: new Date(input.end).toISOString(),
    ...(input.seedEnd === undefined ? {} : { seedEndExclusive: new Date(input.seedEnd).toISOString() }),
    universe: input.rankings ? "recorded-market-cap" : "fixed-panel",
    startingEquityPerMarket: input.startingEquity, feeBpsPerFill: input.feeBps,
    scoredMinuteBars: ((input.seedEnd ?? input.end) - input.start) / minute * input.markets.length,
    assumptions: [
      "Value-area re-entry seed approximation. A developing 96-bar profile uses 48 typical-price volume bins and expires pending seeds at the next 15-minute boundary.",
      "Two synthetic OHLC paths. Recoveries fill on the next observed quote. Profit exits book at their rounded target.",
      "Separate paper equity per market. Historical funding, fees on every fill and open inventory marked at the final minute close.",
      "The replay does not model venue minimum notional, bid/ask spread, collateral, liquidation, order queue or fill latency.",
      input.rankings ? "Recorded ranking snapshots expire after one hour. Unsupported ranked assets are not backfilled."
        : "Fixed cohort with no historical market-cap rotation. The contract tick and quantity steps come from the input.",
      ...(input.seedEnd === undefined ? [] : [
        "After the seed cutoff, pending seeds are cancelled and held baskets can still add, pay or receive funding, and exit normally. The run stops at flat or the final available quote.",
        "Closed-basket return includes only baskets that exited. Marked equity also includes any open baskets.",
      ]),
    ],
    runs: caps.flatMap((cap) => [run(input, "high-first", cap), run(input, "low-first", cap)]),
  };
}
