import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { VENUE_REST_ENV } from "../src/execution/service.ts";
import { seedSettings } from "../src/state/store.ts";

const serverDir = fileURLToPath(new URL("../", import.meta.url));
const configPath = "/api/config?ctx=env%3Afutures";

test("a failed config save leaves running and persisted settings intact through retry", { timeout: 30_000 }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-config-persistence-")));
  const dataFile = join(root, "trellis.json");
  let stop = async () => {};
  t.after(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });

  async function boot() {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", `
      import { once } from "node:events";
      const { server } = await import("./src/server.ts");
      if (!server.listening) await once(server, "listening");
      process.send(server.address().port);
    `], {
      cwd: serverDir,
      env: {
        HOST: "127.0.0.1", PORT: "0", TRELLIS_DATA: dataFile, TRELLIS_OFFLINE: "1",
        TRELLIS_ACCOUNTS: join(root, "no-accounts.json"),
        TRELLIS_ENGINE_BIN: join(root, "no-core"), TRELLIS_ENGINE_MAX_RESTARTS: "0",
        ...Object.fromEntries(Object.values(VENUE_REST_ENV).map((name) => [name, "http://127.0.0.1:1"])),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const exited = once(child, "exit");
    const logs = [];
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => logs.push(String(chunk)));
    stop = async () => {
      child.kill();
      await exited;
    };
    const [port] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10_000) }),
      exited.then(() => { throw new Error(`server exited before listening\n${logs.join("")}`); }),
    ]);
    return async (patch) => {
      const response = await fetch(`http://127.0.0.1:${port}${configPath}`, {
        ...(patch === undefined ? {} : {
          method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      return { status: response.status, body: await response.json() };
    };
  }

  const seed = seedSettings();
  seed.entry.entrySizeUsd = 100;
  seed.strategy.takerFeePct = 0.055;
  writeFileSync(dataFile, JSON.stringify(seed));
  const beforeBytes = readFileSync(dataFile);
  const request = await boot();
  const original = await request();
  assert.equal(original.status, 200);
  assert.equal(original.body.entry.entrySizeUsd, 100);

  // A directory at the temporary write path reliably blocks persistence even as root.
  const blockedPath = `${dataFile}.tmp`;
  mkdirSync(blockedPath);
  const entryPatch = { entry: { entrySizeUsd: 200 } };
  const failed = await request(entryPatch);
  assert.equal(failed.status, 500);
  assert.equal(failed.body.ok, false);
  assert.match(failed.body.error, /^The settings could not be written:/);
  const afterFailure = await request();
  t.diagnostic(`blocked PATCH ${failed.status}, GET entry size ${afterFailure.body.entry.entrySizeUsd}`);
  assert.deepEqual(readFileSync(dataFile), beforeBytes);
  assert.deepEqual(afterFailure, original);

  rmdirSync(blockedPath);
  const unrelated = await request({ strategy: { takerFeePct: 0.06 } });
  assert.equal(unrelated.status, 200);
  assert.equal(unrelated.body.entry.entrySizeUsd, 100);
  assert.equal(unrelated.body.strategy.takerFeePct, 0.06);
  assert.equal(JSON.parse(readFileSync(dataFile, "utf8")).entry.entrySizeUsd, 100);
  t.diagnostic(`unrelated PATCH ${unrelated.status}, saved entry size ${unrelated.body.entry.entrySizeUsd}`);

  const retried = await request(entryPatch);
  assert.equal(retried.status, 200);
  assert.equal(retried.body.entry.entrySizeUsd, 200);
  assert.equal(retried.body.strategy.takerFeePct, 0.06);
  await stop();
  const restarted = await boot();
  const restored = await restarted();
  assert.deepEqual(restored, retried);
  t.diagnostic(`retried PATCH ${retried.status}, restarted GET ${restored.status}, restored entry size ${restored.body.entry.entrySizeUsd}`);
});
