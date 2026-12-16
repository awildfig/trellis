export const PRINT_FRESH_MS = 2500;
export const ENTRY_EXPIRY = Symbol("liquidation-entry-expiry");

/** The reference's BS and cC use both wall time and an expiry that cannot move backwards. */
export function printExpiry(ts: number, wallNow: number, monotonicNow: number): number {
  const age = wallNow - ts;
  return Number.isFinite(age) && age >= 0 && age <= PRINT_FRESH_MS
    ? monotonicNow + PRINT_FRESH_MS - age
    : -Infinity;
}

export function isFreshPrint(ts: number, expiry: number, wallNow: number, monotonicNow: number): boolean {
  const age = wallNow - ts;
  return Number.isFinite(age) && age >= 0 && age <= PRINT_FRESH_MS && monotonicNow <= expiry;
}
