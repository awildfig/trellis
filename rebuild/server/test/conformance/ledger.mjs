// The exchange-neutral book a fake exchange keeps: positions, resting orders,
// conditional orders, account settings. Each fake (fake-<exchange>.mjs)
// translates its exchange's public API onto this book, so the conformance
// suite can check the same facts on every adapter.
//
// Written from each exchange's public API documents. Shapes not confirmed
// against a live exchange are checked on a demo account (or a small real
// trade where there is no demo) before the exchange leaves "Coming later".

export const SYMBOL = "BTCUSDT";
export const MARK = 50_000;

export function createLedger() {
  let seq = 1_000_000;
  const ledger = {
    positionMode: "one-way",
    leverage: new Map(),
    margin: new Map(),
    orders: new Map(),
    conditionals: new Map(),
    positions: new Map(),
    marks: new Map([[SYMBOL, MARK]]),
    requests: [],
    /** Set to true to accept the next order and then lose the answer. */
    dropNextOrderAnswer: false,
    /** Every order submission that reached the exchange, accepted or not. */
    orderSends: 0,
    /** Every fill, as an exchange's trade list shows it (realised result on closing fills). */
    fills: [],
    /** Every close of part or all of a leg, newest last, as a position-history page shows it. */
    closes: [],
    nextId() { seq += 1; return String(seq); },
    positionKey(symbol, leg) { return `${symbol}|${leg}`; },
    position(symbol, leg) { return ledger.positions.get(ledger.positionKey(symbol, leg)) ?? null; },
    /** Applies a fill to the book the way a hedge- or one-way account would. */
    fill(order, price) {
      const leg = order.positionSide ?? (order.side === "buy" ? "long" : "short");
      const key = ledger.positionKey(order.symbol, leg);
      const current = ledger.positions.get(key) ?? { symbol: order.symbol, side: leg, size: 0, entry: 0 };
      const opening = (leg === "long") === (order.side === "buy");
      if (opening) {
        const size = current.size + order.qty;
        current.entry = (current.entry * current.size + price * order.qty) / size;
        current.size = size;
      } else {
        const qty = Math.min(order.qty, current.size);
        const pnl = (price - current.entry) * qty * (leg === "long" ? 1 : -1);
        ledger.closes.push({ id: ledger.nextId(), orderId: order.id, symbol: order.symbol, side: leg, qty, entry: current.entry,
          exit: price, pnl, leverage: ledger.leverage.get(order.symbol) ?? 20, at: Date.now() });
        current.size = Math.max(0, current.size - order.qty);
      }
      const closing = ledger.closes.at(-1)?.orderId === order.id;
      ledger.fills.push({ id: ledger.nextId(), orderId: order.id, symbol: order.symbol, side: order.side, positionSide: leg,
        price, qty: order.qty, realizedPnl: closing ? ledger.closes.at(-1).pnl : 0, at: Date.now() });
      if (current.size > 0) ledger.positions.set(key, current); else ledger.positions.delete(key);
      order.status = "filled";
      order.filled = order.qty;
      order.avg = price;
    },
    place(order) {
      const row = { id: ledger.nextId(), status: "resting", filled: 0, avg: 0, createdAt: Date.now(), ...order };
      ledger.orders.set(row.id, row);
      if (row.type === "market") ledger.fill(row, ledger.marks.get(row.symbol) ?? MARK);
      return row;
    },
    /**
     * Each fake registers how its own stops for part of a leg look; `setMark`
     * fires the ones the new price reaches.
     */
    triggers: [],
    /**
     * Fires a waiting step stop: a reduce-only market order for its quantity on
     * its leg. A long leg's stop sells on a fall, a short leg's buys on a rise.
     */
    reaches(stop, price) {
      return stop.positionSide === "long" ? price <= stop.trigger : price >= stop.trigger;
    },
    fireStep(stop) {
      const child = ledger.place({
        symbol: stop.symbol, side: stop.positionSide === "long" ? "sell" : "buy", positionSide: stop.positionSide,
        type: "market", qty: stop.qty, reduceOnly: true, clientId: "",
      });
      stop.childId = child.id;
      return child;
    },
    /** Moves the price and fills every resting limit order it crosses, as an exchange would. */
    setMark(symbol, price) {
      ledger.marks.set(symbol, price);
      for (const fire of ledger.triggers) fire(symbol, price);
      for (const order of ledger.orders.values()) {
        if (order.symbol !== symbol || order.status !== "resting" || order.type !== "limit" || !(order.price > 0)) continue;
        if (order.side === "buy" ? price <= order.price : price >= order.price) ledger.fill(order, order.price);
      }
    },
    byClientId(clientId) {
      return [...ledger.orders.values()].find((order) => order.clientId === clientId) ?? null;
    },
    conditionalByClientId(clientId) {
      return [...ledger.conditionals.values()].find((order) => order.clientId === clientId) ?? null;
    },
    /** Rounds-trip check: true when `value` sits on the `step` grid. */
    onGrid(value, step) {
      const ratio = Number(value) / Number(step);
      return Math.abs(ratio - Math.round(ratio)) < 1e-9;
    },
  };
  return ledger;
}

/** A JSON answer the way `fetch` returns one. */
export function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Query string and form/JSON body merged into one parameter object. */
export async function paramsOf(url, init) {
  const out = Object.fromEntries(new URL(url).searchParams);
  if (init?.body) {
    const text = String(init.body);
    try { Object.assign(out, JSON.parse(text)); } catch { Object.assign(out, Object.fromEntries(new URLSearchParams(text))); }
  }
  return out;
}
