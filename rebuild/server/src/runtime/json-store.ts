/**
 * A small keyed store kept in one JSON file beside the data file, written
 * atomically (temp file, flushed, then rename) on every change, so a crash or
 * a power cut leaves either the old file or the new one, never half of each.
 * A file that cannot be read is kept aside, not overwritten.
 */

import { dirname, join } from "node:path";
import { readRecordBook, writeFileAtomic } from "../state/files.ts";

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
  const rows = readRecordBook<T>(path);
  const save = () => writeFileAtomic(path, JSON.stringify(rows));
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
