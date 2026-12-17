/**
 * The desk's activity log: what the bots and the person did, in plain words,
 * newest first. The last 500 lines are kept in memory and in `activity.jsonl`
 * beside the data file, so Diagnostics still has them after a restart.
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ActivityRow {
  at: number;
  level: "info" | "trade" | "warn";
  message: string;
}

const KEEP = 500;

export interface Activity {
  record(level: ActivityRow["level"], message: string, at?: number): void;
  recent(limit?: number): ActivityRow[];
}

const logs = new Map<string, Activity>();

export function activityFor(dataFile: string): Activity {
  const file = join(dirname(dataFile), "activity.jsonl");
  const known = logs.get(file);
  if (known) return known;
  let rows: ActivityRow[] = [];
  try {
    if (existsSync(file)) {
      rows = readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-KEEP)
        .map((line) => { try { return JSON.parse(line) as ActivityRow; } catch { return null; } })
        .filter((row): row is ActivityRow => !!row && typeof row.message === "string");
    }
  } catch {
    rows = [];
  }
  let appended = 0;
  const activity: Activity = {
    record(level, message, at = Date.now()) {
      const row: ActivityRow = { at, level, message: String(message).slice(0, 500) };
      rows.push(row);
      if (rows.length > KEEP) rows = rows.slice(-KEEP);
      try {
        // Every so often the file is rewritten with only the lines kept, so it never grows without end.
        appended += 1;
        if (appended % 200 === 0) writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
        else appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
      } catch {
        // The log is a convenience; a disk problem must not stop a bot.
      }
    },
    recent(limit = 200) {
      return rows.slice(-Math.max(1, Math.min(KEEP, limit))).reverse();
    },
  };
  logs.set(file, activity);
  return activity;
}
