// A fake Bitunix USDT-M futures exchange behind an injected fetch.
// Envelope `{ code: 0, msg, data }`. Closes and stops address a positionId.
//
// The stricter reading of Bitunix's public API, kept here so a test meets it.
// Only the pair list was compared with the live exchange; the rest needs a real
// account to confirm, and error codes and words here are examples. Lists
// answer 10 rows unless asked for more and at most 100; a position holds one
// position-wide TP/SL order; a waiting stop's row names its position, not a
// side or a status; a market order's row has no price (the trades do); the
// pair list ignores `skip` and carries coin-margined pairs as well.
import { createLedger, paramsOf, reply, SYMBOL } from "./ledger.mjs";

const STEP = 0.001;
const TICK = 0.1;

export function fakeBitunix({ maxLimitQty, maxMarketQty } = {}) {
  const ledger = createLedger();
  const ok = (data) => reply({ code: 0, msg: "Success", data });
  const fail = (code, msg) => reply({ code, msg, data: null });
  const positionIds = new Map();
  const positionId = (symbol, leg) => {
    const key = ledger.positionKey(symbol, leg);
    if (!positionIds.has(key)) positionIds.set(key, `P${ledger.nextId()}`);
    return positionIds.get(key);
  };
  const orderRow = (o) => ({
    orderId: o.id, clientId: o.clientId ?? "", symbol: o.symbol, qty: String(o.qty), tradeQty: String(o.filled),
    price: String(o.price || 0), side: o.side.toUpperCase(), tradeSide: o.tradeSide, orderType: o.type.toUpperCase(),
    status: { resting: "NEW", filled: "FILLED", gone: "CANCELED" }[o.status], reduceOnly: Boolean(o.reduceOnly),
  });
  const stopRow = (a) => ({ id: a.id, positionId: a.positionId, symbol: a.symbol, ctime: a.at,
    ...(a.kind === "sl" ? { slPrice: String(a.trigger), slStopType: "MARK_PRICE" } : { tpPrice: String(a.trigger), tpStopType: "MARK_PRICE" }),
    ...(a.qty ? { [`${a.kind}Qty`]: String(a.qty) } : {}),
    ...(a.status === "PENDING" ? {} : { status: a.status }) });
  const page = (rows, p) => rows.slice(Number(p.skip ?? 0), Number(p.skip ?? 0) + Math.min(100, Number(p.limit ?? 10)));

  // A stop-loss with a quantity (part of a leg) closes that much at the market when the mark reaches it.
  ledger.triggers.push((symbol, price) => {
    for (const a of ledger.conditionals.values()) {
      if (a.symbol !== symbol || a.status !== "PENDING" || !(a.qty > 0)) continue;
      const leg = a.kind === "tp" ? (a.leg === "long" ? "short" : "long") : a.leg; // a target is reached from the other side
      if (!ledger.reaches({ positionSide: leg, trigger: a.trigger }, price)) continue;
      ledger.fireStep({ symbol, positionSide: a.leg, qty: a.qty });
      a.status = "TRIGGERED";
    }
  });

  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const p = await paramsOf(url, init);
    ledger.requests.push({ method, path, params: p });
    const key = `${method} ${path}`;
    if (path === "/api/v1/futures/market/tickers") return ok([...ledger.marks].filter(([s]) => !p.symbols || String(p.symbols).split(",").includes(s)).map(([symbol, mark]) => ({ symbol, markPrice: String(mark), lastPrice: String(mark) })));
    if (!path.includes("/market/") && !init.headers?.sign) return fail(10003, "Signature error");
    const orders = () => [...ledger.orders.values()].filter((o) => !p.symbol || o.symbol === p.symbol);
    switch (key) {
      case "GET /api/v1/futures/market/trading_pairs":
        return ok([{ symbol: SYMBOL, base: "BTC", quote: "USDT", basePrecision: 3, quotePrecision: 1,
          minTradeVolume: "0.001", maxLeverage: 125, symbolStatus: "OPEN", isApiSupported: true,
          maxLimitOrderVolume: maxLimitQty, maxMarketOrderVolume: maxMarketQty },
        { symbol: "BTCUSD", base: "BTC", quote: "USD", basePrecision: 0, quotePrecision: 1, minTradeVolume: "1", maxLeverage: 125, symbolStatus: "OPEN", isApiSupported: true }]);
      case "GET /api/v1/futures/account":
        return ok([{ marginCoin: "USDT", available: "1000", frozen: "0", margin: "0", crossUnrealizedPNL: "0", isolationUnrealizedPNL: "0",
          positionMode: ledger.positionMode === "hedge" ? "HEDGE" : "ONE_WAY" }]);
      case "POST /api/v1/futures/account/change_position_mode":
        if (ledger.positions.size) return fail(20003, "Position mode cannot be changed with positions");
        ledger.positionMode = p.positionMode === "HEDGE" ? "hedge" : "one-way";
        return ok([{ positionMode: p.positionMode }]);
      case "GET /api/v1/futures/account/get_leverage_margin_mode":
        return ok({ symbol: p.symbol, marginCoin: "USDT", leverage: ledger.leverage.get(p.symbol) ?? 20,
          marginMode: ledger.margin.get(p.symbol) === "isolated" ? "ISOLATION" : "CROSS" });
      case "POST /api/v1/futures/account/change_margin_mode":
        if ([...ledger.positions.values()].some((x) => x.symbol === p.symbol) || orders().some((o) => o.status === "resting")) return fail(20006, "Margin mode cannot be changed with open positions or orders");
        ledger.margin.set(p.symbol, p.marginMode === "ISOLATION" ? "isolated" : "cross");
        return ok([{ symbol: p.symbol, marginMode: p.marginMode, marginCoin: "USDT" }]);
      case "POST /api/v1/futures/account/change_leverage":
        ledger.leverage.set(p.symbol, Number(p.leverage));
        return ok([{ symbol: p.symbol, leverage: Number(p.leverage), marginCoin: "USDT" }]);
      case "GET /api/v1/futures/position/get_pending_positions":
        return ok([...ledger.positions.values()].filter((x) => !p.symbol || x.symbol === p.symbol).map((x) => ({
          positionId: positionId(x.symbol, x.side), symbol: x.symbol, qty: String(x.size), side: x.side === "long" ? "LONG" : "SHORT",
          avgOpenPrice: String(x.entry), leverage: ledger.leverage.get(x.symbol) ?? 20,
          positionMode: ledger.positionMode === "hedge" ? "HEDGE" : "ONE_WAY" })));
      case "GET /api/v1/futures/position/get_history_positions": {
        const all = ledger.closes.filter((c) => (!p.startTime || c.at >= Number(p.startTime))).reverse();
        const rows = page(all, p);
        return ok({ positionList: rows.map((c) => ({ positionId: c.id, symbol: c.symbol, side: c.side === "long" ? "LONG" : "SHORT",
          maxQty: String(c.qty), entryPrice: String(c.entry), closePrice: String(c.exit), realizedPNL: String(c.pnl),
          leverage: c.leverage, ctime: c.at, mtime: c.at })), total: all.length });
      }
      case "POST /api/v1/futures/trade/place_order": {
        ledger.orderSends += 1;
        if (!ledger.onGrid(p.qty, STEP)) return fail(30002, "Quantity precision error");
        if (p.clientId && ledger.byClientId(p.clientId)) return fail(30030, "Duplicate clientId");
        const closing = p.tradeSide === "CLOSE";
        const leg = closing ? (p.side === "BUY" ? "long" : "short") : (p.side === "BUY" ? "long" : "short");
        const order = ledger.place({ symbol: p.symbol, clientId: p.clientId, side: closing ? (leg === "long" ? "sell" : "buy") : p.side.toLowerCase(),
          positionSide: leg, tradeSide: p.tradeSide, type: p.orderType.toLowerCase(), qty: Number(p.qty),
          price: p.price ? Number(p.price) : undefined, reduceOnly: closing });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ orderId: order.id, clientId: order.clientId ?? "" });
      }
      case "GET /api/v1/futures/trade/get_order_detail": {
        const order = ledger.orders.get(p.orderId);
        return order ? ok(orderRow(order)) : fail(20007, "Order not found");
      }
      case "GET /api/v1/futures/trade/get_pending_orders": {
        const rows = orders().filter((o) => o.status === "resting" && (!p.clientId || o.clientId === p.clientId) && (!p.orderId || o.id === p.orderId));
        return ok({ orderList: page(rows, p).map(orderRow), total: String(rows.length) });
      }
      case "GET /api/v1/futures/trade/get_history_orders": {
        const rows = orders().filter((o) => o.status !== "resting" && (p.queryCanceled === "true") === (o.status === "gone") &&
          (!p.clientId || o.clientId === p.clientId) && (!p.orderId || o.id === p.orderId));
        return ok({ orderList: page(rows, p).map(orderRow), total: String(rows.length) });
      }
      case "GET /api/v1/futures/trade/get_history_trades": {
        const rows = ledger.fills.filter((f) => (!p.symbol || f.symbol === p.symbol) && (!p.orderId || f.orderId === p.orderId)).reverse();
        return ok({ tradeList: page(rows, p).map((f) => ({ tradeId: f.id, orderId: f.orderId, symbol: f.symbol, qty: String(f.qty), price: String(f.price),
          side: f.side.toUpperCase(), realizedPNL: String(f.realizedPnl), ctime: f.at })), total: String(rows.length) });
      }
      case "POST /api/v1/futures/trade/cancel_orders": {
        const success = [];
        const failure = [];
        for (const { orderId } of p.orderList ?? []) {
          const o = ledger.orders.get(orderId);
          if (o?.status === "resting") { o.status = "gone"; success.push({ orderId }); }
          else failure.push({ orderId, errorMsg: "Order not found", errorCode: 20007 });
        }
        return ok({ successList: success, failureList: failure });
      }
      case "POST /api/v1/futures/trade/cancel_all_orders":
        for (const o of orders()) if (o.status === "resting") o.status = "gone";
        return ok(null);
      case "GET /api/v1/futures/tpsl/get_pending_orders":
        return ok(page([...ledger.conditionals.values()].filter((a) => a.status === "PENDING" && (!p.symbol || a.symbol === p.symbol)), p).map(stopRow));
      case "GET /api/v1/futures/tpsl/get_history_orders":
        return ok({ orderList: page([...ledger.conditionals.values()].filter((a) => a.status !== "PENDING" && a.symbol === p.symbol).reverse(), p).map(stopRow) });
      case "POST /api/v1/futures/tpsl/position/place_order": {
        const leg = [...positionIds.entries()].find(([, id]) => id === p.positionId)?.[0]?.split("|")[1];
        if (!leg || !ledger.position(p.symbol, leg)) return fail(30040, "Position not exists");
        if ([...ledger.conditionals.values()].some((a) => a.status === "PENDING" && a.positionId === p.positionId && !a.qty)) return fail(30041, "A position can only have one position TP/SL order");
        const trigger = p.slPrice ?? p.tpPrice;
        if (!ledger.onGrid(trigger, TICK)) return fail(30002, "Price precision error");
        const row = { id: ledger.nextId(), positionId: p.positionId, symbol: p.symbol, leg, kind: p.slPrice ? "sl" : "tp",
          trigger: Number(trigger), status: "PENDING", at: Date.now() };
        ledger.conditionals.set(row.id, row);
        if (ledger.dropNextStopAnswer) { ledger.dropNextStopAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ orderId: row.id });
      }
      case "POST /api/v1/futures/tpsl/place_order": {
        const leg = [...positionIds.entries()].find(([, id]) => id === p.positionId)?.[0]?.split("|")[1];
        if (!leg || !ledger.position(p.symbol, leg)) return fail(30040, "Position not exists");
        const kind = p.slPrice ? "sl" : "tp";
        const [trigger, qty] = [p[`${kind}Price`], Number(p[`${kind}Qty`])];
        if (!trigger || !ledger.onGrid(trigger, TICK)) return fail(30002, "Price precision error");
        if (!(qty > 0) || !ledger.onGrid(qty, STEP)) return fail(30003, "Quantity precision error");
        if (qty > ledger.position(p.symbol, leg).size + 1e-9) return fail(30038, "TP/SL quantity is larger than the position");
        const row = { id: ledger.nextId(), positionId: p.positionId, symbol: p.symbol, leg, kind,
          trigger: Number(trigger), qty, status: "PENDING", at: Date.now() };
        ledger.conditionals.set(row.id, row);
        if (ledger.dropNextStopAnswer) { ledger.dropNextStopAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ orderId: row.id });
      }
      case "POST /api/v1/futures/tpsl/cancel_order": {
        const row = ledger.conditionals.get(p.orderId);
        if (!row || row.status !== "PENDING") return fail(20007, "Order not found");
        row.status = "CANCELED";
        return ok({ orderId: row.id });
      }
      default: return fail(404, `fake bitunix has no ${key}`);
    }
  }
  return { ledger, fetch };
}
