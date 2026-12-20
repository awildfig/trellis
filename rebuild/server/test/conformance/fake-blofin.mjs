// A fake BloFin USDT-M futures exchange behind an injected fetch. Envelope
// `{ code: "0", msg, data }`. Sizes are in contracts (0.001 BTC each here);
// position and margin mode are account-wide settings.
import { createLedger, paramsOf, reply, SYMBOL } from "./ledger.mjs";

const CT_VAL = 0.001;
const INST = "BTC-USDT";

export function fakeBlofin() {
  const ledger = createLedger();
  let marginMode = "cross";
  const ok = (data) => reply({ code: "0", msg: "success", data });
  const fail = (code, msg) => reply({ code, msg, data: null });
  const orderRow = (o) => ({
    orderId: o.id, clientOrderId: o.clientId ?? "", instId: INST, side: o.side, positionSide: o.positionSide, orderType: o.type,
    size: String(o.qty / CT_VAL), price: String(o.price ?? 0), filledSize: String(o.filled / CT_VAL), averagePrice: String(o.avg),
    reduceOnly: String(Boolean(o.reduceOnly)), state: { resting: "live", filled: "filled", gone: "canceled" }[o.status],
  });
  const stopRow = (a) => ({ tpslId: a.id, clientOrderId: a.clientId, instId: INST, positionSide: a.positionSide, side: a.side,
    size: a.qty ? String(Math.round(a.qty / CT_VAL)) : "-1", ...(a.kind === "sl" ? { slTriggerPrice: String(a.trigger) } : { tpTriggerPrice: String(a.trigger) }), state: a.status });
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
        return ok([{ instId: INST, baseCurrency: "BTC", contractValue: String(CT_VAL), lotSize: "1", minSize: "1", tickSize: "0.1", state: "live", maxLeverage: "125" }]);
      case "GET /api/v1/account/position-mode": return ok({ positionMode: ledger.positionMode === "hedge" ? "long_short_mode" : "net_mode" });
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
        return ok(["long", "short", "net"].map((leg) => ({ instId: p.instId, leverage: String(ledger[`lev:${leg}`] ?? 20), marginMode, positionSide: leg })));
      case "GET /api/v1/user/query-apikey": return ok({ apiName: "desk", apiKey: "key", readOnly: 0, ips: [], type: 1 });
      case "GET /api/v1/account/balance": return ok({ totalEquity: "1000", details: [] });
      case "GET /api/v1/account/positions":
        return ok([...ledger.positions.values()].map((x) => ({ instId: INST, positionSide: x.side, positions: String(x.size / CT_VAL),
          averagePrice: String(x.entry), leverage: String(ledger.leverage.get(x.symbol) ?? 20) })));
      case "GET /api/v1/account/positions-history": {
        const rows = ledger.closes.filter((c) => !p.after || Number(c.id) < Number(p.after)).reverse().slice(0, Number(p.limit ?? 20));
        return ok(rows.map((c) => ({ positionId: c.id, instId: INST, positionSide: c.side, marginMode: "cross",
          openAveragePrice: String(c.entry), closeAveragePrice: String(c.exit), closePositions: String(c.qty / CT_VAL),
          realizedPnl: String(c.pnl), leverage: String(c.leverage), createTime: String(c.at), updateTime: String(c.at) })));
      }
      case "POST /api/v1/trade/order": {
        ledger.orderSends += 1;
        if (ledger.positionMode !== "hedge" && p.positionSide !== "net") return fail("102011", "positionSide does not match position mode");
        if (p.clientOrderId && ledger.byClientId(p.clientOrderId)) return ok([{ code: "102031", msg: "Duplicate clientOrderId" }]);
        const order = ledger.place({ symbol: sym(p.instId), clientId: p.clientOrderId, side: p.side, positionSide: p.positionSide,
          type: p.orderType === "post_only" ? "limit" : p.orderType, qty: Number(p.size) * CT_VAL, price: p.price ? Number(p.price) : undefined,
          reduceOnly: p.reduceOnly === "true" });
        if (ledger.dropNextOrderAnswer) { ledger.dropNextOrderAnswer = false; throw new TypeError("fetch failed: socket hang up"); }
        return ok([{ orderId: order.id, clientOrderId: order.clientId ?? "", code: "0", msg: "" }]);
      }
      case "GET /api/v1/trade/order-detail": {
        const order = p.orderId ? ledger.orders.get(p.orderId) : ledger.byClientId(p.clientOrderId);
        return ok(order ? orderRow(order) : null);
      }
      case "GET /api/v1/trade/orders-pending":
        return ok([...ledger.orders.values()].filter((o) => o.status === "resting" && (!p.instId || sym(p.instId) === o.symbol)).map(orderRow));
      case "GET /api/v1/trade/orders-history":
        return ok([...ledger.orders.values()].filter((o) => o.status !== "resting").map(orderRow));
      case "POST /api/v1/trade/cancel-order": {
        const o = ledger.orders.get(p.orderId);
        if (o?.status === "resting") o.status = "gone";
        return ok([{ orderId: p.orderId, code: o ? "0" : "102012", msg: "" }]);
      }
      case "POST /api/v1/trade/cancel-batch-orders":
        return ok(body.map(({ orderId }) => {
          const o = ledger.orders.get(orderId);
          if (o?.status === "resting") o.status = "gone";
          return { orderId, code: o ? "0" : "102012", msg: "" };
        }));
      case "POST /api/v1/trade/order-tpsl": {
        if (!ledger.position(sym(p.instId), p.positionSide)) return ok({ code: "102040", msg: "No position" });
        if (ledger.conditionalByClientId(p.clientOrderId)) return ok({ code: "102031", msg: "Duplicate clientOrderId" });
        const trigger = p.slTriggerPrice ?? p.tpTriggerPrice;
        if (!ledger.onGrid(trigger, 0.1)) return ok({ code: "102013", msg: "Price precision" });
        const row = { id: ledger.nextId(), clientId: p.clientOrderId, symbol: sym(p.instId), positionSide: p.positionSide, side: p.side,
          kind: p.slTriggerPrice ? "sl" : "tp", trigger: Number(trigger), status: "live",
          ...(p.size !== "-1" ? { qty: Number(p.size) * CT_VAL } : {}) };
        ledger.conditionals.set(row.id, row);
        return ok({ tpslId: row.id, clientOrderId: row.clientId, code: "0", msg: "" });
      }
      case "GET /api/v1/trade/orders-tpsl-pending":
        return ok([...ledger.conditionals.values()].filter((a) => a.status === "live" && (!p.instId || sym(p.instId) === a.symbol)).map(stopRow));
      case "GET /api/v1/trade/orders-tpsl-history":
        return ok([...ledger.conditionals.values()].filter((a) => a.status !== "live" && sym(p.instId) === a.symbol).map(stopRow));
      case "POST /api/v1/trade/cancel-tpsl":
        return ok(body.map(({ tpslId }) => {
          const a = ledger.conditionals.get(tpslId);
          if (a?.status === "live") a.status = "canceled";
          return { tpslId, code: a ? "0" : "102012", msg: "" };
        }));
      default: return fail("404", `fake blofin has no ${key}`);
    }
  }
  return { ledger, fetch };
}
