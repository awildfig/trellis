/**
 * The account key store: where an order's credentials come from.
 *
 * This module is the key file and its cipher, and nothing else:
 *
 *   - `data/accounts.json`, overridable with `TRELLIS_ACCOUNTS`, roots at
 *     `{salt, activeId, accounts: [...]}`;
 *   - each row stores `apiKeyEnc`, `apiSecretEnc`, `apiPassphraseEnc`, never the
 *     plaintext;
 *   - `key = scryptSync(TRELLIS_SECRET, salt, 32)`, `iv` is 12 random bytes,
 *     the cipher is `aes-256-gcm` and a sealed value is `{iv, tag, data}` in hex.
 *
 * Why this lives beside `store.ts` rather than inside it: the settings document
 * is seeded from a template and carries no credentials, while the key store is
 * a separate file with a separate lifetime. A route may read both; neither may
 * write the other.
 *
 * The refusal sentences are fixed, because they are what the Accounts screen
 * prints:
 *
 *   - no secret: `TRELLIS_SECRET not set - cannot encrypt/decrypt account keys`
 *   - a key that will not open: `stored key unreadable (TRELLIS_SECRET changed?)`
 *   - an id with no row: the loud `unknown account id …` sentence, which exists
 *     because a context asking for one account and receiving another would trade
 *     the wrong book.
 *
 * A missing or malformed file is an empty store with a fresh salt, not a crash: an install that has never connected an account has no
 * key store yet. A malformed one is never lost: it is kept aside under a dated
 * name before anything is written in its place.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMissingFile, writeFileAtomic } from "./files.ts";

/** One sealed value, exactly the stored hex triple. */
export interface SealedValue {
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

/** The row fields this build reads. Everything else is carried untouched. */
export interface StoredAccount {
  readonly id: string;
  readonly exchange?: string;
  readonly venue?: string;
  readonly label?: string;
  readonly markets?: readonly string[];
  readonly env?: string;
  readonly apiKeyEnc?: SealedValue;
  readonly apiSecretEnc?: SealedValue;
  readonly apiPassphraseEnc?: SealedValue;
  readonly [key: string]: unknown;
}

export interface AccountStoreFile {
  readonly salt: string;
  readonly activeId: string | null;
  readonly accounts: StoredAccount[];
}

export interface AccountCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase: string;
}

export const DEFAULT_ACCOUNTS_FILE = join("data", "accounts.json");

/** The two sentences an operator will recognise from the UI. */
export const NO_SECRET = "TRELLIS_SECRET not set - cannot encrypt/decrypt account keys";
export const UNREADABLE_KEY = "stored key unreadable (TRELLIS_SECRET changed?)";

/** A refusal raised while reading a key, carrying the sentence the UI shows. */
export class AccountKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountKeyError";
  }
}

/**
 * The loud sentence for an id with no row. One function rather than two copies,
 * because the wording is a design decision, not a message: the second half
 * explains why there is no fallback.
 */
export function unknownAccountMessage(accountId: string): string {
  return (
    `unknown account id "${accountId}" - refusing to read credentials for it. There is NO ` +
    "fallback to the active account here on purpose: a context asking for one account and " +
    "receiving another would trade the wrong book."
  );
}

function keyOf(secret: string, saltHex: string): Buffer {
  return scryptSync(secret, Buffer.from(saltHex, "hex"), 32);
}

/** Seal one plaintext value for a store with this salt. */
export function sealCredential(secret: string, saltHex: string, plaintext: string): SealedValue {
  if (!secret) throw new AccountKeyError(NO_SECRET);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(secret, saltHex), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    data: data.toString("hex"),
  };
}

/** Open one sealed value. A tag mismatch is the "secret changed" case, never a crash. */
export function openCredential(secret: string, saltHex: string, sealed: SealedValue): string {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    keyOf(secret, saltHex),
    Buffer.from(sealed.iv, "hex"),
  );
  decipher.setAuthTag(Buffer.from(sealed.tag, "hex"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(sealed.data, "hex")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

function isSealed(value: unknown): value is SealedValue {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.iv === "string" && typeof row.tag === "string" && typeof row.data === "string";
}

function emptyFile(): AccountStoreFile {
  return { salt: randomBytes(16).toString("hex"), activeId: null, accounts: [] };
}

function readAccountDocument(path: string): Partial<AccountStoreFile> | null {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * The store itself. It is read on every call rather than cached, so a route that
 * adds or rotates a key is visible to the next order without a restart, which is
 * what an operator expects after pasting a key.
 */
export class AccountStore {
  readonly path: string;
  private readonly fixedSecret: string;
  private readonly secretFile: ((create: boolean) => string) | null;
  private saidUnusable = false;

  constructor(options: { path?: string; secret?: string; secretFile?: (create: boolean) => string } = {}) {
    this.path = options.path ?? DEFAULT_ACCOUNTS_FILE;
    this.fixedSecret = options.secret ?? "";
    this.secretFile = options.secretFile ?? null;
  }

  /** The secret: the configured one, else the install's own file (made on first seal only). */
  private secretFor(create: boolean): string {
    if (this.fixedSecret) return this.fixedSecret;
    return this.secretFile ? this.secretFile(create) : "";
  }

  /** The parsed file, or an empty store when there is not one yet. */
  read(): AccountStoreFile {
    if (!existsSync(this.path)) return emptyFile();
    try {
      // An editor on Windows may have put a byte-order mark in front.
      const parsed = JSON.parse(readFileSync(this.path, "utf8").replace(/^\uFEFF/, "")) as Partial<AccountStoreFile> | null;
      const accounts = Array.isArray(parsed?.accounts) ? (parsed.accounts as StoredAccount[]) : [];
      return {
        salt: typeof parsed?.salt === "string" && parsed.salt ? parsed.salt : emptyFile().salt,
        activeId: typeof parsed?.activeId === "string" ? parsed.activeId : null,
        accounts,
      };
    } catch (error) {
      // A malformed store is an empty store with a fresh salt; `write` keeps
      // the broken file aside before it replaces it.
      if (!this.saidUnusable) {
        this.saidUnusable = true;
        console.warn(`[accounts] ${this.path} could not be used (${(error as Error).message}); no saved exchange key can be read from it`);
      }
      return emptyFile();
    }
  }

  /** Write the file back, creating the directory the data file lives in. */
  write(file: AccountStoreFile): void {
    // Encrypted API keys: readable by the owner only, and written whole (a crash
    // mid-save must not leave half a key file).
    this.protectExisting(file);
    writeFileAtomic(this.path, JSON.stringify(file, null, 2));
  }

  /**
   * Called before the file is replaced. The keys in it open only with its own
   * salt, so a file that cannot be used, or one the new content was not made
   * from, must not disappear under it.
   */
  private protectExisting(next: AccountStoreFile): void {
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`the key file ${this.path} is there but cannot be read, so it was not replaced: ${(error as Error).message}`);
    }
    let current: Partial<AccountStoreFile> | null = null;
    try {
      current = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      // Kept aside below.
    }
    const usable = Boolean(current && typeof current.salt === "string" && current.salt && Array.isArray(current.accounts));
    // Same salt, or every account carried over: the new content was made from this file.
    if (usable && (current?.salt === next.salt ||
        current?.accounts?.every((row) => next.accounts.some((kept) => kept?.id === row?.id)))) return;
    // Otherwise the read before this save failed for a moment, and saw no accounts.
    const aside = `${this.path}.${usable ? "replaced" : "unreadable"}-${Date.now()}`;
    writeFileSync(aside, bytes, { mode: 0o600, flag: "wx", flush: true });
    console.warn(`[accounts] ${this.path} ${usable ? "was not read before this save" : "could not be used"}; kept as ${aside} before a new key file was written`);
  }

  /** Seal one value for this store's file (its salt), with this install's secret. */
  seal(salt: string, plaintext: string): SealedValue {
    return sealCredential(this.secretFor(true), salt, plaintext);
  }

  list(): StoredAccount[] {
    return this.read().accounts;
  }

  /** Prove absence without using the empty fallback for an unreadable store. */
  isAccountAbsent(accountId: string): boolean {
    try {
      const value = readAccountDocument(this.path);
      return Boolean(value && typeof value.salt === "string" && value.salt && Array.isArray(value.accounts) &&
        value.accounts.every((account) => typeof account?.id === "string" && account.id.trim() && account.id !== accountId));
    } catch (error) {
      return isMissingFile(this.path, error);
    }
  }

  /** A fresh or readable store can establish that the env route is unconfigured. */
  isEnvNotificationUnconfigured(): boolean {
    // read() supplies trading defaults for unreadable files, which would hide this distinction.
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (error) {
      return isMissingFile(this.path, error);
    }

    try {
      const file = JSON.parse(raw);
      return Boolean(file && typeof file.salt === "string" && file.salt && Array.isArray(file.accounts)
        && (file.envNotificationMode === undefined || file.envNotificationMode === "inherit")
        && file.envNotificationWebhookEnc == null && file.sharedNotificationWebhookEnc == null);
    } catch {
      return false;
    }
  }

  find(accountId: string, file: AccountStoreFile = this.read()): StoredAccount | null {
    return file.accounts.find((account) => String(account?.id ?? "") === accountId) ?? null;
  }

  /** The venue id stored on the row, under either of its two names. */
  static venueOf(account: StoredAccount): string {
    return String(account.exchange ?? account.venue ?? "").trim().toLowerCase();
  }

  /**
   * The plaintext credentials for one account.
   *
   * Three refusals, in the order an operator meets them: no row, no secret, and
   * a key that will not open. None of them falls back to the active account.
   */
  credentialsFor(accountId: string, file: AccountStoreFile = this.read()): AccountCredentials {
    const account = this.find(accountId, file);
    if (!account) throw new AccountKeyError(unknownAccountMessage(accountId));
    const secret = this.secretFor(false);
    if (!secret) throw new AccountKeyError(NO_SECRET);
    const { salt } = file;
    const open = (field: "apiKeyEnc" | "apiSecretEnc" | "apiPassphraseEnc"): string => {
      const sealed = account[field];
      if (sealed === undefined || sealed === null) return "";
      if (!isSealed(sealed)) throw new AccountKeyError(UNREADABLE_KEY);
      try {
        return openCredential(secret, salt, sealed);
      } catch {
        throw new AccountKeyError(UNREADABLE_KEY);
      }
    };
    return {
      apiKey: open("apiKeyEnc"),
      apiSecret: open("apiSecretEnc"),
      passphrase: open("apiPassphraseEnc"),
    };
  }
}

/**
 * The store the server boots with: the environment names the file and the
 * secret.
 */
export function loadAccountStore(options: {
  dataFile?: string;
  env?: NodeJS.ProcessEnv;
} = {}): AccountStore {
  const env = options.env ?? process.env;
  const configured = (env.TRELLIS_ACCOUNTS ?? "").trim();
  // Beside the data file when nothing names a path, which is where the installer
  // puts both (`rebuild/install.ps1`).
  const beside = options.dataFile ? join(dirname(options.dataFile), basename(DEFAULT_ACCOUNTS_FILE)) : DEFAULT_ACCOUNTS_FILE;
  const path = configured || beside;
  return new AccountStore({
    path,
    secret: (env.TRELLIS_SECRET ?? "").trim(),
    secretFile: (create) => installSecret(dirname(path), create),
  });
}

export const SECRET_FILE = "install.secret";

/**
 * The install's own key-store secret, so nobody has to set `TRELLIS_SECRET`.
 *
 * Made once, when the first key is stored, as 32 random bytes in `install.secret` beside the key
 * store, readable by the owner only. `TRELLIS_SECRET` still wins when set. If
 * the file cannot be read or written the answer is "", and the store refuses
 * with its own sentence instead of guessing.
 */
export function installSecret(directory: string, create = true): string {
  const file = join(directory, SECRET_FILE);
  try {
    const there = existsSync(file);
    if (there) {
      const saved = readFileSync(file, "utf8").trim();
      if (saved) return saved;
    }
    if (!create) return "";
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const secret = randomBytes(32).toString("hex");
    writeFileSync(file, `${secret}\n`, { encoding: "utf8", mode: 0o600, flush: true,
      // An empty file is one a power cut left before anything was in it: no key was ever sealed with it.
      flag: there ? "w" : "wx" });
    return secret;
  } catch (error) {
    // Two servers racing on first boot: the other one wrote it first.
    try {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return readFileSync(file, "utf8").trim();
    } catch {
      // fall through
    }
    console.warn(`[accounts] could not make ${file}: ${(error as Error)?.message ?? String(error)}`);
    return "";
  }
}
