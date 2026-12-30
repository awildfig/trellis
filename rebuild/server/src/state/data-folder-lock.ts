import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Hold an OS-backed lock on this data folder for the server's lifetime. */
export function lockDataFolder(dataFile: string): void {
  let lock: DatabaseSync | undefined;
  let directory = dirname(dataFile);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    directory = realpathSync.native(directory);
    const path = join(directory, ".trellis-server.sqlite");
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error("the lock must be a regular file with one link");
    lock = new DatabaseSync(path);
    // This database holds no records. Keep the SQLite journal in memory and
    // leave the lock file in place so the kernel releases ownership on exit.
    lock.exec("PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE");
  } catch (error) {
    lock?.close();
    const result = (error as { errcode?: number }).errcode;
    // SQLite result code 5 is BUSY, 6 is LOCKED. Extended codes share the low byte.
    if (result !== undefined && ((result & 0xff) === 5 || (result & 0xff) === 6)) {
      throw new Error(`Trellis is already using the data folder ${directory}. Stop that copy or give this one a different data folder.`);
    }
    throw new Error(`Could not lock the data folder ${directory}: ${(error as Error).message}`);
  }
  // The connection is retained even while in-flight work drains at shutdown.
  process.once("exit", () => lock.close());
}
