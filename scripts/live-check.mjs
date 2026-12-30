#!/usr/bin/env node
/**
 * Live check: drives the live matrix (docs/verification/VERIFICATION.md,
 * section B) through a running desk's own API, against an account already
 * connected in the app. It never sees a key: connect the account in Accounts
 * first, then run this.
 *
 *   node scripts/live-check.mjs --url http://127.0.0.1:8790 [--account "Bybit Demo"]
 *       [--symbol BTCUSDT] [--usdt 120] [--bot-pct 1] [--only manual,limit,bot,grid,hedge,stopall]
 *       [--commit <full source commit>]
 *
 * On a server desk with a password, set TRELLIS_LIVE_PASSWORD in the
 * environment and the script signs in first.
 *
 * Run on a dedicated desk with one connected demo futures account, no positions,
 * orders, bots or Discord alerts, and no other activity during the run. Several
 * checks use desk- or account-wide controls. Real-money accounts are refused.
 *
 * It writes automated results and observed order ids to docs/screenshots/live/
 * (no keys, balances or account ids), with the manual checks and screenshots
 * marked pending. Exit code 0 means every selected step and its cleanup passed.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/* ------------------------------------------------------------------ options */

const ALL = ["manual", "limit", "bot", "grid", "hedge", "stopall"];
function options(args) {
  if (args.some((arg) => arg === "--real-money" || arg.startsWith("--real-money="))) {
    throw new Error("Real-money accounts are refused. Use a dedicated demo-only desk.");
  }
  const { values } = parseArgs({ args, options: {
    help: { type: "boolean", short: "h" }, url: { type: "string", default: "http://127.0.0.1:8790" },
    account: { type: "string" }, symbol: { type: "string", default: "BTCUSDT" }, usdt: { type: "string", default: "120" },
    "bot-pct": { type: "string", default: "1" }, only: { type: "string" }, wait: { type: "string", default: "90" },
    commit: { type: "string" },
  } });
  if (values.help) {
    console.log(`Usage: node scripts/live-check.mjs --url <desk> [--account <label>] [--symbol BTCUSDT] [--usdt 120] [--bot-pct 1] [--only ${ALL.join(",")}] [--wait 90] [--commit <full source commit>]`);
    process.exit(0);
  }
  const url = new URL(values.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use an HTTP or HTTPS desk origin without a path, credentials, query or fragment.");
  }
  const selected = values.only === undefined ? ALL : values.only.split(",").map((step) => step.trim());
  if (selected.some((step) => !ALL.includes(step))) throw new Error(`Choose checks from ${ALL.join(", ")}.`);
  if (!/^[A-Z0-9]+$/i.test(values.symbol)) throw new Error("Give a trading pair such as BTCUSDT.");
  for (const name of ["usdt", "bot-pct", "wait"]) {
    const value = Number(values[name]);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number.`);
  }
  if (values.commit !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(values.commit)) {
    throw new Error("--commit must be a full Git commit hash for the desk build.");
  }
  return { base: url.origin, account: values.account, symbol: values.symbol.toUpperCase(), usdt: Number(values.usdt),
    botPct: Number(values["bot-pct"]), only: selected, wait: Number(values.wait) * 1000, commit: values.commit };
}
const { base: BASE, account: WANT_ACCOUNT, symbol: SYMBOL, usdt: USDT, botPct: BOT_PCT, only: ONLY, wait: WAIT_MS, commit } = (() => {
  try { return options(process.argv.slice(2)); }
  catch (error) { console.error(`Stopped: ${error.message}`); process.exit(2); }
})();

/* --------------------------------------------------------------------- wire */

let cookie = "";
let interrupted = null;
let cleaning = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { interrupted = signal; });

function checkInterrupt() {
  if (interrupted && !cleaning) throw new Error(`Interrupted by ${interrupted}.`);
}
async function call(method, path, body) {
  checkInterrupt();
  const headers = { accept: "application/json", origin: BASE };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const response = await fetch(BASE + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  const set = response.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  let data = null;
  try { data = await response.json(); } catch { /* not JSON */ }
  return { status: response.status, ok: response.ok && isRecord(data) && data.ok !== false, data };
}
const get = (path) => call("GET", path);
const post = (path, body) => call("POST", path, body ?? {});

function must(result, what) {
  if (!result.ok) throw new Error(`${what}: ${result.data?.error ?? result.data?.message ?? `HTTP ${result.status}`}`);
  return result.data;
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function rows(value, what) {
  if (!Array.isArray(value) || value.some((row) => !isRecord(row))) throw new Error(`${what} could not be verified.`);
  return value;
}
function message(error) {
  return String(error?.message ?? error);
}
async function withCleanup(work, cleanup) {
  let failure;
  try { return await work(); }
  catch (error) { failure = error; throw error; }
  finally {
    cleaning = true;
    try { await cleanup(); }
    catch (error) {
      throw new Error(`${failure ? `${message(failure)} ` : ""}Cleanup failed: ${message(error)} Check Positions and My bots before retrying.`);
    } finally { cleaning = false; }
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, read, test, ms = WAIT_MS) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const observed = await read();
    if (test(observed)) return observed;
    const remaining = ms - (Date.now() - started);
    if (remaining > 0) await sleep(Math.min(3000, remaining));
  }
  throw new Error(`${what}: not seen within ${Math.round(ms / 1000)} s`);
}

/* ------------------------------------------------------------------ account */

let ctx = "";
let exchange = "";
let deskVersion = "";
const evidence = [];
const results = [];
const at = new Date().toISOString();
const runId = randomUUID();

async function demoAccount() {
  const listed = rows(must(await get("/api/accounts"), "Accounts").accounts, "The account list");
  if (listed.length !== 1) throw new Error("Use an isolated desk with exactly one connected demo futures account.");
  const [pick] = listed;
  if (WANT_ACCOUNT !== undefined && WANT_ACCOUNT !== pick.label && WANT_ACCOUNT !== pick.id) {
    throw new Error("The requested account is not the desk's only account.");
  }
  if (pick.env !== "demo" || typeof pick.id !== "string" || !pick.id || !/^[a-z0-9-]+$/.test(pick.exchange ?? "") ||
      !Array.isArray(pick.connectedMarkets) || pick.connectedMarkets.length !== 1 || pick.connectedMarkets[0] !== "futures") {
    throw new Error("The desk must have exactly one connected demo futures account. Real-money accounts are refused.");
  }
  if (ctx && (`${pick.id}:futures` !== ctx || pick.exchange !== exchange)) throw new Error("The desk account changed during the run.");
  return pick;
}

async function account() {
  const a = must(await get(`/api/trade/account?ctx=${encodeURIComponent(ctx)}&fresh=1`), "Account read").account;
  if (a?.ctx !== ctx || a.kind !== "demo" || a.exchange !== exchange) throw new Error("Could not verify the selected demo account.");
  rows(a.positions, "The complete position list");
  rows(a.orders, "The complete order list");
  return a;
}
const flat = (a) => !a.positions.length && !a.orders.length;
async function mine() {
  const a = await account();
  return {
    positions: a.positions.filter((p) => p.symbol === SYMBOL),
    orders: a.orders.filter((o) => o.symbol === SYMBOL),
  };
}
async function flatten() {
  await demoAccount();
  const a = await account();
  if (flat(a)) return;
  if ([...a.positions, ...a.orders].some((row) => row.symbol !== SYMBOL)) throw new Error("Unexpected trading activity appeared on another pair.");
  for (const p of a.positions) must(await post("/api/trade/close", { ctx, symbol: SYMBOL, side: p.side }), "Close test position");
  for (const o of (await account()).orders.filter((row) => row.symbol === SYMBOL)) {
    if (!o.orderId) throw new Error("A remaining test order has no order ID.");
    must(await post("/api/trade/cancel", { ctx, symbol: SYMBOL, orderId: o.orderId }), "Cancel test order");
  }
  await until("the entire account flat after cleanup", account, flat);
}

async function inventory({ botId, halted = false, allowTestPosition = false } = {}) {
  await demoAccount();
  const query = (forCtx) => `?ctx=${encodeURIComponent(forCtx)}`;
  const [config, safety, alerts] = await Promise.all([
    get(`/api/config${query(ctx)}`).then((result) => must(result, "Read desk settings")),
    get("/api/bots/safety").then((result) => must(result, "Read bot safety status")),
    get("/api/notify/routing").then((result) => must(result, "Read notification status")),
  ]);
  const noExistingBots = "Use an empty demo desk with no configured bots, grids or active hedges.";
  if (config.ctx !== ctx || !isRecord(config.contexts) || !isRecord(config.contexts[ctx])) {
    throw new Error("The desk contexts could not be verified.");
  }
  if (rows(config.bots, "The bot registrations").some((bot) => bot.created !== false || bot.enabled !== false)) throw new Error(noExistingBots);
  for (const [market, settings] of Object.entries(config.contexts)) {
    if (!isRecord(settings) || [settings.botSlots, settings.averagingBots, settings.manualBot].some((value) => value != null && !isRecord(value))) {
      throw new Error("A context's saved bots could not be verified.");
    }
    if (settings.manualBot || Object.values(settings.botSlots ?? {}).some((bot) => bot?.created !== false || bot?.enabled !== false) ||
        Object.keys(settings.averagingBots ?? {}).some((id) => market !== ctx || id !== botId)) throw new Error(noExistingBots);
  }
  if (botId && config.contexts[ctx].averagingBots?.[botId]?.enabled !== true) throw new Error("The running test bot could not be verified.");
  if (safety.halted !== halted) throw new Error(halted ? "The desk did not confirm bots are halted." : "The desk is already halted or its halt status is unreadable.");
  if (!Array.isArray(safety.failed) || safety.failed.length) throw new Error("The desk could not reconcile all accounts.");
  if (alerts.configured !== false) throw new Error("Use a demo desk with Discord alerts switched off.");
  if (rows(safety.openTrades, "Open bot trades").some((trade) => !botId || trade.botId !== botId || trade.ctx !== ctx || trade.kind !== "averaging" || trade.symbol !== SYMBOL) ||
      rows(safety.unmanaged, "Unmanaged positions").some((position) => position.ctx !== ctx || (allowTestPosition && position.symbol !== SYMBOL))) {
    throw new Error("The desk reports trading activity outside this check.");
  }
  for (const market of Object.keys(config.contexts)) {
    const [grids, hedge] = await Promise.all([
      get(`/api/grids${query(market)}`).then((result) => must(result, "Read grids")),
      get(`/api/hedge-attach/status${query(market)}`).then((result) => must(result, "Read hedges")),
    ]);
    if (grids.ctx !== market || hedge.ctx !== market) throw new Error("Grid or hedge status did not match its market.");
    if (rows(grids.grids, "The grid list").length || rows(hedge.hedges, "The hedge list").some((hedge) => hedge.state !== "off" || rows(hedge.steps, "Hedge steps").length)) {
      throw new Error(noExistingBots);
    }
  }
}

async function emptyDesk(settings) {
  await inventory(settings);
  const a = await account();
  if (!flat(a)) throw new Error("The entire demo account must have no open positions or orders.");
  return a;
}

async function placeMarket(side, extra = {}) {
  const preview = must(await post("/api/trade/preview", {
    ctx, symbol: SYMBOL, side, type: "market", sizeMode: "usdt", size: USDT, leverage: 3, ...extra,
  }), "Order preview").preview;
  const order = must(await post("/api/trade/order", { token: preview.token }), "Order").order;
  evidence.push({ step: "market order", orderId: order.orderId, side, qty: order.qty });
  return { preview, order };
}

async function createTestBot(cooldownSec, maxTrades) {
  const made = must(await post("/api/bots/averaging/create", {
    ctx, name: "Live check",
    settings: { symbol: SYMBOL, side: "long", startWhen: "now", leverage: 3, firstOrderPct: BOT_PCT, orders: 2, activeOrders: 1,
      priceStepPct: 3, tpPct: 5, stopPct: 5, stopType: "market", cooldownSec, maxTrades },
  }), "Create test bot");
  if (typeof made.id !== "string" || !made.id) throw new Error("The desk did not identify the test bot. Check My bots.");
  return made.id;
}

async function testBot(id) {
  const view = must(await get(`/api/bots/averaging?ctx=${encodeURIComponent(ctx)}&results=0`), "Read test bot");
  if (view.ctx !== ctx) throw new Error("The test bot's market could not be verified.");
  const bot = rows(view.bots, "The averaging bot list").find((row) => row.id === id);
  if (bot && (bot.ctx !== ctx || typeof bot.enabled !== "boolean" || (bot.deal !== null && typeof bot.deal?.open !== "boolean"))) {
    throw new Error("The test bot's status could not be verified.");
  }
  return bot;
}

async function cleanBot(id) {
  await demoAccount();
  const paused = must(await post("/api/bots/averaging/update", { ctx, id, enabled: false }), "Disable test bot");
  if (paused.enabled !== false) throw new Error("The test bot did not confirm it was disabled.");
  const bot = await testBot(id);
  if (!bot || bot.enabled !== false) throw new Error("Cannot confirm the test bot is disabled.");
  if (bot.deal?.open === true) {
    must(await post("/api/bots/averaging/close", { ctx, id }), "Close test bot's trade");
    await until("the test bot's trade booked", () => testBot(id), (observed) => observed && observed.deal?.open !== true);
  }
  await until("the account flat after the test bot", account, flat);
  must(await post("/api/bots/averaging/delete", { ctx, id }), "Delete test bot");
  if (await testBot(id)) throw new Error("The test bot is still configured.");
}

async function matchingGrid(id) {
  const view = must(await get(`/api/grids?ctx=${encodeURIComponent(ctx)}`), "Read test grid");
  if (view.ctx !== ctx) throw new Error("The grid's market could not be verified.");
  return rows(view.grids, "The grid list").find((grid) => grid.id === id);
}

async function hedges() {
  const view = must(await get(`/api/hedge-attach/status?ctx=${encodeURIComponent(ctx)}`), "Hedge status");
  if (view.ctx !== ctx) throw new Error("The hedge's market could not be verified.");
  return rows(view.hedges, "The hedge list");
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

  /** L-08, averaging only: the ready-made trend short requires a separate check. */
  async bot() {
    const id = await createTestBot(600, 1);
    return withCleanup(async () => {
      must(await post("/api/bots/averaging/update", { ctx, id, enabled: true }), "Switch the bot on");
      await until("the bot's trade", () => testBot(id), (bot) => bot?.deal?.open === true);
      const held = await until("the bot's position with its stop", mine, (m) => m.positions.some((p) => p.side === "long" && (p.protectedBy?.stop || p.stopLoss)), 30_000);
      evidence.push({ step: "bot trade", position: held.positions.map((p) => ({ side: p.side, size: p.size, stop: p.stopLoss ?? null })) });
      return "long averaging trade opened with its stop and was closed. The ready-made trend short remains a manual check";
    }, () => cleanBot(id));
  },

  /** L-13: a small grid rests orders on the exchange, then is stopped and deleted. */
  async grid() {
    const suggestion = must(await get(`/api/grids/suggest?ctx=${encodeURIComponent(ctx)}&symbol=${SYMBOL}`), "Grid suggestion");
    const s = suggestion.suggestion ?? suggestion.spec ?? suggestion;
    const spec = { symbol: SYMBOL, name: "Live check", lower: Number(s.lower), upper: Number(s.upper), levels: 4,
      orderQuote: Math.max(10, Math.round(USDT / 2)), leverage: 3, stopPct: 10, direction: "neutral", spacing: s.spacing ?? "arithmetic" };
    const made = must(await post("/api/grids/create", { ctx, ...spec }), "Create grid");
    const gridId = made.grid?.id ?? made.id;
    if (typeof gridId !== "string" || !gridId) throw new Error("The desk did not identify the test grid. Check My bots.");
    return withCleanup(async () => {
      await until("the grid's orders", mine, (m) => m.orders.length >= 2);
      const { orders } = await mine();
      evidence.push({ step: "grid orders", orderIds: orders.map((o) => o.orderId) });
      return `${orders.length} orders rested, stopped clean`;
    }, async () => {
      await demoAccount();
      const grid = await matchingGrid(gridId);
      if (!grid) throw new Error("The test grid could not be found.");
      if (!["stopping", "stopped"].includes(grid.state)) must(await post("/api/grids/stop", { ctx, gridId }), "Stop grid");
      await until("the grid stopped", () => matchingGrid(gridId), (observed) => observed?.state === "stopped");
      await until("the account flat after the grid", account, flat);
      must(await post("/api/grids/delete", { ctx, gridId }), "Delete grid");
    });
  },

  /** L-14 (first half): the Hedge bot attaches before the trade and recognises the trade it protects. */
  async hedge() {
    return withCleanup(async () => {
      must(await post("/api/hedge-attach/attach", { ctx, symbol: SYMBOL }), "Start hedging");
      await placeMarket("long");
      const seen = await until("the hedge watching the trade", hedges,
        (items) => items.some((h) => h.symbol === SYMBOL && h.mainSide && ["watching", "hedging"].includes(h.state)));
      const h = seen.find((x) => x.symbol === SYMBOL);
      return `attached and recognised the ${h.mainSide} trade. Opening a hedge leg and unwinding remain manual checks`;
    }, async () => {
      await demoAccount();
      const active = (items) => items.some((h) => h.symbol === SYMBOL && h.state !== "off");
      if (active(await hedges())) {
        must(await post("/api/hedge-attach/detach", { ctx, symbol: SYMBOL }), "Detach hedge");
        await until("the hedge off", hedges, (items) => !active(items));
      }
      await flatten();
    });
  },

  /**
   * L-15: Stop all bots with "close everything" closes the bots' trades and
   * nothing new opens; then Close everything (Positions) closes a hand-placed trade.
   */
  async stopall() {
    const id = await createTestBot(0, 0);
    await withCleanup(async () => {
      must(await post("/api/bots/averaging/update", { ctx, id, enabled: true }), "Switch the bot on");
      await until("the bot's position", mine, (m) => m.positions.some((p) => p.side === "long"));
      await inventory({ botId: id, allowTestPosition: true });
      const a = await account();
      if (a.positions.length !== 1 || a.positions[0].symbol !== SYMBOL || a.positions[0].side !== "long" || a.orders.some((o) => o.symbol !== SYMBOL)) {
        throw new Error("The account no longer holds only the test bot's trade.");
      }
      const stopped = must(await post("/api/bots/stop-all", { close: true }), "Stop all bots");
      if (stopped.halted !== true || stopped.notClosed !== 0) throw new Error("The desk did not confirm all bot trades would close.");
      await until("the bot's trade closed", account, flat);
      await sleep(15_000);
      if (!flat(await account())) throw new Error("New trading activity appeared after Stop all bots.");
    }, () => cleanBot(id));
    // If the test or cleanup failed, leave the halt alone. Resume only after the
    // test bot has been disabled, deleted and verified absent from an empty desk.
    await emptyDesk({ halted: true });
    const resumed = must(await post("/api/bots/resume", {}), "Resume the empty desk");
    if (resumed.halted !== false) throw new Error("The desk did not confirm it resumed.");
    return withCleanup(async () => {
      await placeMarket("long");
      await until("the hand-placed position", mine, (m) => m.positions.some((p) => p.side === "long"), 20_000);
      await inventory({ allowTestPosition: true });
      const a = await account();
      if (a.positions.length !== 1 || a.positions[0].symbol !== SYMBOL || a.positions[0].side !== "long" || a.orders.length) {
        throw new Error("The account no longer holds only the hand-placed test trade.");
      }
      const { closeAll } = must(await post("/api/trade/close-all", { ctx, confirm: true }), "Close everything");
      if (!Array.isArray(closeAll?.problems) || closeAll.problems.length) throw new Error("Close everything did not confirm a clean response.");
      await until("the entire account flat", account, flat, 30_000);
      return "bots stayed stopped, their trade closed, and Close everything closed a hand-placed trade";
    }, flatten);
  },
};

/* --------------------------------------------------------------------- main */

async function main() {
  const health = must(await get("/api/health"), "Desk health");
  if (typeof health.version !== "string" || !health.version.trim() || health.version === "unknown") throw new Error("The desk build version could not be verified.");
  deskVersion = health.version;
  const password = process.env.TRELLIS_LIVE_PASSWORD;
  if (password) must(await post("/api/auth/login", { password }), "Sign in");

  const pick = await demoAccount();
  ctx = `${pick.id}:futures`;
  exchange = pick.exchange;
  const a = await emptyDesk();
  if (!(Number(a.wallet?.equity ?? a.equity ?? 0) > 0)) throw new Error("The account shows no balance.");
  console.log(`Desk ${BASE}, build ${deskVersion}, account "${pick.label}" (${exchange} demo), pair ${SYMBOL}, about ${USDT} USDT per manual order.`);
  results.push({ id: "L-02", step: "account", status: "PASS", note: "connected, balance read on an isolated demo desk" });

  const ids = { manual: "L-04/L-06 (halve and close)", limit: "L-05", bot: "L-08 (averaging only)",
    grid: "L-13 (order placement and stop)", hedge: "L-14 (attachment only)", stopall: "L-15" };
  for (const name of ALL.filter((step) => ONLY.includes(step))) {
    process.stdout.write(`${ids[name]} ${name} ... `);
    try {
      const note = name === "manual" || name === "limit" ? await withCleanup(STEPS[name], flatten) : await STEPS[name]();
      // This is also the next step's preflight. The operator must keep the desk
      // dedicated to this run, and global actions have their own checks.
      await emptyDesk();
      results.push({ id: ids[name], step: name, status: "PASS", note });
      console.log("PASS");
    } catch (error) {
      results.push({ id: ids[name], step: name, status: "FAIL", note: message(error) });
      console.log("FAIL");
      throw error;
    }
  }
}

/** Remaining observations from the Demo matrix, including the manual part of a scripted row. */
function pendingManualChecks(exchange) {
  const checks = [
    ["L-06", "Move the stop and check the exchange reflects the new price."],
    ["L-08", "Observe the ready-made short and its stop above entry. Confirm averaging orders on the exchange and that Trellis books the closed trade."],
    ["L-13", "Observe a grid cell fill and cycle."],
    ["L-14", "Observe a hedge leg open and unwind."],
    ["L-16", "Restart the desk mid-deal and confirm re-adoption, no duplicate order and the same exchange stop."],
    ["LIVE-SITTING-EXTRA", "Complete the extra checks for this exchange."],
  ];
  if (exchange === "bybit") {
    checks.push(
      ["L-01", "Install and open the tested build on the owner’s computer."],
      ["L-03", "Check the withdraw-key refusal under the separately authorised live-account procedure."],
      ["L-07", "Confirm broker attribution from exchange reporting or request headers."],
      ["L-09", "Observe a strategy bot open when its rule becomes true."],
      ["L-10", "Observe Trellis accept a TradingView alert and open the deal."],
      ["L-11", "Observe the liquidation scalper start on a burst."],
      ["L-12", "Observe a warmed liquidation band trigger a deal."],
      ["L-17", "Open a position on the exchange and verify the desk lists it as unmanaged within 30 seconds."],
      ["L-18", "Verify the desk refuses to disconnect an account with a running bot."],
      ["L-19", "Verify authorised Discord alert delivery separately from the isolated run."],
      ["L-20", "Verify the server installation and password sign-in over HTTPS."],
      ["L-27", "Replay a starter over real prices and verify the 90-day result."],
      ["LIVE-SITTING-EXTRA (Manual bot)", "Observe split take profit, break-even after a partial fill and the replacement trade after reopening the same side."],
    );
  } else {
    checks.push(["L-21..L-26", "Verify the Terminal shows the selected exchange’s prices and record the matching exchange row."]);
  }
  return checks.sort(([first], [second]) => first.localeCompare(second))
    .map(([id, note]) => ({ id, status: "NOT_RUN", note }));
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`Stopped: ${message(error)}`);
}
if (results.length) {
  const status = failed ? "FAIL" : "PASS";
  const manualChecks = pendingManualChecks(exchange);
  const screenshots = { status: "NOT_RUN", files: [] };
  console.log("\nTest       Step      Result  Note");
  for (const r of results) console.log(`${r.id.padEnd(10)} ${r.step.padEnd(9)} ${r.status.padEnd(7)} ${r.note}`);
  console.log(`\nAutomated checks ${status}. ${manualChecks.length} manual checks and screenshot evidence remain pending.`);
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const file = join(root, "docs", "screenshots", "live", `${at.replace(/[:.]/g, "-")}-${exchange}-demo-${runId}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ at, exchange, kind: "demo", symbol: SYMBOL, deskVersion, sourceCommit: commit ?? null,
    selectedSteps: ONLY, status, statusScope: "automated", results, evidence, manualChecks, screenshots }, null, 2) + "\n", { flag: "wx" });
  console.log(`\nEvidence: ${file}`);
}
process.exit(failed ? 1 : 0);
