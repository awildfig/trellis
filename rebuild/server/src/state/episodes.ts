/** Closed episode facts recorded in the install-wide ledger. */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";

const TAIL_BYTES = 4 * 1024 * 1024;
const TAIL_ROWS = 500;
const CLOSE_UPGRADE = "deal_close_upgrade";

type Event = Record<string, any>;

function isClose(row: Event): boolean {
  return typeof row.closeKind === "string" && Boolean(row.closeKind) && !(typeof row.type === "string" && row.type);
}

function classified(row: Event): boolean {
  return typeof row.closeKind === "string" && Boolean(row.closeKind) && !["external", "exchange"].includes(row.closeKind);
}

function lineage(row: Event): string {
  return JSON.stringify([row.ctx ?? null, row.botId == null ? null : String(row.botId), row.logicalBotId ?? null,
    row.dealId ?? null, row.symbol, row.side, row.paper === true]);
}

function upgradeClose(close: Event, upgrade: Event): void {
  if (classified(close)) return;
  close.closeKind = upgrade.closeKind;
  if (typeof upgrade.realizedPnl === "number" && Number.isFinite(upgrade.realizedPnl)) {
    close.realizedPnl = upgrade.realizedPnl;
  }
}

function consolidate(rows: Event[]): Event[] {
  const closesByLineage = new Map<string, Event[]>();
  for (const row of rows) {
    if (!isClose(row)) continue;
    const key = lineage(row);
    const closes = closesByLineage.get(key) ?? [];
    closes.push(row);
    closesByLineage.set(key, closes);
  }
  const upgrades = rows.filter((row) => row.type === CLOSE_UPGRADE && classified(row));
  upgrades.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  for (const row of upgrades) {
    const openedAt = typeof row.openedAt === "number" && row.openedAt > 0 ? row.openedAt : null;
    const closedAt = typeof row.amends?.ts === "number" ? row.amends.ts : null;
    if (openedAt === null && closedAt === null) continue;
    const candidates = (closesByLineage.get(lineage(row)) ?? []).filter((close) =>
      (openedAt === null || close.openedAt === openedAt) && (closedAt === null ? close.ts <= row.ts : close.ts === closedAt),
    );
    const target = candidates.sort((a, b) => b.ts - a.ts)[0];
    if (target) upgradeClose(target, row);
  }

  const duplicate = new Set<Event>();
  for (const closes of closesByLineage.values()) {
    const firstByOpen = new Map<number, Event>();
    for (const row of [...closes].reverse().sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))) {
      if (typeof row.openedAt !== "number" || row.openedAt <= 0 || !row.symbol || !["long", "short"].includes(row.side)) continue;
      const first = firstByOpen.get(row.openedAt);
      if (first) {
        if (classified(row)) upgradeClose(first, row);
        duplicate.add(row);
      } else {
        firstByOpen.set(row.openedAt, row);
      }
    }
  }
  return rows.filter((row) => row.type !== CLOSE_UPGRADE && !duplicate.has(row)).slice(0, TAIL_ROWS);
}

function episodeTail(dataFile: string): Event[] {
  let fd: number | undefined;
  try {
    fd = openSync(join(dirname(dataFile), "episode-events.jsonl"), "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const tail = Buffer.alloc(size - start);
    const bytes = readSync(fd, tail, 0, tail.length, start);
    const lines = tail.subarray(0, bytes).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    const rows: Event[] = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const value: unknown = JSON.parse(lines[i]);
        if (value && typeof value === "object" && !Array.isArray(value)) rows.push(value);
      } catch {
        // A truncated or malformed row does not hide the other recorded closes.
      }
    }
    return consolidate(rows);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function recordedEpisode(dataFile: string, ctx: string, symbol: string, openedAt: number) {
  const closes = episodeTail(dataFile).filter((row) =>
    row.ctx === ctx && String(row.symbol).toUpperCase() === symbol &&
    isClose(row) &&
    (row.side === "long" || row.side === "short") && Number(row.openedAt) > 0,
  );
  const episode = openedAt
    ? closes.find((row) => Number(row.openedAt) === openedAt)
    : closes.sort((a, b) => Number(b.openedAt) - Number(a.openedAt))[0];
  if (!episode) return null;
  return {
    symbol, side: episode.side, openedAt: Number(episode.openedAt),
    closedAt: Number(episode.ts) || null, originalEntry: Number(episode.originalEntry) || null,
    realizedPnl: typeof episode.realizedPnl === "number" ? episode.realizedPnl : null,
    filledSos: Number(episode.filledSos) || 0, closeKind: episode.closeKind,
    worstAdverse: Number(episode.episodeWorst) || null,
  };
}
