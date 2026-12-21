/**
 * Server mode: one password, browser sessions, and the rules that keep them safe.
 *
 * A desk on someone's own computer listens on 127.0.0.1 and needs no sign-in.
 * A desk on a server is reachable by anyone who can reach the port, so it runs
 * in public mode: every page and API call needs a session, which only the
 * desk's password gives.
 *
 * - The password is stored as an scrypt hash, in `login.hash` beside the data
 *   file (written by `trellis password` or on first start), or given as
 *   `TRELLIS_LOGIN_PASSWORD_HASH` / `TRELLIS_LOGIN_PASSWORD`.
 * - A session is 32 random bytes in an HttpOnly, SameSite=Strict cookie
 *   (`__Host-` prefixed and Secure over HTTPS). Only its SHA-256 is kept, in
 *   memory, so a restart signs everyone out and nothing on disk can be replayed.
 *   Sessions end after 12 hours idle or 7 days, and all end on a password change.
 * - Sign-in attempts are limited per address: 5 failures in 15 minutes locks that
 *   address out for 15 minutes. Every attempt takes the same scrypt time. An IPv6
 *   address counts as its /64 network, because one home or server is handed all of it.
 * - Sessions and sign-in attempts are explicit state machines (`nextSession`,
 *   `nextAttempt`): pure transition functions, drawn below, that the store applies.
 * - Cross-site requests are refused by the pipeline (Host, Origin and
 *   Sec-Fetch-Site); in public mode a browser write must also carry the desk's
 *   own Origin, so the cookie alone never authorises a write.
 */

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { dirname, join } from "node:path";
import type { Config } from "../env.ts";
import { json, type RequestContext, type Response } from "./pipeline.ts";

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const IDLE_MS = 12 * 60 * 60 * 1000;
const ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_LIMIT = 5;
export const MIN_PASSWORD_LENGTH = 12;

export function loginHashFile(config: Config): string {
  return join(dirname(config.dataFile), "login.hash");
}

/** `scrypt$N$r$p$saltB64$hashB64` */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize("NFC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function parseHash(record: string): { N: number; r: number; p: number; salt: Buffer; hash: Buffer } | null {
  const parts = record.trim().split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0)) return null;
  return { N, r, p, salt: Buffer.from(parts[4], "base64"), hash: Buffer.from(parts[5], "base64") };
}

// A fixed record to compare against when no password is set, so a wrong guess
// and a missing record cost the same time.
const DUMMY = parseHash(`scrypt$${SCRYPT.N}$8$1$${Buffer.alloc(16).toString("base64")}$${Buffer.alloc(32).toString("base64")}`)!;

export function verifyPassword(password: string, record: string | null): boolean {
  const parsed = (record && parseHash(record)) || DUMMY;
  const got = scryptSync(String(password).normalize("NFC"), parsed.salt, parsed.hash.length, {
    N: parsed.N, r: parsed.r, p: parsed.p, maxmem: SCRYPT.maxmem,
  });
  return timingSafeEqual(got, parsed.hash) && parsed !== DUMMY;
}

/** The current password record, read fresh so `trellis password` takes effect without a restart. */
export function passwordRecord(config: Config): string | null {
  const fromEnvHash = (process.env.TRELLIS_LOGIN_PASSWORD_HASH ?? "").trim();
  if (fromEnvHash) return fromEnvHash;
  try {
    const text = readFileSync(loginHashFile(config), "utf8").trim();
    if (text) return text;
  } catch {
    // No file: fall through.
  }
  const plain = (process.env.TRELLIS_LOGIN_PASSWORD ?? "").trim();
  if (plain) return (plainCache ??= hashPassword(plain));
  return null;
}
let plainCache: string | undefined;

export function writePasswordRecord(config: Config, record: string): void {
  const file = loginHashFile(config);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, record + "\n", { mode: 0o600 });
  renameSync(temp, file);
}

/**
 * First start of a server install with no password anywhere: make one, store
 * its hash, and return it so the boot log can show it once.
 */
export function ensurePassword(config: Config): string | null {
  if (config.mode !== "public") return null;
  const record = passwordRecord(config);
  if (record && !parseHash(record)) {
    console.error("[auth] The saved sign-in password cannot be read, so nobody can sign in. Set a new one with: trellis password (or correct TRELLIS_LOGIN_PASSWORD_HASH)");
  }
  if (record) return null;
  const password = randomBytes(18).toString("base64url");
  writePasswordRecord(config, hashPassword(password));
  return password;
}

export function hasPasswordFile(dataFile: string): boolean {
  return existsSync(join(dirname(dataFile), "login.hash"));
}

// ---------------------------------------------------------------------------
// Sessions: an explicit state machine
//
//   (none) --sign-in--> active --use--> active
//                         |--use after 12 h idle-------> ended(idle)
//                         |--use after 7 days----------> ended(expired)
//                         |--sign-out------------------> ended(signed-out)
//                         `--password-changed----------> ended(password-changed)
//
// `ended` is final; an ended session is forgotten. The store holds only active
// sessions, keyed by the SHA-256 of the token.
// ---------------------------------------------------------------------------

export type SessionState =
  | { readonly kind: "active"; readonly created: number; readonly seen: number }
  | { readonly kind: "ended"; readonly reason: "idle" | "expired" | "signed-out" | "password-changed" };

export type SessionEvent =
  | { readonly type: "use"; readonly now: number }
  | { readonly type: "sign-out" }
  | { readonly type: "password-changed" };

export function nextSession(state: SessionState, event: SessionEvent): SessionState {
  if (state.kind === "ended") return state;
  switch (event.type) {
    case "use":
      if (event.now - state.created > ABSOLUTE_MS) return { kind: "ended", reason: "expired" };
      if (event.now - state.seen > IDLE_MS) return { kind: "ended", reason: "idle" };
      return { kind: "active", created: state.created, seen: event.now };
    case "sign-out":
      return { kind: "ended", reason: "signed-out" };
    case "password-changed":
      return { kind: "ended", reason: "password-changed" };
  }
}

const sessions = new Map<string, SessionState & { kind: "active" }>();
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

function applySession(key: string, event: SessionEvent): SessionState | null {
  const current = sessions.get(key);
  if (!current) return null;
  const next = nextSession(current, event);
  if (next.kind === "active") sessions.set(key, next);
  else sessions.delete(key);
  return next;
}

export function cookieName(config: Config): string {
  return config.publicOrigin?.protocol === "https:" ? "__Host-trellis_session" : "trellis_session";
}

function cookieAttributes(config: Config): string {
  const secure = config.publicOrigin?.protocol === "https:" ? "; Secure" : "";
  return `Path=/; HttpOnly; SameSite=Strict${secure}`;
}

function readCookie(rc: RequestContext, name: string): string | null {
  const header = rc.request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export function isSignedIn(rc: RequestContext, config: Config, now = Date.now()): boolean {
  const token = readCookie(rc, cookieName(config));
  if (!token) return false;
  return applySession(digest(token), { type: "use", now })?.kind === "active";
}

function startSession(config: Config, now = Date.now()): string {
  const token = randomBytes(32).toString("base64url");
  sessions.set(digest(token), { kind: "active", created: now, seen: now });
  return `${cookieName(config)}=${token}; ${cookieAttributes(config)}; Max-Age=${ABSOLUTE_MS / 1000}`;
}

function clearCookie(config: Config): string {
  return `${cookieName(config)}=; ${cookieAttributes(config)}; Max-Age=0`;
}

export function endAllSessions(): void {
  for (const key of [...sessions.keys()]) applySession(key, { type: "password-changed" });
}

// ---------------------------------------------------------------------------
// Sign-in attempts per address: an explicit state machine
//
//   open(failures) --fail, fewer than 5 in 15 min--> open(failures + 1)
//   open(failures) --fifth fail in 15 min----------> locked(until now + 15 min)
//   open(failures) --succeed-----------------------> open([])
//   locked(until)  --check at or after until-------> open([])
//   locked(until)  --anything before until---------> locked(until)
//
// While locked, a password is not even checked, so the right one does not help.
// ---------------------------------------------------------------------------

export type AttemptState =
  | { readonly kind: "open"; readonly failures: readonly number[] }
  | { readonly kind: "locked"; readonly until: number };

export type AttemptEvent =
  | { readonly type: "check"; readonly now: number }
  | { readonly type: "fail"; readonly now: number }
  | { readonly type: "succeed" };

const OPEN: AttemptState = { kind: "open", failures: [] };

export function nextAttempt(state: AttemptState, event: AttemptEvent): AttemptState {
  if (state.kind === "locked") {
    if (event.type !== "succeed" && event.now >= state.until) return nextAttempt(OPEN, event);
    return state;
  }
  switch (event.type) {
    case "succeed":
      return OPEN;
    case "check":
      return { kind: "open", failures: state.failures.filter((t) => event.now - t < FAIL_WINDOW_MS) };
    case "fail": {
      const failures = [...state.failures.filter((t) => event.now - t < FAIL_WINDOW_MS), event.now];
      return failures.length >= FAIL_LIMIT ? { kind: "locked", until: event.now + FAIL_WINDOW_MS } : { kind: "open", failures };
    }
  }
}

const attempts = new Map<string, AttemptState>();

/** What sign-in attempts are counted under: an IPv4 address, or an IPv6 address's /64 network. */
export function attemptKey(address: string): string {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!isIPv6(bare)) return address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
  if (mapped) return mapped[1];
  const [head, tail] = bare.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

function applyAttempt(address: string, event: AttemptEvent): AttemptState {
  const key = attemptKey(address);
  const next = nextAttempt(attempts.get(key) ?? OPEN, event);
  if (next.kind === "open" && next.failures.length === 0) attempts.delete(key);
  else attempts.set(key, next);
  // Addresses that failed once and never came back are let go, so the list stays small.
  if (event.type === "fail" && attempts.size > 1000) {
    for (const [other, state] of attempts) {
      const now = nextAttempt(state, { type: "check", now: event.now });
      if (now.kind === "open" && now.failures.length === 0) attempts.delete(other);
    }
  }
  return next;
}

/** For tests. */
export function resetAuthState(): void {
  sessions.clear();
  attempts.clear();
  plainCache = undefined;
}

// ---------------------------------------------------------------------------
// The gate and the routes
// ---------------------------------------------------------------------------

function isOpenPath(method: string, path: string): boolean {
  if ((method === "GET" || method === "HEAD") && (path === "/api/health" || path === "/login" || path.startsWith("/assets/"))) return true;
  if (method === "GET" && path === "/api/auth/session") return true;
  if (method === "POST" && (path === "/api/auth/login" || path === "/api/auth/logout")) return true;
  // The TradingView webhook carries its own secret and comes from TradingView's
  // servers, which have no session.
  if (method === "POST" && path.startsWith("/api/tv/")) return true;
  return false;
}

/**
 * Runs after the pipeline's gates, before dispatch. Null means carry on.
 */
export function authGate(rc: RequestContext, config: Config): Response | null {
  if (config.mode !== "public") return null;
  const path = rc.url.pathname;
  const browserWrite = rc.method !== "GET" && rc.method !== "HEAD" && !path.startsWith("/api/tv/");
  if (browserWrite && !rc.request.headers.get("origin")) {
    // The pipeline already refused a foreign Origin; here a missing one is
    // refused too, so a session cookie alone can never authorise a write.
    return json(403, { error: "This request did not come from the desk's own page, so it was refused.", ok: false });
  }
  if (isOpenPath(rc.method, path) || isSignedIn(rc, config)) return null;
  if (rc.method === "GET" && (path === "/" || path === "/index.html")) {
    return { status: 302, body: "", contentType: "", headers: { location: "/login" } };
  }
  return json(401, { error: "Sign in to use this desk.", ok: false, signIn: "/login" });
}

export function sessionAnswer(rc: RequestContext, config: Config): Response {
  if (config.mode === "loopback") {
    return json(200, { authed: true, enabled: false, localOnly: true, ok: true });
  }
  return json(200, { authed: isSignedIn(rc, config), enabled: true, localOnly: false, ok: true });
}

function bodyOf(rc: RequestContext): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rc.body || "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const LOCKED = json(429, { error: "Too many wrong passwords from this address. Wait 15 minutes, then try again.", ok: false });

export function login(rc: RequestContext, config: Config, address: string, now = Date.now()): Response {
  if (config.mode === "loopback") {
    return json(409, { error: "This desk only answers this computer, so there is no password to enter.", ok: false });
  }
  if (applyAttempt(address, { type: "check", now }).kind === "locked") return LOCKED;
  const password = String(bodyOf(rc).password ?? "");
  if (!verifyPassword(password, passwordRecord(config))) {
    applyAttempt(address, { type: "fail", now });
    return json(401, { error: "That password is not right.", ok: false });
  }
  applyAttempt(address, { type: "succeed" });
  return json(200, { ok: true }, { "set-cookie": startSession(config, now) });
}

export function logout(rc: RequestContext, config: Config): Response {
  const token = readCookie(rc, cookieName(config));
  if (token) applySession(digest(token), { type: "sign-out" });
  return json(200, { ok: true }, { "set-cookie": clearCookie(config) });
}

/** `POST /api/auth/password`: `{ current, next }`. Every other session ends. */
export function changePassword(rc: RequestContext, config: Config, address: string, now = Date.now()): Response {
  if (config.mode === "loopback") {
    return json(409, { error: "login is disabled because this server is loopback-only", ok: false });
  }
  if (applyAttempt(address, { type: "check", now }).kind === "locked") return LOCKED;
  const body = bodyOf(rc);
  const next = String(body.next ?? body.newPassword ?? "");
  if (!verifyPassword(String(body.current ?? body.currentPassword ?? ""), passwordRecord(config))) {
    applyAttempt(address, { type: "fail", now });
    return json(401, { error: "The current password is not right.", ok: false });
  }
  if (next.length < MIN_PASSWORD_LENGTH) {
    return json(400, { error: `Choose a new password of at least ${MIN_PASSWORD_LENGTH} characters.`, ok: false });
  }
  if ((process.env.TRELLIS_LOGIN_PASSWORD_HASH ?? "").trim() || (process.env.TRELLIS_LOGIN_PASSWORD ?? "").trim()) {
    return json(409, { error: "This desk's password is set by the server's configuration, so change it there.", ok: false });
  }
  writePasswordRecord(config, hashPassword(next));
  endAllSessions();
  return json(200, { ok: true }, { "set-cookie": startSession(config, now) });
}
