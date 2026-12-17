// Captures Accounts, Terminal, Positions and the first-trade dashboard while the
// desk is really trading: it starts the small practice Bybit from
// rebuild/server/test/fake-bybit, starts the desk pointed at it, connects a Demo
// account through the Accounts screen and places orders through the Terminal.
// Prices and balances are the practice exchange's, not real market data.
//
//   node docs/screenshots/capture-trading.cjs docs/screenshots
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const out = resolve(process.argv[2] || 'docs/screenshots');
const serverDir = join(__dirname, '..', '..', 'rebuild', 'server');
const FAKE_PORT = 8799, DESK_PORT = 8798;
const BASE = `http://127.0.0.1:${DESK_PORT}`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(url) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).status < 500) return; } catch {} await wait(100); }
  throw new Error(`${url} did not answer`);
}

(async () => {
  const data = mkdtempSync(join(tmpdir(), 'desk-shots-'));
  const fake = spawn(process.execPath, ['test/fake-bybit/server.mjs', String(FAKE_PORT)], { cwd: serverDir, stdio: 'ignore' });
  const desk = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/server.ts'], {
    cwd: serverDir, stdio: 'ignore',
    env: { ...process.env, TRELLIS_OFFLINE: '1', PORT: String(DESK_PORT), TRELLIS_DATA: join(data, 'trellis.json'), TRELLIS_BYBIT_REST: `http://127.0.0.1:${FAKE_PORT}` },
  });
  const browser = await chromium.launch();
  try {
    await up(`http://127.0.0.1:${FAKE_PORT}/v5/market/time`);
    await up(`${BASE}/api/health`);
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    // Fonts come from Google when online; screenshots must not wait on them.
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    const shot = async (name) => {
      await page.waitForTimeout(600);
      await page.screenshot({ path: join(out, `${name}-desktop.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(out, `${name}-phone.png`) });
      await page.setViewportSize({ width: 1440, height: 1000 });
    };

    await page.goto(`${BASE}/#/accounts`);
    await page.waitForSelector('#acctKey');
    await shot('fresh-accounts');
    await page.fill('#acctKey', 'FAKEKEY0000000001');
    await page.fill('#acctSecret', 'FAKESECRET00000000000000000000001');
    await page.fill('#acctName', 'Bybit Demo');
    await page.click('text=Check and connect');
    await page.waitForSelector('text=Connected accounts');
    await page.waitForTimeout(1200);
    await page.goto(`${BASE}/#/dashboard`);
    await page.waitForSelector('text=Your first trade');
    await shot('first-trade');

    // Two trades through the Terminal, so the screens are not empty.
    const trade = async (pair, side, size, stop, target) => {
      await page.goto(`${BASE}/#/terminal/${pair}`);
      await page.waitForSelector('#tkSize');
      await page.waitForTimeout(800);
      if (side === 'short') await page.click('.seg.sides button[data-v="short"]');
      await page.fill('#tkSize', String(size));
      await page.fill('#tkStop', String(stop));
      await page.fill('#tkTarget', String(target));
      await page.click('text=Preview order');
      await page.waitForSelector('button:has-text("Place")');
      return page;
    };
    await trade('SOLUSDT', 'short', 400, 4, 6);
    await page.click('button:has-text("Place")');
    await page.waitForSelector('text=Sold');
    await trade('BTCUSDT', 'long', 1500, 3, 5);
    await page.click('button:has-text("Place")');
    await page.waitForSelector('text=Bought');
    await trade('BTCUSDT', 'long', 600, 3, 5);
    await shot('terminal');

    await page.goto(`${BASE}/#/positions`);
    await page.waitForSelector('text=Open positions');
    await shot('positions');
    await page.goto(`${BASE}/#/accounts`);
    await page.waitForSelector('text=Connected accounts');
    await shot('accounts');
  } finally {
    await browser.close();
    desk.kill();
    fake.kill();
    rmSync(data, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
