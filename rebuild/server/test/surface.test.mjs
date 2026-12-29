// Golden test of the whole HTTP surface.
//
// Boots the server on a spare port with a fresh data folder and asks every
// registered route one plain question: GET routes with the seed's context, and
// every other method with an empty JSON body. Each answer's status, content
// type and JSON (with clocks, ids and paths blanked) is compared with
// `golden/surface.json`, so any change to what the desk answers shows up in
// review instead of slipping through.
//
// After an intended change, regenerate the file and review its diff:
//
//   node --experimental-strip-types test/surface.test.mjs --update
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { routes } from "../src/http/dispatch.ts";

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = join(here, "..");
const goldenFile = join(here, "golden", "surface.json");
const update = process.argv.includes("--update");
const CTX = "env:futures";

const VOLATILE_KEYS = new Set([
  "lastUniverseRefresh", "nextUniverseRefresh", "since", "equityCurve", "equityCurveUsdt",
  "at", "ts", "now", "time", "timestamp", "uptime", "pid", "nonce", "token", "requestId",
  "path", "cwd", "hostname", "mem", "rss", "heapUsed", "version", "secret", "dataFile", "file", "dir",
]);
const VOLATILE_SUFFIXES = ["At", "AtMs", "Ms", "Id", "Path", "Dir", "Secret"];
const isVolatile = (key) => VOLATILE_KEYS.has(key) || VOLATILE_SUFFIXES.some((s) => key.endsWith(s));

function normalise(value, key = "", root = "") {
  if (key && isVolatile(key)) return "<volatile>";
  if (Array.isArray(value)) return value.map((item) => normalise(item, "", root));
  if (value && typeof value === "object") {
    const out = {};
    for (const name of Object.keys(value).sort()) out[name] = normalise(value[name], name, root);
    return out;
  }
  // A sentence that names a file in the throwaway data folder differs by
  // platform (separators, spawn wording), so only its presence is compared.
  if (typeof value === "string" && root && value.includes(root)) return "<mentions the data folder>";
  return value;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-surface-")));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, PORT: String(port), HOST: "127.0.0.1", TRELLIS_DATA: join(dataDir, "trellis.json") };
for (const key of Object.keys(env)) {
  // A developer's own switches (feeds, bot loop, engine) must not change the answers.
  if (/^TRELLIS_(TICK|LIQ|UNIVERSE|BANDS|ENGINE|ACCOUNTS|SECRET)/.test(key)) delete env[key];
}
// Live market data stays off, so the answers never depend on the network.
env.TRELLIS_OFFLINE = "1";
env.TRELLIS_ENGINE_BIN = join(dataDir, "no-engine");
// Bybit is never reached: a closed local port keeps the answers the same on
// every machine, wherever Bybit blocks or answers.
env.TRELLIS_BYBIT_REST = "http://127.0.0.1:9";
// A fixed version, so a new Trellis number does not change the golden answers.
env.TRELLIS_VERSION = "0.1.0";
const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
  cwd: serverDir, env, stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));

const answers = {};
let failed = false;
try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { up = (await fetch(`${base}/api/health`)).ok; } catch {}
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) throw new Error(`server did not start:\n${log}`);

  // GETs first, so every read sees the untouched seed; then the writes.
  const ordered = [...routes].sort((a, b) => (a.method === "GET" ? 0 : 1) - (b.method === "GET" ? 0 : 1));
  for (const route of ordered) {
    // Page documents are checked by the screen crawl; their bytes differ by
    // line endings between a Windows and a Unix checkout.
    if (route.path === "/" || route.path === "/login") continue;
    const name = `${route.method} ${route.path}`;
    const url = `${base}${route.path}${route.method === "GET" ? `?ctx=${encodeURIComponent(CTX)}` : ""}`;
    const res = await fetch(url, {
      method: route.method,
      headers: route.method === "GET" ? {} : { "content-type": "application/json", origin: base },
      body: route.method === "GET" || route.method === "HEAD" ? undefined : "{}",
    });
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim() || null;
    const text = await res.text();
    let body;
    try { body = normalise(JSON.parse(text), "", dataDir); } catch { body = normalise(text, "", dataDir); }
    answers[name] = { status: res.status, type, body };
  }
} catch (error) {
  console.log(`FAIL ${error.message}`);
  failed = true;
} finally {
  child.kill();
  rmSync(dataDir, { recursive: true, force: true });
}

if (!failed && update) {
  mkdirSync(dirname(goldenFile), { recursive: true });
  writeFileSync(goldenFile, `${JSON.stringify(answers, null, 1)}\n`);
  console.log(`wrote ${Object.keys(answers).length} answers to ${goldenFile}`);
} else if (!failed) {
  if (!existsSync(goldenFile)) {
    console.log("FAIL no golden file yet; run with --update and review it");
    failed = true;
  } else {
    const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
    const names = new Set([...Object.keys(golden), ...Object.keys(answers)]);
    let differences = 0;
    for (const name of [...names].sort()) {
      const want = JSON.stringify(golden[name] ?? null);
      const got = JSON.stringify(answers[name] ?? null);
      if (want !== got) {
        differences++;
        console.log(`FAIL ${name}\n  golden ${want.slice(0, 300)}\n  now    ${got.slice(0, 300)}`);
      }
    }
    console.log(`${names.size - differences} of ${names.size} answers match the golden file`);
    failed = differences > 0;
  }
}
process.exit(failed ? 1 : 0);
