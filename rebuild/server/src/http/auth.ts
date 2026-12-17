/**
 * Server mode: one password, browser sessions, and the rules that keep them safe.
 *
 * A desk on someone's own computer listens on 127.0.0.1 and needs no sign-in.
 * A desk on a server is reachable by anyone who can reach the port, so it runs
 * in public mode: every page and API call needs a session, which only the
 * desk's password gives.
 *
 * - The password is stored as an scrypt hash, in `login.hash` beside the data
 *   file (written by `currents-desk password` or on first start), or given as
 *   `CURRENTS_LOGIN_PASSWORD_HASH` / `CURRENTS_LOGIN_PASSWORD`.
 * - A session is 32 random bytes in an HttpOnly, SameSite=Strict cookie
 *   (`__Host-` prefixed and Secure over HTTPS). Only its SHA-256 is kept, in
 *   memory, so a restart signs everyone out and nothing on disk can be replayed.
 *   Sessions end after 12 hours idle or 7 days, and all end on a password change.
 * - Sign-in attempts are limited per address: 5 failures in 15 minutes locks that
 *   address out for 15 minutes. Every attempt takes the same scrypt time.
 * - Cross-site requests are refused by the pipeline (Host, Origin and
 *   Sec-Fetch-Site); in public mode a browser write must also carry the desk's
 *   own Origin, so the cookie alone never authorises a write.
 */

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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

/** The current password record, read fresh so `currents-desk password` takes effect without a restart. */
export function passwordRecord(config: Config): string | null {
  const fromEnvHash = (process.env.CURRENTS_LOGIN_PASSWORD_HASH ?? "").trim();
  if (fromEnvHash) return fromEnvHash;
  try {
    const text = readFileSync(loginHashFile(config), "utf8").trim();
    if (text) return text;
  } catch {
    // No file: fall through.
  }
  const plain = (process.env.CURRENTS_LOGIN_PASSWORD ?? "").trim();
  if (plain) return (plainCache ??= hashPassword(plain));
  return null;
}
let plainCache: string | undefined;

export function writePasswordRecord(config: Config, record: string): void {
  const file = loginHashFile(config);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, record + "\n", { mode: 0o600 });
  renameSync(temp, file);
}

/**
 * First start of a server install with no password anywhere: make one, store
 * its hash, and return it so the boot log can show it once.
 */
export function ensurePassword(config: Config): string | null {
  if (config.mode !== "public" || passwordRecord(config)) return null;
  const password = randomBytes(18).toString("base64url");
  writePasswordRecord(config, hashPassword(password));
  return password;
}

export function hasPasswordFile(dataFile: string): boolean {
  return existsSync(join(dirname(dataFile), "login.hash"));
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

interface Session {
  readonly created: number;
  seen: number;
}

const sessions = new Map<string, Session>();
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export function cookieName(config: Config): string {
  return config.publicOrigin?.protocol === "https:" ? "__Host-desk_session" : "desk_session";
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
  const key = digest(token);
  const session = sessions.get(key);
  if (!session) return false;
  if (now - session.seen > IDLE_MS || now - session.created > ABSOLUTE_MS) {
    sessions.delete(key);
    return false;
  }
  session.seen = now;
  return true;
}

function startSession(config: Config, now = Date.now()): string {
  const token = randomBytes(32).toString("base64url");
  sessions.set(digest(token), { created: now, seen: now });
  return `${cookieName(config)}=${token}; ${cookieAttributes(config)}; Max-Age=${ABSOLUTE_MS / 1000}`;
}

function clearCookie(config: Config): string {
  return `${cookieName(config)}=; ${cookieAttributes(config)}; Max-Age=0`;
}

export function endAllSessions(): void {
  sessions.clear();
}

// ---------------------------------------------------------------------------
// Sign-in attempts
// ---------------------------------------------------------------------------

const failures = new Map<string, number[]>();

function recentFailures(address: string, now: number): number[] {
  const list = (failures.get(address) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
  if (list.length) failures.set(address, list);
  else failures.delete(address);
  return list;
}

/** For tests. */
export function resetAuthState(): void {
  sessions.clear();
  failures.clear();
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

export function login(rc: RequestContext, config: Config, address: string, now = Date.now()): Response {
  if (config.mode === "loopback") {
    return json(409, { error: "This desk only answers this computer, so there is no password to enter.", ok: false });
  }
  if (recentFailures(address, now).length >= FAIL_LIMIT) {
    return json(429, { error: "Too many wrong passwords from this address. Wait 15 minutes, then try again.", ok: false });
  }
  const password = String(bodyOf(rc).password ?? "");
  if (!verifyPassword(password, passwordRecord(config))) {
    const list = recentFailures(address, now);
    list.push(now);
    failures.set(address, list);
    return json(401, { error: "That password is not right.", ok: false });
  }
  failures.delete(address);
  return json(200, { ok: true }, { "set-cookie": startSession(config, now) });
}

export function logout(rc: RequestContext, config: Config): Response {
  const token = readCookie(rc, cookieName(config));
  if (token) sessions.delete(digest(token));
  return json(200, { ok: true }, { "set-cookie": clearCookie(config) });
}

/** `POST /api/auth/password`: `{ current, next }`. Every other session ends. */
export function changePassword(rc: RequestContext, config: Config, address: string, now = Date.now()): Response {
  if (config.mode === "loopback") {
    return json(409, { error: "login is disabled because this server is loopback-only", ok: false });
  }
  if (recentFailures(address, now).length >= FAIL_LIMIT) {
    return json(429, { error: "Too many wrong passwords from this address. Wait 15 minutes, then try again.", ok: false });
  }
  const body = bodyOf(rc);
  const next = String(body.next ?? body.newPassword ?? "");
  if (!verifyPassword(String(body.current ?? body.currentPassword ?? ""), passwordRecord(config))) {
    const list = recentFailures(address, now);
    list.push(now);
    failures.set(address, list);
    return json(401, { error: "The current password is not right.", ok: false });
  }
  if (next.length < MIN_PASSWORD_LENGTH) {
    return json(400, { error: `Choose a new password of at least ${MIN_PASSWORD_LENGTH} characters.`, ok: false });
  }
  if ((process.env.CURRENTS_LOGIN_PASSWORD_HASH ?? "").trim() || (process.env.CURRENTS_LOGIN_PASSWORD ?? "").trim()) {
    return json(409, { error: "This desk's password is set by the server's configuration, so change it there.", ok: false });
  }
  writePasswordRecord(config, hashPassword(next));
  endAllSessions();
  return json(200, { ok: true }, { "set-cookie": startSession(config, now) });
}
