// Captures the Strategy builder, a strategy bot and a TradingView signal bot
// in use. Like capture-trading.cjs it starts the small practice Bybit from
// rebuild/server/test/fake-bybit and the desk pointed at it, connects a Demo
// account, then builds a strategy, checks it on live (practice) prices, makes
// a bot of each kind and sends the signal bot a test alert through the page.
// Prices are the practice exchange's, not real market data.
//
//   node docs/screenshots/capture-strategies.cjs docs/screenshots
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const out = resolve(process.argv[2] || 'docs/screenshots');
const serverDir = join(__dirname, '..', '..', 'rebuild', 'server');
const FAKE_PORT = 8797, DESK_PORT = 8796;
const BASE = `http://127.0.0.1:${DESK_PORT}`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(url) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).status < 500) return; } catch {} await wait(100); }
  throw new Error(`${url} did not answer`);
}
const post = async (path, body) => (await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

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
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    page.on('pageerror', (error) => console.error(`page error: ${error.message}`));
    const shot = async (name) => {
      await page.waitForTimeout(700);
      await page.screenshot({ path: join(out, `${name}-desktop.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(out, `${name}-phone.png`) });
      await page.setViewportSize({ width: 1440, height: 1000 });
    };

    await page.goto(`${BASE}/#/accounts`);
    await page.waitForSelector('#acctKey');
    await page.fill('#acctKey', 'FAKEKEY0000000001');
    await page.fill('#acctSecret', 'FAKESECRET00000000000000000000001');
    await page.fill('#acctName', 'Bybit Demo');
    await page.click('text=Check and connect');
    await page.waitForSelector('text=Connected accounts');

    const saved = await post('/api/strategy/save', {
      name: 'RSI dip in an uptrend',
      def: {
        long: [
          { conditions: [{ ind: 'rsi', tf: '15m', op: 'lt', value: 45 }, { ind: 'ema_dist', tf: '1h', op: 'gt', value: -1.5, params: { len: 50 } }] },
          { conditions: [{ ind: 'bb_pctb', tf: '15m', op: 'cross_up', value: 0 }] },
        ],
        short: [{ conditions: [{ ind: 'rsi', tf: '15m', op: 'gt', value: 70 }] }],
      },
    });
    const id = saved.strategy.id;
    await page.goto(`${BASE}/#/strategies/${id}`);
    await page.waitForSelector('text=Check now');
    await page.click('text=Check now');
    await page.waitForSelector('.firechart');
    await shot('strategies');

    const ctx = (await (await fetch(`${BASE}/api/accounts`)).json()).primaryContext;
    await page.goto(`${BASE}/#/create/strategy/${id}`);
    await page.waitForSelector('text=Build your own');
    await page.waitForTimeout(800);
    await page.locator('section', { hasText: 'Build your own' }).last().screenshot({ path: join(out, 'create-strategy-bot-desktop.png') });

    const rules = await post('/api/bots/averaging/create', { ctx, name: 'BTC strategy bot', settings: { symbol: 'BTCUSDT', leverage: 3, stopPct: 5, stopType: 'market', startWhen: 'rules', strategyId: id } });
    const signal = await post('/api/bots/averaging/create', { ctx, name: 'SOL TradingView bot', settings: { symbol: 'SOLUSDT', leverage: 3, stopPct: 5, stopType: 'market', startWhen: 'alert' } });
    if (!rules.ok || !signal.ok) throw new Error(`bots not created: ${rules.error || ''} ${signal.error || ''}`);
    await post('/api/bots/averaging/alerts/test', { ctx, id: signal.id, action: 'open' });
    await post('/api/bots/averaging/alerts/test', { ctx, id: signal.id, action: 'close' });
    await page.goto(`${BASE}/#/bots/${signal.id}`);
    await page.waitForSelector('text=TradingView alerts');
    await shot('signal-bot');
    await page.goto(`${BASE}/#/bots/${rules.id}`);
    await page.waitForSelector('text=When it opens a trade');
    await shot('strategy-bot');
  } finally {
    await browser.close();
    desk.kill();
    fake.kill();
    rmSync(data, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
