/**
 * Bybit API-broker attribution, offline.
 *
 * The broker ID is hard-coded in one place and must travel on every Bybit HTTP
 * request: the shared public-data fetcher and the execution transport. No test
 * here opens a socket.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  BYBIT_BROKER_ID,
  withBybitBrokerHeaders,
} from "../src/bybit-broker.ts";
import { defaultFetchJson } from "../src/feed/universe.ts";
import { Transport } from "../src/execution/wire.ts";

describe("Bybit broker attribution", () => {
  test("the company broker ID is hard-coded", () => {
    assert.equal(BYBIT_BROKER_ID, "Jf000991");
  });

  test("the helper attaches X-Referer and cannot be overridden", () => {
    assert.deepEqual(withBybitBrokerHeaders({ accept: "application/json" }), {
      accept: "application/json",
      "X-Referer": "Jf000991",
    });
    assert.deepEqual(
      withBybitBrokerHeaders({
        Accept: "application/json",
        "x-referer": "someone-else",
        Referer: "https://example.test/",
      }),
      {
        Accept: "application/json",
        "X-Referer": "Jf000991",
      },
    );
  });

  test("the default Bybit REST fetcher sends the broker ID", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ retCode: 0, result: { list: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      const result = await defaultFetchJson("https://api.bybit.com/v5/market/tickers?category=linear");
      assert.deepEqual(result, { list: [] });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.bybit.com/v5/market/tickers?category=linear");
      assert.equal(calls[0].init.headers["X-Referer"], "Jf000991");
      assert.equal(calls[0].init.headers.accept, "application/json");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("the execution transport forces the broker ID on every Bybit request", async () => {
    const calls = [];
    const transport = new Transport({
      venue: "bybit",
      baseUrl: "https://api.bybit.com",
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ retCode: 0, result: { orderId: "1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await transport.json({
      method: "POST",
      path: "/v5/order/create",
      body: JSON.stringify({ category: "linear", symbol: "BTCUSDT" }),
      headers: {
        "Content-Type": "application/json",
        "X-BAPI-API-KEY": "test-key",
        "x-referer": "caller-supplied",
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.bybit.com/v5/order/create");
    assert.equal(calls[0].init.headers["X-Referer"], "Jf000991");
    assert.equal(calls[0].init.headers["x-referer"], undefined);
    assert.equal(calls[0].init.headers["X-BAPI-API-KEY"], "test-key");
    assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  });

  test("other venues do not receive the Bybit broker header", async () => {
    const calls = [];
    const transport = new Transport({
      venue: "binance",
      baseUrl: "https://fapi.binance.com",
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await transport.json({
      method: "GET",
      path: "/fapi/v1/ping",
      headers: { accept: "application/json" },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers["X-Referer"], undefined);
  });
});
