/**
 * Boot configuration.
 *
 * The environment is read before the server binds, and a bad combination stops
 * it from starting rather than half-working: every value is resolved once, and a
 * contradiction throws with a sentence an operator can act on.
 *
 * Every variable is prefixed `TRELLIS_`.
 */

import { readFileSync } from "node:fs";

export type Mode = "loopback" | "public";

export interface Config {
  readonly dataFile: string;
  readonly host: string;
  readonly port: number;
  readonly publicOrigin: URL | null;
  readonly mode: Mode;
  readonly version: string;
  /** Hash or plain password; presence alone decides the auth mode. */
  readonly hasCredential: boolean;
  readonly allowInsecureHttp: boolean;
}

const DEFAULT_DATA_FILE = "./data/trellis.json";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8790;

/** The version in package.json, the one place it is written: what a run from source or a container reports. */
function ownVersion(): string {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof version === "string" && version ? version : "unknown";
  } catch {
    return "unknown";
  }
}

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

function parsePort(raw: string): number {
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be an integer between 0 and 65535, got ${raw}`);
  }
  return port;
}

function parseOrigin(raw: string): URL | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`TRELLIS_PUBLIC_ORIGIN must be a URL, got ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`TRELLIS_PUBLIC_ORIGIN must be http or https, got ${url.protocol}`);
  }
  // Trailing slash is a detail of the value, not of the origin.
  return new URL(`${url.protocol}//${url.host}`);
}

export function loadConfig(): Config {
  const tlsCert = env("TRELLIS_TLS_CERT");
  const tlsKey = env("TRELLIS_TLS_KEY");
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    throw new Error("TRELLIS_TLS_CERT and TRELLIS_TLS_KEY must be set together");
  }

  const publicOrigin = parseOrigin(env("TRELLIS_PUBLIC_ORIGIN"));
  const allowInsecureHttp = env("TRELLIS_ALLOW_INSECURE_HTTP") === "1";
  const hasCredential = Boolean(env("TRELLIS_LOGIN_PASSWORD") || env("TRELLIS_LOGIN_PASSWORD_HASH"));

  if (publicOrigin) {
    if (publicOrigin.protocol === "https:" && allowInsecureHttp) {
      throw new Error("TRELLIS_ALLOW_INSECURE_HTTP cannot claim an https:// TRELLIS_PUBLIC_ORIGIN");
    }
    if (publicOrigin.protocol === "http:" && !allowInsecureHttp) {
      throw new Error("a public http:// origin requires TRELLIS_ALLOW_INSECURE_HTTP=1");
    }
  }

  const mode: Mode = publicOrigin || hasCredential ? "public" : "loopback";
  if (mode === "public" && !publicOrigin) {
    throw new Error(
      "server mode needs TRELLIS_PUBLIC_ORIGIN, the address people open in their browser (for example https://trellis.example.com)",
    );
  }
  const host = env("HOST") || DEFAULT_HOST;
  if (mode === "loopback" && !["127.0.0.1", "::1", "localhost"].includes(host.replace(/^\[|\]$/g, "").toLowerCase())) {
    throw new Error(
      `HOST=${host} would put the desk on the network with no login; a local install listens on 127.0.0.1, ::1 or localhost only`,
    );
  }

  return {
    dataFile: env("TRELLIS_DATA") || DEFAULT_DATA_FILE,
    host,
    port: parsePort(env("PORT")),
    publicOrigin,
    mode,
    version: env("TRELLIS_VERSION") || ownVersion(),
    hasCredential,
    allowInsecureHttp,
  };
}
