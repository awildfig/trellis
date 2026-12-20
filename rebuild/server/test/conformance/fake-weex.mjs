// A fake WEEX contract API v3 (`/capi/v3/...`) behind an injected fetch.
// Order endpoints answer in a `{ code, msg, data }` envelope; account and
// algo-order endpoints answer with the bare object or array, as WEEX's
// public v3 documents show. WEEX has no API call to change position mode.
import { createLedger, paramsOf, reply, SYMBOL } from "./ledger.mjs";

export const WEEX_INSTRUMENT = { symbol: SYMBOL, qtyStep: 0.001, priceStep: 0.1, minQty: 0.001, maxOrderQty: 1000,
  marketOpenLimitQty: 100, maxPositionQty: 10000 };

export function fakeWeex() {
  const ledger = createLedger();
  const ok = (data) => reply({ code: "200", msg: "success", requestTime: Date.now(), data });
  const fail = (code, msg) => reply({ code, msg, requestTime: Date.now() }, 400);
  const orderRow = (o) => ({
    orderId: o.id, clientOrderId: o.clientId, symbol: o.symbol, side: o.side.toUpperCase(), positionSide: o.positionSide.toUpperCase(),
    type: o.type.toUpperCase(), origQty: String(o.qty), price: String(o.price ?? 0), executedQty: String(o.filled),
    cumQuote: String(o.filled * o.avg), avgPrice: String(o.avg), reduceOnly: Boolean(o.reduceOnly),
    status: { resting: "NEW", filled: "FILLED", gone: "CANCELED" }[o.status],
  });
  const algoRow = (a) => ({ algoId: a.id, clientAlgoId: a.clientId, algoType: "CONDITIONAL", orderType: a.kind, symbol: a.symbol,
    side: a.positionSide === "LONG" ? "SELL" : "BUY", positionSide: a.positionSide, quantity: String(a.qty ?? 0), triggerPrice: String(a.trigger),
    price: "0", workingType: "MARK_PRICE", closePosition: !(a.qty > 0), reduceOnly: true, algoStatus: a.status, actualOrderId: a.childId ?? "" });
  // A stop with a quantity (part of a leg) closes that much at the market when the mark reaches it.
  ledger.triggers.push((symbol, price) => {
    for (const a of ledger.conditionals.values()) {
      if (a.symbol !== symbol || a.status !== "UNTRIGGERED" || !(a.qty > 0)) continue;
      const leg = a.positionSide.toLowerCase();
      if (!ledger.reaches({ positionSide: leg, trigger: a.trigger }, price)) continue;
      a.childId = ledger.fireStep({ symbol, positionSide: leg, qty: a.qty }).id;
      a.status = "FILLED";
    }
  });
  const config = (symbol) => {
    const lev = String(ledger.leverage.get(symbol) ?? 20);
    return { symbol, marginType: ledger.margin.get(symbol) === "isolated" ? "ISOLATED" : "CROSSED", separatedType: "COMBINED",
      crossLeverage: lev, isolatedLongLeverage: lev, isolatedShortLeverage: lev };
  };

  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const p = await paramsOf(url, init);
    ledger.requests.push({ method, path, params: p });
    const key = `${method} ${path}`;
    // The shape WEEX itself answered with on 18 Dec 2026: a list with one row, or code -1142 for an unknown pair.
    if (path === "/capi/v3/market/premiumIndex") return ledger.marks.has(p.symbol) ? reply([{ symbol: p.symbol, markPrice: String(ledger.marks.get(p.symbol)), indexPrice: String(ledger.marks.get(p.symbol)), time: Date.now() }]) : fail("-1142", "Parameter 'symbol' is invalid.");
    if (path !== "/capi/v3/market/time" && !init.headers?.["ACCESS-SIGN"]) return fail("40001", "Invalid signature");
    switch (key) {
      case "GET /capi/v3/market/time": return reply({ serverTime: Date.now() });
      case "GET /capi/v3/account/accountConfig":
        return reply({ canTrade: true, canDeposit: true, canWithdraw: false, dualSidePosition: ledger.positionMode === "hedge", updateTime: Date.now() });
      case "GET /capi/v3/account/symbolConfig": return reply([config(p.symbol)]);
      case "POST /capi/v3/account/marginType":
        ledger.margin.set(p.symbol, p.marginType === "ISOLATED" ? "isolated" : "cross");
        return reply({ code: "200", msg: "success", requestTime: Date.now() });
      case "POST /capi/v3/account/leverage":
        ledger.leverage.set(p.symbol, Number(p.crossLeverage ?? p.isolatedLongLeverage));
        return reply(config(p.symbol));
      case "GET /capi/v3/account/balance": return ok([{ asset: "USDT", balance: "1000", walletBalance: "1000", unrealizePnl: "0" }]);
      case "GET /capi/v3/account/position/allPosition":
        return ok([...ledger.positions.values()].map((x) => ({ symbol: x.symbol, side: x.side.toUpperCase(), size: String(x.size),
          openValue: String(x.size * x.entry), leverage: String(ledger.leverage.get(x.symbol) ?? 20) })));
      case "GET /capi/v3/userTrades":
        return ok(ledger.fills.filter((t) => (!p.symbol || t.symbol === p.symbol) && (!p.startTime || t.at >= Number(p.startTime))
          && (!p.endTime || t.at <= Number(p.endTime)))
          .map((t) => ({ symbol: t.symbol, id: t.id, orderId: t.orderId, side: t.side.toUpperCase(), positionSide: t.positionSide.toUpperCase(),
            price: String(t.price), qty: String(t.qty), realizedPnl: String(t.realizedPnl), commission: "0", time: t.at })));
      case "POST /capi/v3/order": {
        ledger.orderSends += 1;
        if (!ledger.onGrid(p.quantity, WEEX_INSTRUMENT.qtyStep)) return fail("40015", "quantity precision error");
        if (ledger.positionMode !== "hedge") return fail("40020", "position side does not match the position mode");
        if (ledger.byClientId(p.newClientOrderId)) return fail("40016", "duplicate client order id");
        const order = ledger.place({ symbol: p.symbol, clientId: p.newClientOrderId, side: p.side.toLowerCase(),
          positionSide: p.positionSide.toLowerCase(), type: p.type.toLowerCase(), qty: Number(p.quantity),
          price: p.price ? Number(p.price) : undefined, reduceOnly: p.reduceOnly === true });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ orderId: order.id, clientOrderId: order.clientId });
      }
      case "GET /capi/v3/order": {
        const order = ledger.orders.get(String(p.orderId));
        return order ? ok(orderRow(order)) : fail("40004", "order does not exist");
      }
      case "DELETE /capi/v3/order": {
        const order = ledger.orders.get(String(p.orderId));
        if (order?.status === "resting") order.status = "gone";
        return ok({ orderId: p.orderId, success: Boolean(order) });
      }
      case "GET /capi/v3/openOrders": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol));
        return ok(Number(p.page ?? 0) > 0 ? [] : rows.map(orderRow));
      }
      case "GET /capi/v3/order/history":
        // History is searched by time, as on the exchange: an order placed before `startTime` is not listed.
        return ok(Number(p.page ?? 0) > 0 ? [] : [...ledger.orders.values()].filter((o) => o.status !== "resting" && o.symbol === p.symbol
          && (p.startTime === undefined || o.createdAt >= Number(p.startTime))
          && (p.endTime === undefined || o.createdAt <= Number(p.endTime))).map(orderRow));
      case "DELETE /capi/v3/allOpenOrders": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol));
        for (const o of rows) o.status = "gone";
        return reply(rows.map((o) => ({ orderId: Number(o.id), success: true })));
      }
      case "GET /capi/v3/openAlgoOrders":
        return reply([...ledger.conditionals.values()].filter((a) => a.status === "UNTRIGGERED" && (!p.symbol || a.symbol === p.symbol)).map(algoRow));
      case "GET /capi/v3/allAlgoOrders":
        return reply({ orders: [...ledger.conditionals.values()].filter((a) => a.symbol === p.symbol).map(algoRow), hasMore: false });
      case "DELETE /capi/v3/algoOpenOrders": {
        const rows = [...ledger.conditionals.values()].filter((a) => a.status === "UNTRIGGERED" && (!p.symbol || a.symbol === p.symbol));
        for (const a of rows) a.status = "CANCELED";
        return reply(rows.map((a) => ({ orderId: Number(a.id), success: true })));
      }
      case "POST /capi/v3/placeTpSlOrder": {
        if (!ledger.position(p.symbol, p.positionSide.toLowerCase())) return reply([{ success: false, orderId: 0, errorCode: "40030", errorMessage: "no position" }]);
        if (!ledger.onGrid(p.triggerPrice, WEEX_INSTRUMENT.priceStep)) return reply([{ success: false, orderId: 0, errorCode: "40015", errorMessage: "price precision" }]);
        const row = { id: ledger.nextId(), clientId: p.clientAlgoId, symbol: p.symbol, positionSide: p.positionSide,
          kind: p.planType === "STOP_LOSS" ? "STOP_MARKET" : "TAKE_PROFIT_MARKET", trigger: Number(p.triggerPrice), status: "UNTRIGGERED",
          ...(Number(p.quantity) > 0 ? { qty: Number(p.quantity) } : {}) };
        ledger.conditionals.set(row.id, row);
        return reply([{ success: true, orderId: Number(row.id), errorCode: "", errorMessage: "" }]);
      }
      case "DELETE /capi/v3/algoOrder": {
        const row = ledger.conditionals.get(String(p.orderId));
        if (!row || row.status !== "UNTRIGGERED") return reply({ orderId: Number(p.orderId), success: false, errorCode: "40004", errorMessage: "not found" });
        row.status = "CANCELED";
        return reply({ orderId: Number(row.id), success: true });
      }
      default: return fail("404", `fake weex has no ${key}`);
    }
  }
  return { ledger, fetch };
}
