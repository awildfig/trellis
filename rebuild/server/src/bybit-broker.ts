/**
 * Bybit API-broker attribution.
 *
 * Bybit attributes broker volume per order through the `X-Referer` request
 * header. Keep the company broker ID in one hard-coded place so every Bybit
 * HTTP request uses the same value and no caller can accidentally replace it.
 */

/** The company's Bybit API-broker ID. */
export const BYBIT_BROKER_ID = "Jf000991";

/**
 * Attach the hard-coded broker ID to a Bybit request's headers.
 *
 * Any incoming `X-Referer` or `Referer` header is dropped so a caller cannot
 * override the broker attribution. All supplied headers are otherwise kept.
 */
export function withBybitBrokerHeaders(
  headers: Record<string, string> = {},
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "x-referer" || lower === "referer") continue;
    kept[name] = value;
  }
  kept["X-Referer"] = BYBIT_BROKER_ID;
  return kept;
}
