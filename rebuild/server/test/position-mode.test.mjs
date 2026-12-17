import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { VENUE_REST_ENV } from "../src/execution/service.ts";
import { BinanceVenue } from "../src/execution/binance.ts";
import { Transport, VenueTimeoutError } from "../src/execution/wire.ts";
import { AccountStore, sealCredential } from "../src/state/account-store.ts";
import { seedSettings } from "../src/state/store.ts";

const STORE_SECRET = "fixture-position-mode-encryption";
const SALT = "0123456789abcdef0123456789abcdef";
const PATH = "/api/venue/position-mode";
const ACCOUNT_CONFIG = "/fapi/v1/accountConfig";

function fixtureAccount(id, fields = {}) {
  const apiKey = `fixture-${id}-api-key`;
  const apiSecret = `fixture-${id}-api-secret`;
  return {
    id, apiKey, apiSecret, answer: { dualSidePosition: true }, status: 200,
    row: {
      id, exchange: "binance", markets: ["futures"], ...fields,
      apiKeyEnc: sealCredential(STORE_SECRET, SALT, apiKey),
      apiSecretEnc: sealCredential(STORE_SECRET, SALT, apiSecret),
    },
  };
}

test("Binance position mode through a booted server and signed loopback venue", { timeout: 30_000 }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-position-mode-")));
  const dataFile = join(root, "trellis.json");
  const accountFile = join(root, "accounts.json");
  const selected = fixtureAccount("selected");
  const active = fixtureAccount("active", { env: "demo", markets: undefined });
  const wrongMarket = fixtureAccount("wrong-market", { markets: ["spot"] });
  const otherVenue = fixtureAccount("other-venue", { exchange: "bitget" });
  const rotated = fixtureAccount("rotated");
  active.answer.dualSidePosition = false;
  const fixtures = [selected, active, wrongMarket, otherVenue, rotated];
  const store = new AccountStore({ path: accountFile, secret: STORE_SECRET });
  function writeAccounts(row = selected.row) {
    store.write({ salt: SALT, activeId: active.id, accounts: [active.row, row, wrongMarket.row, otherVenue.row] });
  }
  writeAccounts();
  const settings = seedSettings();
  for (const ctx of ["selected:futures", "active:futures", "selected:spot", "selected:usdc", "selected:inverse",
    "wrong-market:futures", "other-venue:futures", "keyless:futures"]) {
    settings.contexts[ctx] = {};
  }
  writeFileSync(dataFile, JSON.stringify(settings));

  const requests = [];
  const signatures = [];
  const venue = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const account = fixtures.find((fixture) => fixture.apiKey === req.headers["x-mbx-apikey"]);
    const signature = url.searchParams.get("signature");
    const query = url.search.slice(1).split("&signature=")[0];
    const authenticated = Boolean(account && signature === createHmac("sha256", account.apiSecret).update(query).digest("hex"));
    if (signature) signatures.push(signature);
    requests.push({ method: req.method, path: url.pathname, account: account?.id, authenticated,
      fields: [...url.searchParams.keys()], hasBody: Boolean(req.headers["content-length"] || req.headers["transfer-encoding"]) });
    if (req.method !== "GET" || url.pathname !== ACCOUNT_CONFIG || !authenticated) {
      res.writeHead(401).end();
      return;
    }
    const send = () => res.writeHead(account.status, {
      "content-type": "application/json",
      ...(account.location ? { location: account.location } : {}),
    }).end(account.rawAnswer ?? JSON.stringify(account.answer));
    if (account.deferAnswer) account.deferAnswer(send);
    else send();
  });
  const listening = once(venue, "listening");
  venue.listen(0, "127.0.0.1");
  await listening;
  const host = `http://127.0.0.1:${venue.address().port}`;
  const serverDir = fileURLToPath(new URL("../", import.meta.url));
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { once } from "node:events";
    const { server } = await import("./src/server.ts");
    if (!server.listening) await once(server, "listening");
    process.send(server.address().port);
  `], {
    cwd: serverDir,
    env: {
      HOST: "127.0.0.1", PORT: "0", TRELLIS_DATA: dataFile, TRELLIS_OFFLINE: "1",
      TRELLIS_ACCOUNTS: accountFile, TRELLIS_SECRET: STORE_SECRET,
      ...Object.fromEntries(Object.values(VENUE_REST_ENV).map((name) => [name, host])),
      TRELLIS_ENGINE_BIN: join(root, "no-core"), TRELLIS_ENGINE_MAX_RESTARTS: "0",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const exited = once(child, "exit");
  const logs = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => logs.push(String(chunk)));
  t.after(async () => {
    child.kill();
    await exited;
    await new Promise((resolve) => venue.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const [port] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(10_000) }),
    exited.then(() => { throw new Error(`server exited before listening\n${logs.join("")}`); }),
  ]);

  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const savedSettings = readFileSync(dataFile, "utf8");
  const savedFiles = readdirSync(root);
  const publicReplies = [];
  async function requestRead(ctx) {
    const url = new URL(PATH, base);
    if (ctx !== undefined) url.searchParams.set("ctx", ctx);
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    assert.match(response.headers.get("content-type"), /^application\/json/);
    const body = await response.json();
    publicReplies.push({ status: response.status, body });
    return { status: response.status, body };
  }
  async function read(ctx) {
    const before = readFileSync(accountFile, "utf8");
    const response = await requestRead(ctx);
    assert.equal(readFileSync(accountFile, "utf8"), before);
    return response;
  }
  async function mode(ctx, expectedMode, changed) {
    const { status, body } = await read(ctx);
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ["changed", "ctx", "mode", "note", "ok", "refusal", "supported", "venue"]);
    assert.deepEqual({ ...body, refusal: null, note: null }, {
      ok: true, ctx: ctx.trim(), venue: "Binance", supported: true, mode: expectedMode, changed, refusal: null, note: null,
    });
    assert.match(body.note, /every USDT-M pair on the account/);
    if (expectedMode === "hedge") assert.equal(body.refusal, null);
    else if (expectedMode === "one-way") assert.match(body.refusal, /One-Way Mode.*requires Hedge Mode/);
    else assert.match(body.refusal, /did not report a recognisable position mode/);
  }

  await t.test("missing, unknown, keyless, unsupported venue and wrong market never query Binance", async () => {
    assert.deepEqual(await read(), { status: 400, body: { ok: false, error: "Position mode read requires an exact ctx.", ctx: null } });
    assert.deepEqual(await read("unknown:futures"), { status: 409, body: {
      ok: false, error: "Position mode read refused: context unknown:futures is not available anymore.", ctx: "unknown:futures",
    } });
    const keyless = await read("keyless:futures");
    assert.equal(keyless.status, 200);
    assert.equal(keyless.body.supported, false);
    assert.equal(keyless.body.mode, null);
    for (const ctx of ["selected:spot", "selected:usdc", "selected:inverse", "wrong-market:futures", "other-venue:futures"]) {
      assert.deepEqual(await read(ctx), { status: 501, body: {
        ok: false, ctx, error: "The account position-mode reader is unavailable in this build.",
      } });
    }
    assert.deepEqual(requests, []);
  });

  await t.test("Hedge and One-Way readbacks use each context's signed key, regardless of the active account", async () => {
    await mode(" selected:futures ", "hedge", { from: null, to: "hedge" });
    await mode("active:futures", "one-way", { from: null, to: "one-way" });
    await mode("selected:futures", "hedge", null);
    assert.deepEqual(requests.map((request) => request.account), ["selected", "active", "selected"]);
  });

  await t.test("a fresh venue read detects a mode change outside the app", async () => {
    selected.answer = { dualSidePosition: false };
    await mode("selected:futures", "one-way", { from: "hedge", to: "one-way" });
    selected.answer = { dualSidePosition: true };
    await mode("selected:futures", "hedge", { from: "one-way", to: "hedge" });
  });

  await t.test("a failed signed read never returns a cached Hedge value or the venue error text", async () => {
    selected.status = 401;
    selected.answer = { code: -2015, msg: selected.apiSecret, dualSidePosition: true };
    await mode("selected:futures", "unknown", null);
    selected.status = 200;
    selected.answer = { dualSidePosition: true };
    await mode("selected:futures", "hedge", null);
  });

  await t.test("malformed and contradictory successful bodies stay unknown until a clean read", async () => {
    selected.answer = [];
    await mode("selected:futures", "unknown", null);
    selected.answer = { dualSidePosition: "true" };
    await mode("selected:futures", "unknown", null);
    selected.answer = { code: -2015, msg: selected.apiKey, dualSidePosition: true };
    await mode("selected:futures", "unknown", null);
    selected.answer = { dualSidePosition: true };
    await mode("selected:futures", "hedge", null);
  });

  await t.test("a corrupt key creates no venue request and a replacement pair starts a fresh history", async () => {
    const previousCount = requests.length;
    writeAccounts({ ...selected.row, apiSecretEnc: { ...selected.row.apiSecretEnc, tag: "corrupt" } });
    await mode("selected:futures", "unknown", null);
    assert.equal(requests.length, previousCount);
    writeAccounts({ ...rotated.row, id: selected.id });
    rotated.answer = { dualSidePosition: false };
    await mode("selected:futures", "one-way", { from: null, to: "one-way" });
    assert.equal(requests.at(-1).account, "rotated");
  });

  await t.test("the setter refuses without a venue call or account write", async () => {
    const before = readFileSync(accountFile, "utf8");
    const setter = await fetch(`${base}${PATH}`, {
      method: "POST", body: JSON.stringify({ ctx: "selected:futures", mode: "HEDGE" }),
    });
    assert.equal(setter.status, 501);
    assert.deepEqual(await setter.json(), { ok: false, error: "position mode change not implemented" });
    assert.equal(requests.length, 12);
    assert.equal(readFileSync(accountFile, "utf8"), before);
  });

  await t.test("a reply from superseded credentials cannot report a current mode", async () => {
    let sendResponse;
    const arrived = new Promise((resolve) => {
      rotated.deferAnswer = (send) => {
        sendResponse = send;
        resolve();
      };
    });
    const pending = requestRead("selected:futures");
    try {
      await Promise.race([arrived, pending.then(() => assert.fail("the venue was not called"))]);
      writeAccounts();
      sendResponse();
      const stale = await pending;
      assert.equal(stale.status, 200);
      assert.equal(stale.body.mode, "unknown");
      assert.equal(stale.body.changed, null);
      await mode("selected:futures", "hedge", { from: null, to: "hedge" });
    } finally {
      delete rotated.deferAnswer;
    }
  });

  await t.test("a key store salt change invalidates the cached reader", async () => {
    assert.equal((await read("selected:futures")).body.mode, "hedge");
    const saved = store.read();
    const previousCount = requests.length;
    try {
      store.write({ ...saved, salt: "abcdefabcdefabcdefabcdefabcdefab" });
      await mode("selected:futures", "unknown", null);
      assert.equal(requests.length, previousCount);
    } finally {
      store.write(saved);
    }
    await mode("selected:futures", "hedge", { from: null, to: "hedge" });
  });

  await t.test("a signed account read never follows a redirect", async () => {
    const previousCount = requests.length;
    selected.status = 307;
    selected.location = new URL("/wrong-destination", host).href;
    try {
      await mode("selected:futures", "unknown", null);
      assert.deepEqual(requests.slice(previousCount).map(({ path }) => path), [ACCOUNT_CONFIG]);
    } finally {
      delete selected.location;
      selected.status = 200;
    }
  });

  await t.test("only one top-level position mode authorizes the read", async () => {
    try {
      selected.rawAnswer = '{"dualSidePosition":false,"dualSidePosition":true}';
      await mode("selected:futures", "unknown", null);
      selected.rawAnswer = String.raw`{"dualSidePosition":false,"\u0064ualSidePosition":true}`;
      await mode("selected:futures", "unknown", null);
      selected.rawAnswer = JSON.stringify({
        note: 'escaped "dualSidePosition":false and braces } [',
        meta: [{ dualSidePosition: false }],
        dualSidePosition: true,
      });
      await mode("selected:futures", "hedge", null);
    } finally {
      delete selected.rawAnswer;
    }
  });

  await t.test("all venue requests are signed reads and replies contain no keys or signatures", () => {
    assert.equal(requests.length, 20);
    for (const request of requests) {
      assert.equal(request.method, "GET");
      assert.equal(request.path, ACCOUNT_CONFIG);
      assert.equal(request.authenticated, true);
      assert.deepEqual(request.fields, ["recvWindow", "timestamp", "signature"]);
      assert.equal(request.hasBody, false);
    }
    const output = JSON.stringify(publicReplies) + logs.join("");
    const sealed = fixtures.flatMap(({ row }) => [row.apiKeyEnc.data, row.apiSecretEnc.data]);
    for (const secret of [STORE_SECRET, ...fixtures.flatMap((fixture) => [fixture.apiKey, fixture.apiSecret]), ...sealed, ...signatures]) {
      assert.equal(output.includes(secret), false);
    }
    assert.equal(readFileSync(dataFile, "utf8"), savedSettings);
    assert.deepEqual(readdirSync(root), savedFiles);
    t.diagnostic(JSON.stringify({ httpReplies: publicReplies.length, signedReads: requests.length, venueWrites: 0 }));
  });
});

test("the shared Binance order preflight rejects error or duplicate fields claiming Hedge Mode", async () => {
  const methods = [];
  const bodies = [
    '{"code":-2015,"dualSidePosition":true}',
    '{"dualSidePosition":false,"dualSidePosition":true}',
  ];
  const venue = new BinanceVenue("fixture-key", "fixture-secret", {
    baseUrl: "http://127.0.0.1:1",
    fetch: async (url, request) => {
      methods.push([request.method, new URL(url).pathname]);
      return new Response(bodies.shift());
    },
  });
  await assert.rejects(venue.ensureHedgeMode(), /position mode is unreadable/);
  await assert.rejects(venue.ensureHedgeMode(), /position mode is unreadable/);
  assert.deepEqual(methods, [["GET", ACCOUNT_CONFIG], ["GET", ACCOUNT_CONFIG]]);
});

test("the venue deadline covers the response body after headers arrive", async (t) => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    res.writeHead(200, { "content-type": "application/json" });
    if (requests === 1) {
      res.write('{"dualSidePosition":');
      const timer = setTimeout(() => res.end("true}"), 2_500);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    res.end('{"dualSidePosition":false}');
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const transport = new Transport({
    venue: "binance", baseUrl: "http://127.0.0.1:" + server.address().port, timeoutMs: 1_000,
  });
  const request = { method: "GET", path: ACCOUNT_CONFIG };
  await assert.rejects(transport.json(request), VenueTimeoutError);
  assert.deepEqual((await transport.json(request)).body, { dualSidePosition: false });
  assert.equal(requests, 2);
});
