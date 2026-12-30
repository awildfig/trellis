// A fake BloFin USDT-M futures exchange behind an injected fetch. Envelope
// `{ code: "0", msg, data }`. Sizes are in contracts (0.001 BTC each here);
// position and margin mode are account-wide settings.
//
// It is as strict as BloFin where an adapter could be caught out: lists answer
// 20 rows unless asked for more and never more than 100, a batch cancel takes
// 20, sizes sit on the lot, a cross account has one leverage per pair, and a
// refused order answers "All operations failed" with the reason on its row.
// `instrument` replaces fields of the one pair (the real BTC lot is 0.1).
import { createLedger, paramsOf, reply, SYMBOL } from "./ledger.mjs";

const CT_VAL = 0.001;
const INST = "BTC-USDT";

export function fakeBlofin({ instrument = {} } = {}) {
  const ledger = createLedger();
  let marginMode = "cross";
  const pair = { instId: INST, baseCurrency: "BTC", contractValue: String(CT_VAL), lotSize: "1", minSize: "1", tickSize: "0.1", state: "live", maxLeverage: "125", ...instrument };
  const ok = (data) => reply({ code: "0", msg: "success", data });
  const fail = (code, msg) => reply({ code, msg, data: null });
  /** A refused order or cancel: a general code outside, the reason on the row. */
  const refused = (code, msg, row = {}) => reply({ code: "1", msg: "All operations failed", data: [{ orderId: null, clientOrderId: "", ...row, code, msg }] });
  const GONE = ["102068", "Cancel failed as the order has been filled, triggered, canceled or does not exist."];
  /** One page, newest first: 20 rows unless asked, 100 at most, older than `after`. */
  const page = (rows, p, idKey) => {
    if (Number(p.limit ?? 20) > 100) return fail("152002", "Parameter limit error.");
    return ok(rows.sort((a, b) => Number(b[idKey]) - Number(a[idKey])).filter((row) => !p.after || Number(row[idKey]) < Number(p.after)).slice(0, Number(p.limit ?? 20)));
  };
  /** Cancels a batch; every row is tried, and any failure shows in the outer code. */
  const cancelBatch = (rows, idKey, cancel) => {
    if (rows.length > 20) return fail("152006", "Batch orders can be placed for up to 20 at once");
    const out = rows.map((row) => (cancel(row[idKey]) ? { [idKey]: row[idKey], code: "0", msg: "success" } : { [idKey]: row[idKey], code: GONE[0], msg: GONE[1] }));
    const bad = out.filter((row) => row.code !== "0").length;
    return reply({ code: !bad ? "0" : bad === out.length ? "1" : "2", msg: !bad ? "success" : bad === out.length ? "All operations failed" : "Batch operation partially succeeded", data: out });
  };
  const cancelOrder = (id) => { const o = ledger.orders.get(id); if (o?.status !== "resting") return false; o.status = "gone"; return true; };
  const cancelStop = (id) => { const a = ledger.conditionals.get(id); if (a?.status !== "live") return false; a.status = "canceled"; return true; };
  const orderRow = (o) => ({
    orderId: o.id, clientOrderId: o.clientId ?? "", instId: INST, side: o.side, positionSide: o.positionSide, orderType: o.type,
    size: String(o.qty / CT_VAL), price: String(o.price ?? 0), filledSize: String(o.filled / CT_VAL), averagePrice: String(o.avg),
    reduceOnly: String(Boolean(o.reduceOnly)), createTime: String(o.createdAt), state: { resting: "live", filled: "filled", gone: "canceled" }[o.status],
  });
  const stopRow = (a) => ({ tpslId: a.id, clientOrderId: a.clientId, instId: INST, positionSide: a.positionSide, side: a.side,
    size: a.qty ? String(Math.round(a.qty / CT_VAL)) : "-1", [`${a.kind}TriggerPrice`]: String(a.trigger),
    [`${a.kind}TriggerPriceType`]: a.triggerType ?? "last", [`${a.kind}OrderPrice`]: a.orderPrice ?? "-1",
    createTime: String(a.createdAt ?? Date.now()), state: a.status });
  const sym = (instId) => instId?.replace(/-/g, "");

  // A stop with a size (part of a leg) closes that much at the market when the mark reaches it.
  ledger.triggers.push((symbol, price) => {
    for (const a of ledger.conditionals.values()) {
      if (a.symbol !== symbol || a.status !== "live" || !(a.qty > 0)) continue;
      if (!ledger.reaches({ positionSide: a.positionSide, trigger: a.trigger }, price)) continue;
      ledger.fireStep({ symbol, positionSide: a.positionSide, qty: a.qty });
      a.status = "effective";
    }
  });

  async function fetch(url, init) {
    const path = new URL(url).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const p = await paramsOf(url, init);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    ledger.requests.push({ method, path, params: p });
    const key = `${method} ${path}`;
    if (path === "/api/v1/market/mark-price") { const s = String(p.instId ?? "").replace("-", ""); return ledger.marks.has(s) ? ok([{ instId: p.instId, markPrice: String(ledger.marks.get(s)), ts: String(Date.now()) }]) : fail("152001", "Parameter instId error"); }
    if (!init.headers?.["ACCESS-SIGN"]) return fail("152409", "Signature verification failed");
    switch (key) {
      case "GET /api/v1/market/instruments":
        return ok([pair]);
      case "GET /api/v1/account/position-mode": return ok({ positionMode: ledger.positionMode === "hedge" ? "long_short_mode" : "net_mode", multiPosition: ledger.multiPosition ?? false });
      case "POST /api/v1/account/set-position-mode":
        if (ledger.positions.size) return fail("102000", "Position mode cannot be changed with positions");
        ledger.positionMode = p.positionMode === "long_short_mode" ? "hedge" : "one-way";
        return ok({ positionMode: p.positionMode });
      case "GET /api/v1/account/margin-mode": return ok({ marginMode });
      case "POST /api/v1/account/set-margin-mode":
        marginMode = p.marginMode;
        ledger.margin.set(SYMBOL, marginMode);
        return ok({ marginMode });
      case "POST /api/v1/account/set-leverage":
        ledger.leverage.set(sym(p.instId), Number(p.leverage));
        ledger[`lev:${p.positionSide}`] = Number(p.leverage);
        return ok({ instId: p.instId, leverage: p.leverage, marginMode: p.marginMode, positionSide: p.positionSide });
      case "GET /api/v1/account/batch-leverage-info":
        if (marginMode === "cross") {
          return ok([{ instId: p.instId, leverage: String(ledger.leverage.get(sym(p.instId)) ?? 20), marginMode, positionSide: "net" }]);
        }
        return ok((ledger.positionMode === "hedge" ? ["long", "short"] : ["net"]).map((leg) => ({ instId: p.instId, leverage: String(ledger[`lev:${leg}`] ?? 20), marginMode, positionSide: leg })));
      case "GET /api/v1/user/query-apikey": return ok({ apiName: "desk", apiKey: "key", readOnly: 0, ips: [], type: 1 });
      case "GET /api/v1/account/balance": return ok({ totalEquity: "1000", details: [] });
      case "GET /api/v1/account/positions":
        return ok([...ledger.positions.values()].filter((x) => !p.instId || sym(p.instId) === x.symbol).map((x) => ({
          instId: INST, positionSide: x.side, positions: String(x.size / CT_VAL), marginMode,
          positionId: x.positionId ??= ledger.nextId(), createTime: String(x.createdAt ??= Date.now()),
          markPrice: String(ledger.marks.get(x.symbol)), averagePrice: String(x.entry), leverage: String(ledger.leverage.get(x.symbol) ?? 20),
        })));
      case "GET /api/v1/account/positions-history": {
        const rows = ledger.closes.filter((c) => (!p.after || Number(c.id) < Number(p.after)) &&
          (!p.positionId || c.positionId === p.positionId) && (!p.state || (c.state ?? "closed") === p.state)).reverse().slice(0, Number(p.limit ?? 20));
        return ok(rows.map((c) => ({ positionId: c.positionId ?? c.id, instId: INST, positionSide: c.side, marginMode: "cross",
          openAveragePrice: String(c.entry), closeAveragePrice: String(c.exit), closePositions: String(c.qty / CT_VAL),
          realizedPnl: String(c.pnl), leverage: String(c.leverage), createTime: String(c.at), updateTime: String(c.at) })));
      }
      case "POST /api/v1/trade/order": {
        ledger.orderSends += 1;
        if (ledger.positionMode !== "hedge" && p.positionSide !== "net") return fail("102011", "positionSide does not match position mode");
        if (!["cross", "isolated"].includes(p.marginMode)) return refused("152001", "Parameter marginMode cannot be empty");
        if (p.clientOrderId && !/^[A-Za-z0-9_]{1,32}$/.test(p.clientOrderId)) return refused("152009", "clientOrderId must be a combination of numbers, letters, or underscores, and the maximum length of characters is 32");
        if (p.clientOrderId && ledger.byClientId(p.clientOrderId)) return refused("102002", "Duplicate customized order ID");
        if (typeof p.size !== "string" || Number(p.size) < Number(pair.minSize) || !ledger.onGrid(p.size, pair.lotSize)) return refused("152002", "Parameter size error.");
        if (p.price && !ledger.onGrid(p.price, pair.tickSize)) return refused("152002", "Parameter price error.");
        if (p.reduceOnly === "true" && !ledger.position(sym(p.instId), p.positionSide)) {
          return refused("102022", "Failed to place order. You don't have any positions of this contract. Turn off Reduce-only to continue.");
        }
        const order = ledger.place({ symbol: sym(p.instId), clientId: p.clientOrderId, side: p.side, positionSide: p.positionSide,
          type: p.orderType === "post_only" ? "limit" : p.orderType, qty: Number(p.size) * CT_VAL, price: p.price ? Number(p.price) : undefined,
          reduceOnly: p.reduceOnly === "true" });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok([{ orderId: order.id, clientOrderId: order.clientId ?? "", code: "0", msg: "" }]);
      }
      case "GET /api/v1/trade/order-detail": {
        const order = p.orderId ? ledger.orders.get(p.orderId) : ledger.byClientId(p.clientOrderId);
        return order ? ok(orderRow(order)) : fail("102068", "Order does not exist");
      }
      case "GET /api/v1/trade/orders-pending":
        return page([...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.instId || sym(p.instId) === o.symbol)).map(orderRow), p, "orderId");
      case "GET /api/v1/trade/orders-history":
        return page([...ledger.orders.values()].filter((o) => o.status !== "resting").map(orderRow), p, "orderId");
      case "POST /api/v1/trade/cancel-order":
        return cancelOrder(p.orderId) ? ok([{ orderId: p.orderId, code: "0", msg: "success" }]) : refused(GONE[0], GONE[1], { orderId: p.orderId });
      case "POST /api/v1/trade/cancel-batch-orders":
        return cancelBatch(body, "orderId", cancelOrder);
      case "POST /api/v1/trade/order-tpsl": {
        if (!ledger.position(sym(p.instId), p.positionSide)) return ok({ code: "102040", msg: "No position" });
        if (ledger.conditionalByClientId(p.clientOrderId)) return refused("102002", "Duplicate customized order ID", { tpslId: null });
        const trigger = p.slTriggerPrice ?? p.tpTriggerPrice;
        if (!ledger.onGrid(trigger, 0.1)) return ok({ code: "102013", msg: "Price precision" });
        const row = { id: ledger.nextId(), clientId: p.clientOrderId, symbol: sym(p.instId), positionSide: p.positionSide, side: p.side,
          kind: p.slTriggerPrice ? "sl" : "tp", trigger: Number(trigger), status: "live",
          triggerType: p.slTriggerPriceType ?? p.tpTriggerPriceType, orderPrice: p.slOrderPrice ?? p.tpOrderPrice, createdAt: Date.now(),
          ...(p.size !== "-1" ? { qty: Number(p.size) * CT_VAL } : {}) };
        ledger.conditionals.set(row.id, row);
        if (ledger.dropNextTpslAnswer) { ledger.dropNextTpslAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok({ tpslId: row.id, clientOrderId: row.clientId, code: "0", msg: "" });
      }
      case "GET /api/v1/trade/orders-tpsl-pending":
        return page([...ledger.conditionals.values()].filter((a) => a.status === "live" && (!p.instId || sym(p.instId) === a.symbol)).map(stopRow), p, "tpslId");
      case "GET /api/v1/trade/orders-tpsl-history":
        return page([...ledger.conditionals.values()].filter((a) => a.status !== "live" && sym(p.instId) === a.symbol).map(stopRow), p, "tpslId");
      case "POST /api/v1/trade/cancel-tpsl":
        return cancelBatch(body, "tpslId", cancelStop);
      default: return fail("404", `fake blofin has no ${key}`);
    }
  }
  return { ledger, fetch };
}
