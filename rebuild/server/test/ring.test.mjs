/**
 * The liquidation print ring and the Bybit ingester, offline.
 *
 * Every rule here is recovered from the shipped bundle and cited in
 * `spec/liq-feeds.md`; this file is the proof that the code does what the spec
 * says. Nothing here opens a socket: the dial is injected, so the decode path
 * and the retry clock are exercised without a venue.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ClaimLedger,
  CLAIM_CAP,
  CLAIM_WINDOW_MS,
  LiqRing,
  RING_CAP,
  SCREENER_ROWS,
  claimKey,
  refusedBy,
  ringSymbol,
  splitVenueSymbol,
} from "../src/feed/ring.ts";
import {
  BYBIT_LIQ_SOURCE,
  BybitLiqFeed,
  LIQ_SOURCE_CATALOGUE,
  backoffDelay,
  bybitLiquidationPrint,
  liqSourceStatus,
  sourceState,
  timestampOf,
} from "../src/feed/liq.ts";

const AT = 1_700_000_000_000;

function print(overrides = {}) {
  return {
    source: "bybit-usdt",
    nativeSymbol: "BTCUSDT",
    side: "long",
    price: 60_000,
    sizeUsd: 12_000,
    ts: AT,
    ...overrides,
  };
}

/* ---------------------------------------------------------------- symbols */

describe("the venue symbol normaliser (`my`/`QJ`)", () => {
  test("a linear perp splits into base and quote", () => {
    assert.deepEqual(splitVenueSymbol("BTCUSDT"), { base: "BTC", quote: "USDT" });
    assert.equal(ringSymbol("BTCUSDT"), "BTCUSDT");
  });

  test("the suffixes and dashes the venues publish are stripped", () => {
    assert.deepEqual(splitVenueSymbol("ETHUSDT_PERP"), { base: "ETH", quote: "USDT" });
    assert.deepEqual(splitVenueSymbol("SOL-USDT-SWAP"), { base: "SOL", quote: "USDT" });
    assert.equal(ringSymbol("SOL-USDT-SWAP"), "SOLUSDT");
  });

  test("the two base aliases the reference carries", () => {
    assert.equal(ringSymbol("XBTUSD"), "BTCUSD");
    assert.equal(ringSymbol("XDGUSDT"), "DOGEUSDT");
  });

  test("a bare PERP quote is USDC, as the reference reads it", () => {
    assert.deepEqual(splitVenueSymbol("BTC-PERP"), { base: "BTC", quote: "USDC" });
  });

  test("a symbol that is not a pair still stays visible on the tape", () => {
    // `QJ` falls back to the upper-cased venue spelling, which is the reference
    // keeping an unrecognised symbol on the tape rather than dropping it.
    assert.equal(splitVenueSymbol("XYZ"), null);
    assert.equal(ringSymbol("xyz"), "XYZ");
  });
});

/* ------------------------------------------------------------ accept rule */

describe("the accept rule (`VM0`)", () => {
  test("a complete print is accepted and names nothing", () => {
    assert.equal(refusedBy(print()), null);
  });

  test("each field refuses in the reference's order", () => {
    assert.equal(refusedBy(null), "print");
    assert.equal(refusedBy({}), "source");
    assert.equal(refusedBy(print({ source: 7 })), "source");
    assert.equal(refusedBy(print({ ts: "1700000000000" })), "ts");
    assert.equal(refusedBy(print({ price: Number.NaN })), "price");
    assert.equal(refusedBy(print({ sizeUsd: Infinity })), "sizeUsd");
    assert.equal(refusedBy(print({ side: "Buy" })), "side");
  });

  test("a print wrong twice still names the first fault", () => {
    assert.equal(refusedBy({ ts: 1, side: "up" }), "source");
  });
});

/* ---------------------------------------------------------------- claims */

describe("the claim ledger (`pEe`/`Pk`)", () => {
  test("the key is the six venue fields, size at four decimals", () => {
    assert.equal(
      claimKey(print()),
      "bybit-usdt|BTCUSDT|1700000000000|long|60000|12000.0000",
    );
    // Float noise in the size does not split one print in two.
    assert.equal(claimKey(print({ sizeUsd: 12000.00001 })), claimKey(print()));
  });

  test("an observation id is the key when the producer stamped the read", () => {
    const observed = print({ timestampOrigin: "observation", observationId: "abc" });
    assert.equal(claimKey(observed), "bybit-usdt|observation:abc");
  });

  test("the same print inside 60 s is a duplicate, after it is new again", () => {
    const ledger = new ClaimLedger();
    assert.equal(ledger.claim(print(), AT), true);
    assert.equal(ledger.claim(print(), AT + 1_000), false);
    assert.equal(ledger.claim(print(), AT + CLAIM_WINDOW_MS), false);
    assert.equal(ledger.claim(print(), AT + CLAIM_WINDOW_MS + 1), true);
  });

  test("the entry cap drops the oldest claims first", () => {
    const ledger = new ClaimLedger(CLAIM_WINDOW_MS, 10);
    for (let index = 0; index < 25; index += 1) {
      assert.equal(ledger.claim(print({ ts: AT + index }), AT), true);
    }
    assert.equal(ledger.size, 10);
  });
});

/* ------------------------------------------------------------------ ring */

describe("the tape (`JY`)", () => {
  test("the cap is 600 unless a caller asks for another", () => {
    assert.equal(RING_CAP, 600);
    assert.equal(SCREENER_ROWS, 250);
    assert.equal(CLAIM_CAP, 20_000);
  });

  test("a refused print is not a print at all; a duplicate is still a receipt", () => {
    const ring = new LiqRing({ cap: 2 });
    assert.equal(ring.ingest({ source: "bybit-usdt" }), null);
    assert.equal(ring.prints, 0);
    assert.equal(ring.ingest(print(), AT)?.symbol, "BTCUSDT");
    assert.equal(ring.ingest(print(), AT), null, "a duplicate is dropped");
    assert.equal(ring.prints, 2, "a duplicate is still a receipt: prints counts reads, size counts rows");
    assert.equal(ring.size, 1);
  });

  test("the tape keeps the newest rows when it overflows", () => {
    const ring = new LiqRing({ cap: 2 });
    ring.ingest(print({ ts: AT + 1, price: 1 }), AT);
    ring.ingest(print({ ts: AT + 2, price: 2 }), AT);
    ring.ingest(print({ ts: AT + 3, price: 3 }), AT);
    assert.deepEqual(ring.all().map((row) => row.price), [2, 3]);
  });

  test("a stored row keeps the reference's key order and the producer's extras", () => {
    const ring = new LiqRing();
    const row = ring.ingest(
      print({ timestampOrigin: "venue", venueTimestamp: AT }),
      AT,
    );
    assert.deepEqual(Object.keys(row), [
      "ts",
      "symbol",
      "native",
      "base",
      "side",
      "price",
      "sizeUsd",
      "src",
      "timestampOrigin",
      "venueTimestamp",
    ]);
  });

  test("the receipt counts what one source produced", () => {
    const ring = new LiqRing();
    ring.ingest(print(), AT);
    ring.ingest(print({ ts: AT + 1 }), AT + 1);
    assert.deepEqual(ring.receipt("bybit-usdt"), { events: 2, lastAt: AT + 1 });
    assert.deepEqual(ring.receipt("okx-usdt"), { events: 0, lastAt: null });
  });
});

/* -------------------------------------------------------------- screener */

describe("the screener read (`agg5m`, `slice(-250).reverse()`)", () => {
  test("rows are filtered by source before the newest 250 are taken", () => {
    const ring = new LiqRing();
    for (let index = 0; index < 5; index += 1) {
      ring.ingest(print({ ts: AT + index, price: index }), AT);
    }
    ring.ingest(print({ source: "okx-usdt", nativeSymbol: "ETHUSDT", ts: AT + 9 }), AT);
    const rows = ring.latest(["bybit-usdt"], 3);
    assert.deepEqual(rows.map((row) => row.ts), [AT + 4, AT + 3, AT + 2]);
  });

  test("the aggregate is the fixed five minutes before now", () => {
    const ring = new LiqRing();
    ring.ingest(print({ ts: AT - 5 * 60_000, sizeUsd: 1, side: "long" }), AT);
    ring.ingest(print({ ts: AT - 5 * 60_000 - 1, sizeUsd: 999 }), AT);
    ring.ingest(print({ ts: AT - 1_000, sizeUsd: 20, side: "short" }), AT);
    ring.ingest(print({ ts: AT + 1, price: 42, sizeUsd: 999 }), AT);
    const aggregate = ring.aggregate(["bybit-usdt"], AT);
    assert.equal(aggregate.count, 2);
    assert.equal(aggregate.longUsd, 1);
    assert.equal(aggregate.shortUsd, 20);
    assert.equal(aggregate.biggest.sizeUsd, 20);
  });

  test("a tied size keeps the earlier print, because the compare is strict", () => {
    const ring = new LiqRing();
    ring.ingest(print({ ts: AT - 2_000, sizeUsd: 50, price: 1 }), AT);
    ring.ingest(print({ ts: AT - 1_000, sizeUsd: 50, price: 2 }), AT);
    assert.equal(ring.aggregate(["bybit-usdt"], AT).biggest.price, 1);
  });
});
/* -------------------------------------------------------------- ingester */

class FakeSocket {
  constructor() {
    this.sent = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
  }
  send(data) {
    this.sent.push(String(data));
  }
  close() {
    this.closed = true;
  }
  reply(success = true) {
    const { op, req_id } = JSON.parse(this.sent.at(-1));
    this.onmessage({ data: JSON.stringify({ op, req_id, success, ret_msg: success ? "" : "unsupported topic" }) });
  }
}

function feedWith(clock, extra = {}) {
  const sockets = [];
  let observed = 0;
  const feed = new BybitLiqFeed({
    symbols: ["BTCUSDT", "ETHUSDT"],
    now: () => clock.now,
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    log: () => {},
    newId: () => `obs-${(observed += 1)}`,
    ...extra,
  });
  return { feed, sockets };
}

describe("the Bybit ingester (`nme`, `BS`)", () => {
  test("a frame of rows becomes prints with the size in dollars", () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock);
    feed.start();
    sockets[0].onopen();
    const stored = feed.receive({
      topic: "allLiquidation.BTCUSDT",
      data: [
        { T: AT - 1_000, s: "BTCUSDT", S: "Buy", v: "1", p: "60000" },
        { T: AT - 1_000, s: "ETHUSDT", S: "Sell", v: "2", p: "3000" },
      ],
    });
    assert.equal(stored, 2);
    const rows = feed.ring.all();
    assert.equal(rows[0].side, "long", "Buy is a long print");
    assert.equal(rows[0].sizeUsd, 60_000);
    assert.equal(rows[1].side, "short");
    assert.equal(rows[1].sizeUsd, 6_000);
    assert.equal(rows[0].src, BYBIT_LIQ_SOURCE);
  });

  test("the USDT lane drops a USDC symbol", () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock);
    feed.start();
    sockets[0].onopen();
    assert.equal(bybitLiquidationPrint({ s: "BTCUSDC", S: "Buy", v: 1, p: 1 }, {
      source: BYBIT_LIQ_SOURCE,
      now: AT,
      quote: "USDT",
    }), null);
    assert.equal(feed.receive({ data: [{ s: "BTCUSDC", S: "Buy", v: "1", p: "1", T: AT }] }), 0);
  });

  test("a row that is not a usable liquidation is dropped, not stored", () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock);
    feed.start();
    sockets[0].onopen();
    assert.equal(feed.receive({ data: [
      { s: "BTCUSDT", S: "Buy", v: "0", p: "60000", T: AT },
      { s: "not-a-pair", S: "Buy", v: "1", p: "1", T: AT },
      { s: "BTCUSDT", S: "hold", v: "1", p: "1", T: AT },
      { s: "BTCUSDT", S: "Buy", v: "1", p: "not-a-price", T: AT },
    ] }), 0);
    assert.equal(feed.ring.size, 0);
  });

  test("a future venue timestamp is recorded as an observation", () => {
    const clock = { now: AT };
    const stamp = timestampOf(AT + 60_000, AT, () => "obs-1");
    assert.equal(stamp.ts, AT);
    assert.equal(stamp.timestampOrigin, "observation");
    assert.equal(stamp.venueTimestamp, AT + 60_000);
    assert.equal(stamp.observationId, "obs-1");
  });

  test("a venue timestamp no later than now is the print time", () => {
    const stamp = timestampOf(AT - 5, AT, () => "never");
    assert.deepEqual(stamp, { ts: AT - 5, timestampOrigin: "venue" });
  });

  test("a missing timestamp is the read time, and two reads stay two prints", () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock);
    feed.start();
    sockets[0].onopen();
    const row = { s: "BTCUSDT", S: "Buy", v: "1", p: "60000" };
    assert.equal(feed.receive({ data: [row] }), 1);
    assert.equal(feed.receive({ data: [row] }), 1, "no timestamp means no dedupe key");
    assert.equal(feed.ring.size, 2);
  });

  test("a malformed frame is a quiet zero", () => {
    const clock = { now: AT };
    const { feed } = feedWith(clock);
    assert.equal(feed.receiveText("not json"), 0);
    assert.equal(feed.receiveText("pong"), 0);
    assert.equal(feed.receiveText(""), 0);
    assert.equal(feed.receive({ data: "nonsense" }), 0);
  });
});

describe("the feed's health and clock (`wsHealth`)", () => {
  test("off before a start, connecting before acknowledgement, live after", () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock);
    assert.equal(feed.health(), "off");
    feed.start();
    assert.equal(feed.health(), "connecting");
    sockets[0].onopen();
    assert.equal(feed.health(), "connecting");
    assert.deepEqual(sockets[0].sent.map((line) => JSON.parse(line)), [
      { op: "subscribe", args: ["allLiquidation.BTCUSDT", "allLiquidation.ETHUSDT"], req_id: "1" },
    ]);
    sockets[0].reply();
    assert.equal(feed.health(), "live");
    feed.stop();
    assert.equal(feed.health(), "off");
  });

  test("no frame for 70 s is stale, and a frame brings it back", () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock);
    feed.start();
    sockets[0].onopen();
    sockets[0].reply();
    clock.now = AT + 70_001;
    assert.equal(feed.health(), "stale");
    sockets[0].onmessage({ data: JSON.stringify({ data: [] }) });
    assert.equal(feed.health(), "live");
  });

  test("a closed socket dials again after the first backoff", async () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock, { backoffMs: 1, maxBackoffMs: 2 });
    feed.start();
    sockets[0].onopen();
    sockets[0].onclose();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sockets.length, 2, "a second dial happened");
    feed.stop();
  });

  test("the backoff is the base plus at most 500 ms of jitter", () => {
    assert.equal(backoffDelay(1_000, () => 0), 1_000);
    assert.equal(backoffDelay(1_000, () => 1), 1_500);
    assert.equal(backoffDelay(1_000, () => 5), 1_500, "a bad roll is clamped");
    assert.equal(backoffDelay(60_000, () => 1), 60_500);
  });
});

describe("the source rows (`/api/liq/sources`)", () => {
  test("the catalogue is the reference's eight lanes", () => {
    assert.deepEqual(
      LIQ_SOURCE_CATALOGUE.map((entry) => entry.id),
      [
        "bybit-usdt",
        "bybit-usdc",
        "bybit-inverse",
        "binance-usdt",
        "binance-inverse",
        "okx-usdt",
        "okx-usdc",
        "okx-inverse",
      ],
    );
  });

  test("health maps to the row's four states", () => {
    assert.equal(sourceState("live"), "live");
    assert.equal(sourceState("stale"), "error");
    assert.equal(sourceState("connecting"), "connecting");
    assert.equal(sourceState("off"), "off");
  });

  test("an isolated ingester supplies only its own transport status", () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock);
    const before = liqSourceStatus(null, ["bybit-usdt"]);
    assert.ok(before.every((row) => row.state === "off"));
    feed.start();
    sockets[0].onopen();
    sockets[0].reply();
    feed.receive({ data: [{ T: AT, s: "BTCUSDT", S: "Buy", v: "1", p: "60000" }] });
    const rows = liqSourceStatus(feed, ["bybit-usdt"]);
    const bybit = rows.find((row) => row.id === "bybit-usdt");
    assert.equal(bybit.state, "live");
    assert.equal(bybit.events, 1);
    assert.equal(bybit.enabled, true);
    assert.equal(bybit.lastEventAt, AT);
    assert.ok(rows.filter((row) => row.id !== "bybit-usdt").every((row) => row.state === "off"));
    feed.stop();
  });

  test("a refused subscription reports an error and retries on a new socket", async () => {
    const clock = { now: AT };
    const { feed, sockets } = feedWith(clock, { backoffMs: 1, maxBackoffMs: 2 });
    try {
      feed.start();
      sockets[0].onopen();
      sockets[0].reply(false);
      assert.equal(feed.health(), "stale");
      assert.match(liqSourceStatus(feed, [BYBIT_LIQ_SOURCE])[0].note, /unsupported topic/);
      await new Promise((resolve) => setTimeout(resolve, 40));
      sockets[1].onopen();
      sockets[1].reply();
      sockets[0].onerror(new Error("old socket"));
      assert.equal(feed.health(), "live");
      assert.equal(feed.error, null);
    } finally {
      feed.stop();
    }
  });
});
