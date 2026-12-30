// A fake Aster USDT-M futures exchange (Binance grammar on `/fapi/v3`) behind
// an injected fetch. Stops are ordinary STOP_MARKET / TAKE_PROFIT_MARKET
// orders with closePosition, listed among the open orders.
import { createLedger, paramsOf, SYMBOL } from "./ledger.mjs";

const STEP = "0.001";
const TICK = "0.1";

export function fakeAster({ maxLimitQty = "1000", maxMarketQty = "120" } = {}) {
  const ledger = createLedger();
  // Order ids on some real pairs have 19 digits, more than a JavaScript number
  // holds, and travel as bare numbers: `wide` marks one for `reply` below.
  let wideId = 8389765489680000000n;
  ledger.nextId = () => String(++wideId);
  const wide = (id) => `#${id}#`;
  const reply = (body, status = 200) => new Response(JSON.stringify(body).replace(/"#(\d+)#"/g, "$1"), { status, headers: { "content-type": "application/json" } });
  // A list read answers the oldest rows first and at most 1000 of them.
  const page = (rows, p) => rows.sort((a, b) => a.time - b.time).slice(0, Math.min(1000, Number(p.limit || 500)));
  const fail = (code, msg, status = 400) => reply({ code, msg }, status);
  const leg = (value) => (value === "LONG" ? "long" : value === "SHORT" ? "short" : null);
  const row = (o) => ({
    orderId: wide(o.id), symbol: o.symbol, clientOrderId: o.clientId ?? "", side: o.side.toUpperCase(),
    positionSide: (o.positionSide ?? "both").toUpperCase(), 
    // Once a stop has fired its `type` reads MARKET; `origType` keeps what was sent.
    type: o.wireType && o.status === "resting" ? o.wireType : o.type === "limit" ? "LIMIT" : "MARKET", origType: o.wireType ?? o.type.toUpperCase(),
    status: { resting: "NEW", filled: "FILLED", gone: "CANCELED" }[o.status], origQty: String(o.qty),
    executedQty: String(o.filled), cumQuote: String(o.filled * o.avg), avgPrice: String(o.avg), price: String(o.price ?? 0),
    stopPrice: String(o.stopPrice ?? 0), reduceOnly: Boolean(o.reduceOnly), closePosition: Boolean(o.closePosition),
  });

  // A stop with a quantity (part of a leg) fills itself when the mark reaches it, as Aster's do.
  ledger.triggers.push((symbol, price) => {
    for (const o of ledger.orders.values()) {
      if (o.symbol !== symbol || o.type !== "stop" || o.status !== "resting" || !(o.qty > 0)) continue;
      if (ledger.reaches({ positionSide: o.positionSide, trigger: o.stopPrice }, price)) ledger.fill(o, price);
    }
  });

  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const p = await paramsOf(url, init);
    ledger.requests.push({ method, path, params: p });
    const key = `${method} ${path}`;
    const open = () => [...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol));
    if (path === "/fapi/v1/premiumIndex") return ledger.marks.has(p.symbol) ? reply({ symbol: p.symbol, markPrice: String(ledger.marks.get(p.symbol)), time: Date.now() }) : fail(-1121, "Invalid symbol.");
    if (!["/fapi/v3/time", "/fapi/v3/exchangeInfo"].includes(path) && !p.signature) return fail(-1022, "Signature for this request is not valid.");
    switch (key) {
      case "GET /fapi/v3/time": return reply({ serverTime: Date.now() });
      case "GET /fapi/v3/exchangeInfo":
        return reply({ symbols: [{ symbol: SYMBOL, baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT", contractType: "PERPETUAL",
          status: "TRADING", quantityPrecision: 3, pricePrecision: 1,
          filters: [
            { filterType: "LOT_SIZE", stepSize: STEP, minQty: STEP, maxQty: maxLimitQty },
            { filterType: "MARKET_LOT_SIZE", stepSize: STEP, minQty: STEP, maxQty: maxMarketQty },
            { filterType: "PRICE_FILTER", tickSize: TICK },
            { filterType: "MIN_NOTIONAL", notional: "5" },
          ] }] });
      case "GET /fapi/v3/positionSide/dual": return reply({ dualSidePosition: ledger.positionMode === "hedge" });
      case "POST /fapi/v3/positionSide/dual": {
        const want = p.dualSidePosition === "true" ? "hedge" : "one-way";
        if (want === ledger.positionMode) return fail(-4059, "No need to change position side.");
        ledger.positionMode = want;
        return reply({ code: 200, msg: "success" });
      }
      case "POST /fapi/v3/leverage":
        ledger.leverage.set(p.symbol, Number(p.leverage));
        return reply({ symbol: p.symbol, leverage: Number(p.leverage), maxNotionalValue: "1000000" });
      case "POST /fapi/v3/marginType": {
        const mode = p.marginType === "ISOLATED" ? "isolated" : "cross";
        if ((ledger.margin.get(p.symbol) ?? "cross") === mode) return fail(-4046, "No need to change margin type.");
        ledger.margin.set(p.symbol, mode);
        return reply({ code: 200, msg: "success" });
      }
      case "GET /fapi/v3/accountWithJoinMargin":
        return reply({ totalMarginBalance: "1000", totalWalletBalance: "1000", totalInitialMargin: "0" });
      case "GET /fapi/v3/positionRisk":
        return reply([...ledger.positions.values()].map((x) => ({ symbol: x.symbol, positionSide: x.side.toUpperCase(),
          positionAmt: String(x.side === "long" ? x.size : -x.size), entryPrice: String(x.entry), leverage: "20" })));
      case "GET /fapi/v3/income":
        return reply(page(ledger.closes.filter((c) => p.incomeType === "REALIZED_PNL" && (!p.startTime || c.at >= Number(p.startTime)) && (!p.endTime || c.at <= Number(p.endTime)))
          .map((c) => ({ symbol: c.symbol, incomeType: "REALIZED_PNL", income: String(c.pnl), asset: "USDT", time: c.at, tradeId: c.id })), p));
      case "GET /fapi/v3/userTrades":
        if (!p.symbol) return fail(-1102, "Mandatory parameter 'symbol' was not sent, was empty/null, or malformed.");
        // As the exchange does: seven days at most, and a start alone means the week after it.
        if (p.startTime && p.endTime && Number(p.endTime) - Number(p.startTime) > 7 * 86_400_000) return fail(-4165, "Invalid time interval.");
        return reply(page(ledger.fills.filter((t) => t.symbol === p.symbol && (!p.startTime || t.at >= Number(p.startTime))
          && (!p.startTime && !p.endTime ? t.at >= Date.now() - 7 * 86_400_000 : t.at <= Number(p.endTime || Number(p.startTime) + 7 * 86_400_000)))
          .map((t) => ({ symbol: t.symbol, id: wide(t.id), orderId: wide(t.orderId), side: t.side.toUpperCase(),
            positionSide: ledger.positionMode === "hedge" ? t.positionSide.toUpperCase() : "BOTH", price: String(t.price),
            qty: String(t.qty), realizedPnl: String(t.realizedPnl), commission: "0", commissionAsset: "USDT", time: t.at })), p));
      case "POST /fapi/v3/order": {
        const stop = /STOP|TAKE_PROFIT/.test(p.type);
        if (!stop) ledger.orderSends += 1;
        if (ledger.positionMode === "hedge" && !leg(p.positionSide)) return fail(-4061, "Order's position side does not match user's setting.");
        if (!stop && !ledger.onGrid(p.quantity, STEP)) return fail(-1111, "Precision is over the maximum defined for this asset.");
        if (p.newClientOrderId && ledger.byClientId(p.newClientOrderId)) return fail(-4015, "Client order id is not valid.");
        if (stop) {
          if (!ledger.position(p.symbol, leg(p.positionSide))) return fail(-2021, "Order would immediately trigger.");
          const whole = p.closePosition === "true";
          if (whole === (p.quantity !== undefined)) return fail(-1106, "Send either closePosition or quantity.");
          if (!whole && !ledger.onGrid(p.quantity, STEP)) return fail(-1111, "Precision is over the maximum defined for this asset.");
          if (whole && open().some((o) => o.closePosition && o.wireType === p.type && o.positionSide === leg(p.positionSide))) {
            return fail(-4130, "An open stop or take profit order with GTE and closePosition in the direction is existing.");
          }
          const falls = (leg(p.positionSide) === "long") === (p.type === "STOP_MARKET");
          const mark = ledger.marks.get(p.symbol);
          if (falls ? Number(p.stopPrice) >= mark : Number(p.stopPrice) <= mark) return fail(-2021, "Order would immediately trigger.");
          const order = { id: ledger.nextId(), symbol: p.symbol, clientId: p.newClientOrderId, side: p.side.toLowerCase(),
            positionSide: leg(p.positionSide), type: "stop", wireType: p.type, qty: whole ? 0 : Number(p.quantity), stopPrice: Number(p.stopPrice),
            closePosition: whole, reduceOnly: !whole, status: "resting", filled: 0, avg: 0 };
          ledger.orders.set(order.id, order);
          return reply(row(order));
        }
        const order = ledger.place({ symbol: p.symbol, clientId: p.newClientOrderId, side: p.side.toLowerCase(),
          positionSide: leg(p.positionSide), type: p.type.toLowerCase(), qty: Number(p.quantity), price: p.price ? Number(p.price) : undefined });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return reply(row(order));
      }
      case "GET /fapi/v3/order": {
        const order = p.orderId ? ledger.orders.get(String(p.orderId)) : ledger.byClientId(p.origClientOrderId);
        return order ? reply(row(order)) : fail(-2013, "Order does not exist.");
      }
      case "DELETE /fapi/v3/order": {
        const order = ledger.orders.get(String(p.orderId));
        if (!order || order.status !== "resting") return fail(-2011, "Unknown order sent.");
        order.status = "gone";
        return reply(row(order));
      }
      case "GET /fapi/v3/openOrders": return reply(open().map(row));
      case "DELETE /fapi/v3/allOpenOrders":
        for (const o of open()) o.status = "gone";
        return reply({ code: 200, msg: "The operation of cancel all open order is done." });
      default: return fail(-1000, `fake aster has no ${key}`, 404);
    }
  }
  return { ledger, fetch };
}
