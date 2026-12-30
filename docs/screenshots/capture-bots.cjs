// Captures the bot screens while bots are really trading: Dashboard, My bots,
// Deals, one bot's page, the Screener, Settings, Diagnostics and
// Help. It starts the practice Bybit (rebuild/server/test/fake-bybit) and a
// stand-in liquidation stream (rebuild/server/test/fake-liq), connects a Demo
// account, switches on an averaging bot, a liquidation scalper and a
// liquidation bands bot,
// and sends a burst of liquidations so the scalper opens a trade.
// Prices, balances and liquidations are the practice setup's, not real data.
//
// For historical prices instead of practice prices, use capture-create.cjs.
//
//   node docs/screenshots/capture-bots.cjs docs/screenshots
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const out = resolve(process.argv[2] || 'docs/screenshots');
const serverDir = join(__dirname, '..', '..', 'rebuild', 'server');
const FAKE_PORT = 8799, DESK_PORT = 8798, LIQ_PORT = 8797;
const BASE = `http://127.0.0.1:${DESK_PORT}`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(url) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).status < 500) return; } catch {} await wait(100); }
  throw new Error(`${url} did not answer`);
}
const post = async (path, body) => (await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) })).json();
const liquidation = (row) => fetch(`http://127.0.0.1:${LIQ_PORT}/push`, { method: 'POST', body: JSON.stringify(row) });

(async () => {
  const data = mkdtempSync(join(tmpdir(), 'desk-shots-'));
  const fake = spawn(process.execPath, ['test/fake-bybit/server.mjs', String(FAKE_PORT)], { cwd: serverDir, stdio: 'ignore' });
  const liq = spawn(process.execPath, ['test/fake-liq/server.mjs', String(LIQ_PORT)], { cwd: serverDir, stdio: 'ignore' });
  const local = `ws://127.0.0.1:${LIQ_PORT}`;
  const desk = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/server.ts'], {
    cwd: serverDir, stdio: 'ignore',
    // Every feed points at the local stand-in, so nothing reaches a real exchange.
    env: { ...process.env, TRELLIS_OFFLINE: '', PORT: String(DESK_PORT), TRELLIS_DATA: join(data, 'trellis.json'),
      TRELLIS_BYBIT_REST: `http://127.0.0.1:${FAKE_PORT}`, TRELLIS_BYBIT_WS: local, TRELLIS_BYBIT_INVERSE_WS: local,
      TRELLIS_BINANCE_FWS: local, TRELLIS_BINANCE_DWS: local, TRELLIS_OKX_WS: local },
  });
  const browser = await chromium.launch();
  try {
    await up(`http://127.0.0.1:${FAKE_PORT}/v5/market/time`);
    await up(`http://127.0.0.1:${LIQ_PORT}/`);
    await up(`${BASE}/api/health`);
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    const shot = async (name, hash, ready) => {
      await page.goto(`${BASE}/#/${hash}`);
      await page.waitForSelector(ready);
      if (name === 'liquidity') {
        await page.getByRole('button', { name: 'Check price', exact: true }).click();
        await page.waitForSelector('.scan-output svg');
        await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
      }
      await page.waitForTimeout(900);
      await page.screenshot({ path: join(out, `${name}-desktop.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(out, `${name}-phone.png`) });
      await page.setViewportSize({ width: 1440, height: 1000 });
    };

    // The practice exchange's own test key; it opens nothing outside this machine.
    const { account } = await post('/api/accounts', { exchange: 'bybit', kind: 'demo', label: 'Bybit Demo', apiKey: 'FAKEKEY0000000001', apiSecret: 'FAKESECRET00000000000000000000001' });
    const ctx = account.ctx;

    // An averaging bot, a ready-made trend bot left off, and a liquidation scalper.
    const sol = await post('/api/bots/averaging/create', { ctx, name: 'SOL no-leverage ladder', settings: {} });
    await post('/api/bots/averaging/create', { ctx, starter: 'xrp-trend' });
    const scalper = await post('/api/bots/averaging/create', { ctx, name: 'ETH flush scalper', settings: {
      symbol: 'ETHUSDT', side: 'long', leverage: 3, firstOrderPct: 2, amountScale: 1.5, orders: 3, activeOrders: 2, priceStepPct: 0.8, priceStepScale: 1.5,
      trailingEntryPct: 0, tpPct: 0.5, trailingTpPct: 0, stopPct: 5, stopType: 'market', cooldownSec: 60, startWhen: 'liquidation', liqSizeMode: 'both', liqPercentile: 90, liqMinUsd: 100000, liqWindowSec: 30 } });
    const band = await post('/api/bots/averaging/create', { ctx, name: 'BTC band scalper', settings: {
      symbol: 'BTCUSDT', side: 'long', leverage: 3, firstOrderPct: 2, amountScale: 1.5, orders: 3, activeOrders: 2, priceStepPct: 1, priceStepScale: 1.5,
      trailingEntryPct: 0, tpPct: 0.6, trailingTpPct: 0, stopPct: 5, stopType: 'market', cooldownSec: 60, startWhen: 'bands', liqMinUsd: 50000, liqWindowSec: 30,
      bandTimeframe: '5m', bandLookbackDays: 1, bandRisk: 2 } });
    await post('/api/bots/averaging/update', { ctx, id: band.id, enabled: true });
    await post('/api/bots/averaging/update', { ctx, id: sol.id, enabled: true });
    await post('/api/bots/averaging/update', { ctx, id: scalper.id, enabled: true });
    // The feed subscribes to the scalper's pair within half a minute.
    await wait(36_000);
    // Build measured history on one feed, pair and side before the large burst.
    for (let i = 1; i <= 32; i++) {
      await liquidation({ s: 'ETHUSDT', S: 'Buy', v: String(i / 100), p: '3000' });
      await wait(40);
    }
    for (const row of [
      { s: 'BTCUSDT', S: 'Sell', v: '1.2', p: '60150' }, { s: 'SOLUSDT', S: 'Buy', v: '310', p: '149.2' },
      { s: 'ETHUSDT', S: 'Buy', v: '21', p: '3004' }, { s: 'XRPUSDT', S: 'Sell', v: '42000', p: '0.52' },
      { s: 'ETHUSDT', S: 'Buy', v: '19', p: '2996' }, { s: 'DOGEUSDT', S: 'Buy', v: '260000', p: '0.12' },
    ]) { await liquidation(row); await wait(300); }
    await wait(14_000);
    // One finished trade, so the closed list and results are not empty.
    await post('/api/bots/averaging/close', { ctx, id: sol.id });
    await wait(12_000);
    await liquidation({ s: 'ETHUSDT', S: 'Buy', v: '9', p: '2991' });

    await shot('create', 'create', '.startergrid');
    await shot('dashboard', 'dashboard', 'text=Bots on this market');
    await shot('bots', 'bots', 'text=ETH flush scalper');
    await shot('deals', 'deals', 'text=ETHUSDT');
    await shot('bots-bot1', `bots/${scalper.id}`, 'text=When it opens a trade');
    await shot('band-bot', `bots/${band.id}`, 'text=Band floor');
    await shot('bands', 'bands', 'text=Bands now');
    await shot('liquidity', 'liquidity', 'text=Latest liquidations');
    await shot('settings', 'settings', 'text=Pairs Trellis watches');
    await shot('diagnostics', 'diagnostics', 'text=Activity');
    await shot('support', 'support', 'h1');
  } finally {
    await browser.close();
    desk.kill();
    fake.kill();
    liq.kill();
    rmSync(data, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
