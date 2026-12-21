/**
 * Reading and writing the JSON files this server keeps beside its settings.
 *
 * Three stores share this layer: the settings document, the per-context deal
 * books and the first-boot marker files in `state/offers.ts`. They have the same
 * three requirements, and every one of them is a thing a naive `JSON.parse`
 * gets wrong:
 *
 *   - a missing file is not an error, it is a first run;
 *   - a file written by a Windows editor may start with a byte-order mark, which
 *     `JSON.parse` refuses even though the document inside is valid;
 *   - a file that will not parse must not take the server down, because the
 *     alternative is a control plane that cannot boot far enough to say what is
 *     wrong with it.
 *
 * Writes go through a temporary file and a rename, which is the only way a
 * half-written document cannot replace a good one.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type JsonObject = Record<string, any>;

export interface FileRead {
  /** The parsed object, or null when the file is absent or unusable. */
  readonly value: JsonObject | null;
  /** False when the reader classified the path as absent. */
  readonly exists: boolean;
  /** One sentence when the file could not be used, ours; never thrown. */
  readonly problem: string | null;
}

/**
 * A UTF-8 byte-order mark is legal in a text file and fatal to `JSON.parse`.
 * A reader that treats a BOM-prefixed store as corrupt would reset it, so
 * stripping it is not a nicety: it is the difference between reading a store and losing one.
 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** `env:futures` -> `env_futures`: the directory name used per context. */
export function contextSlug(context: string): string {
  return context.replace(/:/g, "_");
}

/** ENOENT also covers an existing link whose target or parent cannot be found. */
export function isMissingFile(path: string, error: unknown): boolean {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  try {
    let entry = path;
    while (!lstatSync(entry, { throwIfNoEntry: false })) {
      const parent = dirname(entry);
      if (parent === entry) return false;
      entry = parent;
    }
    return entry !== path && statSync(entry).isDirectory();
  } catch {
    return false;
  }
}

export function readJsonObject(
  path: string, { verifyAbsence = false, parse }: { verifyAbsence?: boolean; parse?: (bytes: Buffer) => unknown } = {},
): FileRead {
  if (!verifyAbsence && !existsSync(path)) return { value: null, exists: false, problem: null };
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (verifyAbsence && isMissingFile(path, error)) return { value: null, exists: false, problem: null };
    return { value: null, exists: true, problem: `cannot be read (${(error as Error).message})` };
  }
  let parsed: unknown;
  try {
    parsed = parse ? parse(bytes) : JSON.parse(stripBom(bytes.toString("utf8")));
  } catch (error) {
    return { value: null, exists: true, problem: `is not valid JSON (${(error as Error).message})` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { value: null, exists: true, problem: "does not hold a JSON object" };
  }
  return { value: parsed as JsonObject, exists: true, problem: null };
}

/**
 * Write a document whole. The caller has already merged its change into the
 * object it read, so unknown keys survive by construction rather than by a
 * merge written here.
 */
const replaceWait = new Int32Array(new SharedArrayBuffer(4));
const REPLACE_DELAYS_MS = [5, 10, 20, 40, 80];

/**
 * Put a finished temporary file in place of `path`. On Windows another program
 * (a virus scanner, a file indexer) can hold the old file for a moment, which
 * fails the rename; it is tried again a few times, synchronously, so a second
 * save can never reuse the same temporary file.
 */
export function replaceFile(temporary: string, path: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, path);
      return;
    } catch (error) {
      const delay = REPLACE_DELAYS_MS[attempt];
      const code = (error as NodeJS.ErrnoException).code;
      if (delay === undefined || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      Atomics.wait(replaceWait, 0, 0, delay);
    }
  }
}

/**
 * Write a whole file so that a crash or a power cut leaves either the old file
 * or the new one: the text goes to a temporary file, is flushed to the disk,
 * and only then takes the old file's place.
 */
export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600, flush: true });
  replaceFile(temporary, path);
}

/**
 * Read a JSON record book (an object of rows). A missing file is an empty
 * book. A file that is there but cannot be used is moved aside under a dated
 * name, never silently replaced by the next save, and said out loud.
 */
export function readRecordBook<T>(path: string): Record<string, T> {
  const read = readJsonObject(path);
  if (read.value) return read.value as Record<string, T>;
  if (read.exists) {
    const aside = `${path}.unreadable-${Date.now()}`;
    try {
      renameSync(path, aside);
      console.warn(`[state] ${path} ${read.problem ?? "could not be used"}; kept as ${aside} and starting an empty one`);
    } catch {
      console.warn(`[state] ${path} ${read.problem ?? "could not be used"}`);
    }
  }
  return {};
}

export function writeJsonObject(
  path: string,
  value: JsonObject,
  replace: (temporary: string, path: string) => void = renameSync,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 1)}\n`, { encoding: "utf8", mode: 0o600 });
  replace(temporary, path);
}

/** Compare decimal values even when the source uses extra zeros or exponent notation. */
function decimalValue(source: string): string {
  const [mantissa, exponent = "0"] = source.toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const [whole, fraction = ""] = (negative ? mantissa.slice(1) : mantissa).split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  const sign = negative ? "-" : "";
  if (!significant) return sign + "0";
  const power = Number(exponent) - fraction.length + digits.length - significant.length;
  return sign + significant + "e" + power;
}

/** Read a whole document without accepting keys or numeric values its next write would lose. */
export function parsePreservedJson(bytes: Buffer): unknown {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const document: unknown = JSON.parse(source);

  // JSON.parse checked the grammar. Scan the original tokens because parsing merges duplicate keys.
  const objects: Set<string>[] = [];
  const tokens = /("(?:[^"\\]|\\.)*")([\t\n\r ]*:)?|([{}])|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  for (const [, quoted, colon, brace, number] of source.matchAll(tokens)) {
    if (brace === "{") {
      objects.push(new Set());
    } else if (brace === "}") {
      objects.pop();
    } else if (colon) {
      const key: string = JSON.parse(quoted);
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new Error("duplicate JSON key in the document");
      keys.add(key);
    } else if (number !== undefined) {
      const parsed = Number(number);
      if (!Number.isFinite(parsed) || decimalValue(number) !== decimalValue(JSON.stringify(parsed))) {
        throw new Error("a JSON number in the document cannot be preserved");
      }
    }
  }
  return document;
}
