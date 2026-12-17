// The conformance bar every exchange adapter must pass before the exchange is
// offered in "Add an account". One suite, run once per adapter against that
// exchange's fake (fake-<exchange>.mjs). The Bybit adapter runs the same suite.
//
// What it proves, in order: the key is checked, the account is switched to
// the mode the desk trades in, leverage and margin mode are set and confirmed,
// pair rules load and off-grid sizes are refused, a market order opens a
// position the adapter can see, a stop is placed, read back and removed,
// resting orders are listed and cancelled in one call, and an order whose
// answer is lost is found again by its client id instead of being re-sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SYMBOL } from "./ledger.mjs";

let counter = 0;
/** The desk's own client-id shape (`mintClientId`): `TR<bot>-<kind>-<ms base36>-<10 base36>`. */
export const clientId = (kind = "en") => `TR0-${kind}-${Date.now().toString(36)}-${(++counter).toString(36).padStart(10, "0")}`;
export const protectionId = () => `trp-${String(++counter).padStart(32, "A")}`.slice(0, 36);

/**
 * @param {string} name exchange label for test titles
 * @param {() => { adapter: import("../../src/execution/types.ts").VenueAdapter, ledger: any }} make
 * @param {{ mode?: "hedge" | "one-way", qty?: number, offGridQty?: number, leg?: "long" }} [options]
 */
export function runConformance(name, make, options = {}) {
  const mode = options.mode ?? "hedge";
  const qty = options.qty ?? 0.01;
  const offGrid = options.offGridQty ?? 0.0105;
  // Some exchanges (WEEX) have no API call to change position mode; the person
  // switches it in the exchange's app and the adapter must say so plainly.
  const switches = options.switchesPositionMode !== false;

  const ready = async () => {
    const venue = make();
    if (!switches) venue.ledger.positionMode = mode;
    await venue.adapter.setup.setPositionMode(mode);
    return venue;
  };

  test(`${name}: implements every account-setup call and stops`, () => {
    const { adapter } = make();
    assert.ok(adapter.setup, "adapter.setup is missing");
    for (const method of ["setLeverage", "setMarginMode", "setPositionMode", "verifyCredentials", "openOrders", "cancelAll"]) {
      assert.equal(typeof adapter.setup[method], "function", `setup.${method}`);
    }
    assert.ok(adapter.conditionals, "stops are not implemented");
    assert.equal(typeof adapter.conditionals.cancel, "function", "stops cannot be removed");
    assert.equal(typeof adapter.getOrderByClientId, "function", "lost answers cannot be resolved");
    assert.equal(typeof adapter.accountPositionMode, "function", "position mode cannot be read");
  });

  test(`${name}: checks the key and reports withdrawal permission`, async () => {
    const { adapter } = make();
    const check = await adapter.setup.verifyCredentials();
    assert.equal(check.canRead, true);
    assert.ok(check.canWithdraw === false || check.canWithdraw === true || check.canWithdraw === null);
    assert.ok(Array.isArray(check.notes));
  });

  if (!switches) test(`${name}: explains how to change position mode when the account is in the wrong one`, async () => {
    const { adapter, ledger } = make();
    ledger.positionMode = mode === "hedge" ? "one-way" : "hedge";
    await assert.rejects(adapter.setup.setPositionMode(mode), /app/);
  });

  if (switches) test(`${name}: switches position mode and confirms it, twice in a row`, async () => {
    const { adapter, ledger } = make();
    await adapter.setup.setPositionMode(mode);
    await adapter.setup.setPositionMode(mode);
    assert.equal(ledger.positionMode, mode);
    assert.equal(await adapter.accountPositionMode(), mode);
  });

  test(`${name}: sets leverage and margin mode, and accepts "already set"`, async () => {
    const { adapter, ledger } = await ready();
    await adapter.setup.setLeverage(SYMBOL, 3);
    await adapter.setup.setLeverage(SYMBOL, 3);
    await adapter.setup.setMarginMode(SYMBOL, "isolated");
    await adapter.setup.setMarginMode(SYMBOL, "isolated");
    assert.equal(ledger.leverage.get(SYMBOL), 3);
    assert.equal(ledger.margin.get(SYMBOL), "isolated");
  });

  test(`${name}: loads pair rules and refuses an off-grid size without sending it`, async () => {
    const { adapter, ledger } = await ready();
    const rules = await adapter.marketRules(SYMBOL);
    assert.ok(rules && rules.qtyStep > 0 && rules.priceStep > 0);
    const before = ledger.orderSends;
    await assert.rejects(adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty: offGrid, clientId: clientId() }));
    assert.equal(ledger.orderSends, before, "an off-grid size was sent to the exchange instead of being refused first");
  });

  test(`${name}: refuses to trade in the wrong position mode without sending anything`, async () => {
    const { adapter, ledger } = make();
    ledger.positionMode = mode === "hedge" ? "one-way" : "hedge";
    await assert.rejects(adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty, clientId: clientId() }));
    assert.equal(ledger.orderSends, 0, "an order was sent to an account in the wrong position mode");
  });

  test(`${name}: market order opens a position the adapter can see`, async () => {
    const { adapter, ledger } = await ready();
    const id = clientId();
    const placed = await adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty, clientId: id });
    assert.ok(placed.orderId);
    const found = await adapter.getOrderByClientId(SYMBOL, id);
    assert.equal(found.orderId, placed.orderId);
    assert.equal(found.state.status, "filled");
    const [position] = (await adapter.positions()).filter((row) => row.symbol === SYMBOL);
    assert.equal(position.side, "long");
    assert.equal(position.size, qty);
    assert.equal(ledger.orders.size, 1);
  });

  test(`${name}: places a stop on the exchange, reads it back and removes it`, async () => {
    const { adapter } = await ready();
    await adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty, clientId: clientId() });
    const intent = { symbol: SYMBOL, positionSide: "long", kind: "stop-loss", clientId: protectionId(), triggerPrice: 47_500, qty };
    assert.equal(await adapter.conditionals.read(intent), null, "a fresh stop id must read as absent");
    const algoId = await adapter.conditionals.place(intent);
    const live = await adapter.conditionals.read(intent, { algoId });
    assert.equal(live.state.status, "resting");
    await adapter.conditionals.cancel(intent, { algoId });
    const after = await adapter.conditionals.read(intent, { algoId });
    assert.ok(after === null || after.state.status === "gone");
  });

  test(`${name}: lists resting orders and cancels them all in one call`, async () => {
    const { adapter } = await ready();
    const id = clientId();
    await adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "limit", qty, price: 40_000, clientId: id });
    const open = await adapter.setup.openOrders(SYMBOL);
    // Some exchanges hold the id without its hyphens (BloFin), so compare letters and digits.
    const bare = (text) => text.replace(/[^A-Za-z0-9]/g, "");
    assert.ok(open.some((row) => bare(row.clientId) === bare(id) && !row.conditional));
    await adapter.setup.cancelAll(SYMBOL);
    assert.deepEqual(await adapter.setup.openOrders(SYMBOL), []);
  });

  test(`${name}: a lost answer is found by client id, never sent twice`, async () => {
    const { adapter, ledger } = await ready();
    const id = clientId();
    ledger.dropNextOrderAnswer = true;
    await assert.rejects(
      adapter.placeOrder({ symbol: SYMBOL, side: "buy", positionSide: "long", type: "market", qty, clientId: id }),
      (error) => error.outcome === "ambiguous" || error.name === "VenueHttpError",
    );
    const found = await adapter.getOrderByClientId(SYMBOL, id);
    assert.ok(found, "the accepted order was not found by its client id");
    assert.equal(ledger.orders.size, 1);
    assert.equal(await adapter.getOrderByClientId(SYMBOL, clientId("cl")), null, "an unknown id must read as absent");
  });
}
