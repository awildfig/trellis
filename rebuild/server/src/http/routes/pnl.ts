/**
 * `GET /api/pnl/trades`: the closed-trade list and the two reports that travel
 * with it.
 *
 * Written from spec/pnl.md. On an install with no exchange read the account
 * caches are empty and the product falls back to the context bot's own closed
 * list (step 3), which is exactly what this route reads from the deal books. If
 * there is nothing there either, the honest answer is an empty list with
 * explicit nulls: `fundingExcluded`, `fundingResidual`, `feesExcluded` and
 * `readStatus` stay `null` until the exchange read has run, and the history
 * block stays the sync report of a reader that has not run.
 */

import { json, type RequestContext, type Response } from "../pipeline.ts";
import { resolveContext, type Settings } from "../../state/store.ts";
import { accountForContext } from "../../state/account-view.ts";
import { closedDeals } from "../../state/deals.ts";
import { botNameLookup, tradeRow } from "../../state/deal-view.ts";

function historyNote(): string {
  return "Bybit history incomplete \u2014 nothing synced yet.";
}

const VERIFY_DETAIL =
  "No closed trades are old enough to be stable \u2014 the exchange may still be writing them.";

/** `hA`: the market a row belongs to, from its quote (spec/pnl.md §trades). */
function marketOfRow(row: Record<string, any>): string {
  const quote = String(row.quote ?? "").toUpperCase();
  if (quote === "USDC") return "usdc";
  return "futures";
}

export function pnlTrades(rc: RequestContext, settings: Settings, version: string, dataFile: string): Response {
  const raw = rc.url.searchParams.get("ctx");
  if (!raw || !raw.trim()) {
    return json(400, { ok: false, error: "P&L trades read requires an exact ctx." });
  }
  const ctx = resolveContext(settings, raw);
  if (!ctx) {
    return json(409, {
      ok: false,
      error: `P&L trades read refused: context ${raw} is not available anymore.`,
    });
  }

  const requestedMarket = rc.url.searchParams.get("mkt");
  if (requestedMarket && requestedMarket !== ctx.market) {
    return json(409, {
      ok: false,
      ctx: raw,
      market: ctx.market,
      error: `P&L trades refused: market ${requestedMarket} does not match context ${raw}.`,
    });
  }

  const nameOf = botNameLookup(Array.isArray(settings.bots) ? (settings.bots as Record<string, any>[]) : [], "Liq Scalper");
  // Newest first, then narrowed to this context's market. The local rows are
  // `linear`/`USDT`, which is the futures market; a spot context therefore has
  // no rows rather than somebody else's.
  const trades = closedDeals(dataFile, ctx.id)
    .map((row) => tradeRow(row, nameOf))
    .filter((row) => marketOfRow(row) === ctx.market);
  const account = accountForContext(settings, ctx.id);
  // Spec/pnl.md `t9e`: the venue id once there is a row or a read status, else
  // `local`. With no connected account there is no venue to name.
  const source = trades.length > 0 ? (account?.venue ?? "local") : "local";

  return json(200, {
    ok: true,
    ctx: ctx.id,
    market: ctx.market,
    source,
    trades,
    readStatus: null,
    history: {
      oldestRowTs: null,
      rows: 0,
      complete: false,
      backfilledToTs: 0,
      venueLookbackDays: 730,
      running: false,
      deepSource: null,
      fillLedger: null,
      withheldSymbols: [],
      note: historyNote(),
    },
    verify: {
      verifiedTo: 0,
      blockedAt: null,
      blockedReason: null,
      blockedKind: null,
      windowsVerified: 0,
      lastRunAt: 0,
      line: "Nothing to verify yet.",
      detail: VERIFY_DETAIL,
      gaps: 0,
      gapTrades: 0,
      gapDelta: 0,
      gapsHealed: 0,
      gapsUnlisted: 0,
      gapList: [],
      needsAttention: false,
      checkedThrough: 0,
      recentCheck: null,
      lastRefreshAt: 0,
      lastVerifyAt: 0,
      buildVersion: version,
      correctedRows: 0,
      correctedDelta: 0,
      correctionLine: null,
    },
    fundingExcluded: null,
    fundingResidual: null,
    feesExcluded: null,
  });
}
