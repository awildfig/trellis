import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { liveDataOn } from "../src/feed/switches.ts";

test("public background feeds require consent and offline takes precedence", () => {
  assert.equal(liveDataOn(undefined, {}), false);
  assert.equal(liveDataOn("0", {}), false);
  assert.equal(liveDataOn("1", {}), true);
  assert.equal(liveDataOn("1", { TRELLIS_OFFLINE: "1" }), false);
});

test("fresh desk startup and its home data make no outbound requests", (t) => {
  const root = mkdtempSync(join(tmpdir(), "trellis-privacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { setTimeout as sleep } from "node:timers/promises";
    const calls = [];
    const localFetch = globalThis.fetch;
    globalThis.fetch = async (target) => {
      calls.push(String(target));
      throw new Error("Unexpected outbound HTTP");
    };
    globalThis.WebSocket = class {
      constructor(target) {
        calls.push(String(target));
        throw new Error("Unexpected outbound WebSocket");
      }
    };
    const { server } = await import("./src/server.ts");
    if (!server.listening) await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    for (const path of ["/", "/api/auth/session", "/api/accounts", "/api/health"]) {
      const response = await localFetch(base + path);
      assert.equal(response.status, 200, path);
      await response.arrayBuffer();
    }
    await sleep(350);
    assert.deepEqual(calls, []);
    server.close();
  `;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "--eval", script], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: {
      HOST: "127.0.0.1", PORT: "0", TRELLIS_DATA: join(root, "desk.json"), TRELLIS_ACCOUNTS: join(root, "accounts.json"),
      TRELLIS_ENGINE_BIN: join(root, "no-engine"), TRELLIS_ENGINE_MAX_RESTARTS: "0",
    },
    timeout: 12000,
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr || String(child.error ?? child.stdout));
});
