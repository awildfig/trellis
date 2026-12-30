// A small practice Bybit for tests and screenshots: only the V5 endpoints the
// desk uses, with signatures checked the way Bybit checks them, and switches
// that make it misbehave on purpose (a lost answer after accepting an order, a
// named refusal, a stop that will not set).
//
// Written from Bybit's public V5 documents. It is not Bybit: prices move only
// when a test moves them, and every market order fills at once at the mark.
//
//   import { startFakeBybit } from "./fake-bybit/server.mjs";
//   const bybit = await startFakeBybit();
//   bybit.url, bybit.key, bybit.secret, bybit.state, await bybit.close()
//
// Run on its own for screenshots: `node test/fake-bybit/server.mjs 8799`.

import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";

export const FAKE_KEY = "FAKEKEY0000000001";
export const FAKE_SECRET = "FAKESECRET00000000000000000000001";

const PAIRS = {
  BTCUSDT: { mark: 104250.5, tick: "0.10", step: "0.001", min: "0.001", maxLev: "100" },
  ETHUSDT: { mark: 3912.42, tick: "0.01", step: "0.01", min: "0.01", maxLev: "100" },
  SOLUSDT: { mark: 214.375, tick: "0.010", step: "0.1", min: "0.1", maxLev: "75" },
  XRPUSDT: { mark: 2.3871, tick: "0.0001", step: "1", min: "1", maxLev: "75" },
  DOGEUSDT: { mark: 0.41237, tick: "0.00001", step: "1", min: "1", maxLev: "75" },
};

function freshState() {
  return {
    equity: 10_000,
    marks: Object.fromEntries(Object.entries(PAIRS).map(([s, p]) => [s, p.mark])),
    hedge: false,
    /** Pairs switched to hedge mode on their own (`/v5/position/switch-mode` with a symbol). */
    hedgeSymbols: {},
    leverage: {},
    positions: {}, // key `${symbol}|${idx}` -> { size, avg, side, tp, sl }
    orders: [],
    closed: [],
    requests: [],
    // Switches.
    demo: true,
    keyPermissions: { ContractTrade: ["Order", "Position"], Spot: [], Wallet: ["AccountTransfer"] },
    readOnly: 0,
    /** When true, every signed call answers "API key is invalid", as after the key is deleted on Bybit. */
    keyRevoked: false,
    ips: ["*"],
    dropNextCreate: false,
    /** Requests to drop before any order is made, so Bybit never knows them. */
    swallowCreates: 0,
    rejectNextCreate: null,
    failTradingStop: false,
    /** A round trip to the exchange, in milliseconds. */
    delayMs: 0,
    /** When true, the private feed refuses connections. */
    feedDown: false,
    ignoreAttachedStop: false,
    /** When true, the next market order is accepted, then cancelled without trading. */
    cancelNextMarket: false,
    /** When true, cancel-all answers retCode 0 with success "0" and cancels nothing. */
    cancelAllFails: false,
    /** When true, the next single cancel is answered but the order stays open. */
    slowCancel: false,
    /** Fail this many position reads for one pair (the reads a stop check makes). */
    failSymbolPositionReads: 0,
    /** When true, the next cancel is answered, then the order fills instead of cancelling. */
    fillOnCancel: false,
    /** When true, cancel-all is answered, then the resting orders fill instead of cancelling. */
    fillOnCancelAll: false,
    /** When true, the next market order trades half its size and Bybit cancels the rest. */
    partialNextMarket: false,
    unified: true,
    nextOrderId: 1,
    nextExecSeq: 1,
  };
}

function round(value, step) {
  const d = (step.split(".")[1] || "").length;
  return Number((Math.round(value / Number(step)) * Number(step)).toFixed(d));
}

function candles(mark, interval, limit, end) {
  const ms = { 1: 60e3, 3: 180e3, 5: 300e3, 15: 900e3, 30: 1800e3, 60: 3600e3, 120: 7200e3, 240: 14400e3, 360: 21600e3, 720: 43200e3, D: 864e5, W: 6048e5 }[interval] || 300e3;
  // The exchange bounds the candle opening time inclusively. The caller filters unclosed candles.
  const now = Math.floor((Number(end) > 0 ? Number(end) : Date.UTC(2026, 11, 17, 13, 0)) / ms) * ms;
  const rows = [];
  let price = mark * 0.985;
  for (let i = limit - 1; i >= 0; i -= 1) {
    const t = now - i * ms;
    const wave = Math.sin(i / 7) * 0.0022 + Math.sin(i / 2.3) * 0.0011;
    const open = price;
    const close = i === 0 ? mark : open * (1 + wave + (mark - open) / mark / Math.max(4, i));
    const high = Math.max(open, close) * (1 + 0.0009 + Math.abs(Math.cos(i)) * 0.0012);
    const low = Math.min(open, close) * (1 - 0.0009 - Math.abs(Math.sin(i * 1.7)) * 0.0012);
    rows.push([String(t), String(open), String(high), String(low), String(close), String(10 + (i % 9) * 3), "0"]);
    price = close;
  }
  return rows.reverse();
}

export async function startFakeBybit(options = {}) {
  const state = freshState();
  Object.assign(state, options.state || {});
  const ok = (result) => ({ retCode: 0, retMsg: "OK", result, retExtInfo: {}, time: Date.now() });
  const err = (retCode, retMsg) => ({ retCode, retMsg, result: {}, retExtInfo: {}, time: Date.now() });

  const hedgeFor = (symbol) => state.hedge || Boolean(state.hedgeSymbols[symbol]);
  const positionRows = (symbol) => {
    const symbols = symbol ? [symbol] : Object.keys(PAIRS);
    const rows = [];
    for (const s of symbols) {
      const idxs = hedgeFor(s) ? [1, 2] : [0];
      for (const idx of idxs) {
        const p = state.positions[`${s}|${idx}`];
        if (!symbol && !(p && p.size > 0)) continue;
        const size = p ? p.size : 0;
        const side = !p || !size ? "" : p.side === "long" ? "Buy" : "Sell";
        const mark = state.marks[s];
        const upl = p && size ? (p.side === "long" ? mark - p.avg : p.avg - mark) * size : 0;
        const lev = state.leverage[s] || 10;
        rows.push({
          positionIdx: idx, symbol: s, side, size: String(size), avgPrice: String(p ? p.avg : 0),
          positionValue: String(size * (p ? p.avg : 0)), leverage: String(lev), markPrice: String(mark),
          liqPrice: p && size ? String(p.side === "long" ? p.avg * (1 - 0.95 / lev) : p.avg * (1 + 0.95 / lev)) : "",
          takeProfit: p && p.tp ? String(p.tp) : "", stopLoss: p && p.sl ? String(p.sl) : "",
          unrealisedPnl: String(upl), positionIM: String(size * (p ? p.avg : 0) / lev),
          createdTime: String(p ? p.created : Date.now()), openTime: p && size && !p.noTime ? p.created : 0, updatedTime: String(Date.now()), tpslMode: "Full",
          ...(p?.seq ? { seq: p.seq } : {}),
        });
      }
    }
    return rows;
  };

  const usedMargin = () => Object.entries(state.positions).reduce((sum, [key, p]) => sum + (p.size * p.avg) / (state.leverage[key.split("|")[0]] || 10), 0);
  const upl = () => positionRows().reduce((sum, row) => sum + Number(row.unrealisedPnl), 0);

  const fill = (order, at) => {
    const s = order.symbol;
    const mark = at ?? state.marks[s];
    const buy = order.side === "Buy";
    const idx = Number(order.positionIdx || 0);
    const key = `${s}|${idx}`;
    let qty = Number(order.qty);
    const p = state.positions[key];
    const opening = idx === 1 ? buy : idx === 2 ? !buy : !p || !p.size || (p.side === "long") === buy;
    if (opening && !order.reduceOnly) {
      const side = idx === 1 ? "long" : idx === 2 ? "short" : buy ? "long" : "short";
      const prev = p && p.size ? p : { size: 0, avg: mark, side, created: Date.now() };
      const size = prev.size + qty;
      state.positions[key] = { ...prev, side, size: round(size, PAIRS[s].step), avg: (prev.avg * prev.size + mark * qty) / size };
      if (order.stopLoss && !state.ignoreAttachedStop) state.positions[key].sl = Number(order.stopLoss);
      if (order.takeProfit) state.positions[key].tp = Number(order.takeProfit);
    } else {
      if (!p || !p.size) return false;
      const closeQty = Math.min(qty, p.size);
      const pnl = (p.side === "long" ? mark - p.avg : p.avg - mark) * closeQty;
      state.equity += pnl;
      state.closed.unshift({
        symbol: s, side: p.side === "long" ? "Sell" : "Buy", qty: String(closeQty), closedSize: String(closeQty), avgEntryPrice: String(p.avg),
        avgExitPrice: String(mark), closedPnl: String(pnl), leverage: String(state.leverage[s] || 10), orderId: order.orderId,
        createdTime: String(Date.now()), updatedTime: String(Date.now()),
      });
      p.size = round(p.size - closeQty, PAIRS[s].step);
      if (p.size <= 0) delete state.positions[key];
      qty = closeQty;
    }
    order.orderStatus = "Filled";
    order.cumExecQty = String(qty);
    order.cumExecValue = String(qty * mark);
    order.avgPrice = String(mark);
    order.execSeq = state.nextExecSeq++;
    if (state.positions[key]) state.positions[key].seq = order.execSeq;
    return true;
  };

  /** Whether a resting limit is priced through the mark, so it trades now. */
  const crosses = (o) => {
    const mark = state.marks[o.symbol];
    return o.side === "Buy" ? Number(o.price) >= mark : Number(o.price) <= mark;
  };

  /**
   * Move a pair's mark price from where it is to `to`, as a market would:
   * resting limits it passes fill at their own price, and conditional orders
   * whose trigger it reaches go in at the market.
   */
  const moveMark = (symbol, to) => {
    const from = state.marks[symbol];
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    const rising = to >= from;
    const hits = state.orders
      .filter((o) => o.symbol === symbol && (o.orderStatus === "New" && o.orderType === "Limit" || o.orderStatus === "Untriggered"))
      .map((o) => ({ o, at: Number(o.orderStatus === "Untriggered" ? o.triggerPrice : o.price) }))
      .filter(({ o, at }) => {
        if (!(at >= lo && at <= hi)) return false;
        if (o.orderStatus === "Untriggered") return rising ? Number(o.triggerDirection) === 1 : Number(o.triggerDirection) === 2;
        return rising ? o.side === "Sell" : o.side === "Buy";
      })
      .sort((a, b) => (rising ? a.at - b.at : b.at - a.at));
    for (const { o, at } of hits) {
      state.marks[symbol] = at;
      if (o.orderStatus === "Untriggered") o.orderStatus = "Triggered";
      if (!fill(o, at)) o.orderStatus = "Deactivated";
    }
    state.marks[symbol] = to;
  };

  const handle = (method, path, params, headers) => {
    if (path === "/v5/market/time") return ok({ timeSecond: String(Math.floor(Date.now() / 1000)), timeNano: `${Date.now()}000000` });
    if (path === "/v5/market/instruments-info") {
      return ok({
        category: "linear", nextPageCursor: "", list: Object.entries(PAIRS).map(([symbol, p]) => ({
          symbol, contractType: "LinearPerpetual", status: "Trading", baseCoin: symbol.replace("USDT", ""), quoteCoin: "USDT", settleCoin: "USDT",
          leverageFilter: { minLeverage: "1", maxLeverage: p.maxLev, leverageStep: "0.01" },
          priceFilter: { minPrice: p.tick, maxPrice: "1999999", tickSize: p.tick },
          lotSizeFilter: { maxOrderQty: "1000000", maxMktOrderQty: "100000", minOrderQty: p.min, qtyStep: p.step, minNotionalValue: "5" },
        })),
      });
    }
    if (path === "/v5/market/tickers") {
      return ok({
        category: "linear", list: Object.keys(PAIRS).map((symbol, i) => {
          const m = state.marks[symbol];
          const t = Number(PAIRS[symbol].tick);
          return {
            symbol, lastPrice: String(m), markPrice: String(m), indexPrice: String(m), price24hPcnt: String([0.0213, -0.0087, 0.0441, -0.0152, 0.0078][i]),
            highPrice24h: String(m * 1.024), lowPrice24h: String(m * 0.971), turnover24h: String([8.2e9, 4.1e9, 1.9e9, 1.1e9, 7.3e8][i]),
            volume24h: "1", fundingRate: "0.0001", nextFundingTime: String(Date.UTC(2026, 11, 17, 16)), bid1Price: String(m - t), ask1Price: String(m + t),
          };
        }),
      });
    }
    if (path === "/v5/market/kline") {
      const m = state.marks[params.symbol];
      if (!m) return err(10001, "params error: symbol invalid");
      return ok({ symbol: params.symbol, category: "linear", list: candles(m, params.interval, Number(params.limit || 200), params.end) });
    }
    if (path === "/v5/market/orderbook") {
      const m = state.marks[params.symbol];
      if (!m) return err(10001, "params error: symbol invalid");
      const t = Number(PAIRS[params.symbol].tick);
      const n = Number(params.limit || 25);
      const level = (i, sign) => [String(round(m + sign * t * (i + 1) * 3, PAIRS[params.symbol].tick)), String((((i * 7) % 11) + 1) * Number(PAIRS[params.symbol].min) * 13)];
      return ok({ s: params.symbol, b: Array.from({ length: n }, (_, i) => level(i, -1)), a: Array.from({ length: n }, (_, i) => level(i, 1)), ts: Date.now(), u: 1 });
    }

    // Everything below is signed.
    const key = headers["x-bapi-api-key"];
    const ts = headers["x-bapi-timestamp"];
    const recv = headers["x-bapi-recv-window"];
    const payload = method === "GET" ? new URLSearchParams(params).toString() : headers.__body;
    const want = createHmac("sha256", FAKE_SECRET).update(`${ts}${key}${recv}${payload}`).digest("hex");
    if (key !== FAKE_KEY || state.keyRevoked) return err(10003, "API key is invalid.");
    if (headers["x-bapi-sign"] !== want) return err(10004, "error sign! origin_string[...]");
    if (Math.abs(Date.now() - Number(ts)) > Number(recv)) return err(10002, "invalid request, please check your server timestamp or recv_window param");
    if (headers["x-referer"] !== "Jf000991") return err(10001, "fake: broker header missing");

    if (path === "/v5/user/query-api") {
      if (state.demo) return err(10005, "Permission denied, please check your API key permissions.");
      return ok({ id: "1", note: "desk", apiKey: FAKE_KEY, readOnly: state.readOnly, permissions: state.keyPermissions, ips: state.ips, type: 1, deadlineDay: 83, expiredAt: "2027-03-10T00:00:00Z", createdAt: "2026-12-17T00:00:00Z", unified: 0, uta: 1 });
    }
    if (path === "/v5/account/wallet-balance") {
      if (!state.unified) return err(10001, "accountType only support UNIFIED.");
      const u = upl();
      const im = usedMargin();
      return ok({ list: [{ accountType: "UNIFIED", totalEquity: String(state.equity + u), totalWalletBalance: String(state.equity), totalAvailableBalance: String(state.equity + u - im), totalInitialMargin: String(im), totalMaintenanceMargin: String(im * 0.1), totalPerpUPL: String(u), coin: [{ coin: "USDT", equity: String(state.equity + u), walletBalance: String(state.equity) }] }] });
    }
    if (path === "/v5/account/info") return ok({ marginMode: "REGULAR_MARGIN", unifiedMarginStatus: 5 });
    if (path === "/v5/position/list" && params.symbol && state.failSymbolPositionReads > 0) {
      state.failSymbolPositionReads -= 1;
      return err(10016, "fake: server busy");
    }
    if (path === "/v5/position/list") return ok({ category: "linear", nextPageCursor: "", list: positionRows(params.symbol) });
    if (path === "/v5/position/set-leverage") {
      if (state.leverage[params.symbol] === Number(params.buyLeverage)) return err(110043, "Set leverage not modified");
      state.leverage[params.symbol] = Number(params.buyLeverage);
      return ok({});
    }
    if (path === "/v5/position/trading-stop") {
      if (state.failTradingStop) return err(10001, "fake: trading stop refused");
      const p = state.positions[`${params.symbol}|${params.positionIdx}`];
      if (!p) return err(10001, "can not set tp/sl/ts for zero position");
      if (params.stopLoss !== undefined) p.sl = Number(params.stopLoss) || null;
      if (params.takeProfit !== undefined) p.tp = Number(params.takeProfit) || null;
      return ok({});
    }
    if (path === "/v5/execution/list") {
      return ok({ list: state.orders.filter((o) => o.execSeq && o.symbol === params.symbol && o.orderLinkId === params.orderLinkId)
        .map((o) => ({ symbol: o.symbol, orderId: o.orderId, orderLinkId: o.orderLinkId, side: o.side, execType: "Trade", seq: o.execSeq, execQty: o.cumExecQty })) });
    }
    if (path === "/v5/order/create") {
      if (state.swallowCreates > 0) {
        state.swallowCreates -= 1;
        return "DROP";
      }
      if (state.rejectNextCreate) {
        const [code, msg] = state.rejectNextCreate;
        state.rejectNextCreate = null;
        return err(code, msg);
      }
      if (state.orders.some((o) => o.orderLinkId === params.orderLinkId)) return err(110072, "OrderLinkedID is duplicate");
      const idx = Number(params.positionIdx || 0);
      if (hedgeFor(params.symbol) && idx === 0) return err(10001, "position idx not match position mode");
      if (!hedgeFor(params.symbol) && idx !== 0) return err(10001, "position idx not match position mode");
      const order = { ...params, orderId: `fake-${state.nextOrderId++}`, orderStatus: "New", cumExecQty: "0", cumExecValue: "0", avgPrice: "", createdTime: String(Date.now()) };
      if (params.triggerPrice !== undefined) {
        // A conditional order waits, unseen by the book, for its trigger.
        const mark = state.marks[params.symbol];
        const rise = Number(params.triggerDirection) === 1;
        if (rise ? mark >= Number(params.triggerPrice) : mark <= Number(params.triggerPrice)) {
          return err(110093, rise ? "expect Rising, but trigger_price[" + params.triggerPrice + "] <= current[" + mark + "]" : "expect Falling, but trigger_price[" + params.triggerPrice + "] >= current[" + mark + "]");
        }
        order.orderStatus = "Untriggered";
        order.stopOrderType = "Stop";
        state.orders.push(order);
        return ok({ orderId: order.orderId, orderLinkId: order.orderLinkId });
      }
      if (params.orderType === "Limit" && crosses(order)) {
        // A limit priced through the market trades at once, at the market.
        if (!fill(order)) return err(110017, "current position is zero, cannot fix reduce-only order qty");
        state.orders.push(order);
        return ok({ orderId: order.orderId, orderLinkId: order.orderLinkId });
      }
      if (params.orderType === "Market" && state.cancelNextMarket) {
        state.cancelNextMarket = false;
        order.orderStatus = "Cancelled";
      } else if (params.orderType === "Market" && state.partialNextMarket) {
        state.partialNextMarket = false;
        const asked = order.qty;
        order.qty = String(round(Number(asked) / 2, PAIRS[order.symbol].step));
        if (!fill(order)) return err(110017, "current position is zero, cannot fix reduce-only order qty");
        order.qty = asked;
        order.orderStatus = "PartiallyFilledCanceled";
      } else if (params.orderType === "Market") {
        if (!fill(order)) return err(110017, "current position is zero, cannot fix reduce-only order qty");
      }
      state.orders.push(order);
      if (state.dropNextCreate) {
        state.dropNextCreate = false;
        return "DROP";
      }
      return ok({ orderId: order.orderId, orderLinkId: order.orderLinkId });
    }
    if (path === "/v5/order/cancel") {
      const o = state.orders.find((row) => row.orderId === params.orderId || row.orderLinkId === params.orderLinkId);
      if (o && o.orderStatus === "Untriggered") { o.orderStatus = "Deactivated"; return ok({ orderId: o.orderId, orderLinkId: o.orderLinkId }); }
      if (!o || o.orderStatus !== "New") return err(110001, "order not exists or too late to cancel");
      if (state.fillOnCancel) { state.fillOnCancel = false; fill(o); return ok({ orderId: o.orderId, orderLinkId: o.orderLinkId }); }
      if (state.slowCancel) { state.slowCancel = false; return ok({ orderId: o.orderId, orderLinkId: o.orderLinkId }); }
      o.orderStatus = "Cancelled";
      return ok({ orderId: o.orderId, orderLinkId: o.orderLinkId });
    }
    if (path === "/v5/order/cancel-all") {
      if (state.cancelAllFails) return ok({ list: [], success: "0" });
      if (state.fillOnCancelAll) {
        state.fillOnCancelAll = false;
        for (const o of state.orders.filter((row) => row.orderStatus === "New")) fill(o);
        return ok({ list: [], success: "1" });
      }
      const list = state.orders.filter((o) => (o.orderStatus === "New" || o.orderStatus === "Untriggered") && (!params.symbol || o.symbol === params.symbol));
      for (const o of list) o.orderStatus = o.orderStatus === "Untriggered" ? "Deactivated" : "Cancelled";
      return ok({ list: list.map((o) => ({ orderId: o.orderId, orderLinkId: o.orderLinkId })) });
    }
    if (path === "/v5/order/realtime" || path === "/v5/order/history") {
      const list = state.orders.filter((o) =>
        (!params.symbol || o.symbol === params.symbol) &&
        (!params.orderId || o.orderId === params.orderId) &&
        (!params.orderLinkId || o.orderLinkId === params.orderLinkId)).reverse();
      // Pages of `limit` (Bybit's most is 50), with the next start as the cursor.
      const limit = Math.min(50, Number(params.limit) || 20);
      const start = Number(params.cursor || 0);
      const next = start + limit < list.length ? String(start + limit) : "";
      return ok({ category: "linear", nextPageCursor: next, list: list.slice(start, start + limit) });
    }
    if (path === "/v5/position/switch-mode") {
      const symbols = params.symbol ? [params.symbol] : Object.keys(PAIRS);
      const want = Number(params.mode) === 3;
      if (symbols.every((s) => hedgeFor(s) === want)) return err(110025, "Position mode is not modified");
      const busy = symbols.some((s) => Object.entries(state.positions).some(([k, p]) => k.startsWith(`${s}|`) && p.size > 0) ||
        state.orders.some((o) => o.symbol === s && (o.orderStatus === "New" || o.orderStatus === "Untriggered")));
      if (busy) return err(110024, "You have existing positions or orders, so the position mode cannot be switched");
      if (params.symbol) state.hedgeSymbols[params.symbol] = want;
      else if (params.coin) { state.hedge = want; state.hedgeSymbols = {}; }
      return ok({});
    }
    if (path === "/v5/position/closed-pnl") {
      // As Bybit does: seven days at most, and a start alone means the seven days after it.
      const week = 7 * 24 * 60 * 60 * 1000;
      const given = Number(params.startTime || 0);
      const until = Number(params.endTime || 0) || (given ? given + week : Date.now() + 60_000);
      const since = given || until - week;
      if (until - since > week) return err(10001, "The time range between startTime and endTime cannot exceed 7 days");
      const list = state.closed.filter((row) => Number(row.createdTime) >= since && Number(row.createdTime) <= until);
      const limit = Math.min(100, Number(params.limit) || 50);
      const start = Number(params.cursor || 0);
      const next = start + limit < list.length ? String(start + limit) : "";
      return ok({ category: "linear", nextPageCursor: next, list: list.slice(start, start + limit) });
    }
    return err(10017, `fake: ${path} is not modelled`);
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fake");
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      const params = req.method === "GET" ? Object.fromEntries(url.searchParams) : body ? JSON.parse(body) : {};
      const headers = { ...req.headers, __body: body };
      state.requests.push({ method: req.method, path: url.pathname, params, referer: req.headers["x-referer"] });
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs / 2));
      const answer = handle(req.method, url.pathname, params, headers);
      // Like Bybit: every order made and every stop set is followed by a position message.
      if (req.method === "POST" && params.symbol && answer !== "DROP") pushPosition(params.symbol);
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs / 2));
      if (answer === "DROP") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  // The private feed: sign in, subscribe to `position`, answer pings.
  const feeds = new Set();
  const frame = (value) => {
    const b = Buffer.from(JSON.stringify(value));
    return Buffer.concat([b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]), b]);
  };
  function pushPosition(symbol) {
    const data = positionRows(symbol).map(({ avgPrice, ...row }) => ({ category: "linear", ...row, entryPrice: avgPrice }));
    for (const feed of feeds) if (feed.listening) feed.write(frame({ id: "fake", topic: "position", creationTime: Date.now(), data }));
  }
  server.on("upgrade", (req, socket) => {
    if (req.url !== "/v5/private" || state.feedDown) return socket.destroy();
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    feeds.add(socket);
    for (const end of ["close", "error"]) socket.on(end, () => feeds.delete(socket));
    let buf = Buffer.alloc(0);
    let signed = false;
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 6) {
        let len = buf[1] & 127, off = 2;
        if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
        if (buf.length < off + 4 + len) break;
        const text = Buffer.from(buf.subarray(off + 4, off + 4 + len)).map((byte, i) => byte ^ buf[off + (i % 4)]);
        const op = buf[0] & 15;
        buf = buf.subarray(off + 4 + len);
        if (op === 8) return socket.end();
        if (op !== 1) continue;
        const message = JSON.parse(text.toString());
        if (message.op === "auth") {
          const [key, expires, signature] = message.args;
          signed = !state.keyRevoked && key === FAKE_KEY && expires > Date.now() && signature === createHmac("sha256", FAKE_SECRET).update(`GET/realtime${expires}`).digest("hex");
          socket.write(frame({ success: signed, ret_msg: signed ? "" : "Params Error", op: "auth", conn_id: "fake" }));
        } else if (message.op === "subscribe") {
          socket.listening = signed && message.args.includes("position");
          socket.write(frame({ success: socket.listening, ret_msg: "", op: "subscribe", conn_id: "fake" }));
        } else if (message.op === "ping") socket.write(frame({ op: "pong", args: [String(Date.now())], conn_id: "fake" }));
      }
    });
  });
  await new Promise((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    key: FAKE_KEY,
    secret: FAKE_SECRET,
    state,
    reset() { Object.assign(state, freshState()); },
    /** Send a pair's position to everyone listening, as Bybit does on every change. */
    pushPosition,
    /** How many private feeds are signed in and listening. */
    listening: () => [...feeds].filter((feed) => feed.listening).length,
    /** Cut every private feed, as a lost connection would. */
    dropFeeds() { for (const feed of feeds) feed.destroy(); },
    /** Move a pair's price, filling and triggering what it passes on the way. */
    setMark(symbol, price) { moveMark(symbol, price); pushPosition(symbol); },
    /** Fill every resting order now, as the market reaching their price would. */
    fillResting() { for (const o of state.orders.filter((row) => row.orderStatus === "New")) fill(o); },
    close: () => new Promise((resolve) => { server.close(resolve); for (const feed of feeds) feed.destroy(); }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const fake = await startFakeBybit({ port: Number(process.argv[2] || 8799) });
  console.log(`practice Bybit on ${fake.url}`);
}
