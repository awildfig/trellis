/**
 * The bot builder: settings rules, the "What this means" figures, and the
 * retired old-scalper routes (switch off and delete only) against a scratch data file.
 *
 * `node --experimental-strip-types test/bot-builder.test.mjs` from `rebuild/server`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULTS, applyDraft, orderSizes, summarise, template, validate,
} from "../src/domain/bot-builder.ts";
import { routes } from "../src/http/routes/bot-builder.ts";
import { configPatch } from "../src/http/routes/config.ts";
import { seedSettings } from "../src/state/store.ts";

const CTX = "env:futures";

function scratch(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-bot-builder-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "trellis.json");
}

function harness(t, { keys = true, account = true } = {}) {
  const dataFile = scratch(t);
  const settings = seedSettings();
  if (account) settings.accounts = [{ id: "acct", venue: "bybit", contextId: CTX, label: "Bybit demo" }];
  const deps = {
    settings,
    config: { dataFile },
    execution: { hasStoredAccountKeysForContext: () => keys },
  };
  const call = async (method, path, body) => {
    const route = routes.find((r) => r.method === method && r.path === path.split("?")[0]);
    const url = new URL(`http://desk${path}`);
    const response = await route.handle({ url, body: body === undefined ? "" : JSON.stringify(body), method }, deps);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  return { deps, call, dataFile };
}

test("the defaults are Andre's: 5% stop, 3x, 20 USDT, and they pass every rule", () => {
  assert.equal(DEFAULTS.strategy.slPct, 5);
  assert.equal(DEFAULTS.entry.leverage, 3);
  assert.equal(DEFAULTS.entry.entrySizeUsd, 20);
  assert.equal(DEFAULTS.entry.sizeType, "dollar");
  for (const preset of ["careful", "steady", "active"]) {
    const settings = template(preset);
    assert.deepEqual(validate(settings), [], preset);
    assert.equal(settings.strategy.slPct, 5, preset);
    assert.equal(settings.entry.leverage, 3, preset);
    assert.equal(settings.entry.entrySizeUsd, 20, preset);
  }
});

test("a stop is required and must sit nearer than the exchange's forced close", () => {
  const noStop = applyDraft(template(), { strategy: { slPct: 0 } });
  assert.ok(validate(noStop).some((p) => p.path === "strategy.slPct"));
  const pastForced = applyDraft(template(), { entry: { leverage: 20 }, strategy: { slPct: 6, levels: [1, 2] } });
  const problem = validate(pastForced).find((p) => p.path === "strategy.slPct");
  assert.match(problem.message, /At 20x the exchange closes the trade about 4.5%/);
});

test("averaging orders must be in order and nearer than the stop", () => {
  const beyond = applyDraft(template(), { strategy: { levels: "2, 6" } });
  assert.ok(validate(beyond).some((p) => /must be nearer than the stop/.test(p.message)));
  const unordered = applyDraft(template(), { strategy: { levels: [3, 2] } });
  assert.ok(validate(unordered).some((p) => /further than the one before/.test(p.message)));
  const count = applyDraft(template(), { strategy: { dcaNumOrders: 3 } });
  assert.ok(validate(count).some((p) => /Give 3 distances/.test(p.message)));
  const off = applyDraft(template(), { strategy: { dcaNumOrders: 0 } });
  assert.deepEqual(validate(off), []);
});

test("manual pairs are cleaned and checked", () => {
  const settings = applyDraft(template(), { entry: { pairMode: "manual", manualPairs: " btcusdt, ethusdt;btcusdt " } });
  assert.deepEqual(settings.entry.manualPairs, ["BTCUSDT", "ETHUSDT"]);
  assert.deepEqual(validate(settings), []);
  const empty = applyDraft(template(), { entry: { pairMode: "manual", manualPairs: "" } });
  assert.ok(validate(empty).some((p) => p.path === "entry.manualPairs"));
  const bad = applyDraft(template(), { entry: { pairMode: "manual", manualPairs: "BTC" } });
  assert.ok(validate(bad).some((p) => /not a pair code/.test(p.message)));
});

test("orders below the exchange minimum are refused", () => {
  const small = applyDraft(template(), { entry: { entrySizeUsd: 6 }, strategy: { firstDcaUsd: 50 } });
  assert.ok(validate(small).some((p) => /at least 5 USDT/.test(p.message)));
});

test("unknown draft fields are ignored and fixed fields cannot drift", () => {
  const settings = applyDraft(template(), { entry: { sizeType: "percent", evil: 1 }, strategy: { tpType: "trailing" } });
  assert.equal(settings.entry.sizeType, "dollar");
  assert.equal(settings.entry.evil, undefined);
  assert.equal(settings.strategy.tpType, "fixed");
});

test("the figures add up", () => {
  const settings = template();
  assert.deepEqual(orderSizes(settings), [20, 20, 20]);
  const summary = summarise(settings);
  assert.equal(summary.fullTradeUsd, 60);
  assert.equal(summary.marginPerTradeUsd, 20);
  // 60 * 5% + 60 * 0.055% * 2
  assert.equal(summary.worstLossPerTradeUsd, 3.07);
  assert.equal(summary.worstLossAllUsd, 6.13);
  assert.equal(summary.maxTrades, 2);
  assert.equal(summary.sentences.length, 4);
});

test("a fresh install has no old scalper slot created or switched on", () => {
  const settings = seedSettings();
  assert.equal(settings.contexts[CTX].botSlots.bot1.created, false);
  assert.equal(settings.contexts[CTX].botSlots.bot1.enabled, false);
  assert.deepEqual(validate(applyDraft(template(), {})), []);
});

/** An install that still has an old scalper slot from before it was retired. */
function oldSlot(deps, enabled) {
  deps.settings.contexts[CTX].botSlots.bot1 = { created: true, enabled, state: enabled ? "running" : "off", name: "Old scalper" };
}

test("making, reading or checking an old scalper slot is refused and points to Create a bot", async (t) => {
  const { call, deps } = harness(t);
  for (const [method, path, body] of [
    ["GET", `/api/bots/builder?ctx=${encodeURIComponent(CTX)}`],
    ["POST", "/api/bots/create", { ctx: CTX }],
    ["POST", "/api/bots/preflight", { ctx: CTX, settings: {} }],
  ]) {
    const result = await call(method, path, body);
    assert.equal(result.status, 410, path);
    assert.match(result.body.error, /retired.*Create a bot/, path);
  }
  assert.equal(deps.settings.contexts[CTX].botSlots.bot1.created, false);
});

test("an old slot can be switched off but never on or changed", async (t) => {
  const { call, deps, dataFile } = harness(t);
  oldSlot(deps, true);
  for (const body of [
    { id: "bot1", ctx: CTX, enabled: true },
    { id: "bot1", ctx: CTX, settings: { strategy: { tpPct: 1.2 } } },
    { id: "bot1", ctx: CTX, name: "New name" },
  ]) {
    const refused = await call("POST", "/api/bots/update", body);
    assert.equal(refused.status, 410, JSON.stringify(body));
  }
  const running = await call("POST", "/api/bots/delete", { id: "bot1", ctx: CTX });
  assert.equal(running.status, 409);
  const off = await call("POST", "/api/bots/update", { id: "bot1", ctx: CTX, enabled: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.state, "paused");
  assert.equal(deps.settings.contexts[CTX].botSlots.bot1.enabled, false);
  assert.equal(JSON.parse(readFileSync(dataFile, "utf8")).contexts[CTX].botSlots.bot1.enabled, false);
  const again = await call("POST", "/api/bots/update", { id: "bot1", ctx: CTX, enabled: true });
  assert.equal(again.status, 410);
});

test("switching off a market with no old slot says there is none", async (t) => {
  const { call } = harness(t);
  const result = await call("POST", "/api/bots/update", { id: "bot1", ctx: CTX, enabled: false });
  assert.equal(result.status, 404);
});

test("delete clears an old slot that is off", async (t) => {
  const { call, deps } = harness(t);
  oldSlot(deps, false);
  const gone = await call("POST", "/api/bots/delete", { id: "bot1", ctx: CTX });
  assert.equal(gone.status, 200);
  assert.equal(deps.settings.contexts[CTX].botSlots.bot1.created, false);
  const again = await call("POST", "/api/bots/delete", { id: "bot1", ctx: CTX });
  assert.equal(again.status, 404);
});

test("the bot and deal machines refuse moves they do not list", async () => {
  const { BOT, DEAL, step, can, botStateOf, TransitionRefused } = await import("../src/domain/lifecycle.ts");
  assert.equal(step(BOT, "none", "create"), "off");
  assert.equal(step(BOT, "off", "start"), "running");
  assert.equal(step(BOT, "running", "pause"), "paused");
  assert.throws(() => step(BOT, "running", "delete"), TransitionRefused);
  assert.throws(() => step(BOT, "none", "start"), TransitionRefused);
  assert.equal(can(BOT, "attention", "start"), false);
  assert.equal(botStateOf({ created: true, enabled: true }), "running");
  assert.equal(botStateOf({ created: true, enabled: false, state: "running" }), "off");
  assert.equal(botStateOf(undefined), "none");
  let deal = DEAL.initial;
  for (const event of ["enter", "filled", "protected", "averaged", "protected", "targetReached", "close", "done", "rest", "rest"]) deal = step(DEAL, deal, event);
  assert.equal(deal, "flat");
  assert.throws(() => step(DEAL, "flat", "close"), TransitionRefused);
});

test("a settings save cannot create, start or change the state of a bot", async (t) => {
  const { deps } = harness(t);
  oldSlot(deps, false);
  const patch = (body) => {
    const response = configPatch({ url: new URL(`http://desk/api/config?ctx=${CTX}`), body: JSON.stringify(body), method: "PATCH" }, deps.settings, deps.config);
    return { status: response.status, body: JSON.parse(response.body) };
  };
  const on = patch({ contexts: { [CTX]: { botSlots: { bot1: { enabled: true } } } } });
  assert.equal(on.status, 410);
  assert.equal(deps.settings.contexts[CTX].botSlots.bot1.enabled, false);
  assert.equal(patch({ contexts: { [CTX]: { botSlots: { bot1: { state: "running" } } } } }).status, 400);
  assert.equal(patch({ contexts: { [CTX]: { botSlots: { bot2: { created: true } } } } }).status, 400);
  assert.equal(patch({ contexts: { [CTX]: { averagingBots: { x: { enabled: true } } } } }).status, 400);
  assert.equal(patch({ contexts: { [CTX]: { botSlots: { bot1: { enabled: false } } } } }).status, 200);
});

test("a huge averaging-order count is refused without running away", () => {
  const draft = applyDraft(template(), { strategy: { dcaNumOrders: 1e9 } });
  const started = Date.now();
  assert.ok(validate(draft).some((p) => p.path === "strategy.dcaNumOrders"));
  assert.ok(Date.now() - started < 1000);
});
