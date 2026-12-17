/**
 * G3: an order placed, acknowledged and reconciled through the rebuilt server.
 *
 * What makes this different from `execution.test.mjs`: that file constructs an
 * adapter by hand and hands it a base URL, which proves the wire and nothing
 * about the product. This file boots `src/server.ts` as its own process, points
 * it at the fake venue through the host overrides an operator actually uses
 * (`CURRENTS_<VENUE>_REST`, spec/execution.md 4.1), gives it an account through
 * the key store at `CURRENTS_ACCOUNTS` sealed with `CURRENTS_SECRET`
 * (spec/accounts.md), and then drives `POST /api/terminal/order/plan` and
 * `POST /api/terminal/order` over HTTP. Nothing here calls an adapter.
 *
 * Five things are proven, in the order the ticket meets them:
 *
 *   1. boot: the server answers, and it is reaching the fake venue and not a
 *      real exchange (every host override points at the harness);
 *   2. plan: the size is restated in the venue's own number policy before
 *      anything is sent, and this file asserts that the plan's text is the text
 *      the venue received;
 *   3. send: an acknowledgement, then one read back. The order id in the
 *      acknowledgement is found in the venue's own ledger, so the id is not
 *      taken on trust;
 *   4. refusal: a venue that rejects is a 502, no position is opened, and the
 *      submit hold is cleared (a definite "no" frees the id);
 *   5. lost acknowledgement: a venue that books the order and never answers is
 *      resolved by the client id, not by sending a second order; a venue that
 *      never booked it leaves the submit held and the next attempt refused.
 *
 * Run it from a clean shell:
 *
 *   node --experimental-strip-types rebuild/server/test/execution-lifecycle.test.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { DEFAULT_CREDENTIALS, startFakeVenue, triggerBinanceProtection } from "../../../harness/fake-venue/server.mjs";
import { heldSubmit, holdSubmit, releaseSubmit, resetHolds } from "../src/execution/holds.ts";
import { AccountStore, NO_SECRET, UNREADABLE_KEY, sealCredential } from "../src/state/account-store.ts";

test("a late response cannot clear a newer hold even when the client order ID is reused", (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-held-order-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "desk.json");
  const slot = "env|ticket|BTCUSDT";
  const order = { slot, clientId: "first", symbol: "BTCUSDT", kind: "mo", at: Date.now() };
  const first = holdSubmit(path, order);
  releaseSubmit(path, first);
  const second = holdSubmit(path, order);
  assert.notEqual(first.token, second.token);
  releaseSubmit(path, first);
  resetHolds();
  assert.deepEqual(heldSubmit(path, slot), second);
  releaseSubmit(path, second);
  assert.equal(heldSubmit(path, slot), null);
});

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "src", "server.ts");
const SECRET = "g3-harness-secret";
const TIMEOUT_MS = 1_000; // the caller's budget; the adapter gets +5000 (spec 8.7)

let venue;
let venueUrl;
const boots = [];
const roots = [];

/** A free port, taken and released, so the child can bind one specific number. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function tempRoot(label) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `cd-g3-${label}-`)));
  roots.push(dir);
  return dir;
}

/** Seal a one-account key store the way `POST /api/accounts` writes one. */
function writeAccountStore(path, { id, venueId, secret = SECRET }) {
  const salt = randomBytes(16).toString("hex");
  const file = {
    salt,
    activeId: id,
    accounts: [
      {
        id,
        exchange: venueId,
        label: `Fake ${venueId}`,
        markets: ["futures"],
        apiKeyEnc: sealCredential(secret, salt, DEFAULT_CREDENTIALS.apiKey),
        apiSecretEnc: sealCredential(secret, salt, DEFAULT_CREDENTIALS.apiSecret),
        apiPassphraseEnc: sealCredential(secret, salt, DEFAULT_CREDENTIALS.passphrase),
      },
    ],
  };
  // Written through the store's own primitive, so the test seals and writes the
  // same way the product will.
  new AccountStore({ path, secret }).write(file);
  return file;
}

async function waitForHealth(base, child, logs) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited (${child.exitCode})\n${logs.join("")}`);
    }
    try {
      const answer = await fetch(`${base}/api/health`);
      if (answer.status === 200) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`server did not answer /api/health\n${logs.join("")}`);
}

/**
 * Boot the rebuilt server against the fake venue.
 *
 * Every venue host is overridden, not just the one this boot trades, so a route
 * that reached a real exchange by accident would show up as a fake-venue request
 * rather than as a live one.
 */
async function boot(label, venueId, { root = tempRoot(label), host = venueUrl } = {}) {
  const dataFile = join(root, "desk.json");
  const accountsFile = join(root, "accounts.json");
  if (!existsSync(accountsFile)) writeAccountStore(accountsFile, { id: "env", venueId });
  const port = await freePort();
  const logs = [];
  const child = spawn(process.execPath, ["--experimental-strip-types", SERVER], {
    cwd: join(here, ".."),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CURRENTS_DATA: dataFile,
      CURRENTS_ACCOUNTS: accountsFile,
      CURRENTS_SECRET: SECRET,
      CURRENTS_BINANCE_REST: host,
      CURRENTS_BITGET_REST: host,
      CURRENTS_BITUNIX_REST: host,
      CURRENTS_WEEX_REST: host,
      CURRENTS_BLOFIN_REST: host,
      CURRENTS_ASTER_REST: host,
      CURRENTS_ORDER_TIMEOUT_MS: String(TIMEOUT_MS),
      CURRENTS_TICK_MS: "",
      CURRENTS_UNIVERSE: "0",
      CURRENTS_BANDS: "0",
      // No decision core on this box: the engine is not what this gate measures,
      // and a spawn failure is logged rather than fatal (src/server.ts).
      CURRENTS_ENGINE_BIN: join(root, "no-such-core"),
      CURRENTS_ENGINE_MAX_RESTARTS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  const base = `http://127.0.0.1:${port}`;
  const booted = {
    base,
    dataFile,
    root,
    logs,
    close: async () => {
      child.kill();
      await new Promise((done) => {
        if (child.exitCode !== null) return done();
        child.once("exit", done);
        setTimeout(done, 2_000);
      });
    },
  };
  boots.push(booted);
  await waitForHealth(base, child, logs);
  return booted;
}

/** One ticket request, exactly what the console posts. */
async function post(server, path, body) {
  const answer = await fetch(`${server.base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await answer.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: answer.status, json, text };
}

/** Arm the fake venue's next placement: hold the answer, optionally lose the order. */
async function armHold({ delayMs, record }, host = venueUrl) {
  const answer = await fetch(`${host}/__hold-next`, {
    method: "POST",
    body: JSON.stringify({ venue: "binance", delayMs, record }),
  });
  assert.equal(answer.status, 200);
}

function ordersWith(clientId) {
  return [...venue.state.orders.values()].filter((order) => order.clientId === clientId);
}

function holdsOnDisk(server) {
  const path = join(dirname(server.dataFile), "pending-submits.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).submits ?? {} : {};
}

before(async () => {
  venue = await startFakeVenue();
  venueUrl = venue.url;
});

describe("Binance protection through the booted terminal", () => {
  const algoPath = "/fapi/v1/algoOrder";
  const ticketPath = "/api/terminal/order";
  let venue;

  before(async () => { venue = await startFakeVenue(); });
  after(async () => { await venue.close(); });

  function bootProtection(label, venueId = "binance", root) {
    return boot(label, venueId, { root, host: venue.url });
  }

  function algoRequests(method, clientId) {
    return venue.state.requests.filter((request) => request.method === method && request.path === algoPath &&
      matchesAlgo(new URLSearchParams(request.query), clientId));
  }

  function matchesAlgo(params, clientId) {
    const order = venue.state.algoOrders.get(clientId);
    return params.get("clientAlgoId") === clientId ||
      (order !== undefined && params.get("algoId") === String(order.algoId));
  }

  async function protectiveTicket(server, kind = "stop-loss", positionSide = "long", qty = 0.01) {
    const isRising = (positionSide === "long") === (kind === "take-profit");
    const draft = {
      ctx: "env:futures", symbol: "BTCUSDT", type: "market", qty, positionSide,
      side: positionSide === "long" ? "sell" : "buy",
      protection: { kind, triggerPrice: isRising ? 120_000 : 10_000 },
    };
    const preview = await post(server, ticketPath + "/plan", draft);
    assert.equal(preview.status, 200, preview.text);
    const { confirmation, ...protection } = preview.json.plan.protection;
    assert.match(confirmation, /^[a-zA-Z0-9_-]{43}$/);
    assert.deepEqual(protection, {
      ...draft.protection, wireTriggerPrice: String(draft.protection.triggerPrice), closePosition: true,
    });
    assert.equal(preview.json.plan.wireQty, null);
    return { ...draft, clientId: preview.json.plan.clientId, confirmQty: preview.json.plan.qty,
      confirmTriggerPrice: preview.json.plan.protection.triggerPrice, confirmClosePosition: true, confirmProtection: confirmation };
  }

  async function inspect(server, ticket, method = "GET", changes = {}) {
    const query = new URLSearchParams({
      ctx: ticket.ctx, symbol: ticket.symbol, positionSide: ticket.positionSide,
      kind: ticket.protection.kind, clientId: ticket.clientId, ...changes,
    });
    const reply = await fetch(`${server.base}${ticketPath}/protection?${query}`, { method });
    return { status: reply.status, json: await reply.json() };
  }

  beforeEach(() => {
    venue.state.marks.set("BTCUSDT", 65_000);
    venue.state.positions.set("binance|BTCUSDT|long", { size: 0.01, notional: 650 });
    venue.state.positions.set("binance|BTCUSDT|short", { size: 0.01, notional: 650 });
  });

  afterEach(() => {
    venue.state.afterAlgoRequest = null;
    venue.state.afterBinanceOrderRead = null;
    venue.state.nextPlacement = null;
  });

  function ledgerProgress(server, ticket) {
    const ledger = JSON.parse(readFileSync(join(server.root, "protective-orders.json"), "utf8"));
    return Object.values(ledger.entries).find(({ intent }) => intent.clientId === ticket.clientId).progress;
  }

  function recoveryRequests(start, exactId) {
    const requests = venue.state.requests.slice(start);
    const childReads = requests.filter(({ method, path }) => method === "GET" && path === "/fapi/v1/order");
    for (const { query } of childReads) {
      const params = new URLSearchParams(query);
      assert.equal(params.get("symbol"), "BTCUSDT");
      assert.equal(params.get("orderId"), exactId);
      assert.equal(params.has("origClientOrderId"), false);
    }
    const posts = requests.filter(({ method }) => method === "POST").length;
    const deletes = requests.filter(({ method }) => method === "DELETE").length;
    assert.equal(posts, 0, "venue POST during recovery");
    assert.equal(deletes, 0, "venue DELETE during recovery");
    return { childReads: childReads.length, posts, deletes };
  }

  test("places both protection kinds and releases the slot after a confirmed cancellation at the venue", async () => {
    const server = await bootProtection("protection-owned");
    const stop = await protectiveTicket(server);
    const take = await protectiveTicket(server, "take-profit");
    const shortStop = await protectiveTicket(server, "stop-loss", "short");
    const noConfirmation = await post(server, ticketPath, { ...stop, confirmClosePosition: false });
    assert.equal(noConfirmation.status, 400);
    assert.equal((await post(server, ticketPath, { ...stop, confirmTriggerPrice: 10001 })).status, 409);
    const changedIntent = await post(server, ticketPath, {
      ...stop, side: "buy", positionSide: "short", protection: { ...stop.protection, kind: "take-profit" },
    });
    assert.equal(changedIntent.status, 409);
    assert.match(changedIntent.json.error, /does not match this preview/);
    assert.equal(algoRequests("POST", stop.clientId).length, 0);
    for (const ticket of [stop, take, shortStop]) {
      const submitted = await post(server, ticketPath, ticket);
      assert.equal(submitted.status, 200, submitted.text);
      const proof = await inspect(server, ticket);
      assert.equal(proof.status, 200, JSON.stringify(proof.json));
      assert.equal(proof.json.algoId, submitted.json.orderId);
      assert.equal(proof.json.state.status, "resting");
      assert.equal(proof.json.cancellable, false);
      const [request] = algoRequests("POST", ticket.clientId);
      assert.equal(algoRequests("POST", ticket.clientId).length, 1);
      const params = new URLSearchParams(request.query);
      assert.equal(params.get("type"), ticket.protection.kind === "stop-loss" ? "STOP_MARKET" : "TAKE_PROFIT_MARKET");
      assert.equal(params.get("positionSide"), ticket.positionSide.toUpperCase());
      assert.equal(params.get("side"), ticket.side.toUpperCase());
      assert.equal(params.get("closePosition"), "true");
      assert.equal(params.has("quantity") || params.has("reduceOnly"), false);
      assert.equal(request.signatureRefused, undefined);
    }

    assert.equal((await inspect(server, stop, "DELETE", { kind: "take-profit" })).status, 404);
    assert.equal((await inspect(server, stop, "DELETE", { positionSide: "short" })).status, 404);
    assert.equal(algoRequests("DELETE", stop.clientId).length, 0);
    const held = await inspect(server, stop, "DELETE");
    assert.equal(held.status, 409);
    assert.equal(held.json.held, true);
    assert.equal(venue.state.algoOrders.get(stop.clientId).algoStatus, "NEW");
    venue.state.algoOrders.get(stop.clientId).algoStatus = "CANCELED";
    const cancelled = await inspect(server, stop);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.json.state, {
      status: "gone", filledBase: 0, filledQuote: 0, avgPrice: 0, filledBaseStated: true,
    });
    assert.equal((await inspect(server, take)).json.state.status, "resting");
    assert.equal((await inspect(server, shortStop)).json.state.status, "resting");
    assert.equal((await inspect(server, stop, "DELETE")).status, 200);
    const replacement = await protectiveTicket(server);
    assert.equal((await post(server, ticketPath, replacement)).status, 200);
    assert.equal((await post(server, ticketPath, stop)).json.order.status, "gone");
    assert.equal(algoRequests("POST", stop.clientId).length, 1);
    assert.equal(algoRequests("DELETE", stop.clientId).length, 0);
    assert.equal((await inspect(server, replacement)).json.state.status, "resting");
  });

  test("reads the triggered child and preserves a partial fill through terminal reconciliation", async () => {
    const server = await bootProtection("protection-child");
    const ticket = await protectiveTicket(server);
    const submitted = await post(server, ticketPath, ticket);
    assert.equal(submitted.status, 200, submitted.text);
    const child = triggerBinanceProtection(venue.state, ticket.clientId, 0.004);
    const algo = venue.state.algoOrders.get(ticket.clientId);
    algo.actualOrderId = "";
    assert.equal((await inspect(server, ticket)).json.held, true);
    algo.actualOrderId = child.id;
    const partial = await inspect(server, ticket);
    assert.equal(partial.status, 200);
    assert.equal(partial.json.algoId, submitted.json.orderId);
    assert.equal(partial.json.childOrderId, child.id);
    assert.equal(partial.json.state.status, "partial");
    assert.equal(partial.json.state.filledBase, 0.004);
    assert.equal(partial.json.state.filledQuote, 40);
    assert.equal(partial.json.cancellable, false);
    assert.equal((await inspect(server, ticket, "DELETE")).status, 409);
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);

    algo.algoStatus = "EXPIRED";
    algo.actualOrderId = "";
    assert.equal((await inspect(server, ticket)).json.held, true);
    algo.actualOrderId = child.id;
    child.state = "cancelled";
    const terminal = await inspect(server, ticket);
    assert.equal(terminal.status, 200);
    assert.equal(terminal.json.state.status, "gone");
    assert.equal(terminal.json.state.filledBase, 0.004);
    assert.equal(terminal.json.state.filledQuote, 40);
  });

  test("recovers the saved 64-bit Binance child after parent expiry and persists its terminal fill", async (t) => {
    const server = await bootProtection("protection-retained-child");
    const ticket = await protectiveTicket(server);
    const sibling = await protectiveTicket(server, "take-profit");
    for (const intent of [ticket, sibling]) {
      assert.equal((await post(server, ticketPath, intent)).status, 200);
    }
    const siblingBefore = ledgerProgress(server, sibling);
    const child = triggerBinanceProtection(venue.state, ticket.clientId, 0.004);
    const exact = "9223372036854775807";
    venue.state.orders.delete(child.id);
    child.id = exact;
    venue.state.orders.set(exact, child);
    venue.state.algoOrders.get(ticket.clientId).actualOrderId = exact;
    venue.state.afterAlgoRequest = (method, params, answer) =>
      method === "GET" && params.get("clientAlgoId") === ticket.clientId && answer.status === 200
        ? { ...answer, body: { ...answer.body, actualOrderId: JSON.rawJSON(exact) } }
        : answer;
    venue.state.afterBinanceOrderRead = (params, answer) =>
      params.get("orderId") === exact && answer.status === 200
        ? { ...answer, body: { ...answer.body, orderId: JSON.rawJSON(exact) } }
        : answer;

    const linked = await inspect(server, ticket);
    assert.equal(linked.status, 200);
    assert.equal(linked.json.childOrderId, exact);
    assert.equal(linked.json.state.filledBase, 0.004);
    assert.equal(Object.hasOwn(linked.json, "childAmounts"), false);
    assert.deepEqual(ledgerProgress(server, ticket), {
      phase: "owned",
      receipt: { algoId: linked.json.algoId, childOrderId: exact, state: linked.json.state, cancellable: false,
        childAmounts: { originalBase: "0.01", executedBase: "0.004", executedQuote: "40" } },
    });

    venue.state.algoOrders.delete(ticket.clientId);
    await server.close();
    const start = venue.state.requests.length;
    const restarted = await bootProtection("protection-retained-child-restart", "binance", server.root);
    const live = await inspect(restarted, ticket);
    assert.deepEqual(live, linked);
    const cancellation = await inspect(restarted, ticket, "DELETE");
    assert.equal(cancellation.status, 409);
    assert.equal(cancellation.json.held, true);
    const replacement = await protectiveTicket(restarted, "stop-loss", "long", 0.003);
    const blocked = await post(restarted, ticketPath, replacement);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.held, true);

    child.state = "cancelled";
    child.filledBase = 0.007;
    child.filledQuote = 70;
    venue.state.positions.set("binance|BTCUSDT|long", { size: 0.003, notional: 195 });
    const terminal = await inspect(restarted, ticket);
    assert.equal(terminal.status, 200);
    assert.equal(terminal.json.algoId, linked.json.algoId);
    assert.equal(terminal.json.childOrderId, exact);
    assert.equal(terminal.json.state.status, "gone");
    assert.equal(terminal.json.state.filledBase, 0.007);
    assert.equal(terminal.json.state.filledQuote, 70);
    assert.equal(terminal.json.cancellable, false);
    assert.deepEqual(ledgerProgress(restarted, ticket), {
      phase: "settled",
      receipt: { algoId: linked.json.algoId, childOrderId: exact, state: terminal.json.state, cancellable: false,
        childAmounts: { originalBase: "0.01", executedBase: "0.007", executedQuote: "70" } },
    });
    assert.deepEqual(ledgerProgress(restarted, sibling), siblingBefore);
    assert.ok(algoRequests("GET", ticket.clientId).some(({ status }) => status === 400));

    await restarted.close();
    const reopened = await bootProtection("protection-retained-child-settled", "binance", server.root);
    const readsBefore = venue.state.requests.length;
    assert.deepEqual(await inspect(reopened, ticket), terminal);
    assert.equal(venue.state.requests.length, readsBefore);
    const recovery = recoveryRequests(start, exact);
    assert.equal(recovery.childReads, 3);
    t.diagnostic(JSON.stringify({ ...recovery, exactChildId: exact, live: live.json.state, terminal: terminal.json.state }));

    // A new, explicitly confirmed order can use the slot after persisted settlement.
    const fresh = await protectiveTicket(reopened, "stop-loss", "long", 0.003);
    assert.equal((await post(reopened, ticketPath, fresh)).status, 200);
    assert.equal(algoRequests("POST", fresh.clientId).length, 1);
    assert.deepEqual(ledgerProgress(reopened, sibling), siblingBefore);
  });

  for (const parentMissing of [false, true]) {
    const path = parentMissing ? "retained child after restart" : "parent-linked child";
    const cases = [
      {
        status: "CANCELED", validQty: "0.0070", validQuote: "70", terminal: "gone",
        invalid: [
          { executedQty: "0.012", cumQuote: "120" },
          { executedQty: JSON.rawJSON("0.0100000000000000001"), cumQuote: "100" },
          { executedQty: JSON.rawJSON("0.0039999999999999999"), cumQuote: "40" },
          { executedQty: "0.004", cumQuote: JSON.rawJSON("39.99999999999999999") },
          { origQty: JSON.rawJSON("0.0100000000000000001"), executedQty: "0.007", cumQuote: "70" },
          { origQty: undefined, executedQty: "0.007", cumQuote: "70" },
          { origQty: "0", executedQty: "0.007", cumQuote: "70" },
          { origQty: "Infinity", executedQty: "0.007", cumQuote: "70" },
        ],
      },
      {
        status: "FILLED", validQty: "0.010000", validQuote: "100", terminal: "filled",
        invalid: [
          { executedQty: "0.006", cumQuote: "60" },
          { executedQty: "0.0099999999999999999", cumQuote: "100" },
          { origQty: "0.006", executedQty: "0.006", cumQuote: "60" },
        ],
      },
    ];
    for (const { status, validQty, validQuote, terminal, invalid } of cases) {
      test(`validates ${status} terminal quantities for a ${path}`, async (t) => {
        let server = await bootProtection("protection-terminal-quantities");
        const ticket = await protectiveTicket(server);
        assert.equal((await post(server, ticketPath, ticket)).status, 200);
        const child = triggerBinanceProtection(venue.state, ticket.clientId, 0.004);
        const linked = await inspect(server, ticket);
        assert.equal(linked.status, 200);
        assert.equal(linked.json.state.filledBase, 0.004);
        assert.equal(linked.json.state.orderQty, 0.010);
        const before = ledgerProgress(server, ticket);
        if (parentMissing) {
          venue.state.algoOrders.delete(ticket.clientId);
          await server.close();
          server = await bootProtection("protection-terminal-quantities-restart", "binance", server.root);
        }
        const start = venue.state.requests.length;
        function setTerminal(fields) {
          venue.state.afterBinanceOrderRead = (params, answer) =>
            params.get("orderId") === child.id && answer.status === 200
              ? { ...answer, body: { ...answer.body, status, origQty: "0.010", ...fields } }
              : answer;
        }

        for (const fields of invalid) {
          setTerminal(fields);
          const held = await inspect(server, ticket);
          const progress = ledgerProgress(server, ticket);
          t.diagnostic(JSON.stringify({ path, status, wire: fields, http: held.status, held: held.json.held,
            phase: progress.phase, filledBase: progress.receipt.state.filledBase }));
          assert.equal(held.status, 502);
          assert.equal(held.json.held, true);
          assert.deepEqual(progress, before);
        }
        const replacement = await protectiveTicket(server, "stop-loss", "long", 0.006);
        const blocked = await post(server, ticketPath, replacement);
        assert.equal(blocked.status, 409);
        assert.equal(blocked.json.held, true);

        setTerminal({ origQty: "0.0100000", executedQty: validQty, cumQuote: validQuote });
        const settled = await inspect(server, ticket);
        assert.equal(settled.status, 200);
        assert.equal(settled.json.state.status, terminal);
        assert.equal(settled.json.state.filledBase, Number(validQty));
        assert.equal(settled.json.state.filledQuote, Number(validQuote));
        assert.equal(ledgerProgress(server, ticket).phase, "settled");
        assert.deepEqual(ledgerProgress(server, ticket).receipt.state, settled.json.state);
        const parents = venue.state.requests.slice(start).filter(({ path, method }) => path === algoPath && method === "GET");
        assert.equal(parents.length, invalid.length + 1);
        assert.ok(parents.every((request) => request.status === (parentMissing ? 400 : 200)));
        const wire = recoveryRequests(start, child.id);
        assert.equal(wire.childReads, invalid.length + 1);
        t.diagnostic(JSON.stringify({ path, status, parentHttp: parents[0].status, ...wire, state: settled.json.state }));
      });
    }
  }

  test("holds terminal-only legacy child receipts until exact amounts can be verified on an active read", async () => {
    const initial = await bootProtection("protection-legacy-child");
    const ticket = await protectiveTicket(initial);
    assert.equal((await post(initial, ticketPath, ticket)).status, 200);
    const child = triggerBinanceProtection(venue.state, ticket.clientId, 0.004);
    assert.equal((await inspect(initial, ticket)).status, 200);
    await initial.close();

    const ledgerPath = join(initial.root, "protective-orders.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    const { progress } = Object.values(ledger.entries).find(({ intent }) => intent.clientId === ticket.clientId);
    delete progress.receipt.childAmounts;
    writeFileSync(ledgerPath, JSON.stringify(ledger));
    venue.state.algoOrders.delete(ticket.clientId);

    const server = await bootProtection("protection-legacy-child-restart", "binance", initial.root);
    const start = venue.state.requests.length;
    child.state = "cancelled";
    const held = await inspect(server, ticket);
    assert.equal(held.status, 502);
    assert.equal(held.json.held, true);
    assert.deepEqual(ledgerProgress(server, ticket), progress);

    child.state = "partial";
    assert.equal((await inspect(server, ticket)).status, 200);
    assert.equal(ledgerProgress(server, ticket).receipt.childAmounts.executedBase, "0.004");
    child.state = "cancelled";
    assert.equal((await inspect(server, ticket)).json.state?.status, "gone");
    assert.equal(ledgerProgress(server, ticket).phase, "settled");
    assert.equal(recoveryRequests(start, child.id).childReads, 3);
  });

  test("keeps a Binance child link and prior fills when later history is inconclusive", async (t) => {
    const server = await bootProtection("protection-retained-child-holds");
    const ticket = await protectiveTicket(server);
    assert.equal((await post(server, ticketPath, ticket)).status, 200);
    const child = triggerBinanceProtection(venue.state, ticket.clientId, 0.004);
    assert.equal((await inspect(server, ticket)).json.state.filledBase, 0.004);
    const before = ledgerProgress(server, ticket);
    const parent = venue.state.algoOrders.get(ticket.clientId);
    venue.state.algoOrders.delete(ticket.clientId);
    await server.close();
    const restarted = await bootProtection("protection-retained-child-holds-restart", "binance", server.root);
    const start = venue.state.requests.length;

    function overrideChild(fields) {
      venue.state.afterBinanceOrderRead = (params, answer) =>
        params.get("orderId") === child.id && answer.status === 200
          ? { ...answer, body: { ...answer.body, status: "CANCELED", ...fields } }
          : answer;
    }

    const childCases = [
      ["wrong exact order ID", { orderId: String(Number(child.id) + 1) }],
      ["wrong symbol", { symbol: "ETHUSDT" }],
      ["wrong closing side", { side: "BUY" }],
      ["wrong hedge leg", { positionSide: "SHORT" }],
      ["unknown status", { status: "UNKNOWN" }],
      ["missing cumulative base", { executedQty: undefined }],
      ["missing cumulative quote", { cumQuote: undefined }],
      ["inconsistent cumulative fills", { cumQuote: "0" }],
      ["base fill regressed", { executedQty: "0.003" }],
      ["quote fill regressed", { cumQuote: "39" }],
    ];
    for (const [name, fields] of childCases) {
      await t.test(name, async () => {
        overrideChild(fields);
        const result = await inspect(restarted, ticket);
        assert.equal(result.status, 502);
        assert.equal(result.json.held, true);
        assert.deepEqual(ledgerProgress(restarted, ticket), before);
      });
    }

    venue.state.afterBinanceOrderRead = null;
    venue.state.orders.delete(child.id);
    const missing = await inspect(restarted, ticket);
    assert.equal(missing.status, 502);
    assert.equal(missing.json.held, true);
    assert.deepEqual(ledgerProgress(restarted, ticket), before);
    assert.equal((await post(restarted, ticketPath,
      await protectiveTicket(restarted, "stop-loss", "long", 0.006))).status, 409);
    assert.equal(recoveryRequests(start, child.id).childReads, childCases.length + 1);

    // The saved child is valid and terminal, but earlier failures do not authorize fallback.
    child.state = "cancelled";
    venue.state.orders.set(child.id, child);
    const parentReadStart = venue.state.requests.length;
    const parentCases = [
      ["-2013 on a server error", { status: 503, body: { code: -2013 } }],
      ["permission error", { status: 400, body: { code: -2015 } }],
      ["malformed success", { status: 200, body: {} }],
      ["contradictory parent identity", { status: 200, body: { ...parent, algoId: Number(parent.algoId) + 1 } }],
    ];
    for (const [name, reply] of parentCases) {
      await t.test(name, async () => {
        venue.state.afterAlgoRequest = () => reply;
        const result = await inspect(restarted, ticket);
        assert.equal(result.status, 502);
        assert.equal(result.json.held, true);
        assert.deepEqual(ledgerProgress(restarted, ticket), before);
      });
    }
    await t.test("parent transport timeout", async () => {
      let resume;
      const lateMiss = new Promise((resolve) => { resume = resolve; });
      venue.state.afterAlgoRequest = () => lateMiss;
      try {
        const result = await inspect(restarted, ticket);
        assert.equal(result.status, 502);
        assert.equal(result.json.held, true);
        assert.match(result.json.error, /did not answer within .*request timeout/i);
        assert.deepEqual(ledgerProgress(restarted, ticket), before);
      } finally {
        resume({ status: 400, body: { code: -2013 } });
      }
    });
    assert.equal(recoveryRequests(parentReadStart, child.id).childReads, 0);
    t.diagnostic(JSON.stringify({ ...recoveryRequests(start, child.id), retainedFill: before.receipt.state.filledBase }));
  });

  test("holds a missing Binance parent without a saved child even if the leg is flat", async (t) => {
    const server = await bootProtection("protection-expired-unlinked");
    const ticket = await protectiveTicket(server);
    assert.equal((await post(server, ticketPath, ticket)).status, 200);
    const before = ledgerProgress(server, ticket);
    assert.equal(before.receipt.childOrderId, undefined);
    triggerBinanceProtection(venue.state, ticket.clientId, 0.01);
    venue.state.algoOrders.delete(ticket.clientId);
    venue.state.positions.delete("binance|BTCUSDT|long");
    await server.close();
    const start = venue.state.requests.length;
    const restarted = await bootProtection("protection-expired-unlinked-restart", "binance", server.root);
    for (const method of ["GET", "DELETE"]) {
      const result = await inspect(restarted, ticket, method);
      assert.equal(result.status, 502);
      assert.equal(result.json.held, true);
    }
    assert.deepEqual(ledgerProgress(restarted, ticket), before);
    const recovery = recoveryRequests(start, undefined);
    assert.equal(recovery.childReads, 0);
    t.diagnostic(JSON.stringify(recovery));
  });

  test("adopts a booked order after 503 and excludes concurrent sends with the same client ID", async () => {
    const server = await bootProtection("protection-adopt");
    const stop = await protectiveTicket(server);
    const take = await protectiveTicket(server, "take-profit");
    let seen;
    let respond;
    const booked = new Promise((resolve) => { seen = resolve; });
    const delayed = new Promise((resolve) => { respond = resolve; });
    venue.state.afterAlgoRequest = async (method, params, answer) => {
      if (method !== "POST" || params.get("clientAlgoId") !== stop.clientId) return answer;
      seen();
      await delayed;
      return { status: 503, body: { code: -1007, msg: "Unknown execution status" } };
    };
    const first = post(server, ticketPath, stop);
    try {
      await Promise.race([booked, first]);
      assert.equal((await post(server, ticketPath, stop)).status, 409);
      assert.equal((await post(server, ticketPath, { ...take, clientId: stop.clientId })).status, 409);
    } finally {
      respond();
    }
    const adopted = await first;
    assert.equal(adopted.status, 200, adopted.text);
    assert.equal(adopted.json.order.status, "resting");
    assert.equal(adopted.json.clientId, stop.clientId);
    assert.equal(algoRequests("POST", stop.clientId).length, 1);
    assert.ok(algoRequests("GET", stop.clientId).length >= 2);
  });

  test("an unresolved send survives restart and blocks another ID only in its own slot", async () => {
    const server = await bootProtection("protection-held");
    const ticket = await protectiveTicket(server);
    await armHold({ delayMs: 0, record: false }, venue.url);
    const unknown = await post(server, ticketPath, ticket);
    assert.equal(unknown.status, 502, unknown.text);
    assert.equal(unknown.json.held, true);
    await server.close();
    const restarted = await bootProtection("protection-restart", "binance", server.root);
    const expiredPreview = await post(restarted, ticketPath, ticket);
    assert.equal(expiredPreview.status, 409);
    assert.match(expiredPreview.json.error, /preview the exact order again/i);
    assert.equal((await inspect(restarted, ticket)).json.held, true);
    assert.equal((await inspect(restarted, ticket, "DELETE")).json.held, true);
    const otherId = await protectiveTicket(restarted);
    assert.equal((await post(restarted, ticketPath, otherId)).status, 409);
    assert.equal(algoRequests("POST", otherId.clientId).length, 0);
    assert.equal(algoRequests("POST", ticket.clientId).length, 1);
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);
    const separate = await protectiveTicket(restarted, "take-profit");
    assert.equal((await post(restarted, ticketPath, separate)).status, 200);
  });

  test("keeps an acknowledged but unreadable order owned and waits for verified cancellation", async () => {
    const server = await bootProtection("protection-readback");
    const ticket = await protectiveTicket(server);
    venue.state.afterAlgoRequest = (method, params, answer) => {
      if (method === "GET" && answer.status === 200 && matchesAlgo(params, ticket.clientId)) {
        return { ...answer, body: { ...answer.body, algoId: Number(answer.body.algoId) + 1 } };
      }
      return answer;
    };
    const unconfirmed = await post(server, ticketPath, ticket);
    assert.equal(unconfirmed.status, 502);
    assert.equal(unconfirmed.json.held, true);
    assert.equal((await inspect(server, ticket, "DELETE")).json.held, true);
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);
    venue.state.afterAlgoRequest = null;
    const failedCancel = await inspect(server, ticket, "DELETE");
    assert.equal(failedCancel.status, 409);
    assert.equal(failedCancel.json.held, true);
    assert.equal(algoRequests("POST", ticket.clientId).length, 1);
    venue.state.algoOrders.get(ticket.clientId).algoStatus = "CANCELED";
    assert.equal((await inspect(server, ticket)).json.state.status, "gone");
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);
  });

  test("refuses mismatched exposure, unsupported venues and a client ID already at the venue", async () => {
    const server = await bootProtection("protection-refusal");
    const oversized = await protectiveTicket(server, "stop-loss", "long", 0.02);
    const rejected = await post(server, ticketPath, oversized);
    assert.equal(rejected.status, 502);
    assert.match(rejected.json.error, /differs from the current leg size/);
    assert.equal(rejected.json.held, false);
    assert.equal(algoRequests("POST", oversized.clientId).length, 0);

    const real = await protectiveTicket(server);
    assert.equal((await post(server, ticketPath, real)).status, 200);
    const secondStore = await bootProtection("protection-other-book");
    assert.equal((await inspect(secondStore, real, "DELETE")).status, 404);
    assert.equal((await post(secondStore, ticketPath, real)).status, 409);
    assert.equal(algoRequests("POST", real.clientId).length, 1);
    assert.equal(algoRequests("DELETE", real.clientId).length, 0);

    const otherVenue = await bootProtection("protection-unsupported", "bitget");
    assert.equal((await post(otherVenue, ticketPath + "/plan", real)).status, 501);
  });

  test("a cancellation cannot reach an external replacement that reused the client ID after readback", async () => {
    const server = await bootProtection("protection-reused-id");
    const ticket = await protectiveTicket(server);
    const submitted = await post(server, ticketPath, ticket);
    assert.equal(submitted.status, 200, submitted.text);
    const replacementId = Number(submitted.json.orderId) + 1_000_000;
    venue.state.afterAlgoRequest = (method, params, answer) => {
      if (method === "GET" && answer.status === 200 && matchesAlgo(params, ticket.clientId)) {
        venue.state.algoOrders.set(ticket.clientId, { ...answer.body, algoId: replacementId });
      }
      return answer;
    };
    const refused = await inspect(server, ticket, "DELETE");
    assert.equal(refused.status, 409);
    assert.equal(refused.json.held, true);
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);
    const replacement = venue.state.algoOrders.get(ticket.clientId);
    assert.equal(replacement.algoId, replacementId);
    assert.equal(replacement.algoStatus, "NEW");
  });

  test("a trigger during cancellation readback keeps the slot held until the child settles", async (t) => {
    const server = await bootProtection("protection-cancel-trigger-race");
    const stop = await protectiveTicket(server);
    const sibling = await protectiveTicket(server, "take-profit");
    for (const ticket of [stop, sibling]) {
      const sent = await post(server, ticketPath, ticket);
      assert.equal(sent.status, 200, sent.text);
    }
    const resting = ledgerProgress(server, stop);
    const siblingBefore = ledgerProgress(server, sibling);
    assert.equal(resting.phase, "owned");
    assert.equal(resting.receipt.state.status, "resting");

    let child;
    venue.state.afterAlgoRequest = (method, params, answer) => {
      if (!child && method === "GET" && params.get("clientAlgoId") === stop.clientId && answer.status === 200) {
        assert.equal(answer.body.algoStatus, "NEW");
        // The venue has selected its response. Trigger before that response reaches the server.
        child = triggerBinanceProtection(venue.state, stop.clientId, 0.004);
      }
      return answer;
    };
    const start = venue.state.requests.length;
    const raced = await inspect(server, stop, "DELETE");
    assert.equal(raced.status, 409);
    assert.equal(raced.json.held, true);
    assert.match(raced.json.error, /exact protection order/);
    assert.ok(child, "the stop triggered during the readback");
    assert.deepEqual(ledgerProgress(server, stop), resting);
    assert.equal(venue.state.algoOrders.get(stop.clientId).actualOrderId, child.id);
    assert.equal(child.filledBase, 0.004);

    const afterTrigger = await inspect(server, stop, "DELETE");
    assert.equal(afterTrigger.status, 409);
    assert.equal(afterTrigger.json.held, true);
    assert.match(afterTrigger.json.error, /execution order/);
    const partial = ledgerProgress(server, stop);
    assert.equal(partial.phase, "owned");
    assert.equal(partial.receipt.childOrderId, child.id);
    assert.deepEqual(partial.receipt.childAmounts, { originalBase: "0.01", executedBase: "0.004", executedQuote: "40" });

    const replacement = await protectiveTicket(server, "stop-loss", "long", 0.006);
    const blocked = await post(server, ticketPath, replacement);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.held, true);
    assert.match(blocked.json.error, /slot is held/);

    child.state = "cancelled";
    const terminal = await inspect(server, stop, "DELETE");
    assert.equal(terminal.status, 200);
    assert.equal(terminal.json.childOrderId, child.id);
    assert.equal(terminal.json.state.status, "gone");
    assert.equal(terminal.json.state.filledBase, 0.004);
    assert.equal(terminal.json.state.filledQuote, 40);
    const settled = ledgerProgress(server, stop);
    assert.equal(settled.phase, "settled");
    assert.deepEqual(settled.receipt.childAmounts, partial.receipt.childAmounts);
    assert.deepEqual(ledgerProgress(server, sibling), siblingBefore);
    assert.equal(venue.state.algoOrders.get(sibling.clientId).algoStatus, "NEW");
    const readOnly = recoveryRequests(start, child.id);
    assert.equal(readOnly.childReads, 2);
    t.diagnostic(JSON.stringify({
      raced, afterTrigger, blocked: { status: blocked.status, held: blocked.json.held },
      terminal, ledger: [resting.phase, partial.phase, settled.phase], sibling: "unchanged", ...readOnly,
    }));
  });

  test("preserves an unquoted 64-bit venue order ID through placement and query", async () => {
    const server = await bootProtection("protection-int64");
    const ticket = await protectiveTicket(server);
    const exact = "9007199254740993";
    venue.state.afterAlgoRequest = (method, params, answer) => {
      if (answer.status !== 200 || !matchesAlgo(params, ticket.clientId)) return answer;
      venue.state.algoOrders.get(ticket.clientId).algoId = exact;
      return { ...answer, body: { ...answer.body, algoId: JSON.rawJSON(exact) } };
    };
    const submitted = await post(server, ticketPath, ticket);
    assert.equal(submitted.status, 200, submitted.text);
    assert.equal(submitted.json.orderId, exact);
    const read = await inspect(server, ticket);
    assert.equal(read.status, 200, JSON.stringify(read.json));
    assert.equal(read.json.algoId, exact);
  });

  test("readback selects the right symbol when exchange order numbers match", async () => {
    const server = await bootProtection("protection-shared-algo-id");
    const ticket = await protectiveTicket(server);
    const submitted = await post(server, ticketPath, ticket);
    assert.equal(submitted.status, 200, submitted.text);
    const otherClientId = "other-symbol";
    venue.state.afterAlgoRequest = (method, params, answer) => {
      if (method === "GET" && answer.status === 200 && params.get("clientAlgoId") === ticket.clientId) {
        const other = { ...answer.body, symbol: "ETHUSDT", clientAlgoId: otherClientId, algoStatus: "NEW" };
        venue.state.algoOrders = new Map([[otherClientId, other], ...venue.state.algoOrders]);
      }
      return answer;
    };
    const read = await inspect(server, ticket);
    assert.equal(read.status, 200, JSON.stringify(read.json));
    assert.equal(read.json.algoId, submitted.json.orderId);
    assert.equal(read.json.state.status, "resting");
    assert.equal((await inspect(server, ticket, "DELETE")).status, 409);
    const other = venue.state.algoOrders.get(otherClientId);
    assert.equal(String(other.algoId), submitted.json.orderId);
    assert.equal(other.algoStatus, "NEW");
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);
  });

  test("a definite duplicate after the initial miss is never adopted or cancelled", async () => {
    const server = await bootProtection("protection-external-duplicate");
    const ticket = await protectiveTicket(server);
    venue.state.afterAlgoRequest = (method, params, answer) => {
      if (method === "GET" && params.get("clientAlgoId") === ticket.clientId && answer.status !== 200) {
        venue.state.algoOrders.set(ticket.clientId, {
          algoId: 123456, clientAlgoId: ticket.clientId, algoType: "CONDITIONAL", orderType: "STOP_MARKET",
          symbol: "BTCUSDT", positionSide: "LONG", side: "SELL", triggerPrice: "10000",
          workingType: "CONTRACT_PRICE", closePosition: true, algoStatus: "NEW", actualOrderId: "",
        });
      }
      return answer;
    };
    const refused = await post(server, ticketPath, ticket);
    assert.equal(refused.status, 409, refused.text);
    assert.match(refused.json.error, /duplicat/i);
    assert.equal((await post(server, ticketPath, ticket)).status, 409);
    assert.equal((await inspect(server, ticket, "DELETE")).status, 409);
    assert.equal(algoRequests("GET", ticket.clientId).length, 1);
    assert.equal(algoRequests("POST", ticket.clientId).length, 1);
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);
    assert.equal(venue.state.algoOrders.get(ticket.clientId).algoStatus, "NEW");
  });

  test("an unreadable ownership file prevents venue mutations", async () => {
    const server = await bootProtection("protection-ledger");
    const ticket = await protectiveTicket(server);
    writeFileSync(join(server.root, "protective-orders.json"), "[");
    const refused = await post(server, ticketPath, ticket);
    assert.equal(refused.status, 503);
    assert.equal(refused.json.held, true);
    assert.equal(algoRequests("POST", ticket.clientId).length, 0);
    assert.equal((await inspect(server, ticket, "DELETE")).status, 503);
    assert.equal(algoRequests("DELETE", ticket.clientId).length, 0);
  });
});

after(async () => {
  for (const booted of boots) await booted.close();
  await venue.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("the key store the account comes from", () => {
  test("seals and opens with the documented cipher, and refuses a changed secret", () => {
    const root = tempRoot("store");
    const path = join(root, "accounts.json");
    writeAccountStore(path, { id: "env", venueId: "binance" });
    const store = new AccountStore({ path, secret: SECRET });
    assert.equal(store.credentialsFor("env").apiKey, DEFAULT_CREDENTIALS.apiKey);
    assert.throws(
      () => new AccountStore({ path, secret: "a-different-secret" }).credentialsFor("env"),
      (error) => error.message === UNREADABLE_KEY,
    );
    assert.throws(
      () => new AccountStore({ path, secret: "" }).credentialsFor("env"),
      (error) => error.message === NO_SECRET,
    );
    assert.throws(
      () => store.credentialsFor("nobody"),
      /unknown account id "nobody" - refusing to read credentials for it/,
    );
  });
});

describe("the rebuilt server, booted against the fake venue", () => {
  let server;

  before(async () => {
    server = await boot("binance", "binance");
  });

  test("it boots, answers health, and every venue host points at the harness", async () => {
    const answer = await fetch(`${server.base}/api/health`);
    assert.equal(answer.status, 200);
    const payload = await answer.json();
    assert.equal(payload.ok, true);
    assert.ok(server.logs.join("").includes("[server] listening"), "the listener must say it bound");
  });

  test("a market ticket is planned, acknowledged and reconciled, and the venue received the plan's size", async () => {
    const before = venue.state.orders.size;
    const plan = await post(server, "/api/terminal/order/plan", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.3,
    });
    assert.equal(plan.status, 200, plan.text);
    assert.equal(plan.json.ok, true);
    assert.equal(plan.json.plan.venue, "binance");
    assert.equal(plan.json.plan.accountId, "env");
    assert.equal(plan.json.plan.qty, 0.3);
    assert.equal(plan.json.plan.wireQty, "0.3");
    assert.equal(plan.json.plan.numberPolicy, "grid-assert");

    const sent = await post(server, "/api/terminal/order", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.3,
      confirmQty: plan.json.plan.qty,
      clientId: plan.json.plan.clientId,
    });
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.json.ok, true);
    assert.ok(sent.json.orderId, "the acknowledgement must carry the venue's order id");

    // Reconcile the acknowledgement against the venue's own ledger: the id is
    // the venue's, the size the venue received is the size the plan showed, and
    // the client id is the one the plan minted.
    assert.equal(venue.state.orders.size, before + 1, "exactly one order reached the venue");
    const placed = venue.state.orders.get(sent.json.orderId);
    assert.ok(placed, "the acknowledged order id must exist in the venue's ledger");
    assert.equal(placed.symbol, "BTCUSDT");
    assert.equal(placed.received.query.quantity, plan.json.plan.wireQty);
    assert.equal(placed.clientId, plan.json.plan.clientId);

    // The read back is the resulting state, not a promise of one.
    assert.equal(sent.json.order.status, "filled");
    assert.equal(sent.json.order.filledBase, 0.3);
    assert.equal(sent.json.order.avgPrice, 60_000);
    assert.ok(sent.json.order.filledQuote > 0);

    // And the leg the order created is the venue's own position.
    assert.ok(sent.json.position, "a filled entry must reconcile a position");
    assert.equal(sent.json.position.side, "long");
    assert.equal(sent.json.position.size, 0.3);

    // A definite success releases the hold: nothing is left waiting.
    assert.deepEqual(holdsOnDisk(server), {});
  });

  test("a venue refusal is 502, opens nothing, and frees the submit hold", async () => {
    const armed = await fetch(`${venueUrl}/__reject-next`, {
      method: "POST",
      body: JSON.stringify({ venue: "binance" }),
    });
    assert.equal(armed.status, 200);
    const before = venue.state.orders.size;

    const sent = await post(server, "/api/terminal/order", {
      ctx: "env:futures",
      symbol: "ETHUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.5,
      confirmQty: 0.5,
    });
    assert.equal(sent.status, 502, sent.text);
    assert.equal(sent.json.ok, false);
    assert.match(sent.json.error, /Order would immediately trigger/);
    assert.ok(sent.json.plan, "a venue refusal carries the plan as evidence");

    // The venue recorded the attempt as rejected, and no position was opened.
    assert.equal(venue.state.orders.size, before + 1, "the attempt reached the venue");
    const rejected = [...venue.state.orders.values()].at(-1);
    assert.equal(rejected.state, "rejected");
    assert.equal(rejected.filledBase, 0);
    const positions = [...venue.state.positions.entries()].filter(([key]) => key.includes("ETHUSDT"));
    assert.deepEqual(positions, [], "a rejected order must not open a leg");

    // A definite refusal is not ambiguity: the hold is cleared, so the id is free.
    assert.deepEqual(holdsOnDisk(server), {});
  });

  test("an off-grid size is refused before the wire, with the step named", async () => {
    const before = venue.state.requests.length;
    const plan = await post(server, "/api/terminal/order/plan", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.1234,
    });
    assert.equal(plan.status, 400, plan.text);
    assert.match(plan.json.error, /off the 0\.001 grid/);
    assert.equal(
      venue.state.requests.slice(before).filter((entry) => entry.method === "POST").length,
      0,
      "a pre-refused order sends nothing",
    );
  });

  test("an acknowledgement that never arrives is resolved by the client id, and no second order is sent", async () => {
    const before = venue.state.orders.size;
    // The venue books the order and holds the answer past the caller's deadline,
    // which is the one case a client id exists for (spec 8.3-8.4).
    await armHold({ delayMs: TIMEOUT_MS + 5_000 + 1_000, record: true });

    const sent = await post(server, "/api/terminal/order", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 0.1,
      confirmQty: 0.1,
    });
    assert.equal(sent.status, 200, sent.text);
    assert.ok(sent.json.orderId);

    // One order at the venue, found by the client id the plan minted, and the
    // read back is that order rather than a duplicate.
    assert.equal(venue.state.orders.size, before + 1, "the lost answer must not become a second order");
    const placed = venue.state.orders.get(sent.json.orderId);
    assert.ok(placed);
    assert.equal(placed.clientId, sent.json.clientId);
    assert.equal(sent.json.order.status, "filled");
    assert.equal(sent.json.order.filledBase, 0.1);
    assert.deepEqual(holdsOnDisk(server), {}, "adopting the found order releases the hold");
  });

  test("an order the venue never booked stays held, and the next attempt refuses rather than duplicating", async () => {
    const before = venue.state.orders.size;
    const observed = venue.state.requests.length;
    await armHold({ delayMs: TIMEOUT_MS + 5_000 + 1_000, record: false });

    const first = await post(server, "/api/terminal/order", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "sell",
      positionSide: "short",
      type: "market",
      qty: 0.2,
      confirmQty: 0.2,
    });
    assert.equal(first.status, 502, first.text);
    assert.equal(first.json.ok, false);
    assert.equal(first.json.held, true);
    assert.match(first.json.error, /still awaiting exchange truth after a lost response; refusing another order/);

    // The hold is durable state, not a promise: it is on disk with the client id.
    const holds = holdsOnDisk(server);
    const entries = Object.values(holds);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].symbol, "BTCUSDT");
    assert.match(entries[0].clientId, /^LQ0-mo-/);

    // The next attempt on the same slot refuses before the wire: same slot, and
    // the venue sees no second placement.
    const placements = () => venue.state.requests.slice(observed)
      .filter(({ method, path }) => method === "POST" && path === "/fapi/v1/order");
    assert.equal(placements().length, 1, "the original request reached the venue before its reply timed out");
    const second = await post(server, "/api/terminal/order", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "sell",
      positionSide: "short",
      type: "market",
      qty: 0.2,
      confirmQty: 0.2,
    });
    assert.equal(second.status, 502, second.text);
    assert.equal(second.json.held, true);
    assert.match(second.json.error, /still awaiting exchange truth/);
    assert.equal(venue.state.orders.size, before, "no order may be placed while the slot is held");
    assert.equal(
      placements().length,
      1,
      "the refused retry must not reach the venue at all",
    );
  });
});

describe("the size the venue's own policy produces", () => {
  let server;

  before(async () => {
    server = await boot("blofin", "blofin");
  });

  test("2.5 base units are planned as 3, and 3 is the size the venue receives", async () => {
    const plan = await post(server, "/api/terminal/order/plan", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 2.5,
    });
    assert.equal(plan.status, 200, plan.text);
    assert.equal(plan.json.plan.venue, "blofin");
    assert.equal(plan.json.plan.numberPolicy, "nearest-lot");
    assert.equal(plan.json.plan.qty, 3, "the plan shows the size that will be sent");
    assert.equal(plan.json.plan.wireQty, "3");

    const sent = await post(server, "/api/terminal/order", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 2.5,
      confirmQty: 3,
      clientId: plan.json.plan.clientId,
    });
    assert.equal(sent.status, 200, sent.text);
    const placed = venue.state.orders.get(sent.json.orderId);
    assert.ok(placed);
    const body = JSON.parse(placed.received.body);
    assert.equal(body.size, "3", "the venue is asked for three contracts, not 2.5");
    assert.equal(sent.json.order.filledBase, 3);
    assert.equal(sent.json.position.size, 3);

    // Confirming the number the caller typed, rather than the number the plan
    // showed, is the drift the two-step ticket exists to catch.
    const drifted = await post(server, "/api/terminal/order", {
      ctx: "env:futures",
      symbol: "BTCUSDT",
      side: "buy",
      positionSide: "long",
      type: "market",
      qty: 2.5,
      confirmQty: 2.5,
    });
    assert.equal(drifted.status, 409, drifted.text);
    assert.match(drifted.json.error, /The market moved while you were reading/);
  });
});
