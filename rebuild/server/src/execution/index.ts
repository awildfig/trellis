/**
 * The factory, and the list of venues this build refuses to invent.
 *
 * `Wl(venue, apiKey, secret, passphrase, env, extra)` (server.deob.js:200135-200170)
 * is the only construction site in the reference build, and it maps eight
 * declared names onto six adapters:
 *
 * ```
 * weex    -> requires mainnet + passphrase, else throws
 * bitunix -> key + secret
 * bitget  -> key + secret + passphrase, wrapped in the UTA shim
 * binance -> key + secret
 * blofin  -> key + secret + passphrase
 * aster   -> wallet trio, `null` on a construction failure
 * bybit   -> falls through to `return null`
 * okx     -> not in the registry at all; also `return null`
 * ```
 *
 * Bybit and OKX are **stubs**: signing helpers for both exist in the bundle, but
 * no adapter class does, so a rebuild has nothing to place an order with (spec
 * 3.3). Gate, Hyperliquid, KuCoin and MEXC are not venues of this product in any
 * form — they have no registry entry, no hostname, no signing recipe and no
 * order path — so they are refused by name rather than guessed at.
 */

import { AsterVenue, type AsterSigner } from "./aster.ts";
import { BinanceVenue } from "./binance.ts";
import { BitgetVenue } from "./bitget.ts";
import { BitunixVenue } from "./bitunix.ts";
import { BlofinVenue } from "./blofin.ts";
import { WeexVenue, type WeexMarketData } from "./weex.ts";
import {
  UnsupportedVenueError,
  VenueRefusal,
  type VenueAdapter,
  type VenueId,
} from "./types.ts";

export * from "./types.ts";
export * from "./format.ts";
export { BinanceVenue } from "./binance.ts";
export { BitgetVenue, BITGET_TRADE_SIDE } from "./bitget.ts";
export { BitunixVenue } from "./bitunix.ts";
export { WeexVenue } from "./weex.ts";
export { BlofinVenue } from "./blofin.ts";
export { AsterVenue } from "./aster.ts";

export interface VenueCredentials {
  readonly apiKey?: string;
  readonly apiSecret?: string;
  readonly passphrase?: string;
}

export interface CreateVenueOptions {
  readonly env?: "mainnet" | "demo";
  readonly baseUrl?: string;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Aster only: the EIP-712 API-wallet signer. */
  readonly signer?: AsterSigner;
  /** WEEX only: the public-data instrument cache the original reads rules from. */
  readonly marketData?: WeexMarketData;
}

/** The venues with an order path in this build. */
export const SUPPORTED_VENUES = ["binance", "bitget", "bitunix", "weex", "blofin", "aster"] as const;

/**
 * Names that must never be constructed, with the reason. Nothing here is a
 * placeholder for future work: each sentence is a fact about the reference build.
 */
export const UNSUPPORTED_VENUES: ReadonlyMap<string, string> = new Map([
  [
    "bybit",
    "signing helpers exist (server.deob.js:32700) but no adapter class does, and Wl() returns null for it " +
      "(200135-200170); spec/execution.md 3.1 and 3.3",
  ],
  [
    "okx",
    "not an entry in the Ct registry at all — it survives only in the liquidation feed — and Wl() returns null " +
      "(spec/venues.md 2.1, spec/execution.md 3.1)",
  ],
  ["gate", "not a venue of this product: no registry entry, no hostname, no adapter (spec/venues.md)"],
  ["hyperliquid", "not a venue of this product: no registry entry, no hostname, no adapter (spec/venues.md)"],
  ["kucoin", "not a venue of this product: no registry entry, no hostname, no adapter (spec/venues.md)"],
  ["mexc", "not a venue of this product: no registry entry, no hostname, no adapter (spec/venues.md)"],
]);

export function isSupportedVenue(id: string): id is VenueId {
  return (SUPPORTED_VENUES as readonly string[]).includes(id);
}

/**
 * Build an adapter, or refuse with the reason. This is `Wl` with its silent
 * fallback removed: an unknown name throws instead of becoming Bybit
 * (`Z0` at 1502 is the defect spec 3.1 asks a rebuild to fix, not copy).
 */
export function createVenue(
  venue: string,
  credentials: VenueCredentials = {},
  options: CreateVenueOptions = {},
): VenueAdapter {
  const id = String(venue ?? "").trim().toLowerCase();
  const unsupported = UNSUPPORTED_VENUES.get(id);
  if (unsupported) throw new UnsupportedVenueError(id, unsupported);
  if (!isSupportedVenue(id)) {
    throw new UnsupportedVenueError(
      id || "<empty>",
      `unknown venue; supported: ${SUPPORTED_VENUES.join(", ")}`,
    );
  }

  const env = options.env ?? "mainnet";
  const apiKey = credentials.apiKey ?? "";
  const apiSecret = credentials.apiSecret ?? "";
  const passphrase = credentials.passphrase ?? "";
  const shared = {
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    now: options.now,
    timeoutMs: options.timeoutMs,
  };

  switch (id) {
    case "weex":
      // "WEEX supports mainnet USDT-M futures only" and "WEEX requires an API
      // passphrase" (200136-200137), both verbatim.
      if (env !== "mainnet") throw new VenueRefusal("WEEX supports mainnet USDT-M futures only");
      if (!passphrase) throw new VenueRefusal("WEEX requires an API passphrase");
      return new WeexVenue(apiKey, apiSecret, passphrase, {
        ...shared,
        marketData: options.marketData,
      });
    case "bitunix":
      return new BitunixVenue(apiKey, apiSecret, shared);
    case "bitget":
      return new BitgetVenue(apiKey, apiSecret, passphrase, {
        ...shared,
        demo: env === "demo",
      });
    case "binance":
      return new BinanceVenue(apiKey, apiSecret, {
        ...shared,
        demo: env === "demo",
      });
    case "blofin":
      return new BlofinVenue(apiKey, apiSecret, passphrase, {
        ...shared,
        demo: env === "demo",
      });
    case "aster":
      return new AsterVenue({ ...shared, signer: options.signer });
  }
}
