// Screen crawl: boots the server on a spare port with a throwaway data folder,
// opens every screen in Chromium and fails on any page error, any console error
// (Content-Security-Policy violations included) or any 500. Calls that answer
// 404, 501 or 503 on first paint are listed as warnings until every screen is
// wired; set SMOKE_STRICT=1 to fail on those too.
//
// Run from the repository root, with Playwright installed:
//   node rebuild/ui/test/smoke.cjs
const { spawn } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const net = require("node:net");
const { chromium } = require("playwright");

const SCREENS = [
  "dashboard", "bots", "bots/bot1", "bots/manual", "create", "create/kind/manual", "accounts", "deals", "positions", "terminal",
  "liquidity", "bands", "hedge", "grids", "strategies", "indicators", "settings", "diagnostics",
  "support",
];
const strict = process.env.SMOKE_STRICT === "1";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not answer /api/health within 10 seconds");
}

(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trellis-smoke-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const serverDir = join(__dirname, "..", "..", "server");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
    cwd: serverDir,
    env: { ...process.env, TRELLIS_OFFLINE: "1", PORT: String(port), HOST: "127.0.0.1", TRELLIS_DATA: join(dataDir, "trellis.json") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  child.stdout.on("data", (d) => (serverLog += d));
  child.stderr.on("data", (d) => (serverLog += d));

  const failures = [];
  const warnings = [];
  let browser;
  try {
    await waitForHealth(base, child);
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    let screen = "(boot)";
    page.on("pageerror", (err) => failures.push(`${screen}: page error: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") failures.push(`${screen}: console error: ${msg.text()}`);
    });
    // The desk is local-only: the page must not fetch anything from anywhere
    // else (fonts included), or it breaks offline and leaks that it is open.
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (url.protocol.startsWith("http") && url.origin !== base) failures.push(`${screen}: outside request to ${url.origin}`);
    });
    page.on("response", (res) => {
      const url = new URL(res.url());
      if (url.origin !== base) return;
      const status = res.status();
      const line = `${screen}: ${res.request().method()} ${url.pathname} answered ${status}`;
      if (status >= 500 && status !== 501 && status !== 503) failures.push(line);
      else if (status === 404 || status === 501 || status === 503) (strict ? failures : warnings).push(line);
    });
    await page.goto(`${base}/`, { waitUntil: "networkidle" });
    await page.evaluate(() => document.fonts.ready);
    for (const family of ["Fraunces", "Bricolage Grotesque"]) {
      const loaded = await page.evaluate((f) => [...document.fonts].some((x) => x.family.replace(/["']/g, "") === f && x.status === "loaded"), family);
      if (!loaded) failures.push(`(boot): the ${family} font did not load from /assets/fonts`);
    }
    for (const name of SCREENS) {
      screen = name;
      await page.goto(`${base}/#/${name}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(300);
    }
  } catch (error) {
    failures.push(`crawl stopped: ${error.message}`);
  } finally {
    if (browser) await browser.close();
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
  }

  // The console listener also sees the browser's own report of a failed
  // request; those are already counted from the response itself.
  const unique = (list) => [...new Set(list)].filter((l) => !/Failed to load resource/.test(l));
  for (const w of unique(warnings)) console.log(`warn  ${w}`);
  const fails = unique(failures);
  for (const f of fails) console.log(`FAIL  ${f}`);
  if (fails.length) {
    console.log(`\n${fails.length} failure(s). Server log:\n${serverLog}`);
    process.exit(1);
  }
  console.log(`ok  ${SCREENS.length} screens, ${unique(warnings).length} warning(s)`);
})();
