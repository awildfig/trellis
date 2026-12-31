import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { ensureLiqFeed, LiqHub, liqSourceStatus, stopLiqFeed } from "../src/feed/liq.ts";
import { ringSnapshotSource } from "../src/runtime/scheduler.ts";

const NOW = 1_700_000_000_000;
const install = {
  context: "env:futures", botId: "bot1", now: NOW,
  settings: { contexts: {
    "env:futures": { entry: { pairMode: "manual", manualPairs: ["BTCUSDT", "ETHUSDT", "SOLUSDT"] } },
  } },
};

class Socket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  frame(body) {
    this.onmessage({ data: JSON.stringify(body) });
  }
  ack(command = this.sent.at(-1)) {
    if (command.req_id) this.frame({ op: command.op, req_id: command.req_id, success: true });
    else this.frame({ id: command.id, event: command.op, arg: command.args[0] });
  }
}

function harness(options = {}) {
  const sockets = [];
  const hub = new LiqHub({
    now: () => NOW,
    env: {},
    log: () => {},
    connect: (url) => {
      const socket = new Socket(url);
      sockets.push(socket);
      return socket;
    },
    fetchBybit: async (url) => ({
      list: url.includes("category=inverse")
        ? [{ symbol: "BTCUSD", quoteCoin: "USD", contractType: "InversePerpetual", status: "Trading" }]
        : [
            { symbol: "ETHUSDT", quoteCoin: "USDT", contractType: "LinearPerpetual", status: "Trading" },
            { symbol: "BTCPERP", quoteCoin: "USDC", contractType: "LinearPerpetual", status: "Trading" },
            { symbol: "ETHUSDC", quoteCoin: "USDC", contractType: "LinearPerpetual", status: "Settling" },
          ],
    }),
    fetchPublic: async (url) => url.includes("exchangeInfo")
      ? { symbols: [{ symbol: "ETHUSD_PERP", contractSize: 20 }] }
      : { data: [
          { instId: "BTC-USDT-SWAP", ctVal: "0.01", ctType: "linear" },
          { instId: "BTC-USDC-SWAP", ctVal: "0.02", ctType: "linear" },
          { instId: "BTC-USD-SWAP", ctVal: "100", ctType: "inverse" },
        ] },
    ...options,
  });
  return { hub, sockets };
}

function bybit(symbol, side = "Sell", time = NOW) {
  return { topic: `allLiquidation.${symbol}`, data: [{ T: time, s: symbol, S: side, v: "2", p: "3000" }] };
}

function binance(symbol, side) {
  return { e: "forceOrder", E: NOW, o: { s: symbol, q: "2", p: "3000", ap: "2500", S: side } };
}

function okx(...symbols) {
  return {
    arg: { channel: "liquidation-orders", instType: "SWAP" },
    data: symbols.map((instId) => ({ instId, details: [{ ts: NOW, side: "sell", bkPx: "3000", sz: "2" }] })),
  };
}

test("six transports populate eight independent source rows with the right units and side", async (t) => {
  const { hub, sockets } = harness();
  t.after(() => hub.stop());
  hub.watchHome(["BTCUSDT", "BTCUSDC", "ETHUSDT"]);
  hub.start();
  hub.start();
  await setImmediate();
  assert.equal(sockets.length, 6);
  for (const socket of sockets) socket.onopen();
  const [home, usdc, inverse, futures, coin, swaps] = sockets;
  assert.deepEqual(home.sent, [{ op: "subscribe", args: ["allLiquidation.BTCUSDT", "allLiquidation.ETHUSDT"], req_id: "1" }]);
  assert.deepEqual(usdc.sent, [{ op: "subscribe", args: ["allLiquidation.BTCPERP"], req_id: "1" }]);
  assert.deepEqual(inverse.sent, [{ op: "subscribe", args: ["allLiquidation.BTCUSD"], req_id: "1" }]);
  assert.match(futures.url, /^wss:\/\/fstream\.binance\.com\/market\/ws\//);
  assert.match(coin.url, /^wss:\/\/dstream\.binance\.com\/market\/ws\//);
  assert.deepEqual(swaps.sent, [{ id: "1", op: "subscribe", args: [{ channel: "liquidation-orders", instType: "SWAP" }] }]);
  const initial = liqSourceStatus(hub, ["okx-inverse"]);
  assert.equal(initial.length, 8);
  assert.deepEqual(initial.filter((source) => source.enabled).map((source) => source.id), ["okx-inverse"]);
  assert.ok(initial.every((source) => source.events === 0 && source.lastEventAt === null));

  for (const socket of [home, usdc, inverse, swaps]) socket.ack();
  home.frame(bybit("BTCUSDT", "Buy", NOW - 1));
  home.frame(bybit("BTCUSDT", "Buy", NOW - 1));
  usdc.frame(bybit("BTCPERP"));
  inverse.frame(bybit("BTCUSD"));
  futures.frame({ stream: "!forceOrder@arr", data: binance("ETHUSDT", "SELL") });
  coin.frame(binance("ETHUSD_PERP", "BUY"));
  swaps.frame(okx("BTC-USDT-SWAP", "BTC-USDC-SWAP", "BTC-USD-SWAP", "NO-CONTRACT-USDT-SWAP"));
  assert.deepEqual(hub.ring.all().map((row) => [row.src, row.side, row.sizeUsd]), [
    ["bybit-usdt", "long", 6000], ["bybit-usdc", "short", 6000], ["bybit-inverse", "short", 2],
    ["binance-usdt", "long", 5000], ["binance-inverse", "short", 40],
    ["okx-usdt", "long", 60], ["okx-usdc", "long", 120], ["okx-inverse", "long", 200],
  ]);
  const active = liqSourceStatus(hub, []);
  assert.ok(active.every((row) => row.state === "live" && row.events === 1));
  assert.equal(active[0].lastEventAt, NOW - 1);

  hub.watchHome(["ETHUSDT", "SOLUSDT", "SOLUSDT"]);
  hub.watchHome(["SOLUSDT", "ETHUSDT"]);
  assert.deepEqual(home.sent.slice(1), [
    { op: "unsubscribe", args: ["allLiquidation.BTCUSDT"], req_id: "2" },
    { op: "subscribe", args: ["allLiquidation.SOLUSDT"], req_id: "3" },
  ]);
  home.ack(home.sent[0]);
  home.ack(home.sent[2]);
  home.ack(home.sent[2]);
  assert.equal(hub.facts().health, "connecting");
  home.ack(home.sent[1]);
  assert.equal(hub.facts().health, "live");
  hub.stop();
  assert.ok(sockets.every((socket) => socket.closed));
  assert.ok(liqSourceStatus(hub, []).every((row) => row.state === "off"));
});

test("Binance merged streams respect their market-type field on both hosts", (t) => {
  const { hub, sockets } = harness();
  t.after(() => hub.stop());
  hub.start();
  const mixed = [
    ["ETHUSDT", 1], ["BTCUSD_PERP", 2], ["SOLUSDT", 2], ["DOGEUSD_PERP", 1],
  ].map(([symbol, st]) => {
    const frame = binance(symbol, "SELL");
    return { ...frame, o: { ...frame.o, st } };
  });
  for (const socket of sockets.slice(3, 5)) {
    socket.onopen();
    socket.frame(mixed);
  }
  assert.deepEqual(hub.ring.all().map(({ native, src }) => [native, src]), [
    ["ETHUSDT", "binance-usdt"], ["BTCUSD_PERP", "binance-inverse"],
  ]);
});

test("OKX suppresses prints while metadata is unavailable, and surfaces the failure", async (t) => {
  const { hub, sockets } = harness({ fetchPublic: async () => { throw new Error("upstream unavailable"); } });
  t.after(() => hub.stop());
  hub.start();
  await setImmediate();
  const swaps = sockets.at(-1);
  swaps.onopen();
  swaps.ack();
  swaps.frame(okx("BTC-USDT-SWAP"));
  const [source] = liqSourceStatus(hub, []).filter((row) => row.id === "okx-usdt");
  assert.equal(source.events, 0);
  assert.equal(source.state, "error");
  assert.match(source.note, /Socket subscribed/);
  assert.match(source.note, /Instrument metadata unavailable: upstream unavailable/);
});

test("a missing or future Bybit timestamp reaches the tape but cannot trigger an order", (t) => {
  const { hub, sockets } = harness();
  t.after(() => hub.stop());
  hub.start();
  sockets[0].onopen();
  sockets[0].frame(bybit("BTCUSDT", "Buy", NOW + 1));
  sockets[0].frame(bybit("ETHUSDT", "Sell", null));
  sockets[0].frame(bybit("SOLUSDT", "Buy"));
  const { prints } = ringSnapshotSource(() => hub)(install);
  assert.equal(hub.ring.size, 3);
  assert.deepEqual(prints.map((row) => row.symbol), ["SOLUSDT"]);
  assert.equal(hub.ring.aggregate(["bybit-usdt"], NOW).count, 2);
});

test("a busy public tape cannot evict a current home signal before its tick", (t) => {
  let monotonic = 1000;
  const { hub, sockets } = harness({ monotonicNow: () => monotonic });
  t.after(() => hub.stop());
  hub.start();
  sockets[0].onopen();
  sockets[0].frame(bybit("BTCUSDT", "Buy", NOW - 100));
  const burst = Array.from({ length: 600 }, (_, index) => ({
    e: "forceOrder", o: { s: "ETHUSDT", q: 2, p: index + 1, S: "SELL", T: NOW },
  }));
  assert.equal(hub.streamFor("binance-usdt").receive(burst), 600);
  assert.equal(hub.ring.latest(["bybit-usdt"]).length, 0);
  const source = ringSnapshotSource(() => hub);
  assert.deepEqual(source({ ...install, monotonicNow: monotonic }).prints.map((row) => row.symbol), ["BTCUSDT"]);
  monotonic += 2401;
  const delayedSource = ringSnapshotSource(() => hub);
  assert.equal(delayedSource({ ...install, monotonicNow: monotonic }).prints.length, 0);
});

test("OKX subscription and instrument availability are independent", async (t) => {
  let respond;
  const metadata = new Promise((resolve) => { respond = resolve; });
  const { hub, sockets } = harness({ fetchPublic: () => metadata });
  t.after(() => hub.stop());
  hub.start();
  const swaps = sockets.at(-1);
  swaps.onopen();
  swaps.ack();
  const lane = (id) => liqSourceStatus(hub, []).find((row) => row.id === id);
  assert.equal(lane("okx-usdc").state, "connecting");
  assert.match(lane("okx-usdc").note, /Socket subscribed/);
  respond({ data: [
    { instId: "ETH-USDT-SWAP", ctVal: "0.01", ctType: "linear", state: "live" },
    { instId: "BTC-USD_UM-SWAP", ctVal: "0.01", ctType: "linear", state: "live" },
  ] });
  await setImmediate();
  assert.equal(lane("okx-usdt").state, "live");
  assert.equal(lane("okx-usdc").state, "off");
  assert.equal(lane("okx-inverse").state, "off");
  swaps.frame(okx("BTC-USD_UM-SWAP"));
  assert.equal(hub.ring.size, 0);
  const coin = sockets[4];
  coin.onopen();
  coin.frame(binance("ETHUSD_PERP", "BUY"));
  assert.equal(hub.ring.all()[0].sizeUsd, 20);
  assert.equal(hub.ring.all()[0].sizeEstimated, true);
});

test("metadata arriving after shutdown cannot send a subscription", async (t) => {
  let finishOld;
  const stale = new Promise((resolve) => { finishOld = resolve; });
  const { hub, sockets } = harness({ fetchBybit: async () => stale });
  t.after(() => hub.stop());
  hub.start();
  hub.stop();
  finishOld({ list: [{ symbol: "BTCPERP", quoteCoin: "USDC", contractType: "LinearPerpetual", status: "Trading" }] });
  await setImmediate();
  for (const socket of sockets) socket.onopen();
  assert.ok(sockets.every((socket) => socket.sent.length === 0));
});

test("a booted server shows the source catalogue before the first print", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-liq-test-")));
  const sockets = [];
  const oldWebSocket = globalThis.WebSocket;
  const nativeFetch = globalThis.fetch;
  const override = {
    PORT: "0", HOST: "127.0.0.1", TRELLIS_OFFLINE: "0", TRELLIS_LIQ_FEED: "1",
    TRELLIS_UNIVERSE: "", TRELLIS_TICK_MS: "", TRELLIS_BANDS: "",
    TRELLIS_DATA: join(root, "state.json"),
    TRELLIS_PUBLIC_ORIGIN: "", TRELLIS_LOGIN_PASSWORD: "", TRELLIS_LOGIN_PASSWORD_HASH: "",
    TRELLIS_BYBIT_REST: "https://bybit.example",
    TRELLIS_BINANCE_DAPI: "https://binance.example",
    TRELLIS_OKX_REST: "https://okx.example",
  };
  const original = Object.fromEntries(Object.keys(override).map((key) => [key, process.env[key]]));
  Object.assign(process.env, override);
  globalThis.WebSocket = class extends Socket {
    constructor(url) {
      super(url);
      sockets.push(this);
    }
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({ retCode: 0, result: { list: [] } }));
  let server;
  let engine;
  t.after(async () => {
    stopLiqFeed();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await engine?.stop();
    globalThis.WebSocket = oldWebSocket;
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  ({ server, engine } = await import("../src/server.ts"));
  if (!server.listening) await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await nativeFetch(`${base}/api/liq/sources?ctx=env%3Afutures`);
  assert.equal(response.status, 200);
  const initial = await response.json();
  assert.equal(initial.sources.length, 8);
  assert.ok(initial.sources.every((row) => row.events === 0));
  assert.equal(sockets.length, 6);

  const home = sockets[0];
  ensureLiqFeed().watchHome(["BTCUSDT"]);
  home.onopen();
  home.ack();
  home.frame(bybit("BTCUSDT", "Buy", Date.now()));
  const after = await (await nativeFetch(`${base}/api/liq/sources?ctx=env%3Afutures`)).json();
  const source = after.sources.find((row) => row.id === "bybit-usdt");
  assert.equal(source.state, "live");
  assert.equal(source.events, 1);
  assert.ok(source.lastEventAt);
});
