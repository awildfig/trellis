// A fake Binance USD-M futures exchange, served through an injected `fetch`.
// Only the endpoints the adapter calls, with Binance's documented shapes and
// error codes (-2013 no such order, -2011 unknown order on cancel, -4046 and
// -4059 "no need to change", -4061 position side does not match the mode).
import { createLedger, paramsOf, SYMBOL } from "./ledger.mjs";

const STEP = "0.001";
const TICK = "0.10";

export function fakeBinance({ maxLimitQty = "1000", maxMarketQty = "120" } = {}) {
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
  const orderRow = (o) => ({
    orderId: wide(o.id), symbol: o.symbol, clientOrderId: o.clientId ?? "", side: o.side.toUpperCase(),
    positionSide: o.positionSide ? o.positionSide.toUpperCase() : "BOTH", type: o.type.toUpperCase(),
    status: { resting: "NEW", filled: "FILLED", gone: "CANCELED" }[o.status], origQty: String(o.qty),
    executedQty: String(o.filled), cumQuote: String(o.filled * o.avg), avgPrice: String(o.avg),
    price: String(o.price ?? 0), stopPrice: "0", reduceOnly: Boolean(o.reduceOnly), closePosition: false,
  });
  const algoRow = (a) => ({
    algoId: wide(a.id), clientAlgoId: a.clientId, algoType: "CONDITIONAL", orderType: a.kind,
    symbol: a.symbol, side: a.side, positionSide: a.positionSide, quantity: String(a.qty ?? 0), triggerPrice: String(a.trigger),
    price: "0", workingType: a.workingType, closePosition: !(a.qty > 0), reduceOnly: false,
    algoStatus: a.status, actualOrderId: a.childId ? wide(a.childId) : "",
  });
  // A stop for part of a leg fires when the mark reaches it; a whole-leg stop is never fired here.
  ledger.triggers.push((symbol, price) => {
    for (const a of ledger.conditionals.values()) {
      if (a.symbol !== symbol || a.status !== "NEW" || !(a.qty > 0)) continue;
      if (!ledger.reaches({ ...a, positionSide: leg(a.positionSide) }, price)) continue;
      a.childId = ledger.fireStep({ ...a, positionSide: leg(a.positionSide) }).id;
      a.status = "FINISHED";
    }
  });

  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const p = await paramsOf(url, init);
    ledger.requests.push({ method, path, params: p });
    if (path === "/fapi/v1/premiumIndex") return ledger.marks.has(p.symbol) ? reply({ symbol: p.symbol, markPrice: String(ledger.marks.get(p.symbol)), time: Date.now() }) : fail(-1121, "Invalid symbol.");
    if (path !== "/fapi/v1/time" && path !== "/fapi/v1/exchangeInfo" && !init.headers?.["X-MBX-APIKEY"]) {
      return fail(-2014, "API-key format invalid.", 401);
    }
    const key = `${method} ${path}`;
    switch (key) {
      case "GET /fapi/v1/time": return reply({ serverTime: Date.now() });
      case "GET /fapi/v1/exchangeInfo":
        return reply({ symbols: [{
          symbol: SYMBOL, baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT", contractType: "PERPETUAL",
          filters: [
            { filterType: "LOT_SIZE", stepSize: STEP, minQty: STEP, maxQty: maxLimitQty },
            { filterType: "MARKET_LOT_SIZE", stepSize: STEP, minQty: STEP, maxQty: maxMarketQty },
            { filterType: "PRICE_FILTER", tickSize: TICK },
            { filterType: "MIN_NOTIONAL", notional: "5" },
          ],
        }] });
      case "GET /fapi/v1/accountConfig": return reply({ dualSidePosition: ledger.positionMode === "hedge" });
      case "POST /fapi/v1/positionSide/dual": {
        const want = p.dualSidePosition === "true" ? "hedge" : "one-way";
        if (want === ledger.positionMode) return fail(-4059, "No need to change position side.");
        if (ledger.positions.size) return fail(-4068, "Position side cannot be changed if there exists position.");
        ledger.positionMode = want;
        return reply({ code: 200, msg: "success" });
      }
      case "POST /fapi/v1/leverage":
        ledger.leverage.set(p.symbol, Number(p.leverage));
        return reply({ symbol: p.symbol, leverage: Number(p.leverage), maxNotionalValue: "1000000" });
      case "POST /fapi/v1/marginType": {
        const mode = p.marginType === "ISOLATED" ? "isolated" : "cross";
        if ((ledger.margin.get(p.symbol) ?? "cross") === mode) return fail(-4046, "No need to change margin type.");
        ledger.margin.set(p.symbol, mode);
        return reply({ code: 200, msg: "success" });
      }
      case "GET /sapi/v1/account/apiRestrictions":
        return reply({ ipRestrict: false, enableReading: true, enableFutures: true, enableWithdrawals: false });
      case "GET /fapi/v3/account":
        return reply({ totalMarginBalance: "1000", totalWalletBalance: "1000", totalInitialMargin: "0" });
      case "GET /fapi/v3/positionRisk":
        return reply([...ledger.positions.values()]
          .filter((x) => !p.symbol || x.symbol === p.symbol)
          .map((x) => ({ symbol: x.symbol, marginAsset: "USDT", positionSide: ledger.positionMode === "hedge" ? x.side.toUpperCase() : "BOTH",
            positionAmt: String(x.side === "long" ? x.size : -x.size), entryPrice: String(x.entry) }))); // v3 names no leverage
      case "GET /fapi/v1/income":
        return reply(page(ledger.closes.filter((c) => p.incomeType === "REALIZED_PNL" && (!p.startTime || c.at >= Number(p.startTime)) && (!p.endTime || c.at <= Number(p.endTime)))
          .map((c) => ({ symbol: c.symbol, incomeType: "REALIZED_PNL", income: String(c.pnl), asset: "USDT", time: c.at, tradeId: c.id })), p));
      case "GET /fapi/v1/userTrades":
        if (!p.symbol) return fail(-1102, "Mandatory parameter 'symbol' was not sent, was empty/null, or malformed.");
        // As the exchange does: seven days at most, and a start alone means the week after it.
        if (p.startTime && p.endTime && Number(p.endTime) - Number(p.startTime) > 7 * 86_400_000) return fail(-4165, "Invalid time interval.");
        return reply(page(ledger.fills.filter((t) => t.symbol === p.symbol && (!p.startTime || t.at >= Number(p.startTime))
          && (!p.startTime && !p.endTime ? t.at >= Date.now() - 7 * 86_400_000 : t.at <= Number(p.endTime || Number(p.startTime) + 7 * 86_400_000)))
          .map((t) => ({ symbol: t.symbol, id: wide(t.id), orderId: wide(t.orderId), side: t.side.toUpperCase(),
            positionSide: ledger.positionMode === "hedge" ? t.positionSide.toUpperCase() : "BOTH", price: String(t.price),
            qty: String(t.qty), realizedPnl: String(t.realizedPnl), commission: "0", commissionAsset: "USDT", time: t.at })), p));
      case "POST /fapi/v1/order": {
        ledger.orderSends += 1;
        if (ledger.positionMode === "hedge" && !leg(p.positionSide)) return fail(-4061, "Order's position side does not match user's setting.");
        if (!ledger.onGrid(p.quantity, STEP)) return fail(-1111, "Precision is over the maximum defined for this asset.");
        if (p.newClientOrderId && ledger.byClientId(p.newClientOrderId)) return fail(-4015, "Client order id is not valid.");
        const order = ledger.place({ symbol: p.symbol, clientId: p.newClientOrderId, side: p.side.toLowerCase(),
          positionSide: leg(p.positionSide), type: p.type.toLowerCase(), qty: Number(p.quantity),
          price: p.price ? Number(p.price) : undefined, reduceOnly: p.reduceOnly === "true" });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return reply(orderRow(order));
      }
      case "GET /fapi/v1/order": {
        const order = p.orderId ? ledger.orders.get(String(p.orderId)) : ledger.byClientId(p.origClientOrderId);
        return order ? reply(orderRow(order)) : fail(-2013, "Order does not exist.");
      }
      case "DELETE /fapi/v1/order": {
        const order = ledger.orders.get(String(p.orderId));
        if (!order || order.status !== "resting") return fail(-2011, "Unknown order sent.");
        order.status = "gone";
        return reply(orderRow(order));
      }
      case "GET /fapi/v1/openOrders":
        return reply([...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.symbol || o.symbol === p.symbol)).map(orderRow));
      case "GET /fapi/v1/openAlgoOrders":
        return reply([...ledger.conditionals.values()].filter((a) => a.status === "NEW" && (!p.symbol || a.symbol === p.symbol)).map(algoRow));
      case "DELETE /fapi/v1/allOpenOrders":
        for (const o of ledger.orders.values()) if (o.symbol === p.symbol && o.status === "resting") o.status = "gone";
        return reply({ code: 200, msg: "The operation of cancel all open order is done." });
      case "DELETE /fapi/v1/algoOpenOrders":
        for (const a of ledger.conditionals.values()) if (a.symbol === p.symbol && a.status === "NEW") a.status = "CANCELED";
        return reply({ code: 200, msg: "success" });
      case "POST /fapi/v1/algoOrder": {
        if (ledger.conditionalByClientId(p.clientAlgoId)) return fail(-4116, "ClientOrderId is duplicated.");
        if (!ledger.onGrid(p.triggerPrice, TICK)) return fail(-1111, "Precision is over the maximum defined for this asset.");
        if (p.quantity !== undefined && p.closePosition !== undefined) return fail(-1106, "Parameter 'quantity' sent when not required.");
        if (p.reduceOnly !== undefined && ledger.positionMode === "hedge") return fail(-1106, "Parameter 'reduceonly' sent when not required.");
        if (p.quantity !== undefined && !ledger.onGrid(p.quantity, STEP)) return fail(-1111, "Precision is over the maximum defined for this asset.");
        const side = leg(p.positionSide);
        if (!["MARK_PRICE", "CONTRACT_PRICE"].includes(p.workingType)) return fail(-1102, "Mandatory parameter 'workingtype' was malformed.");
        // One whole-leg stop and one whole-leg target per side.
        if (p.closePosition === "true" && [...ledger.conditionals.values()].some((a) => a.status === "NEW" && !(a.qty > 0) && a.symbol === p.symbol && a.positionSide === p.positionSide && a.kind === p.type)) {
          return fail(-4130, "An open stop or take profit order with GTE and closePosition in the direction is existing.");
        }
        const falls = (side === "long") === (p.type === "STOP_MARKET");
        const mark = ledger.marks.get(p.symbol);
        if (falls ? Number(p.triggerPrice) >= mark : Number(p.triggerPrice) <= mark) return fail(-2021, "Order would immediately trigger.");
        const row = { id: ledger.nextId(), clientId: p.clientAlgoId, symbol: p.symbol, side: p.side, positionSide: p.positionSide,
          kind: p.type, trigger: Number(p.triggerPrice), workingType: p.workingType, status: "NEW",
          ...(p.quantity !== undefined ? { qty: Number(p.quantity) } : {}) };
        ledger.conditionals.set(row.id, row);
        return reply(algoRow(row));
      }
      case "GET /fapi/v1/algoOrder": {
        const row = p.algoId ? ledger.conditionals.get(String(p.algoId)) : ledger.conditionalByClientId(p.clientAlgoId);
        return row ? reply(algoRow(row)) : fail(-2013, "Order does not exist.");
      }
      case "DELETE /fapi/v1/algoOrder": {
        const row = ledger.conditionals.get(String(p.algoId));
        if (!row || row.status !== "NEW") return fail(-2011, "Unknown order sent.");
        row.status = "CANCELED";
        return reply({ algoId: wide(row.id), clientAlgoId: row.clientId, code: "200", msg: "success" });
      }
      default: return fail(-1000, `fake binance has no ${key}`, 404);
    }
  }
  return { ledger, fetch };
}
