#!/usr/bin/env node
/**
 * Live check: drives the live matrix (docs/verification/VERIFICATION.md,
 * section B) through a running desk's own API, against an account already
 * connected in the app. It never sees a key: connect the account in Accounts
 * first, then run this.
 *
 *   node scripts/live-check.mjs --url http://127.0.0.1:8790 [--account "Bybit Demo"]
 *       [--symbol BTCUSDT] [--usdt 120] [--bot-pct 1] [--only manual,limit,bot,grid,hedge,stopall]
 *       [--real-money]
 *
 * On a server desk with a password, set TRELLIS_LIVE_PASSWORD in the
 * environment and the script signs in first.
 *
 * Safety: it refuses a real-money account unless --real-money is given, keeps
 * every order small (--usdt, default 120 USDT of position value), and closes
 * whatever it opened, also when a step fails. Run it on a pair with nothing
 * else open: it checks that first and stops if anything is.
 *
 * It prints a PASS/FAIL table and writes the order ids it saw to
 * docs/screenshots/live/<date>-<exchange>-<kind>.json (no keys, balances or
 * account ids). Exit code 0 means every step that ran passed.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/* ------------------------------------------------------------------ options */

const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const value = args[i + 1];
  return value === undefined || value.startsWith("--") ? true : value;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(readFirstComment());
  process.exit(0);
}
const BASE = String(option("url", "http://127.0.0.1:8790")).replace(/\/+$/, "");
const WANT_ACCOUNT = option("account", null);
const SYMBOL = String(option("symbol", "BTCUSDT")).toUpperCase();
const USDT = Number(option("usdt", 120));
const BOT_PCT = Number(option("bot-pct", 1));
const REAL = option("real-money", false) === true;
const ALL = ["manual", "limit", "bot", "grid", "hedge", "stopall"];
const ONLY = option("only", null) ? String(option("only")).split(",").map((s) => s.trim()) : ALL;
const WAIT_MS = Number(option("wait", 90)) * 1000;

function readFirstComment() {
  return `Usage: node scripts/live-check.mjs --url <desk> [--account <label>] [--symbol BTCUSDT] [--usdt 120] [--bot-pct 1] [--only ${ALL.join(",")}] [--real-money]`;
}

/* --------------------------------------------------------------------- wire */

let cookie = "";
async function call(method, path, body) {
  const headers = { accept: "application/json", origin: BASE };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const response = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = response.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  let data = null;
  try { data = await response.json(); } catch { /* not JSON */ }
  return { status: response.status, ok: response.ok && data?.ok !== false, data };
}
const get = (path) => call("GET", path);
const post = (path, body) => call("POST", path, body ?? {});

function must(result, what) {
  if (!result.ok) throw new Error(`${what}: ${result.data?.error ?? result.data?.message ?? `HTTP ${result.status}`}`);
  return result.data;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, read, test, ms = WAIT_MS) {
  const started = Date.now();
  let last;
  while (Date.now() - started < ms) {
    last = await read();
    if (test(last)) return last;
    await sleep(3000);
  }
  throw new Error(`${what}: not seen within ${Math.round(ms / 1000)} s`);
}

/* ------------------------------------------------------------------ account */

let ctx = "";
let exchange = "";
let kind = "";
const evidence = [];
const results = [];

async function account() {
  return must(await get(`/api/trade/account?ctx=${encodeURIComponent(ctx)}`), "Account read").account;
}
async function mine() {
  const a = await account();
  return {
    positions: (a.positions ?? []).filter((p) => p.symbol === SYMBOL && Number(p.size) > 0),
    orders: (a.orders ?? []).filter((o) => o.symbol === SYMBOL),
  };
}
async function flatten() {
  const { positions, orders } = await mine();
  for (const p of positions) await post("/api/trade/close", { ctx, symbol: SYMBOL, side: p.side });
  for (const o of orders) if (o.orderId) await post("/api/trade/cancel", { ctx, symbol: SYMBOL, orderId: o.orderId });
}

async function placeMarket(side, extra = {}) {
  const preview = must(await post("/api/trade/preview", {
    ctx, symbol: SYMBOL, side, type: "market", sizeMode: "usdt", size: USDT, leverage: 3, ...extra,
  }), "Order preview").preview;
  const order = must(await post("/api/trade/order", { token: preview.token }), "Order").order;
  evidence.push({ step: "market order", orderId: order.orderId, side, qty: order.qty });
  return { preview, order };
}

/* -------------------------------------------------------------------- steps */

const STEPS = {
  /** L-04 and L-06: a market order with its stop and target, halved, then closed. */
  async manual() {
    const { order } = await placeMarket("long", { stopPct: 2, targetPct: 2 });
    if (order.protection && !order.protection.ok) throw new Error(`stop or target not placed: ${order.protection.error ?? "no reason given"}`);
    const held = await until("the position", mine, (m) => m.positions.some((p) => p.side === "long"), 20_000);
    const pos = held.positions.find((p) => p.side === "long");
    if (!(pos.protectedBy?.stop || pos.stopLoss)) throw new Error("the position shows no stop");
    if (!(pos.protectedBy?.target || pos.takeProfit)) throw new Error("the position shows no target");
    const size = Number(pos.size);
    const half = must(await post("/api/trade/close", { ctx, symbol: SYMBOL, side: "long", fraction: 0.5 }), "Close half").close;
    evidence.push({ step: "close half", orderId: half.orderId });
    const after = await until("half closed", mine, (m) => { const p = m.positions.find((x) => x.side === "long"); return !p || Number(p.size) < size; }, 20_000);
    // At the smallest size, half rounds up to all of it.
    if (after.positions.length) {
      const rest = must(await post("/api/trade/close", { ctx, symbol: SYMBOL, side: "long" }), "Close").close;
      evidence.push({ step: "close", orderId: rest.orderId });
    }
    await until("flat", mine, (m) => !m.positions.length, 20_000);
    return `filled ${order.filledQty ?? order.qty} at ${order.avgPrice ?? "?"}, stop and target on the exchange, halved, closed`;
  },

  /** L-05: a limit order well below the price rests, then is cancelled. */
  async limit() {
    const quote = must(await post("/api/trade/preview", { ctx, symbol: SYMBOL, side: "long", type: "market", sizeMode: "usdt", size: USDT, leverage: 3 }), "Price read").preview;
    const step = Number(String(quote.stop ?? "").split(".")[1]?.length ?? 1);
    const price = Number((Number(quote.referencePrice) * 0.9).toFixed(Number.isFinite(step) ? Math.min(step, 2) : 1));
    const preview = must(await post("/api/trade/preview", { ctx, symbol: SYMBOL, side: "long", type: "limit", price, sizeMode: "usdt", size: USDT, leverage: 3 }), "Limit preview").preview;
    const order = must(await post("/api/trade/order", { token: preview.token }), "Limit order").order;
    evidence.push({ step: "limit order", orderId: order.orderId, price });
    const seen = await until("the resting order", mine, (m) => m.orders.some((o) => String(o.orderId) === String(order.orderId)), 20_000);
    if (!seen) throw new Error("the order did not rest");
    must(await post("/api/trade/cancel", { ctx, symbol: SYMBOL, orderId: order.orderId }), "Cancel");
    await until("the order gone", mine, (m) => !m.orders.some((o) => String(o.orderId) === String(order.orderId)), 20_000);
    return `rested at ${price}, then cancelled`;
  },

  /** L-08: an averaging bot opens a trade with its stop, then is closed, switched off and deleted. */
  async bot() {
    const made = must(await post("/api/bots/averaging/create", {
      ctx, name: "Live check",
      settings: { symbol: SYMBOL, side: "long", startWhen: "now", leverage: 3, firstOrderPct: BOT_PCT, orders: 2, activeOrders: 1,
        priceStepPct: 3, tpPct: 5, stopPct: 5, stopType: "market", cooldownSec: 600, maxTrades: 1 },
    }), "Create bot");
    const id = made.id;
    try {
      must(await post("/api/bots/averaging/update", { ctx, id, enabled: true }), "Switch the bot on");
      const read = async () => must(await get(`/api/bots/averaging?ctx=${encodeURIComponent(ctx)}`), "Bot list").bots.find((b) => b.id === id);
      await until("the bot's trade", read, (b) => b?.deal?.open === true);
      const held = await until("the bot's position with its stop", mine, (m) => m.positions.some((p) => p.side === "long" && (p.protectedBy?.stop || p.stopLoss)), 30_000);
      evidence.push({ step: "bot trade", position: held.positions.map((p) => ({ side: p.side, size: p.size, stop: p.stopLoss ?? null })) });
      must(await post("/api/bots/averaging/close", { ctx, id }), "Close the bot's trade");
      await until("the bot's trade closed", mine, (m) => !m.positions.length && !m.orders.length);
      await until("the bot's trade booked", read, (b) => b?.deal?.open !== true);
      return "opened with its stop on the exchange, closed on request";
    } finally {
      await post("/api/bots/averaging/update", { ctx, id, enabled: false });
      await post("/api/bots/averaging/delete", { ctx, id });
    }
  },

  /** L-13: a small grid rests orders on the exchange, then is stopped and deleted. */
  async grid() {
    const suggestion = must(await get(`/api/grids/suggest?ctx=${encodeURIComponent(ctx)}&symbol=${SYMBOL}`), "Grid suggestion");
    const s = suggestion.suggestion ?? suggestion.spec ?? suggestion;
    const spec = { symbol: SYMBOL, name: "Live check", lower: Number(s.lower), upper: Number(s.upper), levels: 4,
      orderQuote: Math.max(10, Math.round(USDT / 2)), leverage: 3, stopPct: 10, direction: "neutral", spacing: s.spacing ?? "arithmetic" };
    const made = must(await post("/api/grids/create", { ctx, ...spec }), "Create grid");
    const gridId = made.grid?.id ?? made.id;
    try {
      await until("the grid's orders", mine, (m) => m.orders.length >= 2);
      const { orders } = await mine();
      evidence.push({ step: "grid orders", orderIds: orders.map((o) => o.orderId) });
      must(await post("/api/grids/stop", { ctx, gridId }), "Stop grid");
      await until("the grid's orders gone and nothing held", mine, (m) => !m.orders.length && !m.positions.length);
      return `${orders.length} orders rested, stopped clean`;
    } finally {
      await post("/api/grids/stop", { ctx, gridId });
      await sleep(5000);
      await post("/api/grids/delete", { ctx, gridId });
    }
  },

  /** L-14 (first half): the Hedge bot attaches before the trade and recognises the trade it protects. */
  async hedge() {
    must(await post("/api/hedge-attach/attach", { ctx, symbol: SYMBOL }), "Start hedging");
    try {
      await placeMarket("long");
      const status = async () => must(await get(`/api/hedge-attach/status?ctx=${encodeURIComponent(ctx)}`), "Hedge status");
      const seen = await until("the hedge watching the trade", status,
        (s) => (s.hedges ?? []).some((h) => h.symbol === SYMBOL && ["watching", "hedging"].includes(h.state)));
      const h = seen.hedges.find((x) => x.symbol === SYMBOL);
      return `watching the ${h.mainSide ?? "open"} trade; steps open only after a real move against it (check by hand)`;
    } finally {
      await post("/api/hedge-attach/detach", { ctx, symbol: SYMBOL });
      await sleep(3000);
      await flatten();
    }
  },

  /**
   * L-15: Stop all bots with "close everything" closes the bots' trades and
   * nothing new opens; then Close everything (Positions) closes a hand-placed trade.
   */
  async stopall() {
    const made = must(await post("/api/bots/averaging/create", {
      ctx, name: "Live check",
      settings: { symbol: SYMBOL, side: "long", startWhen: "now", leverage: 3, firstOrderPct: BOT_PCT, orders: 2, activeOrders: 1,
        priceStepPct: 3, tpPct: 5, stopPct: 5, stopType: "market", cooldownSec: 0, maxTrades: 0 },
    }), "Create bot");
    const id = made.id;
    try {
      must(await post("/api/bots/averaging/update", { ctx, id, enabled: true }), "Switch the bot on");
      await until("the bot's position", mine, (m) => m.positions.length > 0);
      must(await post("/api/bots/stop-all", { close: true }), "Stop all bots");
      await until("the bot's trade closed", mine, (m) => !m.positions.length && !m.orders.length);
      await sleep(15_000);
      const later = await mine();
      if (later.positions.length) throw new Error("a bot opened a new trade after Stop all bots");
    } finally {
      await post("/api/bots/resume", {});
      await post("/api/bots/averaging/update", { ctx, id, enabled: false });
      await sleep(3000);
      await post("/api/bots/averaging/delete", { ctx, id });
    }
    await placeMarket("long");
    await until("the hand-placed position", mine, (m) => m.positions.length > 0, 20_000);
    must(await post("/api/trade/close-all", { ctx, confirm: true }), "Close everything");
    await until("everything closed", mine, (m) => !m.positions.length && !m.orders.length, 30_000);
    return "bots stopped and their trade closed, nothing new opened; Close everything closed a hand-placed trade";
  },
};

/* --------------------------------------------------------------------- main */

async function main() {
  const health = await get("/api/health").catch((error) => ({ ok: false, data: { error: String(error.message ?? error) } }));
  if (!health.ok) throw new Error(`The desk at ${BASE} did not answer: ${health.data?.error ?? health.status}`);
  const password = process.env.TRELLIS_LIVE_PASSWORD;
  if (password) must(await post("/api/auth/login", { password }), "Sign in");

  const listed = must(await get("/api/accounts"), "Accounts").accounts ?? [];
  const pick = WANT_ACCOUNT
    ? listed.find((a) => a.label === WANT_ACCOUNT || a.id === WANT_ACCOUNT)
    : listed.find((a) => a.active) ?? listed[0];
  if (!pick) throw new Error(WANT_ACCOUNT ? `No account called "${WANT_ACCOUNT}" is connected.` : "No account is connected. Connect one in Accounts first.");
  ctx = `${pick.id}:futures`;
  exchange = String(pick.exchange);
  kind = pick.env === "demo" || pick.kind === "demo" ? "demo" : "real";
  if (kind !== "demo" && !REAL) throw new Error(`${pick.label} trades real money. Add --real-money to run small real orders on it.`);
  const a = await account();
  console.log(`Desk ${BASE}, account "${pick.label}" (${exchange}, ${kind}), pair ${SYMBOL}, about ${USDT} USDT per order.`);
  if (!(Number(a.wallet?.equity ?? a.equity ?? 0) > 0)) throw new Error("The account shows no balance.");
  const before = await mine();
  if (before.positions.length || before.orders.length) throw new Error(`${SYMBOL} already has a position or orders on this account. Close them, or pick another pair with --symbol.`);
  results.push({ id: "L-02", step: "account", status: "PASS", note: "connected, balance read" });

  const ids = { manual: "L-04/L-06", limit: "L-05", bot: "L-08", grid: "L-13", hedge: "L-14", stopall: "L-15" };
  for (const name of ALL) {
    if (!ONLY.includes(name)) continue;
    process.stdout.write(`${ids[name].padEnd(10)} ${name} ... `);
    try {
      const note = await STEPS[name]();
      results.push({ id: ids[name], step: name, status: "PASS", note });
      console.log("PASS");
    } catch (error) {
      results.push({ id: ids[name], step: name, status: "FAIL", note: String(error?.message ?? error) });
      console.log("FAIL");
      await flatten().catch(() => undefined);
    }
  }
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`Stopped: ${error?.message ?? error}`);
}
if (results.length) {
  console.log("\nTest       Step      Result  Note");
  for (const r of results) console.log(`${r.id.padEnd(10)} ${r.step.padEnd(9)} ${r.status.padEnd(7)} ${r.note}`);
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const file = join(root, "docs", "screenshots", "live", `${new Date().toISOString().slice(0, 10)}-${exchange}-${kind}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), exchange, kind, symbol: SYMBOL, results, evidence }, null, 2) + "\n");
  console.log(`\nEvidence: ${file}`);
}
failed ||= results.some((r) => r.status === "FAIL");
process.exit(failed ? 1 : 0);
