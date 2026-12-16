/**
 * The test for `src/engine/`.
 *
 * Run from the repository root:
 *
 *     node --test rebuild/server/test/engine.test.mjs
 *
 * There is no fake core anywhere in this file. Every case spawns
 * `rebuild/engine/wh-core` itself — the arm of the rebuild that answers decision
 * ops — and speaks the real wire to it: 4-byte big-endian length prefix, JSON
 * body, reply matched by `requestId` (spec/protocol.md §1). The numbers asserted
 * for `bands` were measured from the reference worker with the same six-candle
 * window (harness/probe-bands.json) and are reproduced by the rebuild, so a
 * client that passes here has proved a real round trip rather than a mock's
 * agreement with itself.
 *
 * The four required properties, in order:
 *
 *   1. a decision op completes end to end and the reply is the measured one;
 *   2. an op the core does not know comes back as a refusal that reaches the
 *      caller, with the core's own sentence;
 *   3. a core that will not run leaves the client *degraded*, and the call
 *      rejects with the real reason — no decision is invented;
 *   4. a `lease.install` refusal is reported (the reply is returned, and the
 *      status object records it) instead of being hidden behind a throw or a
 *      cheerful default.
 *
 * Two more cases cover the supervision the client exists for: a crash is
 * restarted with backoff, and a reply that misses its deadline is not passed off
 * as a late answer.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  EngineClient,
  EngineTransportError,
  defaultEngineBinary,
  loadEngineConfig,
} from "../src/engine/index.ts";

const BINARY = defaultEngineBinary();

/** The rebuild's own build id; the vendor's is a commit hash. */
const REBUILD_BUILD = /^bands-rebuild\//;

/** harness/probe-bands.json: six synthetic candles, period 3. */
const BANDS_BODY = {
  period: 3,
  candles: [
    { openTime: 1700000000000, open: 100.0, high: 101.0, low: 99.0, close: 100.5, volume: 12.0 },
    { openTime: 1700000060000, open: 100.5, high: 102.0, low: 100.0, close: 101.5, volume: 9.0 },
    { openTime: 1700000120000, open: 101.5, high: 103.0, low: 101.0, close: 102.5, volume: 15.0 },
    { openTime: 1700000180000, open: 102.5, high: 103.0, low: 100.5, close: 101.0, volume: 21.0 },
    { openTime: 1700000240000, open: 101.0, high: 101.5, low: 98.5, close: 99.0, volume: 30.0 },
    { openTime: 1700000300000, open: 99.0, high: 100.0, low: 97.5, close: 98.0, volume: 25.0 },
  ],
};

/** The reference worker's reply to that window, field for field, in order. */
const BANDS_REPLY_KEYS = [
  "protocolVersion", "algorithmVersion", "requestId", "contextKey", "botId", "symbol",
  "configRevision", "inputRevision", "observedAtMs", "op", "rawLongVWAP", "rawShortVWAP",
  "longVWAP", "shortVWAP", "lastLongVWAPUpdateTimestamp", "lastShortVWAPUpdateTimestamp",
  "floors",
];
const BANDS_REPLY = {
  protocolVersion: 1,
  algorithmVersion: 1,
  contextKey: "",
  botId: "",
  symbol: "",
  configRevision: "",
  inputRevision: "",
  observedAtMs: 0,
  op: "bands",
  rawLongVWAP: 0.023043037974683444,
  rawShortVWAP: 0.006862849413886496,
  longVWAP: 0.023043037974683444,
  shortVWAP: 0.006862849413886496,
  lastLongVWAPUpdateTimestamp: 1700000300000,
  lastShortVWAPUpdateTimestamp: 1700000240000,
  floors: { long: 0, short: 0 },
};

function newClient(overrides = {}) {
  return new EngineClient(
    loadEngineConfig({
      binary: BINARY,
      deadlineMs: 10000,
      handshakeTimeoutMs: 30000,
      restartBackoffMs: 100,
      maxRestarts: 2,
      ...overrides,
    }),
  );
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/* 1 ------------------------------------------------------- a real round trip */

test("a bands call completes end to end against the rebuilt wh-core", async (t) => {
  assert.ok(existsSync(BINARY), `the rebuilt core is missing at ${BINARY}; build it first`);

  const client = newClient();
  t.after(() => client.stop());

  client.start();
  await client.ready();

  const status = client.status();
  assert.equal(status.state, "ready");
  assert.equal(status.binary, BINARY);
  // The handshake is the proof that this is the rebuild, not the vendor build.
  assert.match(status.build ?? "", REBUILD_BUILD);
  assert.equal(status.protocolVersion, 1);
  assert.equal(status.algorithmVersion, 1);
  assert.deepEqual(status.capabilities, ["hedgeClosedDelta/1", "bandsWindowDelta/1"]);
  assert.equal(typeof status.sessionNonce, "string");
  assert.equal(status.restarts, 0);

  const reply = await client.call("bands", BANDS_BODY);

  // Key order is part of the wire, so compare it, not just the values.
  assert.deepEqual(Object.keys(reply), BANDS_REPLY_KEYS);
  assert.equal(typeof reply.requestId, "string");
  assert.ok(String(reply.requestId).length > 0);

  const { requestId, ...rest } = reply;
  assert.deepEqual(rest, BANDS_REPLY);
  assert.equal(client.status().lastReplyAt !== null, true);
  assert.equal(client.status().lastRefusal, null);
});

/* 2 --------------------------------------------------- an unknown-op refusal */

test("an unknown op is refused with the core's own sentence", async (t) => {
  const client = newClient();
  t.after(() => client.stop());

  const reply = await client.call("not.an.op", {});

  assert.equal(reply.kind, "error");
  assert.equal(reply.code, "unknown_op");
  assert.match(String(reply.message), /unknown op "not\.an\.op"/);
  // The refusal is an answer, so the link stays healthy.
  assert.equal(client.status().state, "ready");
  assert.equal(client.status().lastRefusal?.reply.code, "unknown_op");

  // And the same connection still serves a decision op afterwards.
  const bands = await client.call("bands", BANDS_BODY);
  assert.equal(bands.op, "bands");
});

/* 3 ------------------------------------------------------------ degraded path */

test("a core that will not run leaves the client degraded, never guessing", async () => {
  const missing = join(tmpdir(), "wh-core-that-does-not-exist", "wh-core");
  const client = new EngineClient(
    loadEngineConfig({
      binary: missing,
      deadlineMs: 1000,
      handshakeTimeoutMs: 1000,
      restartBackoffMs: 50,
      maxRestarts: 1,
    }),
  );

  client.start();
  const error = await client.ready(5000).then(
    () => assert.fail("a missing binary must not report readiness"),
    (err) => err,
  );
  assert.ok(error instanceof EngineTransportError, `expected a transport error, got ${error}`);
  assert.equal(error.code, "spawn_failed");

  const status = client.status();
  assert.equal(status.state, "degraded");
  assert.equal(status.build, null);
  assert.equal(status.pid, null);
  assert.match(status.lastError ?? "", /ENOENT|no such file/i);
  assert.ok((status.lastError ?? "").includes(missing));
  // Nothing was asked of a core that never ran, so nothing can be reported as a
  // decision or as a refusal.
  assert.equal(status.lastRefusal, null);

  await assert.rejects(
    client.call("bands", BANDS_BODY),
    (err) => err instanceof EngineTransportError && err.code === "spawn_failed",
  );
  assert.equal(client.status().state, "degraded");

  await client.stop();
  assert.equal(client.status().state, "stopped");
});

/* 4 ------------------------------------------------ lease refusal, reported */

test("a lease.install refusal is returned and recorded, not hidden", async (t) => {
  const client = newClient();
  t.after(() => client.stop());

  const reply = await client.call("lease.install", { token: "nope" });

  // A refusal is a result frame, so it is a value, not an exception...
  assert.equal(reply.accepted, false);
  assert.equal(reply.reason, "lease token failed verification: format");
  assert.deepEqual(Object.keys(reply), [
    "protocolVersion", "algorithmVersion", "requestId", "op", "accepted", "reason",
  ]);
  assert.equal(reply.op, "lease.install");

  // ...and it is visible in the status object, so an operator can see why the
  // engine is unlicensed without re-reading the response.
  const refusal = client.status().lastRefusal;
  assert.equal(refusal?.op, "lease.install");
  assert.equal(refusal?.reply.accepted, false);
  assert.equal(refusal?.reply.reason, "lease token failed verification: format");

  // The malformed-document sentence is the measured one, detail included.
  const attest = await client.call("attest.install", {});
  assert.equal(attest.code, "malformed");
  assert.equal(
    attest.detail,
    "integrity document is not valid JSON: unexpected end of JSON input",
  );
  assert.equal(client.status().lastRefusal?.reply.detail, attest.detail);
  // Still serving: an unlicensed engine is a state, not a broken link.
  assert.equal(client.status().state, "ready");
});

/* 5 ------------------------------------------------- crash and restart, backoff */

test("a crash is restarted with backoff and the next call succeeds", async (t) => {
  const client = newClient({ maxRestarts: 3, restartBackoffMs: 100 });
  t.after(() => client.stop());

  client.start();
  await client.ready();
  const firstPid = client.status().pid;
  assert.equal(typeof firstPid, "number");

  assert.ok(client.child, "the client should hold the child it spawned");
  client.child.kill();

  await waitFor(() => client.status().restarts >= 1, 15000, "the first restart");
  await waitFor(() => client.status().state === "ready", 30000, "a ready engine again");

  const status = client.status();
  assert.ok(status.restarts >= 1);
  assert.notEqual(status.pid, firstPid, "a fresh child should hold a fresh pid");
  assert.equal(status.lastError === null, false);

  const reply = await client.call("bands", BANDS_BODY);
  assert.equal(reply.op, "bands");
});

/* 6 --------------------------------------------------------------- deadline */

test("a reply past its deadline is refused rather than delivered late", async (t) => {
  // -work-delay-ms is the core's TEST-ONLY slow path; 800 ms of work against a
  // 250 ms request budget is a guaranteed miss, with no timing luck involved.
  const client = newClient({ args: ["-work-delay-ms", "800"], deadlineMs: 250 });
  t.after(() => client.stop());

  // The 250 ms budget is per *request*, not per start: the child still needs its
  // spawn and handshake, which is budgeted separately and generously.
  client.start();
  await client.ready();

  const error = await client.call("bands", BANDS_BODY).then(
    () => assert.fail("a late reply must not resolve"),
    (err) => err,
  );
  assert.ok(error instanceof EngineTransportError);
  assert.equal(error.code, "deadline_exceeded");
  assert.equal(client.status().deadlineMisses, 1);
  // The core is still healthy; only the answer was useless.
  assert.equal(client.status().state, "ready");

  // The late reply arrives afterwards and is counted, not handed to anyone.
  await waitFor(() => client.status().strayReplies >= 1, 5000, "the late reply");
  assert.match(client.status().lastError ?? "", /unknown requestId/);
});
