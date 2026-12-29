// Captures Create a bot with the ready-made bots measured on REAL past prices.
// The prices are the ones scripts/check-ready-made-bots.mjs downloaded (Bitget
// candles, Aster funding), handed to the desk in Bybit's format because Bybit
// refuses many cloud regions. The account is the practice Bybit's.
//
//   node --experimental-strip-types scripts/check-ready-made-bots.mjs BTC ETH SOL XRP
//   node docs/screenshots/capture-create.cjs docs/screenshots
const http = require('node:http');
const { spawn } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const out = resolve(process.argv[2] || 'docs/screenshots');
const serverDir = join(__dirname, '..', '..', 'rebuild', 'server');
const FAKE_PORT = 8799, DESK_PORT = 8798, PRICE_PORT = 8796;
const BASE = `http://127.0.0.1:${DESK_PORT}`;
const DAY = 86_400_000, END = Math.floor(Date.now() / DAY) * DAY;
const history = {};
const read = (symbol) => (history[symbol] ??= JSON.parse(readFileSync(join(tmpdir(), 'trellis-ready-made', `${symbol.replace('USDT', '')}-${END}.json`), 'utf8')));
const made = {};
function candles(symbol, ms) {
  return (made[symbol + ms] ??= (() => {
    const rows = new Map();
    for (const b of read(symbol).bars) {
      const t = Math.floor(b.t / ms) * ms, r = rows.get(t);
      if (!r) rows.set(t, { ...b, t });
      else { r.h = Math.max(r.h, b.h); r.l = Math.min(r.l, b.l); r.c = b.c; r.v += b.v; }
    }
    return [...rows.values()];
  })());
}
const prices = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x'), q = url.searchParams;
  const send = (list) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list } })); };
  if (url.pathname === '/v5/market/kline') {
    const ms = q.get('interval') === 'D' ? DAY : Number(q.get('interval')) * 60_000;
    return send(candles(q.get('symbol'), ms).filter((b) => b.t >= Number(q.get('start')) && b.t <= Number(q.get('end'))).reverse().slice(0, 1000).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v, 0].map(String)));
  }
  if (url.pathname === '/v5/market/funding/history') {
    return send(read(q.get('symbol')).funding.filter((f) => f.t >= Number(q.get('startTime')) && f.t <= Number(q.get('endTime'))).reverse().slice(0, 200).map((f) => ({ fundingRateTimestamp: String(f.t), fundingRate: String(f.rate) })));
  }
  const on = http.request({ port: FAKE_PORT, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  on.on('error', () => { res.statusCode = 502; res.end(); });
  req.pipe(on);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(url) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).status < 500) return; } catch {} await wait(100); }
  throw new Error(`${url} did not answer`);
}

(async () => {
  const data = mkdtempSync(join(tmpdir(), 'desk-create-'));
  const fake = spawn(process.execPath, ['test/fake-bybit/server.mjs', String(FAKE_PORT)], { cwd: serverDir, stdio: 'ignore' });
  await new Promise((r) => prices.listen(PRICE_PORT, '127.0.0.1', r));
  const desk = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/server.ts'], { cwd: serverDir, stdio: 'ignore',
    env: { ...process.env, TRELLIS_OFFLINE: '1', PORT: String(DESK_PORT), TRELLIS_DATA: join(data, 'trellis.json'), TRELLIS_BYBIT_REST: `http://127.0.0.1:${PRICE_PORT}` } });
  const browser = await chromium.launch();
  try {
    await up(`http://127.0.0.1:${PRICE_PORT}/v5/market/time`);
    await up(`${BASE}/api/health`);
    await fetch(`${BASE}/api/accounts`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ exchange: 'bybit', kind: 'demo', label: 'Bybit Demo', apiKey: 'FAKEKEY0000000001', apiSecret: 'FAKESECRET00000000000000000000001' }) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    await page.goto(`${BASE}/#/create`);
    await page.waitForFunction(() => document.querySelectorAll('.starterresult .strip, .starterresult .bfact').length >= 16 || (document.body.innerText.match(/Last 12 months/g) || []).length === 4, null, { timeout: 60_000 });
    await page.waitForTimeout(900);
    await page.screenshot({ path: join(out, 'create-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(out, 'create-phone.png') });
  } finally {
    await browser.close();
    desk.kill(); fake.kill(); prices.close(); prices.closeAllConnections();
    rmSync(data, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
