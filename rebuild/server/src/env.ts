/**
 * Boot configuration.
 *
 * The shipped product reads the environment before it binds, and refuses to
 * start on a bad combination rather than half-working (spec/server.md 2). This
 * module keeps that property: every value is resolved once, and a contradiction
 * throws with the same wording the original uses, because an operator who
 * migrates and reads a log should recognise the sentence.
 *
 * Every variable is prefixed `CURRENTS_`.
 */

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
  readonly gridCreateEnabled: boolean;
}

const DEFAULT_DATA_FILE = "./data/desk.json";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8790;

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
    throw new Error(`CURRENTS_PUBLIC_ORIGIN must be a URL, got ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`CURRENTS_PUBLIC_ORIGIN must be http or https, got ${url.protocol}`);
  }
  // Trailing slash is a detail of the value, not of the origin.
  return new URL(`${url.protocol}//${url.host}`);
}

export function loadConfig(): Config {
  const tlsCert = env("CURRENTS_TLS_CERT");
  const tlsKey = env("CURRENTS_TLS_KEY");
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    throw new Error("CURRENTS_TLS_CERT and CURRENTS_TLS_KEY must be set together");
  }

  const publicOrigin = parseOrigin(env("CURRENTS_PUBLIC_ORIGIN"));
  const allowInsecureHttp = env("CURRENTS_ALLOW_INSECURE_HTTP") === "1";
  const hasCredential = Boolean(env("CURRENTS_LOGIN_PASSWORD") || env("CURRENTS_LOGIN_PASSWORD_HASH"));

  if (publicOrigin) {
    if (publicOrigin.protocol === "https:" && allowInsecureHttp) {
      throw new Error("CURRENTS_ALLOW_INSECURE_HTTP cannot claim an https:// CURRENTS_PUBLIC_ORIGIN");
    }
    if (publicOrigin.protocol === "http:" && !allowInsecureHttp) {
      throw new Error("a public http:// origin requires CURRENTS_ALLOW_INSECURE_HTTP=1");
    }
  }

  const mode: Mode = publicOrigin || hasCredential ? "public" : "loopback";
  if (mode === "public" && !publicOrigin) {
    throw new Error(
      "server mode needs CURRENTS_PUBLIC_ORIGIN, the address people open in their browser (for example https://desk.example.com)",
    );
  }
  const host = env("HOST") || DEFAULT_HOST;
  if (mode === "loopback" && !["127.0.0.1", "::1", "localhost"].includes(host.replace(/^\[|\]$/g, "").toLowerCase())) {
    throw new Error(
      `HOST=${host} would put the desk on the network with no login; a local install listens on 127.0.0.1, ::1 or localhost only`,
    );
  }

  return {
    dataFile: env("CURRENTS_DATA") || DEFAULT_DATA_FILE,
    host,
    port: parsePort(env("PORT")),
    publicOrigin,
    mode,
    version: env("CURRENTS_VERSION") || "0.1.0",
    hasCredential,
    allowInsecureHttp,
    gridCreateEnabled: env("CURRENTS_GRID_CREATE_TEST") === "1",
  };
}
