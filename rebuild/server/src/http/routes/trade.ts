/**
 * Manual trading routes: connect a Bybit account, read it, and trade by hand.
 *
 * Every answer is JSON. A refusal carries `ok: false`, a stable `code` and an
 * `error` sentence written for the person reading the screen.
 */

import { isListed, READINESS_DETAIL, READINESS_WORDS, readinessOf } from "../../domain/readiness.ts";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";
import { TradeRefusal, bybitSentence, cleanSymbol, type TradingDesk } from "../../trading/desk.ts";
import { BybitPublicError, INTERVALS } from "../../execution/bybit-public.ts";
import { venues } from "../../domain/venues.ts";
import { runningOnAccount } from "../../runtime/bot-safety.ts";

type Body = Record<string, any>;

function bodyOf(rc: RequestContext): Body {
  const raw = rc.body.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new TradeRefusal(400, "bad-body", "The request was not readable. Reload the page and try again.");
  }
}

function refusal(error: unknown): Response {
  if (error instanceof TradeRefusal) {
    return json(error.status, { ok: false, code: error.code, error: error.message, ...(error.detail ? { detail: error.detail } : {}) });
  }
  if (error instanceof BybitPublicError) {
    return json(503, { ok: false, code: "prices-unread", error: error.message });
  }
  return json(500, { ok: false, code: "unexpected", error: `Something went wrong on the desk: ${(error as Error)?.message ?? String(error)}` });
}

function desk(deps: FamilyDeps): TradingDesk {
  if (!deps.trading) throw new TradeRefusal(503, "no-trading", "Trading is not running in this server.");
  return deps.trading;
}

function wrap(handler: (rc: RequestContext, desk: TradingDesk, deps: FamilyDeps) => Promise<unknown> | unknown) {
  return async (rc: RequestContext, deps: FamilyDeps): Promise<Response> => {
    try {
      const value = await handler(rc, desk(deps), deps);
      return json(200, { ok: true, ...(value as object) });
    } catch (error) {
      return refusal(error);
    }
  };
}

function ctxOf(rc: RequestContext, body?: Body): string {
  const ctx = String(body?.ctx ?? rc.url.searchParams.get("ctx") ?? "").trim();
  if (!ctx) throw new TradeRefusal(400, "no-ctx", "Pick an account first.");
  return ctx;
}

/** The kind of public prices to read: a Demo account reads Demo prices. */
function kindOf(desk: TradingDesk, rc: RequestContext): "demo" | "real" {
  const ctx = rc.url.searchParams.get("ctx") ?? "";
  if (!ctx) return "real";
  const row = desk.list().find((account) => account.ctx === ctx);
  return row?.kind === "demo" ? "demo" : "real";
}

/** What the Accounts screen needs to draw the connect panel. */
/** What each exchange asks for when an account is connected, in plain words. */
const KEY_NEEDS: Record<string, string> = {
  bybit: "key and secret",
  binance: "key and secret",
  bitunix: "key and secret",
  bitget: "key, secret, passphrase",
  blofin: "key, secret, passphrase",
  weex: "key, secret, passphrase",
  aster: "API wallet keys",
};

export function setup(preview = false): Record<string, unknown> {
  return {
    // False only when the install was started with `TRELLIS_PREVIEW_EXCHANGES=0`.
    previewExchanges: preview,
    // Each exchange's place in the readiness machine (domain/readiness.ts):
    // ready once offered, or in preview while the preview switch is on.
    exchanges: venues.map((venue: any) => {
      const readiness = readinessOf(venue.id).state;
      return {
      id: venue.id,
      label: venue.label,
      readiness,
      readinessWords: READINESS_WORDS[readiness],
      readinessDetail: READINESS_DETAIL[readiness],
      ready: isListed(readiness, preview),
      preview: readiness !== "offered" && preview,
      needsPassphrase: ["bitget", "blofin", "weex", "aster"].includes(venue.id),
      hasDemo: venue.hasDemo === true,
      keyNeeds: KEY_NEEDS[venue.id] ?? "key and secret",
      note: venue.note,
      };
    }),
    bybit: {
      // The project's Bybit referral link, for people without a Bybit account yet.
      signupUrl: "https://partner.bybit.com/b/JOINCURRENTS",
      demoKeyUrl: "https://www.bybit.com/app/user/api-management",
      realKeyUrl: "https://www.bybit.com/app/user/api-management",
      demoTradingUrl: "https://www.bybit.com/en/help-center/article/Demo-Trading",
    },
  };
}

const accountsCreate = wrap(async (rc, desk) => {
  const body = bodyOf(rc);
  const exchange = body.exchange ?? body.venue ?? "";
  const kind = body.kind === "real" || body.env === "mainnet" || body.env === "real" ? "real" : "demo";
  return desk.connect({ exchange, kind, label: body.label, apiKey: body.apiKey, apiSecret: body.apiSecret, passphrase: body.passphrase ?? body.apiPassphrase });
});

const accountsRemove = async (rc: RequestContext, deps: FamilyDeps): Promise<Response> => {
  try {
    const body = bodyOf(rc);
    const id = String(body.id ?? body.accountId ?? "").trim();
    if (!id) throw new TradeRefusal(400, "no-account", "Name the account to disconnect.");
    const busy = runningOnAccount(deps.config.dataFile, deps.settings, id);
    if (busy.length) {
      throw new TradeRefusal(409, "account-in-use", `This account still has ${busy.length === 1 ? "something" : `${busy.length} things`} running: ${busy.join(", ")}. Switch ${busy.length === 1 ? "it" : "them"} off and close any open trade first, so nothing is left on the exchange with no one looking after it.`);
    }
    await desk(deps).remove(id);
    return json(200, { ok: true, removed: id });
  } catch (error) {
    return refusal(error);
  }
};

const account = wrap(async (rc, desk) => {
  const snapshot = await desk.snapshot(ctxOf(rc), rc.url.searchParams.get("fresh") === "1");
  return { account: snapshot };
});

const closed = wrap(async (rc, desk) => ({ trades: await desk.closedTrades(ctxOf(rc)) }));
const journal = wrap((rc, desk) => ({ entries: desk.journalFor(ctxOf(rc)) }));

const pairs = wrap(async (rc, desk) => {
  const market = desk.market(kindOf(desk, rc));
  const [rules, tickers] = await Promise.all([market.rules(), market.tickers()]);
  const list = [...rules.values()].map((rule) => {
    const ticker = tickers.get(rule.symbol);
    return {
      symbol: rule.symbol,
      last: ticker?.last ?? null,
      change24hPct: ticker?.change24hPct ?? null,
      turnover24h: ticker?.turnover24h ?? null,
      maxLeverage: rule.maxLeverage,
    };
  }).sort((a, b) => (b.turnover24h ?? 0) - (a.turnover24h ?? 0));
  return { pairs: list };
});

const marketInfo = wrap(async (rc, desk) => {
  const symbol = cleanSymbol(rc.url.searchParams.get("symbol"));
  const elsewhere = await desk.otherMarket(rc.url.searchParams.get("ctx"), symbol);
  if (elsewhere) return elsewhere;
  const market = desk.market(kindOf(desk, rc));
  const [rules, ticker] = await Promise.all([market.rulesFor(symbol), market.ticker(symbol)]);
  if (!rules) throw new TradeRefusal(404, "no-pair", `${symbol} is not a Bybit USDT perpetual.`);
  return {
    symbol,
    exchange: "Bybit",
    ticker,
    rules: {
      minQty: rules.minQty,
      qtyStep: rules.qtyStepText,
      tickSize: rules.priceStepText,
      minNotional: rules.minNotionalValue,
      maxLeverage: rules.maxLeverage,
      minLeverage: rules.minLeverage,
    },
  };
});

const book = wrap(async (rc, desk) => {
  const symbol = cleanSymbol(rc.url.searchParams.get("symbol"));
  const depth = Number(rc.url.searchParams.get("depth") ?? 12);
  const want = Number.isFinite(depth) ? depth : 12;
  const other = desk.otherPublic(rc.url.searchParams.get("ctx"));
  if (other) {
    try {
      return { book: await other.market.book(symbol, want), exchange: other.label };
    } catch (error) {
      throw new TradeRefusal(503, "book-unread", `${other.label}'s order book did not load: ${(error as Error).message}.`);
    }
  }
  return { book: await desk.market(kindOf(desk, rc)).book(symbol, want), exchange: "Bybit" };
});

/** `GET /api/kline/<symbol>?tf=5m`: candles, oldest first. No account needed. */
export async function kline(rc: RequestContext, deps: FamilyDeps): Promise<Response> {
  try {
    const d = desk(deps);
    const symbol = cleanSymbol(decodeURIComponent(rc.url.pathname.slice("/api/kline/".length)));
    const tf = rc.url.searchParams.get("tf") ?? "5m";
    if (!INTERVALS[tf]) throw new TradeRefusal(400, "bad-timeframe", `Pick a candle length: ${Object.keys(INTERVALS).join(", ")}.`);
    const limit = Number(rc.url.searchParams.get("limit") ?? 200);
    const want = Number.isFinite(limit) ? limit : 200;
    const other = d.otherPublic(rc.url.searchParams.get("ctx"));
    let candles;
    if (other) {
      try {
        candles = await other.market.candles(symbol, tf, want);
      } catch (error) {
        throw new TradeRefusal(503, "candles-unread", `${other.label}'s candles did not load: ${(error as Error).message}.`);
      }
    } else {
      candles = await d.market(kindOf(d, rc)).candles(symbol, tf, want);
    }
    return json(200, { ok: true, symbol, tf, exchange: other ? other.label : "Bybit", candles: candles.map((c) => [c.t, c.o, c.h, c.l, c.c, c.v]) });
  } catch (error) {
    return refusal(error);
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

const preview = wrap(async (rc, desk) => {
  const body = bodyOf(rc);
  return {
    preview: await desk.preview({
      ctx: ctxOf(rc, body),
      symbol: body.symbol,
      side: body.side,
      type: body.type,
      sizeMode: body.sizeMode === "qty" ? "qty" : "usdt",
      size: Number(body.size),
      price: numberOrUndefined(body.price),
      leverage: Number(body.leverage),
      stop: numberOrUndefined(body.stop),
      target: numberOrUndefined(body.target),
      stopPct: numberOrUndefined(body.stopPct),
      targetPct: numberOrUndefined(body.targetPct),
      postOnly: body.postOnly === true,
    }),
  };
});

const order = wrap(async (rc, desk) => {
  const body = bodyOf(rc);
  return { order: await desk.place(String(body.token ?? "")) };
});

const protect = wrap(async (rc, desk) => {
  const body = bodyOf(rc);
  const level = (value: unknown) => (value === null || value === 0 || value === "0" ? null : numberOrUndefined(value));
  return {
    protection: await desk.protect({
      ctx: ctxOf(rc, body),
      symbol: body.symbol,
      side: body.side,
      ...("stop" in body ? { stop: level(body.stop) } : {}),
      ...("target" in body ? { target: level(body.target) } : {}),
    }),
  };
});

const close = wrap(async (rc, desk) => {
  const body = bodyOf(rc);
  return { close: await desk.close({ ctx: ctxOf(rc, body), symbol: body.symbol, side: body.side, fraction: numberOrUndefined(body.fraction) }) };
});

const cancel = wrap(async (rc, desk) => {
  const body = bodyOf(rc);
  return { cancel: await desk.cancel({ ctx: ctxOf(rc, body), symbol: body.symbol, orderId: body.orderId }) };
});

const closeAll = wrap(async (rc, desk) => {
  const body = bodyOf(rc);
  if (body.confirm !== true) throw new TradeRefusal(400, "not-confirmed", "Confirm that you want to close everything.");
  return { closeAll: await desk.closeAll(ctxOf(rc, body)) };
});

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/trade/setup", handle: (_rc, deps) => json(200, { ok: true, ...setup(deps.trading?.previewExchanges === true) }) },
  { method: "POST", path: "/api/accounts", handle: accountsCreate },
  { method: "POST", path: "/api/accounts/remove", handle: accountsRemove },
  { method: "GET", path: "/api/trade/account", handle: account },
  { method: "GET", path: "/api/trade/closed", handle: closed },
  { method: "GET", path: "/api/trade/journal", handle: journal },
  { method: "GET", path: "/api/trade/pairs", handle: pairs },
  { method: "GET", path: "/api/trade/market", handle: marketInfo },
  { method: "GET", path: "/api/terminal/book", handle: book },
  { method: "POST", path: "/api/trade/preview", handle: preview },
  { method: "POST", path: "/api/trade/order", handle: order },
  { method: "POST", path: "/api/trade/protect", handle: protect },
  { method: "POST", path: "/api/trade/close", handle: close },
  { method: "POST", path: "/api/trade/cancel", handle: cancel },
  { method: "POST", path: "/api/trade/close-all", handle: closeAll },
];

export { bybitSentence };
