import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const context = "env:futures";
const configPath = `/api/config?ctx=${encodeURIComponent(context)}`;
const saved = JSON.parse(readFileSync(new URL("../../../corpus/http-gated-baseline.json", import.meta.url), "utf8"));
const post = saved["gated-90-contexts-run-markets-off"];
const state = saved["gated-91-state-after-run-markets-off"];
const planOf = (settings) => ({ present: Object.hasOwn(settings, "runMarkets"), value: settings.runMarkets });

async function boot(t, root, dataFile) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { once } from "node:events";
    const { server } = await import("./src/server.ts");
    if (!server.listening) await once(server, "listening");
    process.send(server.address());
  `], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { HOST: "127.0.0.1", PORT: "0", CURRENTS_DATA: dataFile, CURRENTS_ACCOUNTS: join(root, "no-accounts"),
      CURRENTS_ENGINE_BIN: join(root, "no-engine"), CURRENTS_ENGINE_MAX_RESTARTS: "0" },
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

  async function request({ path, method = "GET", body }) {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(5_000),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  async function inspect() {
    const config = await request({ path: configPath });
    const live = await request(state.case);
    assert.equal(config.status, 200);
    assert.equal(live.status, state.answer.status);
    assert.equal(live.body.ctx, state.answer.json.ctx);
    const disk = readFileSync(dataFile, "utf8");
    const plans = [config.body, live.body.settings, JSON.parse(disk)].map(planOf);
    const { runCtx, viewCtx, runMarket, liveAccounts, switching } = live.body;
    return { plans, disk, activity: { runCtx, viewCtx, runMarket, liveAccounts, switching } };
  }
  return { request, inspect, stop };
}

for (const initialPlan of [undefined, { env: ["futures"], peer: ["spot"] }]) {
  test(`run-markets publishes only after persistence with an ${initialPlan ? "existing" : "absent"} map`,
    { timeout: 30_000 }, async (t) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-run-markets-")));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const dataFile = join(root, "settings.json");
      const original = { contexts: { [context]: { entry: { liqSources: ["bybit-usdt"] } } },
        entry: { entrySizeUsd: 100 }, fixture: { preserve: true }, ...(initialPlan ? { runMarkets: initialPlan } : {}) };
      writeFileSync(dataFile, JSON.stringify(original));
      const app = await boot(t, root, dataFile);
      const before = await app.inspect();

      const blocked = `${dataFile}.tmp`;
      mkdirSync(blocked);
      const failure = await app.request(post.case);
      const afterFailure = await app.inspect();
      renameSync(blocked, join(root, "blocked-staging-directory"));
      const unrelated = await app.request({ path: configPath, method: "PATCH", body: { entry: { entrySizeUsd: 135 } } });
      assert.equal(unrelated.status, 200, JSON.stringify(unrelated.body));
      const afterUnrelated = await app.inspect();
      await app.stop();

      const restarted = await boot(t, root, dataFile);
      const beforeRetry = await restarted.inspect();
      const retry = await restarted.request(post.case);
      const afterRetry = await restarted.inspect();
      const repeated = await restarted.request(post.case);
      const afterRepeated = await restarted.inspect();
      await restarted.stop();
      const restored = await boot(t, root, dataFile);
      const afterRestart = await restored.inspect();
      t.diagnostic(JSON.stringify({ initialPlan, before, failure, afterFailure, afterUnrelated, beforeRetry,
        retry, afterRetry, repeated, afterRepeated, afterRestart }));

      assert.deepEqual(failure, { status: 500, body: { ok: false, error: "The run-markets plan could not be saved." } });
      assert.deepEqual(afterFailure, before);
      const originalPlan = planOf(original);
      assert.deepEqual(before.plans, Array(3).fill(originalPlan));
      assert.deepEqual(afterUnrelated.plans, before.plans);
      const unrelatedDocument = { ...original, entry: { entrySizeUsd: 135 } };
      assert.deepEqual(JSON.parse(afterUnrelated.disk), unrelatedDocument);
      assert.deepEqual(beforeRetry, afterUnrelated);
      assert.deepEqual(retry, { status: post.answer.status, body: { ...post.answer.json, accountId: "env" } });
      assert.deepEqual(repeated, retry);
      const committedPlan = initialPlan ?? state.answer.json.settings.runMarkets;
      assert.deepEqual(afterRetry.plans, Array(3).fill({ present: true, value: committedPlan }));
      assert.deepEqual(JSON.parse(afterRetry.disk), { ...unrelatedDocument, runMarkets: committedPlan });
      assert.deepEqual(afterRepeated, afterRetry);
      assert.deepEqual(afterRestart, afterRetry);
    });
}
