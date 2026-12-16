/**
 * The submit classifier (`H4`, server.deob.js:193832-193841) and the
 * message-shape test it leans on (`H10`, 193828-193831).
 *
 * The default is the load-bearing part: **when there is no explicit `ambiguous`
 * flag and the message does not look like a duplicate, the outcome is
 * `ambiguous`.** The safe default is "unknown", not "failed" (spec 9.1). A
 * duplicate-client-id message is also ambiguous, because the order may exist and
 * the id is the only handle on it.
 */

import { VenueHttpError } from "./wire.ts";
import { VenueRefusal, VenueSubmitError } from "./types.ts";

/** `H10` (193828-193831): the closest thing the original has to a meaning table. */
export function looksAmbiguous(message: string): boolean {
  return (
    /\b(?:timed?\s*out|timeout|system\s+(?:busy|error)|internal(?:\s+error)?|server\s+error|unknown\s+error|processing|unavailable|try\s+again\s+later)\b/i.test(
      message,
    ) ||
    /(?:network\s+error[^\n]*\b10001\b|\b10001\b[^\n]*network\s+error|please\s+do\s+not\s+repeat\s+the\s+operation[^\n]*\b40004\b|\b40004\b[^\n]*please\s+do\s+not\s+repeat\s+the\s+operation|\b-(?:1007|1006|1000|1001)\b)/i.test(
      message,
    )
  );
}

/** The duplicate-client-id shapes the original treats as "the order may exist". */
export function looksDuplicate(message: string): boolean {
  return /duplicate|client(?:order)?(?:id|oid).*exist|already\s+(?:exists?|used)|repeated\s+(?:client|order)/i.test(
    message,
  );
}

/**
 * `H4(venue, error)` (193832-193841), verbatim in behaviour:
 *
 * ```
 * if (error.notAttempted === true) return rejected("… order was not submitted — …")
 * let n = /duplicate|…/.test(message),
 *     i = typeof error.ambiguous == "boolean" ? error.ambiguous : undefined,
 *     s = n || i === undefined || i || H10(message) ? "ambiguous" : "rejected"
 * return new v0(s, venue + ": order submit " + s + " — " + message, error)
 * ```
 */
export function classifySubmit(venue: string, error: unknown): VenueSubmitError {
  if (error instanceof VenueSubmitError) return error;
  if (error instanceof VenueRefusal || (error as { notAttempted?: boolean })?.notAttempted === true) {
    const message = (error as Error)?.message ?? String(error);
    return new VenueSubmitError("rejected", `${venue}: order was not submitted — ${message}`, error);
  }
  const message = (error as Error)?.message ?? String(error);
  const declared = (error as { ambiguous?: unknown })?.ambiguous;
  const flag = typeof declared === "boolean" ? declared : undefined;
  const outcome =
    looksDuplicate(message) || flag === undefined || flag || looksAmbiguous(message)
      ? "ambiguous"
      : "rejected";
  return new VenueSubmitError(outcome, `${venue}: order submit ${outcome} — ${message}`, error);
}

/** A venue envelope code present on an HTTP error, or "". */
export function venueCode(error: unknown): string {
  return error instanceof VenueHttpError ? (error.code ?? "") : "";
}
