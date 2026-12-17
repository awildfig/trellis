// A fake Bybit (V5, linear USDT perpetuals, unified account) behind an
// injected fetch. Envelope `{ retCode, retMsg, result }`; 110001 "order not
// exists"; 110025 "position mode not modified"; 110043 "leverage not
// modified". Stops and targets live on the position (`/v5/position/trading-stop`),
// and every call must carry the broker header, as the real desk sends it.
import { createLedger, paramsOf, reply, SYMBOL } from "./ledger.mjs";

const STEP = 0.001;
const TICK = 0.1;

export function fakeBybit() {
  const ledger = createLedger();
  let marginMode = "REGULAR_MARGIN";
  const ok = (result) => reply({ retCode: 0, retMsg: "OK", result, time: Date.now() });
  const fail = (retCode, retMsg) => reply({ retCode, retMsg, result: {}, time: Date.now() });
  const idxOf = (leg) => (ledger.positionMode === "hedge" ? (leg === "long" ? 1 : 2) : 0);
  const orderRow = (o) => ({
    orderId: o.id, orderLinkId: o.clientId ?? "", symbol: o.symbol, side: o.side === "buy" ? "Buy" : "Sell",
    orderType: o.type === "market" ? "Market" : "Limit", price: String(o.price ?? 0), qty: String(o.qty),
    cumExecQty: String(o.filled), cumExecValue: String(o.filled * o.avg), avgPrice: o.avg ? String(o.avg) : "",
    orderStatus: { resting: "New", filled: "Filled", gone: "Cancelled" }[o.status], positionIdx: idxOf(o.positionSide),
    reduceOnly: Boolean(o.reduceOnly), triggerPrice: "0", stopOrderType: "", createdTime: String(o.createdAt),
  });
  const positionRows = (symbol) => {
    const legs = ledger.positionMode === "hedge" ? ["long", "short"] : [null];
    const symbols = symbol ? [symbol] : [...new Set([...ledger.positions.values()].map((x) => x.symbol))];
    const rows = [];
    for (const s of symbols) {
      for (const leg of legs) {
        const held = leg ? ledger.position(s, leg) : ledger.position(s, "long") ?? ledger.position(s, "short");
        if (!held && !symbol) continue;
        rows.push({
          symbol: s, positionIdx: leg ? idxOf(leg) : 0, side: held ? (held.side === "long" ? "Buy" : "Sell") : "",
          size: String(held?.size ?? 0), avgPrice: String(held?.entry ?? 0), markPrice: String(ledger.marks.get(s)),
          leverage: String(ledger.leverage.get(s) ?? 10), stopLoss: String(held?.sl ?? ""), takeProfit: String(held?.tp ?? ""),
          positionValue: "0", unrealisedPnl: "0", liqPrice: "", positionIM: "0",
        });
      }
    }
    return rows;
  };

  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const p = await paramsOf(url, init);
    ledger.requests.push({ method, path, params: p });
    const key = `${method} ${path}`;
    if (init.headers?.["X-Referer"] !== "Jf000991") return fail(10001, "fake: the broker header is missing");
    const isPublic = path.startsWith("/v5/market/");
    if (!isPublic && !init.headers?.["X-BAPI-SIGN"]) return fail(10003, "API key is invalid.");
    switch (key) {
      case "GET /v5/market/time": return ok({ timeSecond: String(Math.floor(Date.now() / 1000)), timeNano: `${Date.now()}000000` });
      case "GET /v5/market/instruments-info":
        return ok({ category: "linear", nextPageCursor: "", list: [{
          symbol: SYMBOL, contractType: "LinearPerpetual", status: "Trading", baseCoin: "BTC", quoteCoin: "USDT",
          lotSizeFilter: { qtyStep: String(STEP), minOrderQty: String(STEP), maxOrderQty: "100", maxMktOrderQty: "100", minNotionalValue: "5" },
          priceFilter: { tickSize: String(TICK) }, leverageFilter: { minLeverage: "1", maxLeverage: "100", leverageStep: "0.01" },
        }] });
      case "GET /v5/user/query-api":
        return ok({ readOnly: 0, permissions: { ContractTrade: ["Order", "Position"], Wallet: [] }, ips: ["*"], uta: 1, unified: 0, expiredAt: "" });
      case "GET /v5/account/wallet-balance":
        return ok({ list: [{ accountType: "UNIFIED", totalEquity: "1000", totalWalletBalance: "1000", totalAvailableBalance: "1000",
          totalInitialMargin: "0", totalMaintenanceMargin: "0", totalPerpUPL: "0", coin: [] }] });
      case "GET /v5/account/info": return ok({ marginMode, unifiedMarginStatus: 3 });
      case "POST /v5/account/set-margin-mode":
        marginMode = p.setMarginMode;
        for (const s of ledger.marks.keys()) ledger.margin.set(s, marginMode === "ISOLATED_MARGIN" ? "isolated" : "cross");
        return ok({ reasons: [] });
      case "POST /v5/position/switch-mode": {
        const want = Number(p.mode) === 3 ? "hedge" : "one-way";
        if (want === ledger.positionMode) return fail(110025, "Position mode is not modified");
        if (ledger.positions.size) return fail(110024, "You have position(s), cannot switch position mode");
        ledger.positionMode = want;
        return ok({});
      }
      case "POST /v5/position/set-leverage":
        if (ledger.leverage.get(p.symbol) === Number(p.buyLeverage)) return fail(110043, "Set leverage not modified");
        ledger.leverage.set(p.symbol, Number(p.buyLeverage));
        return ok({});
      case "GET /v5/position/list": return ok({ category: "linear", nextPageCursor: "", list: positionRows(p.symbol) });
      case "POST /v5/position/trading-stop": {
        const idx = Number(p.positionIdx);
        if (idx !== 0 && ledger.positionMode !== "hedge") return fail(10001, "position idx not match position mode");
        const leg = idx === 1 ? "long" : idx === 2 ? "short" : (ledger.position(p.symbol, "long") ? "long" : "short");
        const held = ledger.position(p.symbol, leg);
        if (!held) return fail(10001, "can not set tp/sl/ts for zero position");
        if (p.stopLoss !== undefined) {
          if (p.stopLoss !== "0" && !ledger.onGrid(p.stopLoss, TICK)) return fail(10001, "stopLoss off tick");
          held.sl = p.stopLoss === "0" ? null : Number(p.stopLoss);
        }
        if (p.takeProfit !== undefined) {
          if (p.takeProfit !== "0" && !ledger.onGrid(p.takeProfit, TICK)) return fail(10001, "takeProfit off tick");
          held.tp = p.takeProfit === "0" ? null : Number(p.takeProfit);
        }
        return ok({});
      }
      case "POST /v5/order/create": {
        ledger.orderSends += 1;
        if (!ledger.onGrid(p.qty, STEP)) return fail(10001, "Qty invalid");
        if (p.orderLinkId && ledger.byClientId(p.orderLinkId)) return fail(110072, "OrderLinkedID is duplicate");
        const idx = Number(p.positionIdx ?? 0);
        if ((ledger.positionMode === "hedge") !== (idx !== 0)) return fail(10001, "position idx not match position mode");
        const side = p.side === "Buy" ? "buy" : "sell";
        const leg = idx === 1 ? "long" : idx === 2 ? "short" : (p.reduceOnly ? (side === "buy" ? "short" : "long") : (side === "buy" ? "long" : "short"));
        const order = ledger.place({ symbol: p.symbol, clientId: p.orderLinkId, side, positionSide: leg, type: p.orderType === "Market" ? "market" : "limit",
          qty: Number(p.qty), price: p.price ? Number(p.price) : undefined, reduceOnly: Boolean(p.reduceOnly) });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ orderId: order.id, orderLinkId: order.clientId ?? "" });
      }
      case "GET /v5/order/realtime":
      case "GET /v5/order/history": {
        const live = key === "GET /v5/order/realtime";
        const rows = [...ledger.orders.values()].filter((o) => (!p.symbol || o.symbol === p.symbol)
          && (!p.orderId || o.id === p.orderId) && (!p.orderLinkId || o.clientId === p.orderLinkId)
          && (live ? (o.status === "resting" || p.orderId || p.orderLinkId) : true));
        return ok({ category: "linear", nextPageCursor: "", list: rows.map(orderRow) });
      }
      case "POST /v5/order/cancel": {
        const order = p.orderId ? ledger.orders.get(p.orderId) : ledger.byClientId(p.orderLinkId);
        if (!order || order.status !== "resting") return fail(110001, "order not exists or too late to cancel");
        order.status = "gone";
        return ok({ orderId: order.id, orderLinkId: order.clientId ?? "" });
      }
      case "POST /v5/order/cancel-all": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol));
        for (const o of rows) o.status = "gone";
        return ok({ list: rows.map((o) => ({ orderId: o.id, orderLinkId: o.clientId ?? "" })), success: "1" });
      }
      default: return fail(10404, `fake bybit has no ${key}`);
    }
  }
  return { ledger, fetch };
}
