// Captures the Manual bot at work: its setup form, and its page while it looks
// after trades opened on the exchange itself. It runs the practice Bybit
// (rebuild/server/test/fake-bybit), opens trades there the way a person would on
// Bybit's own app, and lets the bot find them. Prices are the practice setup's.
//
//   node docs/screenshots/capture-manual.cjs docs/screenshots
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const out = resolve(process.argv[2] || 'docs/screenshots');
const serverDir = join(__dirname, '..', '..', 'rebuild', 'server');
const DESK_PORT = 8796;
const BASE = `http://127.0.0.1:${DESK_PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (path, body) => (await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) })).json();

(async () => {
  const { startFakeBybit } = await import(pathToFileURL(join(serverDir, 'test/fake-bybit/server.mjs')));
  const bybit = await startFakeBybit();
  bybit.state.delayMs = 150; // about what a round trip to Bybit takes
  const data = mkdtempSync(join(tmpdir(), 'desk-shots-'));
  const desk = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/server.ts'], {
    cwd: serverDir, stdio: 'ignore',
    env: { ...process.env, TRELLIS_OFFLINE: '1', PORT: String(DESK_PORT), TRELLIS_DATA: join(data, 'trellis.json'), TRELLIS_BYBIT_REST: bybit.url },
  });
  const browser = await chromium.launch();
  const errors = [];
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await wait(100); }
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    const shot = async (name, ready) => {
      await page.waitForSelector(ready);
      await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
      await page.waitForTimeout(900);
      await page.screenshot({ path: join(out, `${name}-desktop.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(out, `${name}-phone.png`) });
      await page.setViewportSize({ width: 1440, height: 1000 });
    };
    const { account } = await post('/api/accounts', { exchange: 'bybit', kind: 'demo', label: 'Bybit Demo', apiKey: bybit.key, apiSecret: bybit.secret });
    const open = (symbol, side, size, avg, more = {}) => {
      bybit.state.positions[`${symbol}|0`] = { side, size, avg, tp: null, sl: null, created: Date.now(), ...more };
      bybit.pushPosition(symbol);
    };
    // Open before the bot exists: it must be left alone.
    open('XRPUSDT', 'long', 400, 2.36);
    await wait(50);

    // Set it up the way a person does.
    await page.goto(`${BASE}/#/create/kind/manual`);
    await page.waitForSelector('text=Take profit at');
    // Three levels: half at 1%, a quarter at 2%, the rest at 3%.
    await page.selectOption('#bb-targets', '3');
    await page.fill('#bb-tp2Pct', '2');
    await page.fill('#bb-tpPct', '3');
    await page.waitForTimeout(600);
    await shot('manual-setup', 'text=Take profit at');
    await page.click('button:has-text("Create")');
    await page.waitForURL(/bots\/manual/);
    await page.click('button:text-is("Switch on")');
    await page.waitForSelector('button:text-is("Switch off")');
    await wait(2500);

    open('SOLUSDT', 'long', 12, 213.9);
    open('ETHUSDT', 'short', 0.8, 3918, { sl: 4000 });
    await page.waitForFunction(() => (document.body.textContent.match(/In place|in place/g) || []).length >= 2, null, { timeout: 15000 });
    // The first level on SOL fills, and its stop loss follows.
    await wait(800);
    bybit.setMark('SOLUSDT', 216.4);
    await page.waitForSelector('text=moved up', { timeout: 15000 });
    await shot('manual-bot', 'text=Your open trades');
    if (process.argv[3]) {
      // Extra looks for a check by eye, not for the docs.
      for (const [name, hash] of [['x-bots', 'bots'], ['x-deals', 'deals'], ['x-positions', 'positions'], ['x-create', 'create'], ['x-dashboard', 'dashboard']]) {
        await page.goto(`${BASE}/#/${hash}`);
        await page.waitForTimeout(1500);
        await page.screenshot({ path: join(process.argv[3], `${name}.png`), fullPage: true });
      }
      await page.goto(`${BASE}/#/bots/manual`);
      await page.click('button:text-is("Look after it")');
      await page.waitForTimeout(5000);
      console.log('XRP after taking it:', bybit.state.positions['XRPUSDT|0']);
    }
    if (errors.length) throw new Error(errors.join('\n'));
  } finally {
    await browser.close();
    desk.kill();
    await bybit.close();
    rmSync(data, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
