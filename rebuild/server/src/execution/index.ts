/**
 * The factory, and the list of venues this build refuses to invent.
 *
 * `createVenue` is the only construction site, and it maps eight declared names
 * onto seven adapters:
 *
 * ```
 * weex    -> requires mainnet + passphrase, else throws
 * bitunix -> key + secret
 * bitget  -> key + secret + passphrase, wrapped in the UTA shim
 * binance -> key + secret
 * blofin  -> key + secret + passphrase
 * aster   -> wallet trio, `null` on a construction failure
 * bybit   -> key + secret, Demo or main host (execution/bybit.ts)
 * okx     -> refused: not in the registry at all
 * ```
 *
 * OKX has no order adapter, so there is nothing to place an order with. Gate, Hyperliquid, KuCoin and MEXC are not venues of Currents Desk in any
 * form — they have no registry entry, no hostname, no signing recipe and no
 * order path — so they are refused by name rather than guessed at.
 */

import { AsterVenue, type AsterSigner } from "./aster.ts";
import { BinanceVenue } from "./binance.ts";
import { BitgetVenue } from "./bitget.ts";
import { BitunixVenue } from "./bitunix.ts";
import { BlofinVenue } from "./blofin.ts";
import { BybitVenue } from "./bybit.ts";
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
export { BybitVenue } from "./bybit.ts";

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
  /** WEEX only: the public-data instrument cache the rules are read from. */
  readonly marketData?: WeexMarketData;
}

/** The venues with an order path in this build. */
export const SUPPORTED_VENUES = ["bybit", "binance", "bitget", "bitunix", "weex", "blofin", "aster"] as const;

/**
 * Names that must never be constructed, with the reason. Nothing here is a
 * placeholder for future work: each sentence states why the name is refused.
 */
export const UNSUPPORTED_VENUES: ReadonlyMap<string, string> = new Map([
  [
    "okx",
    "used only as a liquidation feed; there is no order adapter",
  ],
  ["gate", "not a supported exchange"],
  ["hyperliquid", "not a supported exchange"],
  ["kucoin", "not a supported exchange"],
  ["mexc", "not a supported exchange"],
]);

export function isSupportedVenue(id: string): id is VenueId {
  return (SUPPORTED_VENUES as readonly string[]).includes(id);
}

/**
 * Build an adapter, or refuse with the reason. There is no silent fallback: an
 * unknown name throws instead of becoming Bybit.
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
      // passphrase", both verbatim.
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
    case "bybit":
      return new BybitVenue(apiKey, apiSecret, { ...shared, demo: env === "demo" });
    case "aster":
      return new AsterVenue({ ...shared, signer: options.signer });
  }
}
