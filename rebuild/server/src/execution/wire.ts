/**
 * The outbound wire: one HTTP call, five signature recipes, and the ambiguity
 * rules that decide whether a failed submit may be retried (spec 4, 8.7, 9).
 *
 * The direction of travel matters. Every path in here is a string handed to
 * `fetch` against a venue hostname (spec 1.1, witness 3: `uIe` is the only
 * function that calls `fetch` for a venue). None of them is a route this server
 * serves.
 *
 * Nothing in here invents a field. The signature recipes are transcribed from
 * `generated/server.deob.js` with the line numbers kept next to them, because
 * three of the five are easy to get subtly wrong:
 *   - Bitunix is a double SHA-256 whose inner digest is re-hashed **as hex text**,
 *     over `key+value` pairs with no separator (194010-194016);
 *   - BloFin base64-encodes the **hex digest as text** (198354-198360);
 *   - Binance signs a query string it then appends `&signature=` to (183955-183963),
 *     using a clock that subtracts a full second (183975-183977).
 */

import { withBybitBrokerHeaders } from "../bybit-broker.ts";
import { createHash, createHmac } from "node:crypto";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface Credentials {
  readonly apiKey: string;
  readonly apiSecret: string;
  /** Bitget, WEEX and BloFin require it; the others never read it. */
  readonly passphrase?: string;
}

/** One venue answer, after the deadline and after the body was read as text. */
export interface WireAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly text: string;
  /** True when the body did not parse; an unreadable body is never absence. */
  readonly bodyUnreadable?: boolean;
  readonly retryAfterMs?: number;
}

/**
 * A non-2xx answer, or an unreadable body. `ambiguous` is the flag that makes a
 * submit un-retryable (`rs` at 13606 tests it, 8.7): a 5xx and a 408 are
 * ambiguous, not retryable, for every venue on this transport.
 */
export class VenueHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly ambiguous: boolean;
  readonly bodyUnreadable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: {
      status: number;
      code?: string;
      ambiguous?: boolean;
      bodyUnreadable?: boolean;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = "VenueHttpError";
    this.status = options.status;
    this.code = options.code;
    this.bodyUnreadable = options.bodyUnreadable ?? false;
    this.ambiguous =
      options.ambiguous ?? (options.bodyUnreadable === true || options.status >= 500 || options.status === 408);
    const retryAfter = options.retryAfterMs;
    if (retryAfter !== undefined) this.retryAfterMs = retryAfter;
  }
}

/** The deadline, raised as the original raises it: the waiter is released, the call is abandoned. */
export class VenueTimeoutError extends Error {
  readonly ambiguous = true;
  readonly abandoned = true;

  constructor(venue: string, path: string, seconds: number) {
    super(
      `[venue-call] ${venue} ${path} did not answer within ${seconds} s ` +
        `(a ${seconds} s request timeout that was not honoured); the request is abandoned — ` +
        `nothing is cancelled, a late answer is discarded, and its outcome is unknown`,
    );
    this.name = "VenueTimeoutError";
  }
}

export interface TransportOptions {
  readonly baseUrl: string;
  readonly venue: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** Query serialisation in insertion order, skipping absent values (`lGe`, 183937). */
export function encodeQuery(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.append(key, String(value));
  }
  return search.toString();
}

/**
 * WEEX's query serializer (`IEe`, 48924-48933): sorted by key, then by value.
 * Bitget does **not** do this — it signs the query in insertion order — so the
 * two "same" recipes differ by exactly this sort.
 */
export function sortedQuery(params: Record<string, unknown>): string {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) entries.push([key, String(item)]);
  }
  entries.sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
  const search = new URLSearchParams();
  for (const [key, value] of entries) search.append(key, value);
  return search.toString();
}

/** Bitunix's `m` (194012): `key` + `value` for every key sorted, with no separator. */
export function sortedPairString(params: Record<string, unknown>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${key}${String(params[key])}`)
    .join("");
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function hmacSha256(key: string, text: string, encoding: "hex" | "base64"): string {
  return createHmac("sha256", key).update(text).digest(encoding);
}

/**
 * Bitunix (194010-194016): `sha256(sha256(nonce+timestamp+apiKey+pairs+body).hex + secret).hex`.
 * The inner digest is hashed as its own hex text, not as bytes.
 */
export function bitunixSignature(input: {
  apiKey: string;
  apiSecret: string;
  nonce: string;
  timestamp: string;
  params: Record<string, unknown>;
  body: string;
}): string {
  const inner = sha256Hex(
    input.nonce + input.timestamp + input.apiKey + sortedPairString(input.params) + input.body,
  );
  return sha256Hex(inner + input.apiSecret);
}

/** Bitget (196641): base64(hmac(secret, timestamp + METHOD + pathWithQuery + body)). */
export function bitgetSignature(input: {
  secret: string;
  timestamp: string;
  method: string;
  pathWithQuery: string;
  body: string;
}): string {
  return hmacSha256(
    input.secret,
    input.timestamp + input.method.toUpperCase() + input.pathWithQuery + input.body,
    "base64",
  );
}

/** WEEX (`z8t`, 48939-48944): identical string to Bitget's, over the sorted query. */
export function weexSignature(input: {
  secret: string;
  timestamp: string;
  method: string;
  path: string;
  queryString: string;
  body: string;
}): string {
  const suffix = input.queryString ? `?${input.queryString}` : "";
  return hmacSha256(
    input.secret,
    `${input.timestamp}${input.method.toUpperCase()}${input.path}${suffix}${input.body}`,
    "base64",
  );
}

/**
 * BloFin (198354-198360): `pathWithQuery + METHOD + timestamp + nonce + body`,
 * HMAC-SHA256 to **hex**, then base64 of that hex text. Sending the hex digest
 * directly, or base64 of the raw digest, both fail.
 */
export function blofinSignature(input: {
  secret: string;
  timestamp: string;
  nonce: string;
  method: string;
  pathWithQuery: string;
  body: string;
}): string {
  const hex = hmacSha256(
    input.secret,
    input.pathWithQuery + input.method.toUpperCase() + input.timestamp + input.nonce + input.body,
    "hex",
  );
  return Buffer.from(hex, "utf8").toString("base64");
}

/**
 * Binance (`dGe`, 183955-183963): a plain `URLSearchParams` over stringified
 * values in insertion order, with `recvWindow` then `timestamp` appended, then
 * `&signature=<hex hmac>`. Parameter order is **not** sorted and the signature
 * covers exactly the string that is sent.
 */
export function binanceSignedQuery(input: {
  params: Record<string, unknown>;
  secret: string;
  timestamp: number;
  recvWindowMs?: number;
}): string {
  const base = encodeQuery({
    ...input.params,
    recvWindow: input.recvWindowMs ?? 5_000,
    timestamp: Math.floor(input.timestamp),
  });
  return `${base}&signature=${hmacSha256(input.secret, base, "hex")}`;
}

/** Binance's `recvWindow` clamp (184684): `[1, 60000]`, default 5000. */
export function clampRecvWindow(value: number | undefined): number {
  return Math.max(1, Math.min(60_000, Math.floor(value ?? 5_000)));
}

/**
 * `Tle` (183965-183985): a venue clock with an offset, resynced every 30
 * minutes, corrected by the midpoint of the round trip. `signingNow()`
 * subtracts a full second, and a rebuild that does not will see `-1021`.
 */
export class VenueClock {
  private offsetMs = 0;
  private syncedAt = 0;
  private readonly nowFn: () => number;

  constructor(nowFn: () => number = Date.now) {
    this.nowFn = nowFn;
  }

  now(): number {
    return this.nowFn() + this.offsetMs;
  }

  signingNow(): number {
    return this.now() - 1_000;
  }

  needsSync(intervalMs = 30 * 60_000): boolean {
    return !this.syncedAt || this.nowFn() - this.syncedAt >= intervalMs;
  }

  observe(serverTime: number, sentAt: number, receivedAt: number): void {
    if (
      !Number.isFinite(serverTime) ||
      !Number.isFinite(sentAt) ||
      !Number.isFinite(receivedAt) ||
      receivedAt < sentAt
    ) {
      throw new Error("binance: unreadable server-time observation");
    }
    this.offsetMs = Math.round(serverTime - (sentAt + receivedAt) / 2);
    this.syncedAt = receivedAt;
  }
}

/**
 * One HTTP call with a deadline. The deadline releases the waiter and marks the
 * outcome unknown; it does not pretend to cancel the venue's work.
 */
export class Transport {
  readonly venue: string;
  readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: TransportOptions) {
    this.venue = options.venue;
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? 15_000));
  }

  buildUrl(path: string, query?: string): string {
    return `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
  }

  async json(request: {
    method: string;
    path: string;
    query?: string;
    body?: string;
    headers?: Record<string, string>;
    beforeSend?: () => void;
    redirect?: "manual";
  }): Promise<WireAnswer> {
    const url = this.buildUrl(request.path, request.query);
    request.beforeSend?.();
    const method = request.method.toUpperCase();
    const mutation = method === "POST" || method === "DELETE";
    const refuseRedirect = mutation || request.redirect === "manual";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (typeof timer === "object" && "unref" in timer) timer.unref();
    const headers = this.venue.toLowerCase() === "bybit"
      ? withBybitBrokerHeaders(request.headers)
      : request.headers;
    let response: Response;
    let redirected: boolean;
    let text: string;
    try {
      response = await this.fetchFn(url, {
        method,
        ...(refuseRedirect ? { redirect: "manual" as const } : {}),
        headers,
        body: request.body ? request.body : undefined,
        signal: controller.signal,
      });
      redirected = refuseRedirect && response.status >= 300 && response.status < 400;
      text = redirected ? "" : await response.text();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new VenueTimeoutError(this.venue, request.path, this.timeoutMs / 1_000);
      }
      throw new VenueHttpError(
        `${this.venue} ${request.path}: transport failed — ${(error as Error)?.message ?? String(error)}`,
        { status: 0, ambiguous: true },
      );
    } finally {
      clearTimeout(timer);
    }

    if (redirected) {
      controller.abort();
      // A redirected mutation still needs reconciliation under its original ID.
      throw new VenueHttpError(`${this.venue} ${request.path}: venue redirected a ${method}`, {
        status: response.status,
        ambiguous: mutation,
      });
    }

    let body: unknown = null;
    let bodyUnreadable = false;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      bodyUnreadable = true;
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    const answer: WireAnswer = {
      status: response.status,
      body,
      text,
      bodyUnreadable,
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1_000 } : {}),
    };
    return answer;
  }
}

/** Whether a status is a success for a venue envelope that returns 2xx + a code. */
export function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/** Read a numeric-or-string field the way `lt`/`Cn` do: a finite number or null. */
export function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Read a string-or-number identity the way `lt`/`es` do: trimmed text or "". */
export function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** The first non-empty alias, in order (`lt`, 193687). */
export function firstOf(row: unknown, names: readonly string[]): string {
  if (!row || typeof row !== "object") return "";
  for (const name of names) {
    const text = asText((row as Record<string, unknown>)[name]).trim();
    if (text) return text;
  }
  return "";
}

/** The first finite number among aliases, or `fallback` (`Lt`). */
export function firstNumber(
  row: unknown,
  names: readonly string[],
  fallback = Number.NaN,
): number {
  if (!row || typeof row !== "object") return fallback;
  for (const name of names) {
    const parsed = asNumber((row as Record<string, unknown>)[name]);
    if (parsed !== null) return parsed;
  }
  return fallback;
}
