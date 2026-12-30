import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const demo = { id: "account-demo", label: "Bybit Demo", exchange: "bybit", env: "demo", connectedMarkets: ["futures"] };
const ctx = `${demo.id}:futures`;
const testId = "test-averager";
const testPosition = { symbol: "BTCUSDT", side: "long", size: 1, stopLoss: 95 };

async function desk(t, change = {}) {
  const root = mkdtempSync(join(tmpdir(), "trellis-live-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const script = join(root, "scripts", "live-check.mjs");
  cpSync(new URL("../../../scripts/live-check.mjs", import.meta.url), script);
  const state = { accounts: [demo], positions: [], orders: [], envContext: {}, halted: false, bot: null, requests: [], ...change };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://test.local");
    const market = url.searchParams.get("ctx");
    let body;
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      body = JSON.parse(raw);
      state.requests.push({ path: url.pathname, body });
    }
    function json(value, status = 200) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    }
    switch (url.pathname) {
      case "/api/health": return json({ ok: true, version: "1.2.0+practice" });
      case "/api/accounts": return json({ accounts: state.accounts });
      case "/api/config": return json({ ctx: market, bots: [{ created: false, enabled: false }], contexts: {
        "env:futures": state.envContext,
        [ctx]: { averagingBots: state.bot ? { [testId]: state.bot } : {} },
      } });
      case "/api/bots/safety": return json(state.safety ?? {
        halted: state.halted, openTrades: state.bot?.deal?.open ? [{ ctx, botId: testId, kind: "averaging", symbol: "BTCUSDT" }] : [],
        unmanaged: [], failed: [],
      });
      case "/api/notify/routing": return json({ configured: state.alerts ?? false });
      case "/api/grids": return json({ ctx: market, grids: market === "env:futures" ? state.envGrids ?? [] : [] });
      case "/api/hedge-attach/status": return json({ ctx: market, hedges: state.hedges ?? [] });
      case "/api/trade/account": return json({ account: {
        ctx, exchange: state.accounts[0].exchange, kind: "demo", positions: state.positions, orders: state.orders, wallet: { equity: 1000 }, ...state.accountOverrides,
      } });
      case "/api/trade/preview":
        return state.refusePreview ? json({ ok: false, error: "test preview was refused" }, 503)
          : json({ preview: { referencePrice: 100, stop: 95, token: "test-token" } });
      case "/api/trade/order":
        state.orders = [{ orderId: "test-limit", symbol: "BTCUSDT" }];
        return json({ order: { orderId: "test-limit" } });
      case "/api/trade/cancel":
        state.orders = [];
        return json({ cancelled: true });
      case "/api/bots/averaging": return json({ ctx, bots: state.bot ? [state.bot] : [] });
      case "/api/bots/averaging/create":
        state.bot = { id: testId, ctx, enabled: false, deal: null };
        return json(state.bot);
      case "/api/bots/averaging/update":
        if (!body.enabled && state.refuseDisable) return json({ ok: false, error: "test bot could not be disabled" }, 503);
        state.bot.enabled = body.enabled;
        if (body.enabled) {
          state.positions = state.extraPosition ? [testPosition, state.extraPosition] : [testPosition];
          state.bot.deal = { open: true };
        }
        return json(state.bot);
      case "/api/bots/averaging/close":
        state.positions = state.positions.filter((position) => position.symbol !== "BTCUSDT");
        state.bot.deal = { open: false };
        return json({ state: "closing" });
      case "/api/bots/averaging/delete":
        state.bot = null;
        return json({ deleted: true });
      case "/api/bots/stop-all":
        state.halted = true;
        return json({ halted: true, notClosed: 1 });
      case "/api/bots/resume": return json({ halted: false });
      default: return json({ ok: false, error: `Unstubbed: ${url.pathname}` }, 404);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env };
  delete env.TRELLIS_LIVE_PASSWORD;
  return {
    requests: state.requests,
    run: (...args) => new Promise((resolve) => {
      execFile(process.execPath, [script, "--url", url, "--account", state.accounts[0]?.label ?? demo.label, ...args], { env, timeout: 30_000 },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    }),
    evidence() {
      const dir = join(root, "docs", "screenshots", "live");
      return readdirSync(dir).map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")));
    },
  };
}

test("fails closed before any mutation on a populated or unreadable desk", async (t) => {
  const cases = [
    ["additional live account", { accounts: [demo, { ...demo, id: "real", env: "mainnet" }] }, /exactly one connected demo/],
    ["live-only account", { accounts: [{ ...demo, env: "mainnet" }] }, /Real-money accounts are refused/],
    ["position on a different symbol", { positions: [{ symbol: "ETHUSDT", side: "long", size: 1 }] }, /entire demo account/],
    ["order on a different symbol", { orders: [{ symbol: "ETHUSDT", orderId: "existing" }] }, /entire demo account/],
    ["unreadable order inventory", { accountOverrides: { orders: null } }, /complete order list could not be verified/],
    ["paused Manual bot in another context", { envContext: { manualBot: { enabled: false } } }, /no configured bots/],
    ["stored grid in another context", { envGrids: [{ id: "grid", state: "stopped" }] }, /no configured bots/],
    ["active hedge", { hedges: [{ symbol: "ETHUSDT", state: "watching", steps: [] }] }, /no configured bots/],
    ["unreadable bot status", { safety: { halted: false, openTrades: [], unmanaged: [] } }, /could not reconcile/],
    ["saved Discord alerts", { alerts: true }, /Discord alerts switched off/],
  ];
  await Promise.all(cases.map(([name, change, error]) => t.test(name, async (subtest) => {
    const stub = await desk(subtest, change);
    const result = await stub.run();
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, error);
    assert.deepEqual(stub.requests, []);
  })));
});

test("rejects real-money and invalid check selection before trading", async (t) => {
  const stub = await desk(t);
  const real = await stub.run("--real-money");
  assert.equal(real.code, 2);
  assert.match(real.stderr, /Real-money accounts are refused/);
  const unknown = await stub.run("--only", "typo");
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Choose checks/);
  assert.deepEqual(stub.requests, []);
});

test("detects another pair immediately before Stop all and never resumes after a failed check", async (t) => {
  const stub = await desk(t, { extraPosition: { symbol: "ETHUSDT", side: "long", size: 1 } });
  const result = await stub.run("--only", "stopall", "--wait", "0.01");
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /only the test bot's trade/);
  assert.match(result.stderr, /Cleanup failed/);
  assert.deepEqual(stub.requests.map(({ path, body }) => [path, body.enabled]), [
    ["/api/bots/averaging/create", undefined], ["/api/bots/averaging/update", true],
    ["/api/bots/averaging/update", false], ["/api/bots/averaging/close", undefined],
  ]);
});

test("does not resume or send another order after Stop all or its cleanup fails", async (t) => {
  const stub = await desk(t, { refuseDisable: true });
  const result = await stub.run("--only", "stopall");
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /did not confirm all bot trades would close/);
  assert.match(result.stderr, /Cleanup failed: Disable test bot/);
  assert.deepEqual(stub.requests.map(({ path, body }) => [path, body.enabled]), [
    ["/api/bots/averaging/create", undefined], ["/api/bots/averaging/update", true],
    ["/api/bots/stop-all", undefined], ["/api/bots/averaging/update", false],
  ]);
  assert.equal(stub.evidence()[0].status, "FAIL");
});

test("does not attempt later checks after the first failed step", async (t) => {
  const stub = await desk(t, { refusePreview: true });
  const result = await stub.run("--only", "manual,limit");
  assert.equal(result.code, 1, result.stderr);
  assert.deepEqual(stub.requests.map(({ path }) => path), ["/api/trade/preview"]);
  const report = stub.evidence()[0];
  assert.deepEqual(report.results.map(({ step }) => step), ["account", "manual"]);
  assert.equal(report.manualChecks.find(({ id }) => id === "L-16").status, "NOT_RUN");
});

test("keeps same-day attempts and records the reported version and scope of each", async (t) => {
  const stub = await desk(t);
  const commit = "a".repeat(40);
  const limit = await stub.run("--only", "limit");
  assert.equal(limit.code, 0, limit.stderr);
  const bot = await stub.run("--only", "bot", "--commit", commit);
  assert.equal(bot.code, 0, bot.stderr);
  const evidence = stub.evidence();
  assert.equal(evidence.length, 2);
  assert.ok(evidence.every((report) => report.deskVersion === "1.2.0+practice" && report.status === "PASS"));
  const botReport = evidence.find((report) => report.selectedSteps[0] === "bot");
  assert.equal(botReport.sourceCommit, commit);
  assert.equal(botReport.results[1].id, "L-08 (averaging only)");
  assert.equal(botReport.statusScope, "automated");
  assert.ok(botReport.manualChecks.every(({ status }) => status === "NOT_RUN"));
  const pending = Object.fromEntries(botReport.manualChecks.map(({ id, note }) => [id, note]));
  assert.match(pending["L-08"], /ready-made short/);
  assert.match(pending["L-16"], /Restart.*no duplicate order/);
  assert.match(pending["LIVE-SITTING-EXTRA (Manual bot)"], /split take profit/);
  assert.deepEqual(botReport.screenshots, { status: "NOT_RUN", files: [] });
  assert.match(bot.stdout, /manual checks and screenshot evidence remain pending/);
});

test("another exchange reports its own manual row and the restart check", async (t) => {
  const stub = await desk(t, { accounts: [{ ...demo, label: "Binance Demo", exchange: "binance" }] });
  const result = await stub.run("--only", "limit");
  assert.equal(result.code, 0, result.stderr);
  const report = stub.evidence()[0];
  assert.equal(report.exchange, "binance");
  const pending = report.manualChecks.map(({ id }) => id);
  assert.ok(pending.includes("L-16"));
  assert.ok(pending.includes("L-21..L-26"));
  assert.ok(!pending.includes("LIVE-SITTING-EXTRA (Manual bot)"));
});
