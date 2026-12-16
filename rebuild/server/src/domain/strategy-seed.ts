/**
 * The seed configuration for the Strategy Builder slot.
 *
 * This is what a fresh install holds before anybody saves anything: the
 * `__unconfigured` marker, an empty rule set, and the default entry, ladder and
 * take-profit numbers. Generated from the reference server by
 * tools/gen_domain_ts.py; the field-by-field meaning is spec/bot-config.md.
 */

export const strategySeed = {
  "enabled": false,
  "def": {
    "long": [],
    "short": []
  },
  "pairs": [],
  "cooldownSec": 900,
  "evalSec": 20,
  "__unconfigured": true,
  "entry": {
    "entrySizeUsd": 15,
    "sizeType": "dollar",
    "leverage": 10,
    "maxOpenPairs": 2,
    "maxPerSide": 2,
    "side": "both",
    "longBandPct": 2,
    "shortBandPct": 2,
    "minLiqUsd": 0,
    "vwmaPeriod": 5,
    "vwmaTimeframe": "1m",
    "pairMode": "manual",
    "manualPairs": []
  },
  "strategy": {
    "baseOrderQuote": 10,
    "firstDcaUsd": 100,
    "dcaMultiplier": 2,
    "dcaSizeType": "pctEntry",
    "dcaDeviation": 8,
    "dcaStepScale": 2,
    "dcaNumOrders": 3,
    "levels": [
      8,
      24,
      56
    ],
    "tpPct": 0.7,
    "tpType": "fixed",
    "takerFeePct": 0,
    "slPct": 0,
    "dcaMaxResting": 3
  }
} as const;
