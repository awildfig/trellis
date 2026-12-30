// Captures the Hedge bot and Grids while they are really working: it starts
// the small practice Bybit from rebuild/server/test/fake-bybit in this process
// (so it can move prices), starts the desk pointed at it, connects a Demo
// account, hedges a falling trade and runs a grid through a few swings.
// Prices and balances are the practice exchange's, not real market data.
//
//   node docs/screenshots/capture-hedge-grids.cjs docs/screenshots
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const out = resolve(process.argv[2] || 'docs/screenshots');
const serverDir = join(__dirname, '..', '..', 'rebuild', 'server');
const FAKE_PORT = 8795, DESK_PORT = 8796;
const BASE = `http://127.0.0.1:${DESK_PORT}`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(url) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).status < 500) return; } catch {} await wait(100); }
  throw new Error(`${url} did not answer`);
}
async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path}: ${data.error}`);
  return data;
}

(async () => {
  const { startFakeBybit } = await import(pathToFileURL(join(serverDir, 'test', 'fake-bybit', 'server.mjs')).href);
  const fake = await startFakeBybit({ port: FAKE_PORT });
  const data = mkdtempSync(join(tmpdir(), 'desk-shots-'));
  const desk = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/server.ts'], {
    cwd: serverDir, stdio: 'ignore',
    env: { ...process.env, TRELLIS_OFFLINE: '1', PORT: String(DESK_PORT), TRELLIS_DATA: join(data, 'trellis.json'), TRELLIS_BYBIT_REST: fake.url },
  });
  const browser = await chromium.launch();
  // Each round the runners take a few seconds; give them two.
  const settle = () => wait(9000);
  // Move a price in small steps so the desk's prices (cached briefly) follow it.
  const walk = async (symbol, to, steps = 1) => {
    const from = fake.state.marks[symbol];
    for (let i = 1; i <= steps; i++) fake.setMark(symbol, from + ((to - from) * i) / steps);
  };
  try {
    await up(`${BASE}/api/health`);
    const { account } = await post('/api/accounts', { exchange: 'bybit', kind: 'demo', label: 'Bybit Demo', apiKey: fake.key, apiSecret: fake.secret });
    const ctx = account.ctx;

    // Hedge: start hedging two pairs, open the trades, let price fall.
    await post('/api/hedge-attach/attach', { ctx, symbol: 'BTCUSDT' });
    await post('/api/hedge-attach/attach', { ctx, symbol: 'SOLUSDT' });
    fake.state.positions['BTCUSDT|1'] = { size: 0.05, avg: 104250.5, side: 'long', created: Date.now() };
    fake.state.positions['SOLUSDT|2'] = { size: 20, avg: 214.375, side: 'short', created: Date.now() };
    await settle();
    await walk('BTCUSDT', 95200);
    await walk('SOLUSDT', 233.5);
    await settle();
    await walk('BTCUSDT', 90100);
    await settle();
    await walk('BTCUSDT', 87900);
    await settle();

    // Grids: one neutral grid on ETH swinging through its range, one long grid on XRP.
    await post('/api/grids/create', { ctx, symbol: 'ETHUSDT', name: 'ETH both ways', lower: 3700, upper: 4100, levels: 11, spacing: 'arithmetic', direction: 'neutral', orderQuote: 50, leverage: 3, stopPct: 5 });
    await post('/api/grids/create', { ctx, symbol: 'XRPUSDT', name: 'XRP long', trailMode: 'shift', trailMaxSteps: 4, trailMaxPct: 10, profitTargetUsd: 60, lossLimitUsd: 30, lower: 2.2, upper: 2.6, levels: 9, spacing: 'geometric', direction: 'long', orderQuote: 25, leverage: 3, stopPct: 5 });
    await settle();
    for (const [eth, xrp] of [[3850, 2.31], [3960, 2.42], [3830, 2.33], [3975, 2.45], [3880, 2.36]]) {
      await walk('ETHUSDT', eth);
      await walk('XRPUSDT', xrp);
      await settle();
    }

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    const shot = async (name) => {
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(out, `${name}-desktop.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(500);
      await page.screenshot({ path: join(out, `${name}-phone.png`) });
      await page.setViewportSize({ width: 1440, height: 1000 });
    };
    await page.goto(`${BASE}/#/hedge`);
    await page.waitForSelector('text=Hedged pairs');
    await page.waitForSelector('.hedgerow');
    await shot('hedge');
    await page.goto(`${BASE}/#/grids`);
    await page.waitForSelector('.gridrow');
    await page.click('text=Suggest from last week');
    await page.waitForFunction(() => document.querySelector('#gLower').value !== '');
    await page.getByRole('button', { name: 'Grow', exact: true }).click();
    await page.fill('#gProfit', '50');
    await page.fill('#gLoss', '25');
    await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
    await shot('grids');
  } finally {
    await browser.close();
    desk.kill();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
