// Captures the screenshots in docs/screenshots.
//
// Start the desk server on port 8790 first, then run from the repo root:
//   node docs/screenshots/capture.cjs docs/screenshots
//
// Accounts, Terminal and Positions come from capture-trading.cjs instead: it
// connects a practice Bybit and places real orders on it, so those screens show
// the desk actually trading.
//
// "In use" captures answer a few read requests with made-up sample data (an
// account, open deals, closed trades, candles, liquidations) so the screens
// show what they look like while trading. Nothing is sent to an exchange.
// "Fresh install" captures show the desk exactly as the server answers.
const { chromium } = require('playwright');
const out = process.argv[2] || 'docs/screenshots';
const BASE = process.env.DESK_URL || 'http://127.0.0.1:8790';
const NOW = Date.UTC(2026, 11, 17, 14, 32);
const H = 3600e3;
function rng(seed) { return () => (seed = (seed * 16807) % 2147483647) / 2147483647; }
const r = rng(42);
const candles = []; let p = 97420;
for (let i = 0; i < 90; i++) { const o = p; const c = o + (r() - 0.47) * 180; const hi = Math.max(o, c) + r() * 70; const lo = Math.min(o, c) - r() * 70; candles.push([NOW - (90 - i) * 300e3, o, hi, lo, c].map((v, j) => (j ? Math.round(v * 10) / 10 : v))); p = Math.round(c * 10) / 10; }
const last = p;
const positions = [
  { pair: 'BTCUSDT', side: 'long', size: 0.012, entry: 97180.5, mark: last, pnl: +((last - 97180.5) * 0.012).toFixed(2), botName: 'Liq Scalper' },
  { pair: 'SOLUSDT', side: 'short', size: 6.4, entry: 214.62, mark: 212.18, pnl: 15.62, botName: 'Liq Scalper' },
  { pair: 'DOGEUSDT', side: 'long', size: 4200, entry: 0.4021, mark: 0.3987, pnl: -14.28, botName: 'TV Signal' },
];
const pairs = ['ETHUSDT','SOLUSDT','BTCUSDT','XRPUSDT','DOGEUSDT','AVAXUSDT','LINKUSDT','SUIUSDT','ETHUSDT','SOLUSDT','BTCUSDT','ARBUSDT'];
const trades = pairs.map((pair, i) => { const pnl = +[(12.4),(8.15),(-6.3),(21.7),(4.92),(-11.05),(9.6),(17.3),(5.45),(-3.2),(26.8),(7.1)][i].toFixed(2); return { symbol: pair, pair, side: i % 3 ? 'long' : 'short', qty: [0.4,5,0.01,900,3000,22,40,180,0.35,4.2,0.012,600][i], entry: [3851,209.4,96220,2.41,0.391,41.2,24.1,4.81,3902,213.8,95140,0.92][i], exit: null, pnl, closedPnl: pnl, closedAt: NOW - (i + 1) * 3.1 * H, botName: i % 4 === 3 ? 'TV Signal' : 'Liq Scalper' }; });
trades.forEach(t => { t.exit = +(t.entry * (1 + (t.side === 'long' ? 1 : -1) * t.pnl / (t.qty * t.entry))).toPrecision(6); });
const net = +trades.reduce((a, t) => a + t.pnl, 0).toFixed(2);
const wins = trades.filter(t => t.pnl > 0).length;
const curve = Array.from({ length: 48 }, (_, i) => [NOW - (48 - i) * H, 2400 + i * 1.6 + Math.sin(i / 4) * 9]);

function patchState(d) {
  Object.assign(d, {
    equity: 2483.62, usdtEquity: 2483.62, walletBalance: 2466.86, dayPnl: 38.94, dayPnlUnpriced: 0,
    openCount: 3, maxOpen: 4, watchedCount: 38, universeCount: 412, positions, closed: trades,
    pendingEntries: [{ pair: 'ARBUSDT', side: 'long', size: 520, entry: 0.9104, mark: 0.9131, botName: 'Liq Scalper' }],
    tradingBlocked: null, entryGate: { ...d.entryGate, state: 'open', reasons: [], accountLabel: 'Main Bybit' },
    pnl: { netProfit: net, closedTrades: trades.length, winRate: wins / trades.length * 100, profitFactor: 3.4, unrealized: 17.18, deployed: 642.3, gross: net + 9.4 },
    best: 26.8, worst: -11.05, avgDurMs: 47 * 60e3, equityCurveUsdt: curve, equityCurve: curve,
    ts: NOW, lastUniverseRefresh: NOW - 46 * 60e3, nextUniverseRefresh: NOW + 14 * 60e3,
    hedgeStubbed: false, hedgeUnavailableReason: null,
    posStream: { ...d.posStream, health: 'live', why: null },
    liveAccounts: [{ id: 'acc1', label: 'Main Bybit' }], runAccountId: 'acc1', viewAccountId: 'acc1',
  });
  d.contexts = d.contexts.map(c => ({ ...c, accountLabel: 'Main Bybit', venue: 'Bybit', equity: 2483.62, feedHealth: 'live', liqPrints: 18240, lastUniverseRefresh: NOW - 46 * 60e3, botsRunning: 2, bots: 3, deals: 3, noTrade: false }));
  const botStats = { bot1: { openPositions: 2, closedTrades: 9 }, bot2: { openPositions: 1, closedTrades: 3 } };
  d.bots = d.bots.map((b) => (botStats[b.id]
    ? { ...b, enabled: true, created: true, running: true, stats: { ...botStats[b.id], pnlHistory: { available: true, source: 'Bybit', withheldSymbols: [] } } }
    : b.id === 'bot3' ? { ...b, created: true } : b));
  d.botInstances = [...(d.botInstances || []), { botId: 'bot2:env:futures', ctx: 'env:futures', id: 'bot2', name: 'TV Signal', running: true, type: 'tv-signal' }];
  return d;
}
const fakes = {
  '/api/accounts': (d) => ({ ...d, accounts: [{ id: 'acc1', label: 'Main Bybit', venue: 'bybit', market: 'futures', keyHint: 'aB3x', createdAt: NOW - 20 * 24 * H, contexts: ['env:futures'] }], activeId: 'acc1', accountCapacity: { ...d.accountCapacity, used: 1 } }),
  '/api/state': patchState,
  '/api/pnl/summary': (d) => ({ ...d, episodes: trades.length, avgHoldMs: 47 * 60e3,
    perPair: Object.values(trades.reduce((m, t) => { const x = m[t.pair] ||= { pair: t.pair, trades: 0, net: 0, w: 0 }; x.trades++; x.net = +(x.net + t.pnl).toFixed(2); x.w += t.pnl > 0; return m; }, {})).map(x => ({ ...x, winRate: x.w / x.trades * 100 })).sort((a, b) => b.net - a.net),
    daily: [{ day: '2026-12-17', net: 38.94, trades: 5 }, { day: '2026-12-16', net: 52.11, trades: 6 }, { day: '2026-12-15', net: 1.4, trades: 1 }],
    dcaHisto: { 0: 7, 1: 3, 2: 1, '3+': 1 } }),
  '/api/pnl/trades': (d) => ({ ...d, trades }),
  '/api/kline/': () => ({ ok: true, candles }),
  '/api/pair-info': () => ({ ok: true, minQty: 0.001, tickSize: 0.1, maxLeverage: 100 }),
  '/api/grids': (d) => ({ ...d, ok: true, grids: [
    { id: 'g1', name: 'ETH range', pair: 'ETHUSDT', levels: 14 },
    { id: 'g2', name: 'SOL chop', pair: 'SOLUSDT', levels: 10 },
  ] }),
  '/api/grids/pairs': (d) => ({ ...d, ok: true, pairs: [
    ['BTCUSDT', 100, 0.001], ['ETHUSDT', 100, 0.01], ['SOLUSDT', 75, 0.1], ['XRPUSDT', 75, 1], ['DOGEUSDT', 75, 10], ['SUIUSDT', 50, 1],
  ].map(([pair, lev, minQty]) => ({ pair, lev, minQty })) }),
  '/api/olb/scope': (d) => ({ ...d, ok: true, running: true, cold: false, watched: [
    { pair: 'BTCUSDT', bands: 4 }, { pair: 'ETHUSDT', bands: 5 }, { pair: 'SOLUSDT', bands: 3 }, { pair: 'XRPUSDT', bands: 3 },
  ], rejected: [{ pair: 'PEPEUSDT', reason: 'Not enough liquidation history yet.' }] }),
  '/api/olb/values': (d) => ({ ...d, ok: true, instances: [
    { name: 'Band bot', pair: 'BTCUSDT', bands: [1, 2, 3, 4], updatedAt: NOW - 4 * 60e3 },
    { name: 'Band bot', pair: 'ETHUSDT', bands: [1, 2, 3, 4, 5], updatedAt: NOW - 6 * 60e3 },
    { name: 'Band bot', pair: 'SOLUSDT', bands: [1, 2, 3], updatedAt: NOW - 9 * 60e3 },
  ] }),
  '/api/hedge-attach/status': () => ({ ok: true, enabled: true }),
  '/api/hedge-attach/tp-owners': (d) => ({ ...d, ok: true, owners: [
    { symbol: 'BTCUSDT', ownerName: 'Hedge Bot', rung: 1 }, { symbol: 'BTCUSDT', ownerName: 'Liq Scalper', rung: 2 },
  ] }),
  '/api/liq/screener': (d) => ({ ...d, agg5m: { count: 64, longUsd: 1842300, shortUsd: 611200, biggest: { pair: 'ETHUSDT', usd: 412000 } },
    rows: [['ETHUSDT',21,912400,204100],['BTCUSDT',14,604000,281000],['SOLUSDT',11,188200,61300],['DOGEUSDT',8,74100,31800],['SUIUSDT',6,41200,22900],['XRPUSDT',4,22400,10100]].map(([pair,count,longUsd,shortUsd]) => ({ pair, count, longUsd, shortUsd })) }),
};
async function capture(browser, { sample, screens, prefix }) {
  for (const [vw, vh, tag] of [[1440, 1000, 'desktop'], [390, 844, 'phone']]) {
    const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 2, timezoneId: 'UTC' });
    if (sample) {
      await ctx.addInitScript(`{ const N = ${NOW}; const R = Date; class D extends R { constructor(...a) { super(...(a.length ? a : [N])); } static now() { return N; } } globalThis.Date = D; }`);
      await ctx.route('**/api/**', async (route) => {
        const url = new URL(route.request().url());
        const key = Object.keys(fakes).find((k) => url.pathname === k || (k.endsWith('/') && url.pathname.startsWith(k)));
        if (!key || route.request().method() !== 'GET') return route.continue();
        let data = {};
        try { data = await (await route.fetch()).json(); } catch {}
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakes[key](data)) });
      });
    }
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('page error', e.message));
    for (const s of screens) {
      await page.goto(`${BASE}/#/${s}`);
      await page.waitForTimeout(1600);
      await page.screenshot({ path: `${out}/${prefix}${s.replace('/', '-')}-${tag}.png`, fullPage: tag === 'desktop' });
    }
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  await capture(browser, { sample: true, prefix: '', screens: ['dashboard', 'bots', 'bots/bot1', 'create', 'deals', 'liquidity', 'bands', 'hedge', 'grids', 'strategies', 'indicators', 'settings', 'diagnostics', 'support'] });
  await capture(browser, { sample: false, prefix: 'fresh-', screens: ['dashboard', 'accounts', 'login'] });
  await browser.close();
})();
