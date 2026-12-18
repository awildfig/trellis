import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const context = "env:futures";
const scope = `?ctx=${encodeURIComponent(context)}`;
const configPath = `/api/config${scope}`;
const entryPatch = (entrySizeUsd) => ({ entry: { entrySizeUsd } });
const strategyPatch = { strategy: { takerFeePct: 0.06 } };

const bootScript = `
  import { once } from "node:events";
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { mock } from "node:test";

  Object.defineProperty(process, "platform", { value: process.env.TRELLIS_TEST_PLATFORM });
  const { writeFileSync: write, renameSync: rename, readFileSync: read } = fs;
  const target = process.env.TRELLIS_DATA;
  const other = target + ".other";
  const trace = [];
  let mode = "clean";
  function deny(code) {
    throw Object.assign(new Error("injected " + code), { code });
  }
  fs.writeFileSync = (file, ...args) => {
    if (file === target + ".tmp" || file === other + ".tmp") {
      trace.push({ op: "stage", file });
      if (mode === "write-fails") deny("EIO");
    }
    return write(file, ...args);
  };
  fs.renameSync = (from, to) => {
    if (to !== target && to !== other) return rename(from, to);
    const staged = read(from, "utf8");
    const disk = fs.existsSync(to) ? read(to, "utf8") : null;
    const status = mode === "transient" || mode === "persistent" ? "EPERM" : mode === "unrelated" ? "EBUSY" : "ok";
    trace.push({ op: "rename", from, to, staged, disk, status });
    if (mode === "transient") mode = "clean";
    if (status !== "ok") deny(status);
    return rename(from, to);
  };
  syncBuiltinESMExports();

  const dispatchUrl = new URL("./src/http/dispatch.ts", import.meta.url);
  const routes = await import(dispatchUrl);
  mock.module(dispatchUrl, { namedExports: { ...routes, dispatch: (rc, deps) => routes.dispatch(rc, {
    ...deps, onSettingsPublished(previous, current) {
      trace.push({ op: "publish", stored: JSON.parse(read(target, "utf8")) });
      deps.onSettingsPublished?.(previous, current);
    },
  }) } });

  const { writeJsonObject } = await import("./src/state/files.ts");
  const { server } = await import("./src/server.ts");
  if (!server.listening) await once(server, "listening");
  process.on("message", ({ action, value }) => {
    if (action === "mode") { mode = value; process.send(true); }
    if (action === "trace") process.send(trace.splice(0));
    if (action === "shared-write") {
      try { writeJsonObject(other, { fixture: true }); process.send("ok"); }
      catch (error) { process.send(error.code); }
    }
  });
  process.send(server.address());
`;

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-settings-rename-")));
  const file = join(root, "settings.json");
  const before = JSON.stringify({ entry: { entrySizeUsd: 100 }, strategy: { takerFeePct: 0.055 },
    contexts: { [context]: { entry: {} } }, bots: [{ id: "bot1", ctx: context }] });
  writeFileSync(file, before);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, file, before };
}

async function boot(t, { root, file }, platform = "win32") {
  const child = spawn(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "--eval", bootScript], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { HOST: "127.0.0.1", PORT: "0", TRELLIS_DATA: file, TRELLIS_OFFLINE: "1", TRELLIS_ACCOUNTS: join(root, "no-accounts"),
      TRELLIS_ENGINE_BIN: join(root, "no-engine"), TRELLIS_ENGINE_MAX_RESTARTS: "0", TRELLIS_TEST_PLATFORM: platform },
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
    exited.then(() => { throw new Error(`Listener stopped before boot\n${logs.join("")}`); }),
  ]);
  assert.equal(address.address, "127.0.0.1");
  async function request(path = configPath, body, method = "PATCH") {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      signal: AbortSignal.timeout(5_000), redirect: "error",
      ...(body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  async function control(action, value) {
    const answer = once(child, "message", { signal: AbortSignal.timeout(5_000) });
    child.send({ action, value });
    return (await answer)[0];
  }
  return { request, patch: (patch) => request(configPath, patch), control, stop };
}

function assertAttempts(trace, file, statuses, before, publish) {
  assert.deepEqual(trace.map(({ op }) => op), ["stage", ...statuses.map(() => "rename"), ...(publish ? ["publish"] : [])]);
  assert.equal(trace[0].file, `${file}.tmp`);
  const attempts = trace.filter(({ op }) => op === "rename");
  assert.deepEqual(attempts.map(({ status }) => status), statuses);
  for (const attempt of attempts) {
    assert.equal(attempt.from, `${file}.tmp`);
    assert.equal(attempt.to, file);
    assert.equal(attempt.staged, attempts[0].staged);
    assert.equal(attempt.disk, before);
  }
  if (publish) assert.deepEqual(trace.at(-1).stored, JSON.parse(attempts.at(-1).staged));
}

test("first success publishes once; Windows EPERM retries the same staged file", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const app = await boot(t, files);
  const first = await app.patch(entryPatch(110));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assertAttempts(await app.control("trace"), files.file, ["ok"], files.before, true);
  const before = readFileSync(files.file, "utf8");

  await app.control("mode", "transient");
  const retried = await app.patch(entryPatch(200));
  const trace = await app.control("trace");
  t.diagnostic(JSON.stringify({ response: retried, trace }));
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assertAttempts(trace, files.file, ["EPERM", "ok"], before, true);
  assert.equal(existsSync(`${files.file}.tmp`), false);
  assert.equal(JSON.parse(readFileSync(files.file, "utf8")).entry.entrySizeUsd, 200);
  assert.deepEqual(await app.request(), retried);
  await app.stop();
  const restarted = await boot(t, files);
  assert.deepEqual(await restarted.request(), retried);
});

test("Windows retry exhaustion keeps the rejected edit out of reads, restart and unrelated saves", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const app = await boot(t, files);
  const original = await app.request();
  await app.control("mode", "persistent");
  const failed = await app.patch(entryPatch(200));
  const trace = await app.control("trace");
  t.diagnostic(JSON.stringify({ response: failed, trace }));
  assert.deepEqual(failed, { status: 500, body: { ok: false, error: "The settings could not be written: injected EPERM" } });
  assertAttempts(trace, files.file, Array(4).fill("EPERM"), files.before, false);
  assert.equal(readFileSync(files.file, "utf8"), files.before);
  assert.deepEqual(await app.request(), original);
  await app.stop();

  const restarted = await boot(t, files);
  assert.deepEqual(await restarted.request(), original);
  const unrelated = await restarted.patch(strategyPatch);
  assert.equal(unrelated.status, 200, JSON.stringify(unrelated.body));
  assert.equal(unrelated.body.entry.entrySizeUsd, 100);
  assert.equal(unrelated.body.strategy.takerFeePct, 0.06);
  assert.equal(JSON.parse(readFileSync(files.file, "utf8")).entry.entrySizeUsd, 100);
  const retried = await restarted.patch(entryPatch(200));
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.entry.entrySizeUsd, 200);
  assert.equal(retried.body.strategy.takerFeePct, 0.06);
  assert.deepEqual(await restarted.request(), retried);
  await restarted.stop();
  const restored = await boot(t, files);
  assert.deepEqual(await restored.request(), retried);
});

test("overlapping config and bot-order saves preserve both updates", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const app = await boot(t, files);
  await app.control("mode", "transient");
  const [settings, order] = await Promise.all([
    app.patch(entryPatch(220)),
    app.request(`/api/bots/order${scope}`, { ctx: context, order: ["bot1"] }, "POST"),
  ]);
  const trace = await app.control("trace");
  t.diagnostic(JSON.stringify({ responses: [settings, order], trace }));
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  assert.equal(order.status, 200, JSON.stringify(order.body));
  assert.deepEqual(order.body.order, ["bot1"]);

  const firstIsConfig = trace[3].op === "publish";
  const boundary = firstIsConfig ? 4 : 3;
  assertAttempts(trace.slice(0, boundary), files.file, ["EPERM", "ok"], files.before, firstIsConfig);
  assertAttempts(trace.slice(boundary), files.file, ["ok"], trace[2].staged, !firstIsConfig);
  const visible = (await app.request()).body;
  const saved = JSON.parse(readFileSync(files.file, "utf8"));
  for (const value of [visible, saved]) {
    assert.equal(value.entry.entrySizeUsd, 220);
    assert.deepEqual(value.botOrder[context], ["bot1"]);
  }
});

test("write failure, unrelated rename errors and shared writers do not retry", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const app = await boot(t, files);
  for (const [mode, error, ops] of [["write-fails", "EIO", ["stage"]], ["unrelated", "EBUSY", ["stage", "rename"]]]) {
    await app.control("mode", mode);
    const failed = await app.patch(entryPatch(210));
    assert.deepEqual(failed, { status: 500, body: { ok: false, error: `The settings could not be written: injected ${error}` } });
    assert.deepEqual((await app.control("trace")).map(({ op }) => op), ops);
    assert.equal(readFileSync(files.file, "utf8"), files.before);
    assert.equal((await app.request()).body.entry.entrySizeUsd, 100);
  }
  await app.control("mode", "transient");
  assert.equal(await app.control("shared-write"), "EPERM");
  assertAttempts(await app.control("trace"), `${files.file}.other`, ["EPERM"], null, false);
  assert.equal(existsSync(`${files.file}.other`), false);
});

test("non-Windows settings rename preserves the original single attempt", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const app = await boot(t, files, "linux");
  await app.control("mode", "transient");
  const failed = await app.patch(entryPatch(230));
  assert.deepEqual(failed, { status: 500, body: { ok: false, error: "The settings could not be written: injected EPERM" } });
  assertAttempts(await app.control("trace"), files.file, ["EPERM"], files.before, false);
  assert.equal(readFileSync(files.file, "utf8"), files.before);
});
