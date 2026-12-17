/**
 * The venue registry.
 *
 * Seven venues, always all seven, in a fixed order. The flags
 * are not cosmetics: the UI builds the add-account form from them, and the order
 * layer refuses work on a venue whose capability is false.
 *
 * The identifiers, the flags and their numeric values are interface: clients
 * read them, so change them only together with the code that reads them. The
 * per-venue notes and the credential help are explanation for the operator.
 *
 * `comingLater: true` marks an exchange whose adapter passes the shared
 * conformance suite (test/conformance/) against its fake but has not yet been
 * checked against the real exchange (a demo account where one exists, else a
 * small real-money test). The account screen lists it under "Coming later"
 * with no form. Remove the flag only after that check.
 *
 * Configuration, not logic.
 */

export const venues = [
  {
    "id": "bybit",
    "maxConditionalOrders": 10,
    "klinesIncludeForming": true,
    "klinesPageEndMs": false,
    "klinePageRows": 200,
    "tickerReadIsWholeBook": false,
    "hedgeStopsOnExchange": true,
    "label": "Bybit",
    "live": true,
    "hasLiqFeed": true,
    "hasHedgeMode": true,
    "hasDemo": true,
    "markets": [
      "futures"
    ],
    "note": "USDT perpetual contracts are the only instrument traded in this build.",
    "credentialFields": null
  },
  {
    "id": "bitunix",
    "maxConditionalOrders": 10,
    "klinesIncludeForming": false,
    "klinesPageEndMs": true,
    "klinePageRows": 200,
    "tickerReadIsWholeBook": false,
    "tickerPollSharedPerHost": true,
    "hedgeStopsOnExchange": true,
    "label": "Bitunix",
    "comingLater": true,
    "live": true,
    "hasLiqFeed": false,
    "hasHedgeMode": true,
    "hasDemo": false,
    "markets": [
      "futures"
    ],
    "note": "USDT-margined futures only, and only on the main Bitunix account.",
    "credentialFields": null
  },
  {
    "id": "bitget",
    "maxConditionalOrders": 10,
    "klinesIncludeForming": true,
    "klinesPageEndMs": true,
    "klinePageRows": 1000,
    "tickerReadIsWholeBook": true,
    "hedgeStopsOnExchange": true,
    "label": "Bitget",
    "comingLater": true,
    "live": true,
    "hasLiqFeed": false,
    "hasHedgeMode": true,
    "hasDemo": true,
    "needsPassphrase": true,
    "markets": [
      "futures"
    ],
    "note": "USDT futures on Classic and Unified Bitget accounts are supported here.",
    "credentialFields": null
  },
  {
    "id": "binance",
    "maxConditionalOrders": 200,
    "klinesIncludeForming": true,
    "klinesPageEndMs": true,
    "klinePageRows": 1500,
    "tickerReadIsWholeBook": true,
    "hedgeStopsOnExchange": true,
    "label": "Binance",
    "comingLater": true,
    "live": true,
    "hasLiqFeed": true,
    "hasHedgeMode": true,
    "hasDemo": true,
    "requiresHedgeMode": true,
    "markets": [
      "futures"
    ],
    "note": "USDT perpetuals only; check regional availability before connecting an account.",
    "credentialFields": null
  },
  {
    "id": "aster",
    "maxConditionalOrders": 10,
    "klinesIncludeForming": true,
    "klinesPageEndMs": true,
    "klinePageRows": 1000,
    "klinePagePublicationLagMs": 120000,
    "tickerReadIsWholeBook": true,
    "hedgeStopsOnExchange": true,
    "label": "Aster",
    "comingLater": true,
    "live": true,
    "hasLiqFeed": false,
    "hasHedgeMode": true,
    "hasDemo": false,
    "needsWalletAddress": true,
    "requiresHedgeMode": true,
    "markets": [
      "futures"
    ],
    "note": "USDT perpetuals only, on the main Aster account.",
    "credentialFields": [
      {
        "slot": "apiKey",
        "wire": "signer",
        "label": "API wallet address",
        "placeholder": "0x… (40 hex characters)",
        "where": "Open https://www.asterdex.com/en/api-wallet, choose the Pro API tab, and copy the API wallet's own address",
        "required": true
      },
      {
        "slot": "apiSecret",
        "wire": "signerPrivateKey",
        "label": "API wallet private key",
        "placeholder": "0x… (64 hex characters)",
        "where": "Open https://www.asterdex.com/en/api-wallet, choose the Pro API tab; the key is shown once, when the wallet is created",
        "required": true
      },
      {
        "slot": "passphrase",
        "wire": "user",
        "label": "Master account wallet address",
        "placeholder": "0x… (your Aster login wallet)",
        "where": "The wallet address you sign in to Aster with; it appears at the top right of the app and beside the API wallet on the same page",
        "required": true
      }
    ]
  },
  {
    "id": "weex",
    "label": "WEEX",
    "comingLater": true,
    "needsPassphrase": true,
    "requiresHedgeMode": true,
    "live": true,
    "hasLiqFeed": false,
    "hasHedgeMode": true,
    "hasDemo": false,
    "maxConditionalOrders": 10,
    "hedgeStopsOnExchange": true,
    "klinesIncludeForming": true,
    "klinesPageEndMs": true,
    "klinePageRows": 100,
    "tickerReadIsWholeBook": false,
    "markets": [
      "futures"
    ],
    "note": "USDT perpetuals on the main account only.",
    "credentialFields": null
  },
  {
    "id": "blofin",
    "maxConditionalOrders": 10,
    "klinesIncludeForming": false,
    "klinesPageEndMs": false,
    "klinePageRows": 100,
    "tickerReadIsWholeBook": true,
    "hedgeStopsOnExchange": false,
    "label": "BloFin",
    "comingLater": true,
    "live": false,
    "hasLiqFeed": false,
    "hasHedgeMode": true,
    "hasDemo": true,
    "needsPassphrase": true,
    "markets": [
      "futures"
    ],
    "note": "this build does not offer it, so no new BloFin account can be added.",
    "credentialFields": null
  }
] as const;

export type VenueId = (typeof venues)[number]["id"];

export function venueOrNull(id: string): (typeof venues)[number] | null {
  return venues.find((venue) => venue.id === id) ?? null;
}
