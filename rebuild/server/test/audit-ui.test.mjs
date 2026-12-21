/**
 * What the screens rely on the server for, over HTTP against the practice Bybit:
 *
 *   - an imported settings file puts its bots on the account in use, where the
 *     person can see them, not on the market from before an account was connected;
 *   - a refused disconnect says what to do when the bot is off but holds a trade.
 *
 * Run from `rebuild/server`:
 *   node --experimental-strip-types test/audit-ui.test.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeBybit } from "./fake-bybit/server.mjs";

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const freePort = () => new Promise((done, fail) => {
  const probe = createServer();
  probe.on("error", fail);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => done(port)); });
});

async function desk(t) {
  const fake = await startFakeBybit({ port: await freePort() });
  const dir = mkdtempSync(join(tmpdir(), "trellis-ui-"));
  const base = `http://127.0.0.1:${await freePort()}`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
    cwd: serverDir, stdio: "ignore",
    env: { ...process.env, TRELLIS_OFFLINE: "1", PORT: new URL(base).port, HOST: "127.0.0.1", TRELLIS_DATA: join(dir, "trellis.json"), TRELLIS_BYBIT_REST: fake.url },
  });
  t.after(async () => {
    const gone = new Promise((done) => child.once("exit", done));
    child.kill();
    await gone;
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", origin: base }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    up = await fetch(`${base}/api/health`).then((res) => res.ok, () => false);
    if (!up) await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(up, "the desk started");
  const connected = await call("POST", "/api/accounts", { exchange: "bybit", kind: "demo", label: "Bybit Demo", apiKey: fake.key, apiSecret: fake.secret });
  assert.equal(connected.status, 200, connected.body.error);
  return { call, account: connected.body.account };
}

const botsOn = async (call, ctx) => (await call("GET", `/api/bots/averaging?results=0&ctx=${encodeURIComponent(ctx)}`)).body.bots;

test("imported bots land on the connected account", async (t) => {
  const { call, account } = await desk(t);
  assert.equal((await call("POST", "/api/bots/averaging/create", { ctx: account.ctx, starter: "sol-long" })).status, 200);
  const { bundle } = (await call("GET", "/api/settings/export-bundle")).body;
  assert.equal(bundle.bots.length, 1);

  const named = await call("POST", "/api/settings/import-bundle", { bundle, ctx: account.ctx });
  assert.deepEqual(named.body.imported, { strategies: 0, bots: 1 });
  assert.equal((await botsOn(call, account.ctx)).length, 2, "the imported bot is beside the one here");

  // An older page sends no market: a connected account still comes before the empty one.
  await call("POST", "/api/settings/import-bundle?replace=1", { bundle });
  assert.equal((await botsOn(call, account.ctx)).length, 1);
});

test("a refused disconnect says to close the open trade", async (t) => {
  const { call, account } = await desk(t);
  const made = await call("POST", "/api/bots/averaging/create", { ctx: account.ctx, starter: "sol-long" });
  await call("POST", "/api/bots/averaging/update", { ctx: account.ctx, id: made.body.id, enabled: true });
  const refused = await call("POST", "/api/accounts/remove", { id: account.id });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /close any open trade first/);
});
