/**
 * Broker IDs for the exchanges other than Bybit (Bybit's is in
 * `bybit-broker.ts`).
 *
 * Each exchange credits a broker in its own way. The slot for each one is
 * here, with how it travels on the wire. An empty slot sends nothing, so an
 * order carries no broker attribution until an ID is filled in. Every ID that
 * is filled in is disclosed in the README.
 *
 * How each exchange carries it (from the exchanges' public API documents,
 * cross-checked against CCXT, MIT):
 *  - Bitget: the `X-CHANNEL-API-CODE` request header on every signed call.
 *  - BloFin: the `brokerId` field in the order body.
 *  - Binance: a client order id prefixed `x-<ID>`. Not wired yet, because the
 *    prefix eats into the 36-character client id the desk uses to find a lost
 *    order; it will be wired together with a shorter client id once an ID exists.
 *  - Bitunix, WEEX, Aster: no public per-order broker field found. Their
 *    attribution, if any, is by referral link at sign-up.
 */
export const EXCHANGE_BROKER_IDS = {
  bitget: "",
  blofin: "",
  binance: "",
} as const;

/** Bitget headers with the broker code added when one is set. */
export function withBitgetBroker(headers: Record<string, string>): Record<string, string> {
  return EXCHANGE_BROKER_IDS.bitget ? { ...headers, "X-CHANNEL-API-CODE": EXCHANGE_BROKER_IDS.bitget } : headers;
}

/** A BloFin order body with `brokerId` added when one is set. */
export function withBlofinBroker<T extends Record<string, unknown>>(body: T): T {
  return EXCHANGE_BROKER_IDS.blofin ? { ...body, brokerId: EXCHANGE_BROKER_IDS.blofin } : body;
}
