/**
 * The core's own files and its life cycle: a key file or settings file that
 * cannot be read is never lost, the engine and the bands say what is really
 * wrong, and stopping the server lets an order that is under way finish.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { AVERAGING_DEFAULT } from "../src/domain/averaging-bot.ts";
import { EngineClient } from "../src/engine/index.ts";
import { loadEngineConfig } from "../src/engine/config.ts";
import { createBotBands } from "../src/runtime/bot-bands.ts";
import { InFlight } from "../src/runtime/in-flight.ts";
import { AccountStore, installSecret } from "../src/state/account-store.ts";
import { clearOffered, markFirstBoot, markOffered } from "../src/state/offers.ts";
import { loadSettings, saveSettings, seedSettings } from "../src/state/store.ts";
import { TradingDesk } from "../src/trading/desk.ts";
import { startFakeBybit } from "./fake-bybit/server.mjs";

const serverDir = fileURLToPath(new URL("../", import.meta.url));

function folder(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "trellis-audit-core-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Everything written with console.warn while `work` runs. */
function warnings(t, work) {
  const lines = [];
  const mocked = t.mock.method(console, "warn", (...args) => lines.push(args.join(" ")));
  try { work(); } finally { mocked.mock.restore(); }
  return lines.join("\n");
}

const asides = (path) => readdirSync(dirname(path)).map((name) => join(dirname(path), name)).filter((name) => name.startsWith(`${path}.unreadable-`));

/* ------------------------------------------------------------- the key file */

test("a key file that cannot be used is kept aside before a new one is written", (t) => {
  for (const broken of ['{"salt":"abc","accounts":[{"id":"bybit-real-1","apiKeyEnc"', "[]", '{"accounts":[{"id":"a"}]}']) {
    const path = join(folder(t), "accounts.json");
    writeFileSync(path, broken);
    const store = new AccountStore({ path, secret: "s" });
    const file = store.read();
    assert.deepEqual(file.accounts.filter((row) => row.apiKeyEnc), []);
    assert.equal(readFileSync(path, "utf8"), broken, "reading changes nothing");
    const said = warnings(t, () => store.write({ ...file, accounts: [{ id: "new" }] }));
    assert.equal(store.list()[0].id, "new");
    const kept = asides(path);
    assert.equal(kept.length, 1);
    assert.equal(readFileSync(kept[0], "utf8"), broken);
    assert.ok(said.includes(kept[0]), `the log names the kept file: ${said}`);
    // An ordinary save after that keeps nothing more.
    store.write({ ...store.read(), accounts: [] });
    assert.equal(asides(path).length, 1);
  }
});

test("a good key file is kept when a save was made from a failed read", (t) => {
  const path = join(folder(t), "accounts.json");
  const store = new AccountStore({ path, secret: "s" });
  store.write({ salt: "aa".repeat(16), activeId: "a", accounts: [{ id: "a" }] });
  // What a read that failed for a moment hands back: empty, with a fresh salt.
  const before = readFileSync(path, "utf8");
  const said = warnings(t, () => store.write({ salt: "bb".repeat(16), activeId: null, accounts: [] }));
  const [kept] = readdirSync(dirname(path)).filter((name) => name.startsWith("accounts.json.replaced-"));
  assert.ok(kept, "the good file was kept");
  assert.equal(readFileSync(join(dirname(path), kept), "utf8"), before);
  assert.ok(said.includes(kept));
});

test("a key file saved again by a Windows editor still opens", (t) => {
  const path = join(folder(t), "accounts.json");
  const store = new AccountStore({ path, secret: "s" });
  const salt = "aa".repeat(16);
  store.write({ salt, activeId: "a", accounts: [{ id: "a", apiKeyEnc: store.seal(salt, "key"), apiSecretEnc: store.seal(salt, "secret") }] });
  writeFileSync(path, `\uFEFF${readFileSync(path, "utf8")}`);
  assert.equal(store.credentialsFor("a").apiKey, "key");
});

test("an install secret left empty by a power cut is made again", (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "install.secret"), "");
  assert.equal(installSecret(dir, false), "");
  const secret = installSecret(dir);
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(installSecret(dir), secret);
});

/* -------------------------------------------------------- settings and offers */

test("settings that cannot be read are kept aside by the first save", (t) => {
  const dataFile = join(folder(t), "trellis.json");
  const broken = '{"contexts":{"a:futures":{"averagingBots":';
  writeFileSync(dataFile, broken);
  let settings;
  warnings(t, () => { settings = loadSettings(dataFile).settings; });
  assert.equal(readFileSync(dataFile, "utf8"), broken, "loading leaves the file alone");
  const said = warnings(t, () => saveSettings(dataFile, { ...settings, marker: 1 }));
  assert.equal(JSON.parse(readFileSync(dataFile, "utf8")).marker, 1);
  const kept = asides(dataFile);
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(kept[0], "utf8"), broken);
  assert.ok(said.includes(kept[0]));
  saveSettings(dataFile, { ...settings, marker: 2 });
  assert.equal(asides(dataFile).length, 1);
});

test("the first-boot markers are replaced whole, never rewritten in place", (t) => {
  const dir = folder(t);
  const dataFile = join(dir, "trellis.json");
  for (const [name, mark] of [["accounts-offer.json", markOffered], ["accounts-seen.json", markFirstBoot]]) {
    const path = join(dir, name);
    mark(dataFile, "a");
    // A second name for the old file: rewriting in place would change it too.
    linkSync(path, `${path}.old`);
    mark(dataFile, "b");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).accounts, ["a", "b"]);
    assert.deepEqual(JSON.parse(readFileSync(`${path}.old`, "utf8")).accounts, ["a"]);
  }
  clearOffered(dataFile, "a");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "accounts-offer.json"), "utf8")).accounts, ["b"]);
});

/* ------------------------------------------------------- the engine and bands */

test("engine stops spread over months do not use up its restarts", async (t) => {
  const client = new EngineClient(loadEngineConfig({ maxRestarts: 1, restartBackoffMs: 20 }));
  t.after(() => client.stop());
  await client.ready();
  for (let stop = 0; stop < 3; stop += 1) {
    // As if it had been up for an hour.
    client.startedAt -= 3_600_000;
    client.readyAt -= 3_600_000;
    const { pid } = client;
    client.child.kill();
    for (let i = 0; i < 500 && !(client.state === "ready" && client.pid !== pid); i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(client.state, "ready", `running again after stop ${stop + 1}`);
  }
  // One that keeps dying soon after starting is still given up on.
  for (let stop = 0; stop < 2; stop += 1) {
    const { pid } = client;
    client.child?.kill();
    for (let i = 0; i < 500 && client.pid === pid; i += 1) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 100 && client.state !== "ready" && !/giving up/.test(client.lastError ?? ""); i += 1) await new Promise((r) => setTimeout(r, 20));
  }
  assert.match(client.lastError, /giving up after 1 restarts/);
});

test("a band whose history is too long says so instead of warming forever", async (t) => {
  const source = createBotBands({ enabled: true, engine: {}, log: () => {}, fetchCandles: async () => { throw new Error("nothing should be fetched"); } });
  t.after(() => source.stop());
  const bot = { id: "avg-1", settings: { symbol: "BTCUSDT", bandTimeframe: "1m", bandLookbackDays: 30, bandRisk: 2 } };
  source.bandFor(bot);
  await new Promise((resolve) => setImmediate(resolve));
  const band = source.bandFor(bot);
  assert.notEqual(band.state, "ready");
  assert.match(band.note, /30-day lookback at 1m needs 43200 candles/);
});

/* --------------------------------------------------------- stopping the server */

test("work in flight is waited for, but not for ever", async () => {
  const work = new InFlight();
  assert.equal(work.watch(null), null);
  let answer;
  const venue = work.watch({ name: "x", place: () => new Promise((resolve) => { answer = resolve; }), async fail() { throw new Error("no"); } });
  assert.equal(venue.name, "x");
  assert.equal(venue.positions, undefined, "a call the exchange does not have stays absent");
  await assert.rejects(venue.fail(), /no/);
  assert.equal(work.count, 0);
  const placed = venue.place();
  assert.equal(work.count, 1);
  assert.equal(await work.settled(60, 20), false);
  answer("ok");
  assert.equal(await placed, "ok");
  assert.equal(await work.settled(1_000, 20), true);
});

/** The practice Bybit behind a door that can hold one path's answers back. */
async function slowBybit(t, holdMs) {
  const bybit = await startFakeBybit();
  const seen = [];
  const door = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const path = new URL(req.url, "http://door").pathname;
      seen.push(path);
      const body = Buffer.concat(chunks);
      const { host, connection, "content-length": _, ...headers } = req.headers;
      const answer = await fetch(`${bybit.url}${req.url}`, { method: req.method, headers, ...(body.length ? { body } : {}) });
      const text = await answer.text();
      if (path === "/v5/order/create") await new Promise((r) => setTimeout(r, holdMs));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(text);
    });
  });
  door.listen(0, "127.0.0.1");
  await once(door, "listening");
  t.after(async () => { door.closeAllConnections(); door.close(); await bybit.close(); });
  return { bybit, seen, url: `http://127.0.0.1:${door.address().port}` };
}

/** A data folder with a connected practice account and one bot that opens a trade straight away. */
async function installWithBot(t, exchange) {
  const dir = folder(t);
  const dataFile = join(dir, "trellis.json");
  const settings = seedSettings();
  const accounts = new AccountStore({ path: join(dir, "accounts.json"), secret: "audit-core" });
  const desk = new TradingDesk({ accounts, settings, dataFile, bybitBaseUrl: exchange.url });
  const { account } = await desk.connect({ exchange: "bybit", kind: "demo", apiKey: exchange.bybit.key, apiSecret: exchange.bybit.secret });
  settings.contexts[account.ctx].averagingBots = {
    "avg-1": { name: "Audit", enabled: true, state: "running", settings: { ...AVERAGING_DEFAULT, symbol: "SOLUSDT", startWhen: "now" } },
  };
  saveSettings(dataFile, settings);
  exchange.seen.length = 0;
  return { dir, dataFile };
}

function startServer(t, { dir, dataFile }, exchange, extra = {}) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
    cwd: serverDir, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: "0", TRELLIS_DATA: dataFile, TRELLIS_ACCOUNTS: join(dir, "accounts.json"),
      TRELLIS_SECRET: "audit-core", TRELLIS_OFFLINE: "1", TRELLIS_BYBIT_REST: exchange.url, TRELLIS_LOGIN_PASSWORD: "", TRELLIS_PUBLIC_ORIGIN: "", ...extra,
    },
  });
  const server = { child, log: "", exited: once(child, "exit") };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { server.log += chunk; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await server.exited; } });
  return server;
}

async function until(what, check) {
  for (let i = 0; i < 1500; i += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const skipOnWindows = process.platform === "win32" ? "Windows has no stop signal to catch" : false;

test("stopping lets the order under way finish, and an idle browser connection does not hold it", { timeout: 60_000, skip: skipOnWindows }, async (t) => {
  const exchange = await slowBybit(t, 1_000);
  const install = await installWithBot(t, exchange);
  const probe = createServer(() => {}).listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const server = startServer(t, install, exchange, { PORT: String(port) });
  await until("the server", () => server.log.includes("[server] listening"));
  const idle = connect(port, "127.0.0.1");
  idle.on("error", () => {});
  t.after(() => idle.destroy());
  await once(idle, "connect");

  await until("the bot's first order", () => exchange.seen.includes("/v5/order/create"));
  const stopped = Date.now();
  server.child.kill("SIGTERM");
  server.child.kill("SIGINT");
  const [code] = await server.exited;
  assert.equal(code, 0, server.log);
  assert.ok(Date.now() - stopped < 5_000, "inside the time `trellis stop` allows");

  const deal = JSON.parse(readFileSync(join(install.dir, "deals.json"), "utf8"))["avg-1"];
  t.diagnostic(JSON.stringify({ state: deal.state, calls: exchange.seen }));
  assert.equal(deal.state, "open", "the trade was seen through, not left at entering");
  const [position] = Object.values(exchange.bybit.state.positions);
  assert.ok(position.size > 0);
});

test("a second copy on a port in use says so and never touches the exchange", { timeout: 60_000 }, async (t) => {
  const exchange = await slowBybit(t, 0);
  const install = await installWithBot(t, exchange);
  const busy = createServer(() => {});
  busy.listen(0, "localhost");   // the same address the desk will get, IPv4 or IPv6
  await once(busy, "listening");
  t.after(() => busy.close());
  // By name, the refusal comes a moment later than the bots' first round would.
  const server = startServer(t, install, exchange, { HOST: "localhost", PORT: String(busy.address().port) });
  const [code] = await server.exited;
  t.diagnostic(server.log);
  assert.equal(code, 1);
  assert.match(server.log, /is already in use\. Trellis may already be running/);
  assert.doesNotMatch(server.log, /\n\s+at /, "no stack trace");
  assert.deepEqual(exchange.seen, []);
});

test("only one server can own a data folder, and a crash releases it", { timeout: 25_000 }, async (t) => {
  const exchange = { url: "http://127.0.0.1:1" };
  const dir = folder(t);
  const otherDir = folder(t);
  const probes = [createServer(), createServer()];
  await Promise.all(probes.map((probe) => {
    probe.listen(0, "127.0.0.1");
    return once(probe, "listening");
  }));
  const [firstPort, secondPort] = probes.map((probe) => String(probe.address().port));
  await Promise.all(probes.map((probe) => new Promise((resolve) => probe.close(resolve))));

  const start = (dir, file, PORT, extra = {}) => startServer(t, { dir, dataFile: join(dir, file) }, exchange, { PORT, TRELLIS_BOTS: "0", ...extra });
  const waitReady = (server) => until("the server", () => server.log.includes("[server] listening"));
  const first = start(dir, "trellis.json", firstPort);
  await waitReady(first);

  const refused = start(dir, "alternate.json", secondPort, { TRELLIS_PUBLIC_ORIGIN: "https://trellis.test" });
  await until("the competing server's verdict", () => refused.child.exitCode !== null || refused.log.includes("[server] listening"));
  assert.equal(refused.child.exitCode, 1, "a different port and settings filename cannot share the folder");
  assert.match(refused.log, /Trellis is already using the data folder/);
  assert.doesNotMatch(refused.log, /\[auth\]|\[engine\]|\n\s+at /);
  assert.ok(!readdirSync(dir).includes("login.hash"), "the refused process never set up credentials");

  const other = start(otherDir, "trellis.json", secondPort);
  await waitReady(other);
  assert.equal(first.child.exitCode, null, "both independent desks can run");
  for (const port of [firstPort, secondPort]) {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.ok, true);
  }

  first.child.kill("SIGKILL");
  await first.exited;
  const restarted = start(dir, "trellis.json", firstPort);
  await waitReady(restarted);
  for (const server of [other, restarted]) {
    server.child.kill("SIGKILL");
    await server.exited;
  }
});

test("a damaged bot row or a background failure never takes the desk down", { timeout: 60_000 }, async (t) => {
  const exchange = await slowBybit(t, 0);
  const install = await installWithBot(t, exchange);
  // A damaged bot row makes the bots' round fail where nothing catches it.
  const settings = JSON.parse(readFileSync(install.dataFile, "utf8"));
  for (const context of Object.values(settings.contexts)) context.averagingBots = { "avg-1": null };
  writeFileSync(install.dataFile, JSON.stringify(settings));
  const server = startServer(t, install, exchange);
  // The damaged row is passed over by the bots' round (or, failing that, the
  // failure is written down): either way the desk must still be up afterwards.
  await new Promise((resolve) => setTimeout(resolve, 4000));
  assert.doesNotMatch(server.log, /\n\s+at /, "no stack trace");
  assert.equal(server.child.exitCode, null, server.log);
});
