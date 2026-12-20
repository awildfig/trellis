// A fake Bitget (Classic v2, USDT-FUTURES) exchange behind an injected fetch.
// Envelope `{ code: "00000", msg, data }`; 40109 "order does not exist";
// 22001 "no order to cancel".
import { createLedger, paramsOf, reply, SYMBOL } from "./ledger.mjs";

const STEP = 0.001;
const TICK = 0.1;

export function fakeBitget() {
  const ledger = createLedger();
  const ok = (data) => reply({ code: "00000", msg: "success", requestTime: Date.now(), data });
  const fail = (code, msg, status = 400) => reply({ code, msg, requestTime: Date.now(), data: null }, status);
  const orderRow = (o) => ({
    orderId: o.id, clientOid: o.clientId ?? "", symbol: o.symbol, productType: "USDT-FUTURES",
    size: String(o.qty), price: String(o.price ?? 0), side: o.side, posSide: o.positionSide, tradeSide: o.tradeSide,
    orderType: o.type, state: { resting: "live", filled: "filled", gone: "canceled" }[o.status],
    baseVolume: String(o.filled), quoteVolume: String(o.filled * o.avg), priceAvg: String(o.avg), marginMode: o.marginMode,
  });
  const planRow = (a) => ({
    orderId: a.id, clientOid: a.clientId, symbol: a.symbol, planType: a.kind, triggerPrice: String(a.trigger),
    triggerType: a.triggerType, posSide: a.holdSide, side: a.holdSide === "long" ? "sell" : "buy", size: a.qty ? String(a.qty) : "",
    planStatus: a.status,
  });

  // A loss_plan with a size (part of a leg) closes that much at the market when the mark reaches it.
  ledger.triggers.push((symbol, price) => {
    for (const a of ledger.conditionals.values()) {
      if (a.symbol !== symbol || a.status !== "live" || a.kind !== "loss_plan") continue;
      if (!ledger.reaches({ positionSide: a.holdSide, trigger: a.trigger }, price)) continue;
      a.childId = ledger.fireStep({ symbol, positionSide: a.holdSide, qty: a.qty }).id;
      a.status = "executed";
    }
  });

  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const p = await paramsOf(url, init);
    ledger.requests.push({ method, path, params: p });
    const key = `${method} ${path}`;
    if (path === "/api/v2/mix/market/symbol-price") return ledger.marks.has(p.symbol) ? ok([{ symbol: p.symbol, price: String(ledger.marks.get(p.symbol)), indexPrice: String(ledger.marks.get(p.symbol)), markPrice: String(ledger.marks.get(p.symbol)), ts: String(Date.now()) }]) : fail("40034", "Parameter does not exist");
    const publicPath = path.startsWith("/api/v2/public/") || path.startsWith("/api/v2/mix/market/") || path === "/api/v3/account/settings";
    if (!publicPath && !init.headers?.["ACCESS-SIGN"]) return fail("40006", "Invalid ACCESS_KEY", 401);
    switch (key) {
      case "GET /api/v2/public/time": return ok({ serverTime: String(Date.now()) });
      case "GET /api/v3/account/settings": return fail("40084", "You are in Classic Account mode");
      case "GET /api/v2/mix/market/contracts":
        return ok(p.productType !== "USDT-FUTURES" ? [] : [{
          symbol: SYMBOL, baseCoin: "BTC", quoteCoin: "USDT", symbolStatus: "normal", symbolType: "perpetual",
          sizeMultiplier: "0.001", volumePlace: "3", pricePlace: "1", priceEndStep: "1", minTradeNum: "0.001",
          minTradeUSDT: "5", maxLever: "125",
        }]);
      case "GET /api/v2/mix/account/accounts":
        return ok([{ marginCoin: "USDT", posMode: ledger.positionMode === "hedge" ? "hedge_mode" : "one_way_mode",
          usdtEquity: "1000", accountEquity: "1000", available: "1000" }]);
      case "GET /api/v2/mix/account/account":
        return ok({ symbol: p.symbol, marginCoin: "USDT", marginMode: ledger.margin.get(p.symbol) === "isolated" ? "isolated" : "crossed",
          posMode: ledger.positionMode === "hedge" ? "hedge_mode" : "one_way_mode" });
      case "POST /api/v2/mix/account/set-position-mode":
        if (ledger.positions.size) return fail("40920", "Position mode cannot be switched with open positions");
        ledger.positionMode = p.posMode === "hedge_mode" ? "hedge" : "one-way";
        return ok({ posMode: p.posMode });
      case "POST /api/v2/mix/account/set-margin-mode":
        ledger.margin.set(p.symbol, p.marginMode === "isolated" ? "isolated" : "cross");
        return ok({ symbol: p.symbol, marginCoin: "USDT", marginMode: p.marginMode });
      case "POST /api/v2/mix/account/set-leverage": {
        ledger.leverage.set(p.symbol, Number(p.leverage));
        const lev = String(p.leverage);
        return ok({ symbol: p.symbol, marginCoin: "USDT", longLeverage: lev, shortLeverage: lev, crossMarginLeverage: lev,
          marginMode: ledger.margin.get(p.symbol) === "isolated" ? "isolated" : "crossed" });
      }
      case "GET /api/v2/spot/account/info":
        return ok({ userId: "1", ips: "", authorities: ["readonly", "trade"] });
      case "GET /api/v2/mix/position/all-position":
        return ok([...ledger.positions.values()].map((x) => ({ symbol: x.symbol, holdSide: x.side, total: String(x.size),
          openPriceAvg: String(x.entry), leverage: String(ledger.leverage.get(x.symbol) ?? 20), marginCoin: "USDT" })));
      case "GET /api/v2/mix/position/history-position": {
        const rows = ledger.closes.filter((c) => (!p.startTime || c.at >= Number(p.startTime)) && (!p.idLessThan || Number(c.id) < Number(p.idLessThan)))
          .reverse().slice(0, Number(p.limit ?? 20));
        return ok({ list: rows.map((c) => ({ positionId: c.id, symbol: c.symbol, marginCoin: "USDT", holdSide: c.side,
          openAvgPrice: String(c.entry), closeAvgPrice: String(c.exit), closeTotalPos: String(c.qty), pnl: String(c.pnl),
          netProfit: String(c.pnl), ctime: String(c.at), utime: String(c.at) })), endId: rows.at(-1)?.id ?? "" });
      }
      case "POST /api/v2/mix/order/place-order": {
        ledger.orderSends += 1;
        if (!ledger.onGrid(p.size, STEP)) return fail("40808", "Parameter verification exception size checkScale error");
        if (p.clientOid && ledger.byClientId(p.clientOid)) return fail("40757", "Duplicate clientOid");
        // Hedge mode on Bitget names the position, not the trade: buy is the long
        // side whether opening or closing it, sell is the short side.
        const leg = p.side === "buy" ? "long" : "short";
        const side = p.tradeSide === "close" ? (leg === "long" ? "sell" : "buy") : p.side;
        const order = ledger.place({ symbol: p.symbol, clientId: p.clientOid, side, positionSide: leg, tradeSide: p.tradeSide,
          type: p.orderType, qty: Number(p.size), price: p.price ? Number(p.price) : undefined, marginMode: p.marginMode });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ orderId: order.id, clientOid: order.clientId ?? "" });
      }
      case "GET /api/v2/mix/order/detail": {
        const order = p.orderId ? ledger.orders.get(p.orderId) : ledger.byClientId(p.clientOid);
        return order ? ok(orderRow(order)) : fail("40109", "The data of the order cannot be found, please confirm the order number");
      }
      case "GET /api/v2/mix/order/orders-history":
        return ok({ entrustedList: [...ledger.orders.values()].filter((o) => o.id === p.orderId).map(orderRow) });
      case "POST /api/v2/mix/order/cancel-order": {
        const order = ledger.orders.get(p.orderId);
        if (!order || order.status !== "resting") return fail("40768", "Order does not exist");
        order.status = "gone";
        return ok({ orderId: order.id, clientOid: order.clientId ?? "" });
      }
      case "GET /api/v2/mix/order/orders-pending": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol));
        return ok({ entrustedList: rows.length ? rows.map(orderRow) : null, endId: null });
      }
      case "GET /api/v2/mix/order/orders-plan-pending": {
        const rows = [...ledger.conditionals.values()].filter((a) => a.status === "live" && (!p.symbol || a.symbol === p.symbol));
        return ok({ entrustedList: rows.length ? rows.map(planRow) : null, endId: null });
      }
      case "GET /api/v2/mix/order/orders-plan-history": {
        const rows = [...ledger.conditionals.values()].filter((a) => a.status !== "live" && a.symbol === p.symbol);
        return ok({ entrustedList: rows.map(planRow), endId: null });
      }
      case "POST /api/v2/mix/order/batch-cancel-orders": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && o.symbol === p.symbol);
        if (!rows.length) return fail("22001", "No order to cancel");
        for (const o of rows) o.status = "gone";
        return ok({ successList: rows.map((o) => ({ orderId: o.id })), failureList: [] });
      }
      case "POST /api/v2/mix/order/cancel-plan-order": {
        const wanted = Array.isArray(p.orderIdList) ? new Set(p.orderIdList.map((r) => r.orderId)) : null;
        const rows = [...ledger.conditionals.values()].filter((a) => a.status === "live" && a.symbol === p.symbol && (!wanted || wanted.has(a.id)));
        if (!rows.length) return fail("22001", "No order to cancel");
        for (const a of rows) a.status = "cancelled";
        return ok({ successList: rows.map((a) => ({ orderId: a.id, clientOid: a.clientId })), failureList: [] });
      }
      case "POST /api/v2/mix/order/place-tpsl-order": {
        if (!ledger.position(p.symbol, p.holdSide)) return fail("40774", "No position to set stop for");
        if (ledger.conditionalByClientId(p.clientOid)) return fail("40757", "Duplicate clientOid");
        if (!ledger.onGrid(p.triggerPrice, TICK)) return fail("40808", "triggerPrice checkScale error");
        const part = p.planType === "loss_plan" || p.planType === "profit_plan";
        if (part && !(Number(p.size) > 0 && ledger.onGrid(p.size, STEP))) return fail("40019", "Parameter size error");
        const row = { id: ledger.nextId(), clientId: p.clientOid, symbol: p.symbol, kind: p.planType, trigger: Number(p.triggerPrice),
          triggerType: p.triggerType, holdSide: p.holdSide, status: "live", ...(part ? { qty: Number(p.size) } : {}) };
        ledger.conditionals.set(row.id, row);
        return ok({ orderId: row.id, clientOid: row.clientId });
      }
      default: return fail("40404", `fake bitget has no ${key}`, 404);
    }
  }
  return { ledger, fetch };
}
