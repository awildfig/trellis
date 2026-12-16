/**
 * End-to-end proof of the execution layer against a local fake venue.
 *
 * What this file is for, in order:
 *
 *  1. an order placed through an adapter, polled to `filled`, with the position
 *     reconciled back out of the venue's own position book;
 *  2. a second order cancelled, and the zero-fill cancel read back as `gone`
 *     rather than as a fill;
 *  3. the number the venue *received* asserted verbatim, so a formatter that
 *     silently re-sizes is visible here rather than in a position;
 *  4. the four formatting policies, including the two that round without
 *     telling anyone (Binance's ulp snap, BloFin's lot rounding);
 *  5. the venues that must stay unsupported, refused by name.
 *
 * No network, no keys: the fake venue is the only server, and its credentials
 * are literals in the harness.
 *
 *   node --test rebuild/server/test/execution.test.mjs
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import { startFakeVenue, DEFAULT_CREDENTIALS } from "../../../harness/fake-venue/server.mjs";
import {
  AsterVenue,
  BinanceVenue,
  BitgetVenue,
  BitunixVenue,
  BlofinVenue,
  WeexVenue,
  createVenue,
  SUPPORTED_VENUES,
  UNSUPPORTED_VENUES,
  UnsupportedVenueError,
  VenueRefusal,
  VenueSubmitError,
  // formatting policies
  GRID_ASSERT,
  NEAREST_LOT,
  PLAIN_DECIMAL,
  PRECISION_RENDER,
  FORMATTING_POLICIES,
  decimalCountOfStep,
  gridAssert,
  nearestLot,
  plainDecimal,
  precisionRender,
  stepFloor,
} from "../src/execution/index.ts";

const CREDENTIALS = {
  apiKey: DEFAULT_CREDENTIALS.apiKey,
  apiSecret: DEFAULT_CREDENTIALS.apiSecret,
  passphrase: DEFAULT_CREDENTIALS.passphrase,
};

/** The WEEX instrument cache the original's market-data layer owns (187985). */
const WEEX_MARKET_DATA = {
  async instruments() {
    return [
      {
        symbol: "BTCUSDT",
        qtyStep: 0.001,
        priceStep: 0.1,
        minQty: 0.001,
        maxOrderQty: 100,
        marketOpenLimitQty: 50,
        maxPositionQty: 1_000,
        maxLeverage: 125,
      },
    ];
  },
  async freshEligiblePrice() {
    return 60_000;
  },
};

/** A stand-in EIP-712 signer: the wire only needs a signature to be present. */
const TEST_ASTER_SIGNER = {
  signer: "0x1111111111111111111111111111111111111111",
  sign({ paramString }) {
    return `0x${Buffer.from(paramString).toString("hex").slice(0, 64)}`;
  },
};

let venue;
let baseUrl;

before(async () => {
  venue = await startFakeVenue();
  baseUrl = venue.url;
});

after(async () => {
  await venue.close();
});

function orderById(orderId) {
  return [...venue.state.orders.values()].find((order) => order.id === orderId) ?? null;
}

async function pollToFilled(adapter, symbol, orderId, attempts = 8) {
  let state = null;
  for (let index = 0; index < attempts; index += 1) {
    state = await adapter.getOrder(symbol, orderId);
    if (state && state.status === "filled") return state;
  }
  return state;
}

/* ========================================================================== */
/* 1. Binance: place, fill, reconcile, cancel                                  */
/* ========================================================================== */

describe("binance adapter against the fake venue", () => {
  test("a limit order fills over two reads, reconciles a position, and its size is what the venue received", async () => {
    const adapter = new BinanceVenue(CREDENTIALS.apiKey, CREDENTIALS.apiSecret, { baseUrl });

    const rules = await adapter.marketRules("BTCUSDT");
    assert.ok(rules, "BTCUSDT must be in the exchangeInfo census");
    assert.equal(rules.qtyStepText, "0.001");
    assert.equal(rules.priceStepText, "0.1");

    const placed = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "limit",
      qty: 0.3,
      price: 60_000,
      clientId: "LQ3-en-abc12345-0123456789",
    });
    assert.ok(placed.orderId);

    // The venue's own record: quantity is the plain decimal, not "0.30".
    const received = orderById(placed.orderId);
    assert.equal(received.received.query.quantity, "0.3");
    assert.equal(received.received.query.newClientOrderId, "LQ3-en-abc12345-0123456789");
    assert.equal(received.received.query.timeInForce, "GTC");

    const first = await adapter.getOrder("BTCUSDT", placed.orderId);
    assert.equal(first.status, "partial");
    assert.equal(first.filledBase, 0.15, "a marketable limit fills in two steps on this venue");

    const filled = await pollToFilled(adapter, "BTCUSDT", placed.orderId);
    assert.equal(filled.status, "filled");
    assert.equal(filled.filledBase, 0.3);
    assert.ok(filled.filledQuote > 0);
    assert.ok(filled.avgPrice > 0);

    const positions = await adapter.positions();
    const long = positions.find((position) => position.symbol === "BTCUSDT" && position.side === "long");
    assert.ok(long, "the venue's position book must carry the filled leg");
    assert.equal(long.size, 0.3);
    assert.equal(long.avgEntry, 60_000);

    const balances = await adapter.balances();
    assert.ok(balances.equityUsd > 0);
    assert.ok(balances.equityUsd < 10_000, "the taker fee must have been charged");
  });

  test("a resting order is cancelled and reads back gone with no fill", async () => {
    const adapter = new BinanceVenue(CREDENTIALS.apiKey, CREDENTIALS.apiSecret, { baseUrl });
    const placed = await adapter.placeOrder({
      symbol: "ETHUSDT",
      side: "buy",
      positionSide: "long",
      type: "limit",
      qty: 0.5,
      price: 2_500, // far below the 3,000 mark: it rests
    });
    const resting = await adapter.getOrder("ETHUSDT", placed.orderId);
    assert.equal(resting.status, "resting");

    await adapter.cancelOrder("ETHUSDT", placed.orderId);
    const cancelled = await adapter.getOrder("ETHUSDT", placed.orderId);
    assert.equal(cancelled.status, "gone");
    assert.equal(cancelled.filledBase, 0);
  });

  test("an off-grid price is refused, not snapped", async () => {
    const adapter = new BinanceVenue(CREDENTIALS.apiKey, CREDENTIALS.apiSecret, { baseUrl });
    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "buy",
          positionSide: "long",
          type: "limit",
          qty: 0.1,
          price: 60_000.55,
        }),
      (error) => {
        assert.ok(error instanceof VenueSubmitError);
        assert.equal(error.outcome, "rejected");
        assert.match(error.message, /off the 0\.1 grid/);
        return true;
      },
    );
  });

  test("a client id outside the venue grammar is rejected before the wire", async () => {
    const adapter = new BinanceVenue(CREDENTIALS.apiKey, CREDENTIALS.apiSecret, { baseUrl });
    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "buy",
          positionSide: "long",
          type: "market",
          qty: 0.1,
          clientId: "bad id with spaces",
        }),
      (error) => {
        assert.ok(error instanceof VenueSubmitError);
        assert.equal(error.outcome, "rejected");
        assert.match(error.message, /client order id must match/);
        return true;
      },
    );
  });

  test("a venue rejection surfaces as rejected and is recorded in the ledger", async () => {
    const adapter = new BinanceVenue(CREDENTIALS.apiKey, CREDENTIALS.apiSecret, { baseUrl });
    const response = await fetch(`${baseUrl}/__reject-next`, {
      method: "POST",
      body: JSON.stringify({ venue: "binance" }),
    });
    assert.equal(response.status, 200);

    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "buy",
          positionSide: "long",
          type: "market",
          qty: 0.1,
        }),
      (error) => {
        assert.ok(error instanceof VenueSubmitError);
        assert.equal(error.outcome, "rejected");
        return true;
      },
    );

    const rejected = [...venue.state.orders.values()].filter(
      (order) => order.venue === "binance" && order.state === "rejected",
    );
    assert.equal(rejected.length, 1);
  });

  test("a wrong secret is refused by the venue's own signature check", async () => {
    const adapter = new BinanceVenue(CREDENTIALS.apiKey, "wrong-secret", { baseUrl });
    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "buy",
          positionSide: "long",
          type: "market",
          qty: 0.1,
        }),
      (error) => {
        assert.ok(error instanceof VenueSubmitError);
        assert.match(error.message, /signature/i);
        return true;
      },
    );
  });
});

/* ========================================================================== */
/* 2. Bitget Classic: the main lifecycle                                       */
/* ========================================================================== */

describe("bitget adapter against the fake venue", () => {
  test("place, poll to filled, reconcile, then cancel a second order", async () => {
    const adapter = new BitgetVenue(
      CREDENTIALS.apiKey,
      CREDENTIALS.apiSecret,
      CREDENTIALS.passphrase,
      { baseUrl },
    );
    assert.equal(await adapter.mode(), "classic");

    const placed = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "limit",
      qty: 0.3,
      price: 60_000,
      clientId: "LQ3-en-abc12345-0123456789",
    });

    const received = orderById(placed.orderId);
    const body = JSON.parse(received.received.body);
    assert.equal(body.size, "0.3");
    assert.equal(body.symbol, "BTCUSDT");
    assert.equal(body.productType, "USDT-FUTURES");
    assert.equal(body.marginMode, "crossed");
    assert.equal(body.tradeSide, "open");
    assert.equal(body.force, "gtc");
    assert.equal(body.clientOid, "LQ3-en-abc12345-0123456789");
    assert.deepEqual(received.received.query, {}, "classic v2 carries its payload in the body");

    const filled = await pollToFilled(adapter, "BTCUSDT", placed.orderId);
    assert.equal(filled.status, "filled");
    assert.equal(filled.filledBase, 0.3);

    const positions = await adapter.positions();
    const long = positions.find((position) => position.symbol === "BTCUSDT" && position.side === "long");
    assert.ok(long);
    assert.equal(long.size, 0.3);

    const balances = await adapter.balances();
    assert.ok(balances.equityUsd > 0);

    // A second, non-marketable order: it rests and is cancelled.
    const second = await adapter.placeOrder({
      symbol: "ETHUSDT",
      side: "sell",
      positionSide: "short",
      type: "limit",
      qty: 0.25,
      price: 3_500,
    });
    const resting = await adapter.getOrder("ETHUSDT", second.orderId);
    assert.equal(resting.status, "resting");

    await adapter.cancelOrder("ETHUSDT", second.orderId);
    const gone = await adapter.getOrder("ETHUSDT", second.orderId);
    assert.equal(gone.status, "gone");
    assert.equal(gone.filledBase, 0);
  });

  test("the UTA grammar is selected by the account mode, not by a flag", async () => {
    const adapter = new BitgetVenue(
      CREDENTIALS.apiKey,
      CREDENTIALS.apiSecret,
      CREDENTIALS.passphrase,
      { baseUrl },
    );
    const response = await fetch(`${baseUrl}/__account-mode`, {
      method: "POST",
      body: JSON.stringify({ mode: "uta" }),
    });
    assert.equal(response.status, 200);
    try {
      assert.equal(await adapter.mode(), "uta");
      const placed = await adapter.placeOrder({
        symbol: "BTCUSDT",
        side: "buy",
        positionSide: "long",
        type: "market",
        qty: 0.05,
        clientId: "LQ3-mo-abc12345-0123456789",
      });
      const received = orderById(placed.orderId);
      const body = JSON.parse(received.received.body);
      assert.equal(body.category, "USDT-FUTURES");
      assert.equal(body.qty, "0.05");
      assert.equal(body.posSide, "long");

      const state = await adapter.getOrder("BTCUSDT", placed.orderId);
      assert.equal(state.status, "filled");
      assert.equal(state.filledBase, 0.05);
    } finally {
      await fetch(`${baseUrl}/__account-mode`, {
        method: "POST",
        body: JSON.stringify({ mode: "classic" }),
      });
    }
  });
});

/* ========================================================================== */
/* 3. Bitunix, WEEX, BloFin, Aster                                             */
/* ========================================================================== */

describe("bitunix adapter against the fake venue", () => {
  test("a market entry fills and a positionId-addressed close reconciles it", async () => {
    const adapter = new BitunixVenue(CREDENTIALS.apiKey, CREDENTIALS.apiSecret, { baseUrl });
    const rules = await adapter.marketRules("BTCUSDT");
    assert.equal(rules.qtyStep, 0.001);

    const entry = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.1,
      clientId: "LQ3-en-abc12345-0123456789",
    });
    const entryBody = JSON.parse(orderById(entry.orderId).received.body);
    assert.equal(entryBody.qty, "0.1");
    assert.equal(entryBody.tradeSide, "OPEN");
    assert.equal(entryBody.side, "BUY");

    const filled = await pollToFilled(adapter, "BTCUSDT", entry.orderId);
    assert.equal(filled.status, "filled");

    const [leg] = await adapter.positions();
    assert.equal(leg.symbol, "BTCUSDT");
    assert.equal(leg.side, "long");
    assert.equal(leg.size, 0.1);

    // The close must carry a positionId resolved from the venue, not a guess.
    const close = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "sell",
      positionSide: "long",
      type: "market",
      qty: 0.1,
      closing: true,
      reduceOnly: true,
    });
    const closeBody = JSON.parse(orderById(close.orderId).received.body);
    assert.equal(closeBody.tradeSide, "CLOSE");
    // `side` is the LEG, not the flow: closing a long is a BUY (194436).
    assert.equal(closeBody.side, "BUY");
    assert.equal(closeBody.positionId, "pos-BTCUSDT-long");
    assert.equal(closeBody.reduceOnly, true);

    const after = await adapter.positions();
    assert.equal(after.length, 0, "the close must flatten the leg");
  });
});

describe("weex adapter against the fake venue", () => {
  test("a market entry needs an injected instrument cache, then fills and closes", async () => {
    const adapter = new WeexVenue(
      CREDENTIALS.apiKey,
      CREDENTIALS.apiSecret,
      CREDENTIALS.passphrase,
      { baseUrl, marketData: WEEX_MARKET_DATA },
    );

    const entry = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.05,
      clientId: "LQ3-en-abc12345-0123456789",
    });
    const body = JSON.parse(orderById(entry.orderId).received.body);
    assert.equal(body.quantity, "0.05");
    assert.equal(body.newClientOrderId, "LQ3-en-abc12345-0123456789");
    assert.equal(body.reduceOnly, false);

    const filled = await pollToFilled(adapter, "BTCUSDT", entry.orderId);
    assert.equal(filled.status, "filled");

    const close = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "sell",
      positionSide: "long",
      type: "market",
      qty: 0.05,
      closing: true,
      reduceOnly: true,
      clientId: "LQ3-cl-abc12345-0123456789",
    });
    assert.equal(JSON.parse(orderById(close.orderId).received.body).reduceOnly, true);

    const positions = await adapter.positions();
    assert.equal(positions.length, 0);
  });

  test("without an instrument cache a new entry is refused rather than guessed", async () => {
    const adapter = new WeexVenue(
      CREDENTIALS.apiKey,
      CREDENTIALS.apiSecret,
      CREDENTIALS.passphrase,
      { baseUrl },
    );
    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "buy",
          positionSide: "long",
          type: "market",
          qty: 0.05,
          clientId: "LQ3-en-abc12345-0123456789",
        }),
      (error) => {
        assert.ok(error instanceof VenueRefusal || error instanceof VenueSubmitError);
        return true;
      },
    );
  });

  test("an opening long must be a buy; a mismatched side is refused", async () => {
    const adapter = new WeexVenue(
      CREDENTIALS.apiKey,
      CREDENTIALS.apiSecret,
      CREDENTIALS.passphrase,
      { baseUrl, marketData: WEEX_MARKET_DATA },
    );
    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "sell",
          positionSide: "long",
          type: "market",
          qty: 0.05,
          clientId: "LQ3-en-abc12345-0123456789",
        }),
      (error) => {
        assert.ok(error instanceof VenueRefusal);
        assert.match(error.message, /opening long requires BUY/);
        return true;
      },
    );
  });
});

describe("blofin adapter against the fake venue", () => {
  test("2.5 base units become 3 contracts silently, and the venue receives 3", async () => {
    const adapter = new BlofinVenue(
      CREDENTIALS.apiKey,
      CREDENTIALS.apiSecret,
      CREDENTIALS.passphrase,
      { baseUrl },
    );
    await adapter.marketRules("BTCUSDT");
    assert.equal(adapter.toContracts("BTCUSDT", 2.5), 3);

    const placed = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "limit",
      qty: 2.5,
      price: 60_000,
      clientId: "LQ3-en-abc12345-0123456789",
    });
    const body = JSON.parse(orderById(placed.orderId).received.body);
    assert.equal(body.size, "3", "the venue is asked for three contracts, not 2.5");
    assert.equal(body.instId, "BTC-USDT");
    assert.equal(body.clientOrderId, "LQ3enabc123450123456789", "hyphens are stripped on the wire");

    const filled = await pollToFilled(adapter, "BTCUSDT", placed.orderId);
    assert.equal(filled.status, "filled");
    assert.equal(filled.filledBase, 3);

    const [position] = await adapter.positions();
    assert.equal(position.size, 3);
  });
});

describe("aster adapter against the fake venue", () => {
  test("an injected signer places and fills; a dust quantity is refused as a ZERO render", async () => {
    const adapter = new AsterVenue({ baseUrl, signer: TEST_ASTER_SIGNER });
    const placed = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.01,
    });
    const received = orderById(placed.orderId);
    assert.equal(received.venue, "aster");
    assert.equal(received.received.query.quantity, "0.010");

    const filled = await pollToFilled(adapter, "BTCUSDT", placed.orderId);
    assert.equal(filled.status, "filled");
    assert.equal(filled.filledBase, 0.01);

    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "buy",
          positionSide: "long",
          type: "market",
          qty: 0.00004,
        }),
      (error) => {
        assert.ok(error instanceof VenueSubmitError);
        assert.equal(error.outcome, "rejected");
        assert.match(error.message, /a ZERO/);
        return true;
      },
    );
  });

  test("two orders in one millisecond get distinct microsecond nonces", async () => {
    // `Zwt` (183735-183743): the nonce is the clock in microseconds, advanced by
    // one per reuse. A random nonce passed this test suite and would have failed
    // at the venue, which is why the wire is read rather than the plan.
    const adapter = new AsterVenue({ baseUrl, signer: TEST_ASTER_SIGNER });
    const first = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.01,
    });
    const second = await adapter.placeOrder({
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.01,
    });
    const a = Number(orderById(first.orderId).received.query.nonce);
    const b = Number(orderById(second.orderId).received.query.nonce);
    assert.ok(Number.isFinite(a) && Number.isFinite(b), "the nonce is numeric");
    assert.ok(b > a, "the second nonce is ahead of the first");
    assert.ok(a >= Date.now() * 1_000 - 60_000_000, "the nonce is the clock in microseconds");
    assert.ok(a - Date.now() * 1_000 < 60_000_000, "the nonce is not minutes ahead");
  });
  test("without a signer the order path refuses and says why", async () => {
    const adapter = new AsterVenue({ baseUrl });
    await assert.rejects(
      () =>
        adapter.placeOrder({
          symbol: "BTCUSDT",
          side: "buy",
          positionSide: "long",
          type: "market",
          qty: 0.01,
        }),
      (error) => {
        // `H4` wraps a not-attempted refusal as a rejected submit, and says so.
        assert.ok(error instanceof VenueSubmitError);
        assert.equal(error.outcome, "rejected");
        assert.match(error.message, /EIP-712/);
        return true;
      },
    );
  });
});

/* ========================================================================== */
/* 4. The formatting policies                                                  */
/* ========================================================================== */

describe("the four formatting policies", () => {
  test("all four are named", () => {
    assert.deepEqual([...FORMATTING_POLICIES], [
      PLAIN_DECIMAL,
      GRID_ASSERT,
      PRECISION_RENDER,
      NEAREST_LOT,
    ]);
  });

  test("plain-decimal expands exponent notation and rounds nothing", () => {
    assert.equal(plainDecimal(1e-7), "0.0000001");
    assert.equal(plainDecimal(0.1), "0.1");
    // Faithful, not tidy: the number the caller sized goes out unchanged.
    assert.equal(plainDecimal(0.30000000000000004), "0.30000000000000004");
    assert.throws(() => plainDecimal(Number.NaN), /not finite/);
  });

  test("SILENT CASE 1: grid-assert snaps a float artefact without a word", () => {
    const value = 0.1 + 0.2;
    assert.notEqual(value, 0.3, "the input is genuinely off-grid in float");
    assert.equal(gridAssert(value, "0.1", "quantity", "BTCUSDT"), "0.3");
  });

  test("grid-assert still refuses a real off-grid number", () => {
    assert.throws(
      () => gridAssert(0.1234, "0.01", "quantity", "BTCUSDT"),
      /off the 0\.01 grid/,
    );
  });

  test("precision-render refuses a render that is a zero, and one that moves a notch", () => {
    const asZero = precisionRender(0.00004, 4, {
      step: 0.0001,
      what: "quantity",
      symbol: "BTCUSDT",
    });
    assert.equal(asZero.ok, false);
    assert.equal(asZero.text, "");
    assert.match(asZero.note, /a ZERO/);

    const moved = precisionRender(0.123456, 2, {
      step: 0.001,
      what: "quantity",
      symbol: "BTCUSDT",
    });
    assert.equal(moved.ok, false);
    assert.match(moved.note, /more than half of the venue's own/);

    const fine = precisionRender(0.1234, 4, { step: 0.0001, what: "quantity", symbol: "BTCUSDT" });
    assert.equal(fine.ok, true);
    assert.equal(fine.text, "0.1234");
  });

  test("SILENT CASE 2: nearest-lot rounds dust up to a whole contract, and half a lot up", () => {
    // A dust close becomes an opening contract, with no error anywhere.
    assert.equal(nearestLot(0.0001, 1, 1), 1);
    // Half a lot rounds up, not to even.
    assert.equal(nearestLot(2.5, 1, 1), 3);
    // Fractional lots are preserved to two more decimals than the lot's magnitude.
    assert.equal(nearestLot(0.037, 1, 0.01), 0.04);
  });

  test("the step primitives keep the 1e-9 epsilon", () => {
    assert.equal(stepFloor(0.1, 2, 0.3), 0.3, "0.3 / 0.1 must floor to three steps, not two");
    assert.equal(decimalCountOfStep(0.001), 3);
    assert.equal(decimalCountOfStep(1e-8), 8);
  });
});

/* ========================================================================== */
/* 5. Every signer is verified by the venue, not waved through                 */
/* ========================================================================== */

describe("signature verification", () => {
  const cases = [
    {
      name: "binance",
      venueIds: ["binance"],
      build: () => new BinanceVenue(CREDENTIALS.apiKey, "not-the-secret", { baseUrl }),
      request: { symbol: "BTCUSDT", side: "buy", positionSide: "long", type: "market", qty: 0.01 },
    },
    {
      name: "bitget",
      venueIds: ["bitget-classic", "bitget-uta"],
      build: () =>
        new BitgetVenue(CREDENTIALS.apiKey, "not-the-secret", CREDENTIALS.passphrase, { baseUrl }),
      request: { symbol: "BTCUSDT", side: "buy", positionSide: "long", type: "market", qty: 0.01 },
    },
    {
      name: "weex",
      venueIds: ["weex"],
      build: () =>
        new WeexVenue(CREDENTIALS.apiKey, "not-the-secret", CREDENTIALS.passphrase, {
          baseUrl,
          marketData: WEEX_MARKET_DATA,
        }),
      request: {
        symbol: "BTCUSDT",
        side: "buy",
        positionSide: "long",
        type: "market",
        qty: 0.01,
        clientId: "LQ3-en-abc12345-0123456789",
      },
    },
    {
      name: "blofin",
      venueIds: ["blofin"],
      build: () =>
        new BlofinVenue(CREDENTIALS.apiKey, "not-the-secret", CREDENTIALS.passphrase, { baseUrl }),
      request: { symbol: "BTCUSDT", side: "buy", positionSide: "long", type: "market", qty: 1 },
    },
    {
      name: "bitunix",
      venueIds: ["bitunix"],
      build: () => new BitunixVenue(CREDENTIALS.apiKey, "not-the-secret", { baseUrl }),
      request: { symbol: "BTCUSDT", side: "buy", positionSide: "long", type: "market", qty: 0.01 },
    },
  ];

  for (const { name, venueIds, build, request } of cases) {
    test(`${name}: a wrong secret never reaches the venue's order book`, async () => {
      const before = venue.state.orders.size;
      await assert.rejects(() => build().placeOrder(request));
      assert.equal(venue.state.orders.size, before, "no order may be recorded for a bad signature");
      const refused = venue.state.requests.some(
        (entry) => venueIds.includes(entry.venue) && entry.signatureRefused === true,
      );
      assert.ok(refused, `${name} must have refused a request on its signature`);
    });
  }
});

/* ========================================================================== */
/* 6. What stays unsupported                                                   */
/* ========================================================================== */

describe("venues without an adapter", () => {
  test("bybit and okx are refused, not invented", async () => {
    for (const id of ["bybit", "okx"]) {
      assert.throws(
        () => createVenue(id, CREDENTIALS),
        (error) => {
          assert.ok(error instanceof UnsupportedVenueError);
          assert.equal(error.venue, id);
          assert.ok(UNSUPPORTED_VENUES.has(id));
          return true;
        },
      );
    }
  });

  test("gate, hyperliquid, kucoin and mexc are not venues of this product", () => {
    for (const id of ["gate", "hyperliquid", "kucoin", "mexc"]) {
      assert.throws(() => createVenue(id, CREDENTIALS), UnsupportedVenueError);
    }
  });

  test("an unknown name throws instead of falling back to bybit", () => {
    assert.throws(() => createVenue("bitunixx", CREDENTIALS), UnsupportedVenueError);
    assert.throws(() => createVenue("bybit ", CREDENTIALS), UnsupportedVenueError);
  });

  test("the supported list is the six with a body", () => {
    assert.deepEqual([...SUPPORTED_VENUES], [
      "binance",
      "bitget",
      "bitunix",
      "weex",
      "blofin",
      "aster",
    ]);
  });

  test("WEEX refuses a non-mainnet environment in the original's words", () => {
    assert.throws(
      () => createVenue("weex", CREDENTIALS, { env: "demo" }),
      /WEEX supports mainnet USDT-M futures only/,
    );
  });
});
