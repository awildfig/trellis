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
 * refusals, the health short-circuit, and the 404 tail. Sign-in and sessions
 * for server mode run right after these gates (`auth.ts`).
 */

import type { Config } from "../env.ts";

export interface RequestContext {
  readonly request: Request;
  readonly url: URL;
  readonly method: string;
  /** The raw request body, already read. Empty for GET and HEAD. */
  readonly body: string;
  /** The address the request came from, for sign-in attempt limits. */
  readonly remote?: string;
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
 * Kept for the boot sequence: anything about the configuration that the gates
 * cannot serve. Public (server) mode is served now: sign-in, sessions and the
 * Host check are in `auth.ts` and the gates below.
 */
export function unsupportedGates(_config: Config): string | null {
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

export function runGates(request: Request, config: Config, body = "", remote = ""): GateResult {
  const url = parseTarget(request);
  if (!url) {
    return { kind: "answer", response: text(400, "malformed request target") };
  }

  const method = request.method.toUpperCase();
  const ctx: RequestContext = { request, url, method, body, remote };

  // Gate 2: a loopback-only install answers loopback names only.
  if (config.mode === "loopback") {
    const hostname = hostnameOf(hostOf(url, request));
    if (!isLoopbackHostname(hostname)) {
      return { kind: "answer", response: text(421, "local-only server requires a loopback Host") };
    }
  }

  // Gate 3: a server install answers only at the address it was given, so a
  // DNS-rebinding page or a stray name for the same machine gets nothing.
  // Health is the exception: the installer, `currents-desk status` and container
  // health checks ask on 127.0.0.1, and it says only "ok" and the version.
  const healthRead = url.pathname === "/api/health" && (method === "GET" || method === "HEAD");
  if (config.mode === "public" && config.publicOrigin && !healthRead) {
    if (hostOf(url, request).toLowerCase() !== config.publicOrigin.host.toLowerCase()) {
      return { kind: "answer", response: text(421, `this desk answers only at ${config.publicOrigin.origin}`) };
    }
  }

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
