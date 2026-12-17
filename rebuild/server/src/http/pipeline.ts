/**
 * The request pipeline.
 *
 * One place decides everything, in a fixed order, exactly as the shipped
 * dispatcher does (spec/server.md 3). A refusal ends the request; nothing later
 * in the chain can soften it. Keeping every gate in one readable function is
 * the point: a rebuild that scatters these checks across handlers reproduces
 * the routes but not the behaviour.
 *
 * Implemented here: URL parsing, Host checks, cross-site and cross-origin
 * refusals, the health short-circuit, and the 404 tail. Not implemented in this
 * slice: static assets, the login page, sessions, CSRF and exit-only mode. They
 * refuse to run rather than pretending, see `unsupportedGates`.
 */

import type { Config } from "../env.ts";

export interface RequestContext {
  readonly request: Request;
  readonly url: URL;
  readonly method: string;
  /** The raw request body, already read. Empty for GET and HEAD. */
  /** Text for every route; bytes only for the static assets (fonts). */
  readonly body: string | Uint8Array;
}

export interface Response {
  readonly status: number;
  /** Text for every route; bytes only for the static assets (fonts). */
  readonly body: string | Uint8Array;
  readonly contentType: string;
  readonly headers?: Record<string, string>;
}

const TEXT = "text/plain";
const JSON_TYPE = "application/json; charset=utf-8";

export function text(status: number, body: string, extra?: Record<string, string>): Response {
  // The shipped server sends plain sentences as text/plain and nothing else:
  // no charset, no newline conventions of its own. A rewrite that adds a charset
  // is friendlier and no longer byte-compatible.
  return { status, body, contentType: TEXT, headers: extra };
}

export function json(status: number, value: unknown, extra?: Record<string, string>): Response {
  return { status, body: JSON.stringify(value), contentType: JSON_TYPE, headers: extra };
}

/** Verbs that mutate. GET and HEAD are the only ones exempt from CSRF. */
export function isMutating(method: string): boolean {
  return method !== "GET" && method !== "HEAD";
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function hostOf(url: URL, request: Request): string {
  const header = request.headers.get("host");
  if (header) return header;
  return url.host;
}

function hostnameOf(value: string): string {
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 0 ? value.slice(1, end) : value;
  }
  return value.split(":")[0] ?? value;
}

/**
 * The gates that need a session, a cookie jar or a login page. This build does
 * not have them yet, and it must not answer as if it did: public mode is
 * refused at boot with a sentence that names the missing piece.
 */
export function unsupportedGates(config: Config): string | null {
  if (config.mode === "public") {
    return "public mode needs sessions, CSRF and the login page, which this build does not have yet; run without CURRENTS_LOGIN_PASSWORD and without CURRENTS_PUBLIC_ORIGIN";
  }
  return null;
}

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // The page is one file with inline script and style; it talks only to this
  // server, and the fonts are served from here too, so nothing loads from
  // anywhere else.
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'self'",
  "x-frame-options": "DENY",
};

export function applySecurityHeaders(response: Response): Response {
  return {
    ...response,
    headers: { ...SECURITY_HEADERS, ...(response.headers ?? {}) },
  };
}

export type GateResult = { kind: "answer"; response: Response } | { kind: "pass"; ctx: RequestContext };

/** Gate 1: the request target has to parse before anything else is decided. */
export function parseTarget(request: Request): URL | null {
  try {
    const url = new URL(request.url);
    return url;
  } catch {
    return null;
  }
}

export function runGates(request: Request, config: Config, body = ""): GateResult {
  const url = parseTarget(request);
  if (!url) {
    return { kind: "answer", response: text(400, "malformed request target") };
  }

  const method = request.method.toUpperCase();
  const ctx: RequestContext = { request, url, method, body };

  // Gate 2: a loopback-only install answers loopback names only.
  if (config.mode === "loopback") {
    const hostname = hostnameOf(hostOf(url, request));
    if (!isLoopbackHostname(hostname)) {
      return { kind: "answer", response: text(421, "local-only server requires a loopback Host") };
    }
  }

  // Gate 3 is public mode only, which this build refuses at boot.

  // Gate 4: a browser telling us the request came from another site, or from
  // another port on this machine (same-site), is believed and refused. Only
  // the desk's own page (same-origin) and typed addresses (none) pass.
  const fetchSite = (request.headers.get("sec-fetch-site") ?? "").toLowerCase();
  if (fetchSite === "cross-site" || fetchSite === "same-site") {
    return { kind: "answer", response: text(403, "cross-site request refused") };
  }

  // Gate 5: a mutating request needs a trusted origin, and a browser always
  // sends one. A non-browser client (no Origin) is allowed through, which is
  // how the shipped product behaves for scripts and the TradingView webhook.
  if (isMutating(method)) {
    const origin = request.headers.get("origin");
    if (origin && !isTrustedOrigin(origin, url, config)) {
      return { kind: "answer", response: text(403, "cross-origin request refused") };
    }
  }

  return { kind: "pass", ctx };
}

function isTrustedOrigin(origin: string, url: URL, config: Config): boolean {
  if (origin === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (config.publicOrigin) {
    return parsed.origin === config.publicOrigin.origin;
  }
  // Loopback installs trust only the exact origin they were reached on. Other
  // pages on localhost (a dev server on another port) are not the desk.
  return parsed.origin === `http://${url.host}` || parsed.origin === `https://${url.host}`;
}
