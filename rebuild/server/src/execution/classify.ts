/**
 * The submit classifier and the message-shape test it leans on.
 *
 * The default is the load-bearing part: **when there is no explicit `ambiguous`
 * flag and the message does not look like a duplicate, the outcome is
 * `ambiguous`.** The safe default is "unknown", not "failed". A
 * duplicate-client-id message is also ambiguous, because the order may exist and
 * the id is the only handle on it.
 */

import { VenueHttpError } from "./wire.ts";
import { VenueRefusal, VenueSubmitError } from "./types.ts";

/** Messages that read as "the venue may or may not have it". */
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

/** The duplicate-client-id shapes, treated as "the order may exist". */
export function looksDuplicate(message: string): boolean {
  return /duplicate|client(?:order)?(?:id|oid).*exist|already\s+(?:exists?|used)|repeated\s+(?:client|order)/i.test(
    message,
  );
}

/**
 * Classify a failed submit:
 *
 *  - an error marked `notAttempted` is `rejected`: nothing was sent;
 *  - otherwise it is `ambiguous` when the message looks like a duplicate, when
 *    the error carries no boolean `ambiguous` flag, when that flag is true, or
 *    when the message looks ambiguous; only an explicit `ambiguous: false` with
 *    an unambiguous message is `rejected`.
 *
 * The message is `<venue>: order submit <outcome> — <venue message>`.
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
