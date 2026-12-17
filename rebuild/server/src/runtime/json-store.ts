/**
 * A small keyed store kept in one JSON file beside the data file, written
 * atomically (temp file, then rename) on every change, so a crash leaves
 * either the old file or the new one, never half of each.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface KeyedStore<T> {
  get(key: string): T | null;
  put(key: string, value: T): void;
  remove(key: string): void;
  all(): T[];
}

export function memoryStore<T>(): KeyedStore<T> {
  const rows = new Map<string, T>();
  return {
    get: (key) => rows.get(key) ?? null,
    put: (key, value) => void rows.set(key, value),
    remove: (key) => void rows.delete(key),
    all: () => [...rows.values()],
  };
}

export function fileStore<T>(dataFile: string, name: string): KeyedStore<T> {
  const path = join(dirname(dataFile), name);
  let rows: Record<string, T> = {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    rows = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    rows = {};
  }
  const save = () => {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(rows), { mode: 0o600 });
    renameSync(temp, path);
  };
  return {
    get: (key) => rows[key] ?? null,
    put: (key, value) => { rows[key] = value; save(); },
    remove: (key) => { delete rows[key]; save(); },
    all: () => Object.values(rows),
  };
}

const shared = new Map<string, KeyedStore<unknown>>();

/** One store per file per process, shared by the runner and the routes. */
export function sharedFileStore<T>(dataFile: string, name: string): KeyedStore<T> {
  const key = join(dirname(dataFile), name);
  let store = shared.get(key);
  if (!store) {
    store = fileStore<unknown>(dataFile, name);
    shared.set(key, store);
  }
  return store as KeyedStore<T>;
}
