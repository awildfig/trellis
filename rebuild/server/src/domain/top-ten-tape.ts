import { rankTopTen, TOP_TEN, TopTenPaper } from "./top-ten.ts";
import type { TopTenDecision, TopTenMarket, TopTenQuote, TopTenRanking } from "./top-ten.ts";

type TapeEvent =
  | { type: "ranking"; at: number; rows: TopTenRanking["rows"] }
  | ({ type: "quote"; symbol: string } & TopTenQuote)
  | { type: "funding"; at: number; symbol: string; rate: number }
  | { type: "market"; at: number; symbol: string; available: boolean };

interface Tape {
  startingEquity: number;
  feeBps: number;
  markets: readonly TopTenMarket[];
  events: readonly TapeEvent[];
}

export function replayTopTenTape(tape: Tape) {
  if (!Array.isArray(tape.markets) || !tape.markets.length || !Array.isArray(tape.events)) throw new Error("Invalid Top Ten quote tape.");
  const markets = new Map(tape.markets.map((market) => [market.symbol, {
    rules: market, paper: new TopTenPaper({ ...market, startingEquity: tape.startingEquity, feeBps: tape.feeBps }), available: true,
  }]));
  if (markets.size !== tape.markets.length) throw new Error("Duplicate market in Top Ten quote tape.");
  let at = -1, rankingAt = -1, eligible = new Set<string>();
  const ranks: Array<{ at: number; assets: string[]; unsupported: string[]; withoutTape: string[] }> = [];
  const decisions: Array<TopTenDecision & { at: number; symbol: string }> = [];

  for (const event of tape.events) {
    if (!event || !Number.isSafeInteger(event.at) || event.at < 0 || event.at < at) throw new Error("Top Ten tape events must be ordered.");
    at = event.at;
    if (event.type === "ranking") {
      if (rankingAt >= at) throw new Error("Top Ten ranking snapshots must be unique.");
      const ranked = rankTopTen(event);
      rankingAt = at;
      eligible = new Set();
      const withoutTape: string[] = [];
      for (const { asset, market } of ranked) {
        if (!market) continue;
        const known = markets.get(market.symbol)?.rules;
        if (known?.qtyStep === market.qtyStep && known.priceStep === market.priceStep) eligible.add(market.symbol);
        else withoutTape.push(asset);
      }
      for (const [symbol, book] of markets) {
        if (!eligible.has(symbol) && book.paper.cancelPreparation(at)) decisions.push({ kind: "cancelled", at, symbol });
      }
      ranks.push({ at, assets: ranked.map((row) => row.asset),
        unsupported: ranked.filter((row) => !row.market).map((row) => row.asset), withoutTape });
      continue;
    }
    const book = markets.get(event.symbol);
    if (!book) throw new Error(`Top Ten tape has no market rules for ${event.symbol}.`);
    if (event.type === "market") {
      if (typeof event.available !== "boolean") throw new Error("Invalid Top Ten contract status.");
      book.available = event.available;
      if (!event.available) book.paper.freeze(at);
      continue;
    }
    if (event.type === "funding") {
      book.paper.fund(at, event.rate);
      continue;
    }
    if (event.type !== "quote") throw new Error("Unknown Top Ten tape event.");
    if (!book.available) continue;
    const maySeed = rankingAt >= 0 && (event.receivedAt ?? at) - rankingAt < TOP_TEN.rankFreshMs && eligible.has(event.symbol);
    const decision = book.paper.observe(event, maySeed);
    if (decision.kind !== "no-change") decisions.push({ ...decision, at, symbol: event.symbol });
  }

  return {
    kind: "top-ten-quote-tape-result",
    rankings: ranks, decisions,
    markets: [...markets].map(([symbol, book]) => ({
      symbol, available: book.available, equity: book.paper.equity, ...book.paper.checkpoint(),
    })),
  };
}
