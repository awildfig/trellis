/**
 * Runtime facts that are true once per process.
 *
 * Three values in the state document are not settings and not data: the clock,
 * the boot instant, and the per-install webhook secret. Keeping them here means
 * the seed JSON can hold tokens instead of a frozen date, and a second process
 * gets its own values without touching the document.
 */

import { randomBytes } from "node:crypto";
import type { UniverseFacts } from "../feed/universe.ts";

/** The instant this process started. Universe refreshes count from here. */
export const BOOT_AT = Date.now();

/** `whu_` + 24 hex characters, the shape the shipped product mints. */
export const WEBHOOK_SECRET = `whu_${randomBytes(12).toString("hex")}`;

/** Each context keeps its own published universe, or the state's literal before its first success. */
const universeFactsByContext = new Map<string, UniverseFacts>();

export function setUniverseFacts(contextId: string, facts: UniverseFacts): void {
  universeFactsByContext.set(contextId, facts);
}

export function liveUniverseFacts(contextId: string): UniverseFacts | null {
  return universeFactsByContext.get(contextId) ?? null;
}
