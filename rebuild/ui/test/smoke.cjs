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
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const SCREENS = [
  "dashboard", "bots", "bots/bot1", "bots/manual", "create", "create/kind/manual", "accounts", "deals", "positions", "terminal",
  "liquidity", "bands", "hedge", "grids", "strategies", "indicators", "settings", "diagnostics",
  "support", "login",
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

async function checkPageMenu(page, base) {
  await page.goto(`${base}/#/dashboard`, { waitUntil: "networkidle" });
  const toggle = page.locator("#pageToggle");
  const menu = page.locator("#pageMenu");
  await toggle.waitFor({ state: "visible" });
  assert.equal(await toggle.textContent(), "Dashboard");
  assert.equal(await page.locator("#nav").isVisible(), false, "the narrow header shows the page menu");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await menu.waitFor({ state: "visible" });
  assert.equal(await menu.locator('[aria-current="page"]').textContent(), "Dashboard");
  assert.ok(await menu.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight && document.documentElement.scrollWidth === innerWidth;
  }), "the open menu fits inside the viewport");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Dashboard", "Tab reaches the page links");
  await page.keyboard.press("Escape");
  assert.equal(await menu.isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), "pageToggle", "Escape returns focus to the dropdown");
  await toggle.click();
  await page.locator(".topbar-row").click({ position: { x: 4, y: 4 } });
  assert.equal(await menu.isVisible(), false, "clicking outside closes the dropdown");

  await page.goto(`${base}/#/accounts`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => document.querySelector("#view h1")?.textContent === "Accounts");
  assert.equal(await page.locator("#view h2").first().textContent(), "Connect Bybit", "the first-run account form comes before the exchange list");
  assert.equal(await page.locator("#view").evaluate((node) => [...node.childNodes].filter((child) => child.nodeType === Node.TEXT_NODE).map((child) => child.textContent.trim()).join("")), "");
  const accountType = page.getByRole("group", { name: "Account type" });
  const demo = accountType.getByRole("button", { name: "Demo", exact: true });
  const creationGuide = page.locator("details").filter({ has: page.locator("summary", { hasText: "Create a Bybit" }) });
  assert.equal(await demo.getAttribute("aria-pressed"), "true", "account setup defaults to Demo");
  assert.equal(await creationGuide.evaluate((guide) => guide.open), false, "key creation steps are available on demand");
  await accountType.getByRole("button", { name: "Real money", exact: true }).click();
  const key = page.getByLabel("API key", { exact: true }).first();
  const permissions = page.locator(`#${await key.getAttribute("aria-describedby")}`);
  assert.ok(await permissions.isVisible(), "real-money permissions remain visible with the guide closed");
  assert.match(await permissions.textContent(), /Leave withdrawals and transfers off/);
  const guideSummary = creationGuide.locator("summary");
  await guideSummary.focus();
  await page.keyboard.press("Enter");
  assert.equal(await creationGuide.evaluate((guide) => guide.open), true, "the key guide opens with the keyboard");
  await guideSummary.click();
  await demo.click();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const sticky = await toggle.evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    return scrollY > 100 && bounds.top >= -1 && bounds.bottom < 160 && bounds.height >= 40;
  });
  assert.ok(sticky, "the dropdown stays at the top when a long page scrolls");

  await toggle.click();
  const help = menu.getByRole("link", { name: "Help", exact: true });
  await help.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#view h1")?.textContent === "Help" && document.activeElement.id === "view");
  assert.equal(await toggle.textContent(), "Help");
  assert.equal(await menu.isVisible(), false, "selecting a page closes the menu");

  const question = page.locator(".faq summary").first();
  await question.focus();
  await page.keyboard.press("Enter");
  assert.ok(await question.evaluate((summary) => summary.parentElement.open), "a help answer can be opened with the keyboard");

  const skip = page.getByRole("link", { name: "Skip to content" });
  await skip.focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.id), "view");
  assert.equal(new URL(page.url()).hash, "#/support", "skipping the navigation keeps the route");
}

async function checkQuickNavigation(page, base) {
  await page.goto(`${base}/#/dashboard`, { waitUntil: "networkidle" });
  const nav = page.getByRole("navigation", { name: "Quick navigation" });
  const toggle = page.locator("#pageToggle");
  const menu = page.getByRole("navigation", { name: "All pages" });
  assert.deepEqual(await nav.getByRole("link").allTextContents(), ["Dashboard", "My bots", "Positions and P&L", "Terminal"]);
  assert.equal(await nav.locator('[aria-current="page"]').textContent(), "Dashboard");
  await nav.getByRole("link", { name: "Terminal", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#nav [aria-current="page"]')?.textContent === "Terminal");
  assert.deepEqual(await nav.getByRole("link").allTextContents(), ["Terminal", "Positions and P&L", "Deals", "Accounts"], "quick links track the open page");
  assert.equal(await toggle.textContent(), "All pages");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await menu.waitFor();
  assert.equal(await menu.locator('[aria-current="page"]').textContent(), "Terminal");
  const settings = menu.getByRole("link", { name: "Settings", exact: true });
  await settings.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('#nav [aria-current="page"]')?.textContent === "Settings");
  assert.equal(await menu.isVisible(), false, "the full menu can reach pages outside the quick links");
  assert.deepEqual(await nav.getByRole("link").allTextContents(), ["Settings", "Accounts", "Diagnostics", "Help"]);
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
    screen = "quick navigation 1024px";
    await page.setViewportSize({ width: 1024, height: 640 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await checkQuickNavigation(page, base);
    for (const viewport of [{ width: 390, height: 820 }, { width: 320, height: 568 }]) {
      screen = `page menu ${viewport.width}px`;
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await checkPageMenu(page, base);
    }
    await page.goto(`${base}/#/bots/manual`, { waitUntil: "networkidle" });
    const toggle = page.locator("#pageToggle");
    assert.equal(await toggle.textContent(), "My bots", "deep links show their parent page");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await page.locator('#pageMenu [aria-current="page"]').focus();
    await page.setViewportSize({ width: 1920, height: 900 });
    const current = page.locator('#nav [aria-current="page"]');
    await current.waitFor({ state: "visible" });
    assert.equal(await current.textContent(), "My bots");
    assert.equal(await toggle.textContent(), "All pages", "the menu stays available next to the quick links");
    assert.ok(await toggle.evaluate((el) => el === document.activeElement), "resizing closes the menu and leaves focus on its trigger");
    await current.focus();
    await page.setViewportSize({ width: 390, height: 820 });
    await current.waitFor({ state: "hidden" });
    assert.equal(await toggle.textContent(), "My bots");
    assert.ok(await toggle.evaluate((el) => el === document.activeElement), "focus transfers back to the dropdown");
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
    await toggle.focus();
    assert.equal(await toggle.evaluate((el) => getComputedStyle(el).outlineWidth), "2px", "the dropdown retains its focus ring in forced colours");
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
