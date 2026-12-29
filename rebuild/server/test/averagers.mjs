/** Andre's four averaging bots of 17 December 2026: no longer offered, kept here as worked examples for the replay. */
const SHARED = { side: "long", marginMode: "isolated", category: "linear", stopPct: 0, stopType: "market", stopLimitPct: 0, cooldownSec: 0, maxTrades: 0, startWhen: "now", strategyId: "",
  liqMinUsd: 25000, liqWindowSec: 30, bandTimeframe: "5m", bandLookbackDays: 7, bandRisk: 2 };
export const AVERAGERS = [
  { id: "hype-long", settings: { ...SHARED, symbol: "HYPEUSDT", leverage: 2, firstOrderPct: 10, amountScale: 1, orders: 30, activeOrders: 1, priceStepPct: 1.35, priceStepScale: 1.15, trailingEntryPct: 0, tpPct: 0.75, trailingTpPct: 0 } },
  { id: "btc-long", settings: { ...SHARED, symbol: "BTCUSDT", leverage: 2, firstOrderPct: 10, amountScale: 1.3, orders: 7, activeOrders: 1, priceStepPct: 2.5, priceStepScale: 1.5, trailingEntryPct: 0.4, tpPct: 1, trailingTpPct: 0.4 } },
  { id: "sol-long", settings: { ...SHARED, symbol: "SOLUSDT", leverage: 1, firstOrderPct: 5, amountScale: 1.1, orders: 18, activeOrders: 10, priceStepPct: 1.13, priceStepScale: 1.18, trailingEntryPct: 0, tpPct: 1, trailingTpPct: 0, stopType: "limit", stopLimitPct: 2 } },
];
