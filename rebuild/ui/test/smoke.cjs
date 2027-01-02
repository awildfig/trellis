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
const { pathToFileURL } = require("node:url");

const SCREENS = [
  "dashboard", "bots", "bots/bot1", "bots/manual", "create", "create/kind/manual", "create/kind/top-ten", "accounts", "deals", "positions", "terminal",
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

async function checkSetup(page, base) {
  await page.goto(`${base}/#/positions`, { waitUntil: "networkidle" });
  const connect = page.getByRole("link", { name: "Connect an account", exact: true });
  assert.equal(await connect.getAttribute("href", { timeout: 3000 }), "#/accounts");
  await page.goto(`${base}/#/create/kind/manual`, { waitUntil: "networkidle" });
  const manual = page.locator('#bb-tpPct');
  await manual.waitFor({ state: "visible", timeout: 5000 });
  assert.equal(await page.locator(".startergrid").count(), 0, "the gallery does not precede a selected bot");
  const scalper = page.getByRole("button", { name: "Liquidation scalper", exact: true });
  await scalper.focus();
  await page.keyboard.press("Enter");
  const usd = page.locator("#bb-liqMinUsd");
  const rank = page.locator("#bb-liqPercentile");
  assert.ok(await usd.isVisible() && !await rank.isVisible(), "dollar totals are the default");
  await page.locator("#bb-liqSizeMode").getByText("Percentile", { exact: true }).click();
  assert.ok(!await usd.isVisible() && await rank.isVisible());
  await page.locator("#bb-liqSizeMode").getByText("Both", { exact: true }).click();
  assert.ok(await usd.isVisible() && await rank.isVisible());
  await page.selectOption("#bb-startWhen", "now");
  assert.ok(!await usd.isVisible() && !await rank.isVisible(), "other triggers hide both thresholds");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize().width);

  await page.goto(`${base}/#/liquidity`);
  const scan = page.getByRole("button", { name: "Check price", exact: true });
  await scan.click();
  const chart = page.locator("#view svg[aria-label^='Price chart']");
  await chart.waitFor({ timeout: 5000 });
  await page.selectOption("#scanMode", "resistance-fade");
  assert.equal(await chart.count(), 0, "switching scanners clears the last result");
  await scan.click();
  await chart.waitFor({ timeout: 5000 });
  await page.fill("#scanPair", "");
  await scan.click();
  assert.equal(await chart.count(), 0);
  assert.ok(await page.getByText("Enter a pair to check.").isVisible());

  await page.goto(`${base}/#/grids`);
  const grow = page.getByRole("button", { name: "Grow", exact: true });
  await grow.waitFor({ timeout: 5000 });
  assert.ok(!await page.locator("#gTrailSteps").isVisible(), "grids have a fixed range by default");
  await grow.click();
  assert.equal(await page.locator("#gTrailSteps").inputValue(), "4");
  assert.ok(await page.locator("#gTrailPct").isVisible());
  assert.equal(await page.locator("#gLoss").inputValue(), "0");
  await page.goto(`${base}/#/hedge`);
  const auto = page.locator("#hAuto");
  await auto.waitFor({ timeout: 5000 });
  assert.ok(!await auto.isChecked());
  await auto.check();
  await page.getByRole("button", { name: "Save settings", exact: true }).click();
  assert.ok(await page.locator("#hPairs").evaluate((el) => el === document.activeElement), "a blank automatic hedge list needs a pair");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize().width);
}

async function checkAdvancedStrategy(page, base) {
  await page.goto(`${base}/#/create/kind/rules`, { waitUntil: "networkidle" });
  await page.getByRole("link", { name: "Build entry rules", exact: true }).click();
  const indicators = page.getByLabel("Indicator", { exact: true });
  await indicators.first().focus();
  await indicators.first().selectOption("ta_ma");
  assert.ok(await indicators.first().evaluate((el) => el === document.activeElement), "a redrawn indicator keeps keyboard focus");
  const type = page.getByLabel("MA Type", { exact: true });
  await type.selectOption("1");
  await page.getByRole("button", { name: "Add a condition", exact: true }).click();
  await indicators.nth(1).selectOption("smc_fvg");
  assert.equal(await page.getByLabel("Condition", { exact: true }).nth(1).inputValue(), "gt");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize().width);
  await page.locator("#strategyName").fill("Moving average and gap");
  await page.getByRole("button", { name: "Save strategy", exact: true }).click();
  await page.waitForURL("**/#/strategies/moving-average-and-gap");
  await type.waitFor();
  assert.equal(await type.inputValue(), "1");
  assert.equal(await indicators.nth(1).inputValue(), "smc_fvg");
  await page.getByRole("link", { name: "Make a bot with it", exact: true }).click();
  await page.waitForURL("**/#/create/strategy/moving-average-and-gap");
  await page.locator("#bb-strategyId").waitFor();
  assert.equal(await page.locator("#bb-strategyId").inputValue(), "moving-average-and-gap");
}

async function checkPageMenu(page, base) {
  await page.goto(`${base}/#/dashboard`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => document.querySelector("#view h1")?.textContent === "Dashboard");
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

async function checkTopTen(page, base) {
  await page.goto(`${base}/#/create`, { waitUntil: "networkidle" });
  await page.getByRole("link", { name: "Top Ten paper replay" }).click();
  const heading = page.getByRole("heading", { name: "Top Ten paper replay" });
  await heading.waitFor();
  const input = page.getByLabel("Replay results file");
  await input.setInputFiles({
    name: "paper.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      kind: "top-ten-paper", start: "2026-10-01T00:00:00Z", endExclusive: "2027-01-01T00:00:00Z",
      universe: "fixed-panel", runs: [
        { maxEntries: 250, path: "high-first", netPct: -3.14, maxDrawdownPct: 5.2, closes: 14, peakEntries: 250, openBaskets: 1 },
      ],
    })),
  });
  await page.getByRole("heading", { name: "Historical paper results" }).waitFor();
  assert.ok(await page.getByText("-3.14%", { exact: true }).isVisible());
  await input.setInputFiles({
    name: "run-off.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      kind: "top-ten-paper", start: "2026-10-01T00:00:00Z", endExclusive: "2027-01-02T00:00:00Z",
      seedEndExclusive: "2027-01-01T00:00:00Z", universe: "fixed-panel", runs: [
        { maxEntries: 250, path: "high-first", netPct: -3.14, maxDrawdownPct: 5.2, closes: 15,
          peakEntries: 250, openBaskets: 1, runOff: { closedReturnPct: .27 } },
      ],
    })),
  });
  await page.getByText("+0.27%", { exact: true }).waitFor();
  assert.equal(await page.getByText("-3.14%", { exact: true }).count(), 0);
  assert.ok(await page.locator('[data-label="Closed return"]').getByText("+0.27%").isVisible());
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize().width);
  await input.setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await page.getByText("Choose the JSON results file from a Top Ten historical replay.").waitFor();
  assert.equal(await page.getByRole("heading", { name: "Historical paper results" }).count(), 0);
}

async function checkCruiser(page, base) {
  await page.goto(`${base}/#/accounts`, { waitUntil: "networkidle" });
  await page.locator("#acctKey").fill("FAKEKEY0000000001");
  await page.locator("#acctSecret").fill("FAKESECRET00000000000000000000001");
  const [connected] = await Promise.all([
    page.waitForResponse((response) => response.url() === `${base}/api/accounts` && response.request().method() === "POST"),
    page.locator("section").filter({ has: page.locator("#acctKey") }).getByRole("button", { name: "Check and connect", exact: true }).click(),
  ]);
  assert.ok(connected.ok());
  await page.waitForFunction(() => localStorage.getItem("desk.ctx")?.endsWith(":futures"));
  await page.goto(`${base}/#/create`);
  const cruiser = page.locator(".starter").filter({ has: page.getByRole("heading", { name: "Cruiser", exact: true }) });
  await cruiser.getByRole("button", { name: "Use this bot, Cruiser" }).click();
  await page.getByRole("heading", { name: "Cruiser", exact: true }).waitFor();
  await page.getByText("Switched off", { exact: true }).waitFor();
  assert.equal(await page.getByText("10× cross", { exact: true }).count(), 1);
  assert.equal(await page.getByText("2% of account equity", { exact: true }).count(), 1);
  assert.equal(await page.getByText("No open trades.", { exact: true }).count(), 1);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, "Cruiser fits the viewport");
  }
}

async function checkQuickNavigation(page, base) {
  await page.goto(`${base}/#/dashboard`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => document.querySelector("#view h1")?.textContent === "Dashboard");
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
  const { startFakeBybit } = await import(pathToFileURL(join(serverDir, "test/fake-bybit/server.mjs")));
  const practice = await startFakeBybit();
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
    cwd: serverDir,
    env: { ...process.env, TRELLIS_OFFLINE: "1", TRELLIS_BYBIT_REST: practice.url, PORT: String(port), HOST: "127.0.0.1", TRELLIS_DATA: join(dataDir, "trellis.json") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  child.stdout.on("data", (d) => (serverLog += d));
  child.stderr.on("data", (d) => (serverLog += d));

  const failures = [];
  const warnings = [];
  let browser;
  try {
    // The newest completed candle must survive both the practice API and the scanner.
    const end = Date.UTC(2026, 11, 17, 12, 15);
    const candles = await fetch(`${practice.url}/v5/market/kline?symbol=BTCUSDT&interval=15&end=${end}&limit=2`);
    assert.deepEqual((await candles.json()).result.list.map((row) => Number(row[0])), [end, end - 900000]);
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
      await page.waitForFunction(() => document.querySelector("#view").dataset.shown === location.hash && !document.querySelector("#view > .load"));
      assert.equal(await page.locator("#view").getByText("This screen did not open", { exact: true }).count(), 0);
    }
    screen = "quick navigation 1024px";
    await page.setViewportSize({ width: 1024, height: 640 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await checkQuickNavigation(page, base);
    await checkSetup(page, base);
    for (const viewport of [{ width: 390, height: 820 }, { width: 320, height: 568 }]) {
      screen = `page menu ${viewport.width}px`;
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await checkPageMenu(page, base);
      await checkSetup(page, base);
    }
    screen = "TA-Lib and SMC strategy on 320px";
    await checkAdvancedStrategy(page, base);
    await page.goto(`${base}/#/bots/manual`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelector("#view h1")?.textContent === "Manual bot");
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
    screen = "Cruiser preset";
    await page.emulateMedia({ forcedColors: "none", reducedMotion: "reduce" });
    await checkTopTen(page, base);
    await checkCruiser(page, base);
  } catch (error) {
    failures.push(`crawl stopped: ${error.message}`);
  } finally {
    if (browser) await browser.close();
    child.kill();
    await practice.close();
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
