// A fake WEEX contract API v3 (`/capi/v3/...`) behind an injected fetch.
// Every call answers with the bare object or array, as WEEX's public v3
// documents show; only the margin-mode call has `{ code, msg, requestTime }`.
// Ids are 18-digit JSON numbers, more than a JavaScript number holds. History
// limits are WEEX's own: 100 rows a page (1000 for stops), seven days per
// trade-list request, 90 days per order or stop history request; anything
// beyond is refused, not trimmed. WEEX has no API call to change position mode.
import { createLedger, paramsOf, reply as plainReply, SYMBOL } from "./ledger.mjs";

export const WEEX_INSTRUMENT = { symbol: SYMBOL, qtyStep: 0.001, priceStep: 0.1, minQty: 0.001, maxOrderQty: 1000,
  marketOpenLimitQty: 100, maxPositionQty: 10000 };

const DAY = 86_400_000;
const LONG = "70234567890";
/** The ledger's short id as the 18-digit id on the wire, and back. */
export const wireId = (id) => `${LONG}${id}`;
const ledgerId = (id) => (String(id).startsWith(LONG) ? String(id).slice(LONG.length) : `unknown-${id}`);
/** An id written as a bare JSON number, digits intact. */
const long = (id) => `@long:${wireId(id)}`;
function reply(body, status = 200) {
  return new Response(JSON.stringify(body).replace(/"@long:(\d+)"/g, "$1"), { status, headers: { "content-type": "application/json" } });
}

export function fakeWeex() {
  const ledger = createLedger();
  const ok = (data) => reply(data);
  const fail = (code, msg) => plainReply({ code: Number(code), msg }, 400);
  /** The window and page-size rules of a history read, or null when they are met. */
  const badWindow = (p, { most, days }) => {
    if (p.limit !== undefined && !(Number(p.limit) >= 1 && Number(p.limit) <= most)) return fail(-1140, `limit must be between 1 and ${most}.`);
    if (p.startTime !== undefined && p.endTime !== undefined) {
      if (Number(p.startTime) > Number(p.endTime)) return fail(-1171, "startTime cannot be greater than endTime.");
      if (days && Number(p.endTime) - Number(p.startTime) > days * DAY) return fail(-1170, `Time range cannot exceed ${days} days.`);
    }
    return null;
  };
  const within = (at, p) => (p.startTime === undefined || at >= Number(p.startTime)) && (p.endTime === undefined || at <= Number(p.endTime));
  const pageOf = (rows, p, first) => {
    const size = Number(p.limit ?? 100);
    const start = (Number(p.page ?? first) - first) * size;
    return rows.slice(start, start + size);
  };
  const orderRow = (o) => ({
    orderId: long(o.id), clientOrderId: o.clientId, symbol: o.symbol, side: o.side.toUpperCase(), positionSide: o.positionSide.toUpperCase(),
    type: o.type.toUpperCase(), origQty: String(o.qty), price: String(o.price ?? 0), executedQty: String(o.filled),
    cumQuote: String(o.filled * o.avg), avgPrice: String(o.avg), reduceOnly: Boolean(o.reduceOnly),
    status: { resting: "NEW", filled: "FILLED", gone: "CANCELED" }[o.status],
  });
  const algoRow = (a) => ({ algoId: long(a.id), clientAlgoId: a.clientId, algoType: "CONDITIONAL", orderType: a.kind, symbol: a.symbol,
    side: a.positionSide === "LONG" ? "SELL" : "BUY", positionSide: a.positionSide, quantity: String(a.qty ?? 0), triggerPrice: String(a.trigger),
    price: "0", workingType: "MARK_PRICE", closePosition: !(a.qty > 0), reduceOnly: true, algoStatus: a.status, actualOrderId: a.childId ? long(a.childId) : null });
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
    if (path === "/capi/v3/market/premiumIndex") return ledger.marks.has(p.symbol) ? reply([{ symbol: p.symbol, markPrice: String(ledger.marks.get(p.symbol)), indexPrice: String(ledger.marks.get(p.symbol)), time: Date.now() }]) : fail(-1142, "Parameter 'symbol' is invalid.");
    if (path !== "/capi/v3/market/time" && !init.headers?.["ACCESS-SIGN"]) return fail(-1047, "API authentication failed.");
    switch (key) {
      case "GET /capi/v3/market/time": return reply({ serverTime: Date.now() });
      case "GET /capi/v3/account/accountConfig":
        return reply({ canTrade: true, canDeposit: true, canWithdraw: false, dualSidePosition: ledger.positionMode === "hedge", updateTime: Date.now() });
      case "GET /capi/v3/account/symbolConfig": return reply([config(p.symbol)]);
      case "POST /capi/v3/account/marginType":
        ledger.margin.set(p.symbol, p.marginType === "ISOLATED" ? "isolated" : "cross");
        return plainReply({ code: "200", msg: "success", requestTime: Date.now() });
      case "POST /capi/v3/account/leverage":
        ledger.leverage.set(p.symbol, Number(p.crossLeverage ?? p.isolatedLongLeverage));
        return reply(config(p.symbol));
      case "GET /capi/v3/account/balance": return ok([{ asset: "USDT", balance: "1000", walletBalance: "1000", unrealizePnl: "0" }]);
      case "GET /capi/v3/account/position/allPosition":
        return ok([...ledger.positions.values()].map((x) => ({ symbol: x.symbol, side: x.side.toUpperCase(), size: String(x.size),
          openValue: String(x.size * x.entry), leverage: String(ledger.leverage.get(x.symbol) ?? 20) })));
      case "GET /capi/v3/userTrades":
        // Newest first, one page only; without times it is the last seven days.
        return badWindow(p, { most: 100, days: 7 }) ?? ok(ledger.fills.filter((t) => (!p.symbol || t.symbol === p.symbol)
          && within(t.at, p.startTime === undefined && p.endTime === undefined ? { startTime: Date.now() - 7 * DAY } : p))
          .sort((a, b) => b.at - a.at).slice(0, Number(p.limit ?? 100))
          .map((t) => ({ symbol: t.symbol, id: long(t.id), orderId: long(t.orderId), side: t.side.toUpperCase(), positionSide: t.positionSide.toUpperCase(),
            price: String(t.price), qty: String(t.qty), realizedPnl: String(t.realizedPnl), commission: "0", time: t.at })));
      case "POST /capi/v3/order": {
        ledger.orderSends += 1;
        if (ledger.refuseNextOrder) {
          const [errorCode, errorMessage] = ledger.refuseNextOrder;
          ledger.refuseNextOrder = null;
          return reply({ orderId: "", clientOrderId: p.newClientOrderId, success: false, errorCode, errorMessage });
        }
        if (!/^[.A-Z:/a-z0-9_-]{1,36}$/.test(p.newClientOrderId ?? "")) return fail(-1180, "client_oid length must not exceed 40 and must not contain special characters.");
        if (typeof p.quantity !== "string" || !(Number(p.quantity) > 0)) return fail(-1142, "Parameter 'quantity' is invalid.");
        if (p.type === "LIMIT" && !(["GTC", "IOC", "FOK", "POST_ONLY"].includes(p.timeInForce) && Number(p.price) > 0)) return fail(-1142, "Parameter 'timeInForce' is invalid.");
        if (!ledger.onGrid(p.quantity, WEEX_INSTRUMENT.qtyStep)) return fail(-1142, "Parameter 'quantity' is invalid.");
        if (ledger.positionMode !== "hedge") return fail(-1142, "Parameter 'positionSide' is invalid.");
        if (ledger.byClientId(p.newClientOrderId)) return fail(-1140, "duplicate client order id");
        const order = ledger.place({ symbol: p.symbol, clientId: p.newClientOrderId, side: p.side.toLowerCase(),
          positionSide: p.positionSide.toLowerCase(), type: p.type.toLowerCase(), qty: Number(p.quantity),
          price: p.price ? Number(p.price) : undefined, reduceOnly: p.reduceOnly === true });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ orderId: wireId(order.id), clientOrderId: order.clientId, success: true, errorCode: "", errorMessage: "" });
      }
      case "GET /capi/v3/order": {
        const order = ledger.orders.get(ledgerId(p.orderId));
        return order ? ok(orderRow(order)) : fail(-3200, "Order does not exist.");
      }
      case "DELETE /capi/v3/order": {
        const order = ledger.orders.get(ledgerId(p.orderId));
        // WEEX's FAQ: cancelling an order that is not there answers -1054.
        if (order?.status !== "resting") return fail(-1054, "System error, please try again later.");
        order.status = "gone";
        return ok({ orderId: String(p.orderId), origClientOrderId: order.clientId, success: true, errorCode: "", errorMessage: "" });
      }
      case "GET /capi/v3/openOrders": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol));
        return badWindow(p, { most: 100 }) ?? ok(pageOf(rows, p, 0).map(orderRow));
      }
      case "GET /capi/v3/order/history":
        // History is searched by time, as on the exchange: an order placed before `startTime` is not listed.
        return badWindow(p, { most: 100, days: 90 }) ?? ok(pageOf([...ledger.orders.values()].filter((o) => o.status !== "resting"
          && o.symbol === p.symbol && within(o.createdAt, p)).reverse(), p, 0).map(orderRow));
      case "DELETE /capi/v3/allOpenOrders": {
        const rows = [...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol));
        for (const o of rows) o.status = "gone";
        return reply(rows.map((o) => ({ orderId: long(o.id), success: true })));
      }
      case "GET /capi/v3/openAlgoOrders":
        // This list counts its pages from 1.
        if (p.page !== undefined && Number(p.page) < 1) return fail(-1142, "Parameter 'page' is invalid.");
        return badWindow(p, { most: 100 }) ?? reply(pageOf([...ledger.conditionals.values()]
          .filter((a) => a.status === "UNTRIGGERED" && (!p.symbol || a.symbol === p.symbol)), p, 1).map(algoRow));
      case "GET /capi/v3/allAlgoOrders":
      {
        // No pages here: newest first, up to `limit`, and `hasMore` when some were left out.
        const rows = [...ledger.conditionals.values()].filter((a) => a.symbol === p.symbol && within(a.createdAt, p)).reverse();
        const most = Number(p.limit ?? 500);
        return badWindow(p, { most: 1000, days: 90 }) ?? reply({ orders: rows.slice(0, most).map(algoRow), hasMore: rows.length > most });
      }
      case "DELETE /capi/v3/algoOpenOrders": {
        const rows = [...ledger.conditionals.values()].filter((a) => a.status === "UNTRIGGERED" && (!p.symbol || a.symbol === p.symbol));
        for (const a of rows) a.status = "CANCELED";
        return reply(rows.map((a) => ({ orderId: long(a.id), success: true })));
      }
      case "POST /capi/v3/placeTpSlOrder": {
        if (!ledger.position(p.symbol, p.positionSide.toLowerCase())) return reply([{ success: false, orderId: 0, errorCode: "-1140", errorMessage: "no position" }]);
        if (!ledger.onGrid(p.triggerPrice, WEEX_INSTRUMENT.priceStep)) return reply([{ success: false, orderId: 0, errorCode: "-1142", errorMessage: "price precision" }]);
        const row = { id: ledger.nextId(), createdAt: Date.now(), clientId: p.clientAlgoId, symbol: p.symbol, positionSide: p.positionSide,
          kind: p.planType === "STOP_LOSS" ? "STOP_MARKET" : "TAKE_PROFIT_MARKET", trigger: Number(p.triggerPrice), status: "UNTRIGGERED",
          ...(Number(p.quantity) > 0 ? { qty: Number(p.quantity) } : {}) };
        ledger.conditionals.set(row.id, row);
        return reply([{ success: true, orderId: long(row.id), errorCode: "", errorMessage: "" }]);
      }
      case "DELETE /capi/v3/algoOrder": {
        const row = ledger.conditionals.get(ledgerId(p.orderId));
        if (!row || row.status !== "UNTRIGGERED") return reply({ orderId: String(p.orderId), success: false, errorCode: "-3200", errorMessage: "Order does not exist." });
        row.status = "CANCELED";
        return reply({ orderId: long(row.id), success: true });
      }
      default: return fail(-404, `fake weex has no ${key}`);
    }
  }
  return { ledger, fetch };
}
