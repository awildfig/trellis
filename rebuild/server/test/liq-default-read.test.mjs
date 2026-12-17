import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const context = "env:futures";
const peer = "peer:inverse";
const home = "bybit-usdt";
const inverse = "bybit-inverse";
const symbol = "BTCUSDT";
const epoch = 1_800_000_000_000;
const paths = ["sources", "screener", "percentiles"];
const stops = [20, 40, 50, 60, 75, 80, 90, 95, 99];
const noAggregate = { biggest: null, count: 0, longUsd: 0, shortUsd: 0 };

function fixture(t, initial = {}, accountDocument) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-liq-default-read-")));
  const dataFile = join(root, "settings.json");
  const accountFile = join(root, "accounts.json");
  const entry = { pairMode: "manual", manualPairs: [symbol] };
  const contexts = { [context]: { entry: { ...entry, ...initial } },
    [peer]: { entry: { ...entry, manualPairs: ["BTCUSD"], liqSources: [inverse] } },
    "provider:futures": { entry }, "other:futures": { entry } };
  writeFileSync(dataFile, JSON.stringify({ contexts }));
  if (accountDocument !== undefined) writeFileSync(accountFile, accountDocument);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, dataFile, accountFile };
}

const bootScript = `
  import { once } from "node:events";
  import { mock } from "node:test";
  let now = ${epoch}, attached, hub;
  if (process.env.TRELLIS_TICK_MS) {
    Date.now = () => now;
    const liqUrl = new URL("./src/feed/liq.ts", import.meta.url);
    const schedulerUrl = new URL("./src/runtime/scheduler.ts", import.meta.url);
    const liq = await import(liqUrl);
    const scheduler = await import(schedulerUrl);
    const deny = () => { throw new Error("Unexpected transport call"); };
    hub = new liq.LiqHub({ env: {}, now: () => now, monotonicNow: () => now - ${epoch},
      connect: deny, fetchBybit: deny, fetchPublic: deny });
    mock.module(liqUrl, { namedExports: { ...liq, ensureLiqFeed: () => hub } });
    mock.module(schedulerUrl, { namedExports: { ...scheduler, startTickScheduler: (options) => {
      attached = options;
      return { stop() {} };
    } } });
  }
  const { server } = await import("./src/server.ts");
  if (!server.listening) await once(server, "listening");
  process.on("message", ({ action, context }) => {
    if (action === "frames") {
      now += 100;
      process.send([hub.streamFor("${home}").receiveText(JSON.stringify({
        topic: "allLiquidation.BTCUSDT", data: [{s: "BTCUSDT", T: now, v: 2, p: 20, S: "Buy"}]
      })), hub.streamFor("${inverse}").receiveText(JSON.stringify({
        topic: "allLiquidation.BTCUSD", data: [{s: "BTCUSD", T: now, v: 8, p: 100, S: "Sell"}]
      }))]);
    } else if (action === "snapshot") {
      process.send(attached.source({ context, settings: attached.settings, botId: "bot1", now,
        monotonicNow: now - ${epoch} }).prints.map(({source, symbol}) => ({source, symbol})));
    }
  });
  process.send(server.address());
`;

async function boot(t, { root, dataFile, accountFile }, withFixtureFeed = false) {
  const child = spawn(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "--eval", bootScript], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { HOST: "127.0.0.1", PORT: "0", TRELLIS_DATA: dataFile, TRELLIS_ACCOUNTS: accountFile, TRELLIS_OFFLINE: "1",
      TRELLIS_ENGINE_BIN: join(root, "no-core"), TRELLIS_ENGINE_MAX_RESTARTS: "0", ...(withFixtureFeed ? { TRELLIS_TICK_MS: "60000" } : {}) },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const exited = once(child, "exit");
  const logs = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => logs.push(String(chunk)));
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  t.after(stop);
  const [address] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(10_000) }),
    exited.then(() => { throw new Error(`Server exited before listening\n${logs.join("")}`); }),
  ]);
  assert.equal(address.address, "127.0.0.1");

  async function request(path, query = `?ctx=${context}`, patch) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/${path}${query}`, {
      redirect: "error", signal: AbortSignal.timeout(5_000),
      ...(patch ? { method: "PATCH", body: JSON.stringify(patch), headers: { "content-type": "application/json" } } : {}),
    });
    const contentType = response.headers.get("content-type");
    return { status: response.status, body: contentType?.startsWith("application/json") ? await response.json() : await response.text() };
  }
  async function getFamily(id = context) {
    const replies = await Promise.all(paths.map((name) => request(`liq/${name}`, `?ctx=${id}`)));
    assert.deepEqual(replies.map(({ status }) => status), [200, 200, 200]);
    return replies.map(({ body }) => body);
  }
  async function feed(action, id = context) {
    const reply = once(child, "message", { signal: AbortSignal.timeout(5_000) });
    child.send({ action, context: id });
    return (await reply)[0];
  }
  return { request, getFamily, feed, stop };
}

function fileState({ root }) {
  return readdirSync(root).map((name) => {
    const file = join(root, name);
    return [name, readFileSync(file, "utf8"), statSync(file, { bigint: true }).mtimeNs];
  });
}

function assertFamily([sources, screen, percentiles], { selected, enabled = [], labels = {}, count = 0, longUsd = 0, shortUsd = 0 }) {
  assert.deepEqual([sources.selected, screen.sources, percentiles.sources], [selected, selected, selected]);
  assert.deepEqual(sources.sources.filter(({ enabled }) => enabled).map(({ id }) => id), enabled);
  assert.deepEqual(screen.rows.map(({ src }) => src), Array(count).fill(selected[0]));
  assert.deepEqual(screen.agg5m, count ? { count, longUsd, shortUsd, biggest: screen.rows.at(-1) } : noAggregate);
  const { sourceLabels, source, rows, windowDays, targetPrints, generatedAtMs, stops: actualStops } = percentiles;
  assert.deepEqual({ sourceLabels, source, rows, windowDays, targetPrints, stops: actualStops },
    { sourceLabels: labels, source: "local", rows: [], windowDays: 30, targetPrints: 1000, stops });
  assert.ok(Number.isSafeInteger(generatedAtMs) && generatedAtMs > 0);
}

const homeLabels = { [home]: "Bybit USDT Perps" };

test("first boot projects the known default even with the feed disabled", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const app = await boot(t, files);
  const before = fileState(files);
  const observed = await app.getFamily();
  assert.deepEqual(observed[0].sources, []);
  assert.deepEqual(fileState(files), before);
  t.diagnostic(JSON.stringify(observed));
  assertFamily(observed, { selected: [home], labels: homeLabels });
});

test("clear and restart project one default across the feed-backed replies and first eligible snapshot", { timeout: 30_000 }, async (t) => {
  const files = fixture(t, { liqSources: [inverse] });
  const app = await boot(t, files, true);
  const selected = (doc) => doc.contexts[context].entry;
  assert.deepEqual(await app.feed("frames"), [1, 1]);
  assert.deepEqual(await app.feed("snapshot"), [{ source: inverse, symbol }]);

  const patch = { contexts: { [context]: { entry: { liqSources: null } } } };
  const result = await app.request("config", undefined, patch);
  assert.equal(result.status, 200);
  assert.equal(Object.hasOwn(selected(result.body), "liqSources"), false);
  const before = fileState(files);
  assert.equal(Object.hasOwn(selected((await app.request("config")).body), "liqSources"), false);
  assert.deepEqual(await app.feed("snapshot"), []);
  assert.deepEqual(await app.feed("frames"), [1, 1]);
  assert.deepEqual(await app.feed("snapshot"), [{ source: home, symbol }]);
  assert.deepEqual(await app.feed("snapshot"), []);
  const cleared = await app.getFamily();
  const inversePeer = await app.getFamily(peer);
  assert.deepEqual(fileState(files), before);
  await app.stop();

  const restarted = await boot(t, files, true);
  assert.deepEqual(await restarted.feed("frames"), [1, 1]);
  assert.deepEqual(await restarted.feed("snapshot"), [{ source: home, symbol }]);
  assert.deepEqual(await restarted.feed("snapshot"), []);
  const reloaded = await restarted.getFamily();
  assert.deepEqual(fileState(files), before);
  t.diagnostic(JSON.stringify({ cleared, reloaded, inversePeer }));
  assertFamily(cleared, { selected: [home], enabled: [home], labels: homeLabels, count: 2, longUsd: 80 });
  assertFamily(reloaded, { selected: [home], enabled: [home], labels: homeLabels, count: 1, longUsd: 40 });
  assertFamily(inversePeer, { selected: [inverse], enabled: [inverse], labels: { [inverse]: inverse }, count: 2, shortUsd: 16 });
});

test("account-backed and unreadable states retain their previous readback", { timeout: 30_000 }, async (t) => {
  const files = fixture(t, {}, JSON.stringify({ salt: "fixture", activeId: "env", accounts: [{ id: "env", exchange: "binance" }] }));
  const app = await boot(t, files, true);
  let before = fileState(files);
  assertFamily(await app.getFamily(), { selected: [] });
  assert.deepEqual(fileState(files), before);
  writeFileSync(files.accountFile, "{");
  before = fileState(files);
  assertFamily(await app.getFamily(), { selected: [] });
  assert.deepEqual(fileState(files), before);

  const malformedList = JSON.stringify({ salt: "fixture", activeId: null, accounts: [null] });
  writeFileSync(files.accountFile, malformedList);
  before = fileState(files);
  assertFamily(await app.getFamily(), { selected: [] });
  assert.deepEqual(fileState(files), before);
});

test("legacy account ownership leaves absent liquidation reads unchanged", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const settings = JSON.parse(readFileSync(files.dataFile, "utf8"));
  settings.accounts = [{ id: "legacy", contextId: context, venue: "binance" }];
  writeFileSync(files.dataFile, JSON.stringify(settings));
  const app = await boot(t, files);
  const before = fileState(files);
  assertFamily(await app.getFamily(), { selected: [] });
  assert.deepEqual(fileState(files), before);
});

test("only strictly readable account files can prove a missing override", { timeout: 30_000 }, async (t) => {
  const accountDocument = (accounts) => JSON.stringify({ salt: "fixture", activeId: null, accounts });
  const empty = accountDocument([]);
  const peerOnly = accountDocument([{ id: "peer", exchange: "binance" }]);
  const override = accountDocument([{ id: "env", exchange: "binance" }]);
  const cases = [
    ["plain peer", peerOnly, [home]],
    ["BOM peer", `\uFEFF${peerOnly}`, []],
    ["BOM empty", `\uFEFF${empty}`, []],
    ["BOM override", `\uFEFF${override}`, []],
    ["plain override", override, []],
    ["repaired plain peer", peerOnly, [home]],
    ["plain empty", empty, [home]],
  ];
  const files = fixture(t, {}, peerOnly);
  const app = await boot(t, files, true);
  const outcomes = {};
  for (const [label, document, expected] of cases) {
    writeFileSync(files.accountFile, document);
    const before = fileState(files);
    const [sources, screen, percentiles] = await app.getFamily();
    assert.deepEqual(fileState(files), before);
    outcomes[label] = { selected: [sources.selected, screen.sources, percentiles.sources],
      enabled: sources.sources.filter(({ enabled }) => enabled).map(({ id }) => id),
      labels: percentiles.sourceLabels };
    t.diagnostic(JSON.stringify({ label, expected, ...outcomes[label] }));
  }
  assert.deepEqual(outcomes, Object.fromEntries(cases.map(([label, , expected]) => [label, {
    selected: [expected, expected, expected], enabled: expected, labels: expected.length ? homeLabels : {},
  }])));
});

test("configured arrays, exact-context refusals and unscoped screener retain their replies", { timeout: 30_000 }, async (t) => {
  const files = fixture(t, { liqSources: [] });
  const app = await boot(t, files);
  const before = fileState(files);
  assertFamily(await app.getFamily(), { selected: [] });
  for (const other of ["other:futures", "provider:futures"]) assertFamily(await app.getFamily(other), { selected: [] });
  assertFamily(await app.getFamily(peer), { selected: [inverse], labels: { [inverse]: inverse } });
  const refusals = ["Liquidation source read", "Screener read", "Liquidation size percentile read"];
  for (const [index, name] of paths.entries()) {
    for (const [query, ctx] of [["", null], ["?ctx=gone:futures", "gone:futures"]]) {
      assert.deepEqual(await app.request(`liq/${name}`, query), {
        status: 400, body: { ctx, error: `${refusals[index]} requires an exact ctx.`, ok: false },
      });
    }
  }
  assert.deepEqual(await app.request("liq/screener", `?ctx=${context}&all=1`), { status: 404, body: "not found" });
  assert.deepEqual(fileState(files), before);
});
