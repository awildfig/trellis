// A fake Bitget (Classic v2, USDT-FUTURES) exchange behind an injected fetch.
// Envelope `{ code: "00000", msg, data }`; 40109 "order does not exist";
// 22001 "no order to cancel". As strict as the public documents: history
// reaches back 90 days, lists are paged, the account list has no position mode,
// stops are cancelled by their own plan type, and settings are refused while
// anything is open.
import { createLedger, paramsOf, reply, SYMBOL } from "./ledger.mjs";

const STEP = 0.001;
const TICK = 0.1;

const DAY = 86_400_000;
const AUTHORITIES = ["coow", "cpow", "stor", "wtor"];

export function fakeBitget({ maxLimitQty, maxMarketQty } = {}) {
  const ledger = createLedger();
  // What the key may do, whether the account is unified, and every request's headers.
  ledger.authorities = AUTHORITIES;
  ledger.unified = false;
  ledger.headers = [];
  const ok = (data) => reply({ code: "00000", msg: "success", requestTime: Date.now(), data });
  const fail = (code, msg, status = 400) => reply({ code, msg, requestTime: Date.now(), data: null }, status);
  const stateOf = (o) => (o.status === "resting" ? (o.filled > 0 ? "partially_filled" : "live") : { filled: "filled", gone: "canceled" }[o.status]);
  // Two-sided rows name the position: "buy" is the long side, opening or closing. No row names its product type.
  const orderRow = (o, field = "status") => ({
    orderId: o.id, clientOid: o.clientId ?? "", symbol: o.symbol,
    size: String(o.qty), price: String(o.price ?? 0), side: o.positionSide === "long" ? "buy" : "sell", posSide: o.positionSide,
    tradeSide: o.tradeSide ?? "open", posMode: "hedge_mode", orderType: o.type, [field]: stateOf(o),
    baseVolume: String(o.filled), quoteVolume: String(o.filled * o.avg), priceAvg: String(o.avg), marginMode: o.marginMode,
  });
  const planRow = (a) => ({
    orderId: a.id, clientOid: a.clientId, symbol: a.symbol, planType: a.kind, triggerPrice: String(a.trigger),
    triggerType: a.triggerType, posSide: a.holdSide, side: a.holdSide === "long" ? "buy" : "sell", tradeSide: a.tradeSide ?? "close",
    size: a.qty ? String(a.qty) : "", planStatus: a.status, ...(a.childId ? { executeOrderId: a.childId } : {}),
  });
  const open = (symbol) => [...ledger.orders.values(), ...ledger.conditionals.values()].some((o) => (o.status === "resting" || o.status === "live") && (!symbol || o.symbol === symbol)) ||
    [...ledger.positions.values()].some((x) => !symbol || x.symbol === symbol);
  /** Newest first, at most 100 (by default 100), older than `idLessThan`. */
  const page = (rows, p) => {
    const part = rows.filter((row) => !p.idLessThan || Number(row.orderId) < Number(p.idLessThan))
      .sort((a, b) => Number(b.orderId) - Number(a.orderId)).slice(0, Math.min(100, Number(p.limit ?? 100)));
    return ok({ entrustedList: part.length ? part : null, endId: part.at(-1)?.orderId ?? null });
  };
  const tooOld = (p) => {
    if (p.startTime && Number(p.startTime) < Date.now() - 90 * DAY) return fail("40704", "Can only check the data of the last three months");
    if (p.startTime && Number(p.endTime ?? Date.now()) - Number(p.startTime) > 90 * DAY) return fail("40705", "The start and end time cannot exceed 90 days");
    return null;
  };
  const group = (a) => (a.kind === "normal_plan" ? "normal_plan" : "profit_loss");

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
    ledger.headers.push({ path, headers: init.headers ?? {} });
    const key = `${method} ${path}`;
    if (path === "/api/v2/mix/market/symbol-price") return ledger.marks.has(p.symbol) ? ok([{ symbol: p.symbol, price: String(ledger.marks.get(p.symbol)), indexPrice: String(ledger.marks.get(p.symbol)), markPrice: String(ledger.marks.get(p.symbol)), ts: String(Date.now()) }]) : fail("40034", "Parameter does not exist");
    const publicPath = path.startsWith("/api/v2/public/") || path.startsWith("/api/v2/mix/market/");
    if (!publicPath && !init.headers?.["ACCESS-SIGN"]) return fail("40006", "Invalid ACCESS_KEY", 401);
    if (ledger.unified && !publicPath && path.startsWith("/api/v2/")) return fail("40085", "You are in Unified Account mode, and the Classic Account API is not supported at this time");
    if (path.endsWith("-history") || path.endsWith("history-position")) { const refused = tooOld(p); if (refused) return refused; }
    switch (key) {
      case "GET /api/v2/public/time": return ok({ serverTime: String(Date.now()) });
      case "GET /api/v3/account/settings": return ledger.unified ? ok({ accountMode: "unified", holdMode: "hedge_mode" }) : fail("40084", "You are in Classic Account mode, and the Unified Account API is not supported at this time");
      case "GET /api/v2/mix/market/contracts":
        return ok(p.productType !== "USDT-FUTURES" ? [] : [{
          symbol: SYMBOL, baseCoin: "BTC", quoteCoin: "USDT", symbolStatus: "normal", symbolType: "perpetual",
          sizeMultiplier: "0.001", volumePlace: "3", pricePlace: "1", priceEndStep: "1", minTradeNum: "0.001",
          minTradeUSDT: "5", maxLever: "125", maxOrderQty: maxLimitQty, maxMarketOrderQty: maxMarketQty,
        }]);
      case "GET /api/v2/mix/account/accounts":
        return ok([{ marginCoin: "USDT", usdtEquity: "1000", accountEquity: "1000", available: "1000" }]);
      case "GET /api/v2/mix/account/account":
        if (!p.symbol || !p.productType || !p.marginCoin) return fail("40019", "Parameter symbol cannot be empty");
        return ok({ symbol: p.symbol, marginCoin: "USDT", marginMode: ledger.margin.get(p.symbol) === "isolated" ? "isolated" : "crossed",
          posMode: ledger.positionMode === "hedge" ? "hedge_mode" : "one_way_mode" });
      case "POST /api/v2/mix/account/set-position-mode":
        if (open()) return fail("40920", "Position or order exists, the position mode cannot be switched");
        ledger.positionMode = p.posMode === "hedge_mode" ? "hedge" : "one-way";
        return ok({ posMode: p.posMode });
      case "POST /api/v2/mix/account/set-margin-mode":
        if (open(p.symbol)) return fail("45117", "Currently holding positions or orders, the margin mode cannot be adjusted");
        ledger.margin.set(p.symbol, p.marginMode === "isolated" ? "isolated" : "cross");
        return ok({ symbol: p.symbol, marginCoin: "USDT", marginMode: p.marginMode });
      case "POST /api/v2/mix/account/set-leverage": {
        if (ledger.margin.get(p.symbol) === "isolated" && ledger.positionMode === "hedge" && !p.holdSide) return fail("40019", "Parameter holdSide cannot be empty");
        ledger.leverage.set(p.symbol, Number(p.leverage));
        const lev = String(p.leverage);
        return ok({ symbol: p.symbol, marginCoin: "USDT", longLeverage: lev, shortLeverage: lev, crossMarginLeverage: lev,
          marginMode: ledger.margin.get(p.symbol) === "isolated" ? "isolated" : "crossed" });
      }
      case "GET /api/v2/spot/account/info":
        return ok({ userId: "1", ips: "", authorities: ledger.authorities });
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
        if (ledger.positionMode !== "hedge" && p.tradeSide) return fail("40774", "The order type for unilateral position must also be the unilateral position type");
        if (p.clientOid && ledger.byClientId(p.clientOid)) return fail("40786", "Duplicate clientOid");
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
        return order && !order.archived ? ok(orderRow(order, "state")) : fail("40109", "The data of the order cannot be found, please confirm the order number");
      }
      case "GET /api/v2/mix/order/orders-history":
        return page([...ledger.orders.values()].filter((o) => o.status !== "resting" && (p.orderId ? o.id === p.orderId : !p.clientOid || o.clientId === p.clientOid)).map((o) => orderRow(o)), p);
      case "POST /api/v2/mix/order/cancel-order": {
        const order = ledger.orders.get(p.orderId);
        if (!order || order.status !== "resting") return fail("40768", "Order does not exist");
        order.status = "gone";
        return ok({ orderId: order.id, clientOid: order.clientId ?? "" });
      }
      case "GET /api/v2/mix/order/orders-pending": {
        // Without a status only the orders nothing has filled yet are listed.
        return page([...ledger.orders.values()].filter((o) => o.status === "resting" && stateOf(o) === (p.status ?? "live") && (!p.symbol || o.symbol === p.symbol)).map((o) => orderRow(o)), p);
      }
      case "GET /api/v2/mix/order/orders-plan-pending":
      case "GET /api/v2/mix/order/orders-plan-history": {
        if (!["normal_plan", "track_plan", "profit_loss"].includes(p.planType)) return fail("40019", "Parameter planType cannot be empty");
        const pending = path.endsWith("pending");
        return page([...ledger.conditionals.values()].filter((a) => (a.status === "live") === pending && group(a) === p.planType && (!p.symbol || a.symbol === p.symbol)).map(planRow), p);
      }
      case "POST /api/v2/mix/order/batch-cancel-orders": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && o.symbol === p.symbol);
        if (!rows.length) return fail("22001", "No order to cancel");
        for (const o of rows) o.status = "gone";
        return ok({ successList: rows.map((o) => ({ orderId: o.id })), failureList: [] });
      }
      case "POST /api/v2/mix/order/cancel-plan-order": {
        // Takes one plan type at a time, never the list calls' "profit_loss"; ids it cannot cancel come back in a success answer.
        const type = p.planType ?? "normal_plan";
        if (!["normal_plan", "profit_plan", "loss_plan", "pos_profit", "pos_loss", "moving_plan"].includes(type)) return fail("400172", "Parameter verification failed planType");
        if (p.orderIdList && !p.symbol) return fail("40019", "Parameter symbol cannot be empty");
        const live = [...ledger.conditionals.values()].filter((a) => a.status === "live" && a.symbol === p.symbol && a.kind === type);
        const wanted = Array.isArray(p.orderIdList) ? p.orderIdList.map((r) => r.orderId) : live.map((a) => a.id);
        if (!wanted.length) return fail("22001", "No order to cancel");
        const rows = ledger.refusePlanCancels ? [] : live.filter((a) => wanted.includes(a.id));
        for (const a of rows) a.status = "cancelled";
        return ok({ successList: rows.map((a) => ({ orderId: a.id, clientOid: a.clientId })),
          failureList: wanted.filter((id) => !rows.some((a) => a.id === id)).map((orderId) => ({ orderId, clientOid: "", errorMsg: "notExistend" })) });
      }
      case "POST /api/v2/mix/order/place-tpsl-order": {
        if (!ledger.position(p.symbol, p.holdSide)) return fail("43023", "Insufficient position, can not set profit or stop loss");
        if (ledger.conditionalByClientId(p.clientOid)) return fail("40786", "Duplicate clientOid");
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
