import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, rmdirSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { VENUE_REST_ENV } from "../src/execution/service.ts";
import { seedSettings } from "../src/state/store.ts";

const route = "/api/notify/routing";
const ctx = "env:futures";
const unconfigured = {
  status: 200,
  body: {
    ok: true, ctx, accountId: "env",
    notification: {
      scope: "shared", configured: false, sharedConfigured: false, customConfigured: false,
      error: "shared Discord webhook is not configured",
      webhookInUse: { scope: "none", fingerprint: null, savedAt: null, source: "install" },
    },
  },
};

function fixture(t, settings) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-notify-routing-")));
  const dataFile = join(root, "desk.json");
  const accountFile = join(root, "accounts.json");
  if (settings !== undefined) writeFileSync(dataFile, JSON.stringify(settings));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, dataFile, accountFile };
}

async function boot(t, { root, dataFile, accountFile }) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { once } from "node:events";
    const { server } = await import("./src/server.ts");
    if (!server.listening) await once(server, "listening");
    process.send(server.address().port);
  `], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: {
      HOST: "127.0.0.1", PORT: "0", CURRENTS_DATA: dataFile, CURRENTS_ACCOUNTS: accountFile,
      CURRENTS_ENGINE_BIN: join(root, "no-core"), CURRENTS_ENGINE_MAX_RESTARTS: "0",
      ...Object.fromEntries(Object.values(VENUE_REST_ENV).map((name) => [name, "http://127.0.0.1:1"])),
    },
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
  const [port] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(10_000) }),
    exited.then(() => { throw new Error(`server exited before listening\n${logs.join("")}`); }),
  ]);

  async function get(context) {
    const url = new URL(route, `http://127.0.0.1:${port}`);
    if (context !== undefined) url.searchParams.set("ctx", context);
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    assert.match(response.headers.get("content-type"), /^application\/json/);
    return { status: response.status, body: await response.json() };
  }
  return { get, stop };
}

const refusal = (status, ctx, error) => ({ status, body: { ctx, error, ok: false } });
const unsupported = (ctx) => refusal(501, ctx, "notification routing read not implemented");

test("the booted notification read reports only the unconfigured env route", { timeout: 30_000 }, async (t) => {
  const settings = seedSettings();
  settings.contexts["env:spot"] = {};
  settings.contexts["paper:futures"] = {};
  const files = fixture(t, settings);
  const { root, dataFile, accountFile } = files;
  const { get } = await boot(t, files);
  const initialSettings = readFileSync(dataFile);
  const initialFiles = readdirSync(root);
  for (const [input, echoed] of [[undefined, null], ["", ""], ["   ", "   "]]) {
    assert.deepEqual(await get(input), refusal(400, echoed, "Notification routing read requires an exact ctx."));
  }
  assert.deepEqual(await get("  gone:futures  "), refusal(409, "  gone:futures  ",
    "Notification routing read refused: context gone:futures is not available anymore."));

  const first = await get(ctx);
  t.diagnostic(`missing account store: status ${first.status}`);
  assert.deepEqual(first, unconfigured);
  assert.deepEqual(await get(`  ${ctx}  `), unconfigured);
  assert.deepEqual(await get("env:spot"), unsupported("env:spot"));
  assert.deepEqual(await get("paper:futures"), unsupported("paper:futures"));
  assert.equal(existsSync(accountFile), false);
  assert.deepEqual(readdirSync(root), initialFiles);

  mkdirSync(accountFile);
  assert.deepEqual(await get(ctx), unsupported(ctx));
  assert.deepEqual(readdirSync(accountFile), []);
  rmdirSync(accountFile);

  // An active account must never override the account named by the exact context.
  const store = { salt: "synthetic", activeId: "paper", accounts: [{ id: "paper", notificationMode: "off" }] };
  const cases = [
    ["inherited", store, unconfigured],
    ["explicit inherit", { ...store, envNotificationMode: "inherit" }, unconfigured],
    ["off", { ...store, envNotificationMode: "off" }, unsupported(ctx)],
    ["custom", { ...store, envNotificationMode: "custom" }, unsupported(ctx)],
    ["unknown mode", { ...store, envNotificationMode: "other" }, unsupported(ctx)],
    ["shared ciphertext", { ...store, sharedNotificationWebhookEnc: "fixture-marker" }, unsupported(ctx)],
    ["env ciphertext", { ...store, envNotificationWebhookEnc: "fixture-marker" }, unsupported(ctx)],
    ["wrong store shape", { ...store, accounts: {} }, unsupported(ctx)],
  ];
  for (const [label, document, expected] of cases) {
    const bytes = JSON.stringify(document);
    writeFileSync(accountFile, bytes);
    const actual = await get(ctx);
    assert.deepEqual(actual, expected, label);
    assert.equal(readFileSync(accountFile, "utf8"), bytes, label);
    t.diagnostic(`${label}: status ${actual.status}`);
  }
  writeFileSync(accountFile, "{");
  assert.deepEqual(await get(ctx), unsupported(ctx));
  assert.equal(readFileSync(accountFile, "utf8"), "{");
  writeFileSync(accountFile, JSON.stringify(store));
  assert.deepEqual(await get(ctx), unconfigured);
  assert.deepEqual(readFileSync(dataFile), initialSettings);
  assert.deepEqual(readdirSync(root), [...initialFiles, "accounts.json"].sort());
});

test("a legacy webhook marker remains an unsupported routing state", { timeout: 30_000 }, async (t) => {
  const settings = seedSettings();
  settings.notifications.webhookUrl = "synthetic-legacy-marker";
  const files = fixture(t, settings);
  const { dataFile, accountFile } = files;
  const { get } = await boot(t, files);
  const before = readFileSync(dataFile);
  assert.deepEqual(await get(ctx), unsupported(ctx));
  assert.deepEqual(readFileSync(dataFile), before);
  assert.equal(existsSync(accountFile), false);
});

test("notification routing confirms a genuinely new installation and its restart", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  assert.equal(existsSync(files.dataFile), false);
  const first = await boot(t, files);
  const installedSettings = readFileSync(files.dataFile);
  assert.deepEqual(await first.get(ctx), unconfigured);
  await first.stop();
  const restarted = await boot(t, files);
  assert.deepEqual(await restarted.get(ctx), unconfigured);
  assert.deepEqual(readFileSync(files.dataFile), installedSettings);
  assert.equal(existsSync(files.accountFile), false);
});

test("settings fallback stays unsupported until the repaired settings are loaded", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const broken = '{"notifications":{"webhookUrl":"synthetic-legacy-marker"';
  writeFileSync(files.dataFile, broken);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { get, stop } = await boot(t, files);
    assert.deepEqual(await get(ctx), unsupported(ctx));
    assert.deepEqual(await get(), refusal(400, null, "Notification routing read requires an exact ctx."));
    assert.deepEqual(await get("gone:futures"), refusal(409, "gone:futures",
      "Notification routing read refused: context gone:futures is not available anymore."));
    assert.equal(readFileSync(files.dataFile, "utf8"), broken);
    await stop();
  }

  const repaired = seedSettings();
  repaired.notifications.webhookUrl = "synthetic-legacy-marker";
  writeFileSync(files.dataFile, JSON.stringify(repaired));
  const withMarker = await boot(t, files);
  assert.deepEqual(await withMarker.get(ctx), unsupported(ctx));
  await withMarker.stop();

  repaired.notifications.webhookUrl = "";
  const cleared = JSON.stringify(repaired);
  writeFileSync(files.dataFile, cleared);
  const withoutMarker = await boot(t, files);
  assert.deepEqual(await withoutMarker.get(ctx), unconfigured);
  assert.equal(readFileSync(files.dataFile, "utf8"), cleared);
});

test("a first boot must save the seed before notification routing can confirm its state", { timeout: 30_000 }, async (t) => {
  const files = fixture(t);
  const blockedTemporary = `${files.dataFile}.tmp`;
  mkdirSync(blockedTemporary);
  const failed = await boot(t, files);
  assert.deepEqual(await failed.get(ctx), unsupported(ctx));
  assert.equal(existsSync(files.dataFile), false);
  assert.deepEqual(readdirSync(blockedTemporary), []);
  await failed.stop();

  rmdirSync(blockedTemporary);
  const restarted = await boot(t, files);
  assert.deepEqual(await restarted.get(ctx), unconfigured);
  assert.ok(existsSync(files.dataFile));
});

test("an unresolved account file link stays unsupported until its target is readable", { timeout: 30_000 }, async (t) => {
  const files = fixture(t, seedSettings());
  const target = join(files.root, "linked-accounts.json");
  try {
    symlinkSync(target, files.accountFile, "file");
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    t.skip("Windows does not allow this process to create a file link");
    return;
  }
  const first = await boot(t, files);
  assert.deepEqual(await first.get(ctx), unsupported(ctx));
  assert.equal(readlinkSync(files.accountFile), target);
  assert.equal(existsSync(target), false);
  const store = { salt: "synthetic", accounts: [] };
  writeFileSync(target, JSON.stringify({ ...store, envNotificationMode: "off" }));
  assert.deepEqual(await first.get(ctx), unsupported(ctx));
  const repaired = JSON.stringify(store);
  writeFileSync(target, repaired);
  assert.deepEqual(await first.get(ctx), unconfigured);
  await first.stop();
  const restarted = await boot(t, files);
  assert.deepEqual(await restarted.get(ctx), unconfigured);
  assert.equal(readFileSync(target, "utf8"), repaired);
});
