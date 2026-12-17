/** The local feedback ledger read model (spec/support.md, Local ledger). */

import { createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const KINDS = ["bug", "feature", "idea", "note"];
const STATUSES = ["new", "planned", "building", "done", "declined"];
const DIAGNOSTICS_SCHEMA = "currents-desk-bug-report/1";

type Update = { ts: number; status: string; note: string };
type Diagnostics = Record<string, unknown> | unknown[];
type Item = {
  id: string;
  ts: number;
  kind: string;
  text: string;
  diagnostics: Diagnostics | null;
  status: string;
  updatedAt: number;
  updates: Update[];
};

function clean(value: unknown, limit: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, limit) : "";
}

function diagnosticsOf(value: unknown): Diagnostics | null {
  if (!value || typeof value !== "object") return null;
  if (Buffer.byteLength(JSON.stringify(value)) <= 64 * 1024) return value as Diagnostics;
  return { summary: true, legacyInline: true, note: "Full diagnostics are available in the report download." };
}

function replay(items: Map<string, Item>, event: Record<string, unknown>): void {
  const ts = Number(event.ts) || 0;
  const type = event.type ?? "submit";
  const id = clean(event.id, 40);
  if (type === "submit") {
    const key = id || `f${ts.toString(36)}`;
    const text = clean(event.text, 4000);
    if (!text || items.has(key)) return;
    const kind = String(event.kind ?? "note");
    items.set(key, {
      id: key, ts, text, kind: KINDS.includes(kind) ? kind : "note",
      diagnostics: diagnosticsOf(event.diagnostics), status: "new", updatedAt: ts, updates: [],
    });
    return;
  }
  const item = items.get(id);
  if (!item) return;
  if (type === "update") {
    const status = String(event.status ?? "");
    if (!STATUSES.includes(status)) return;
    item.status = status;
    item.updatedAt = ts || item.updatedAt;
    item.updates.push({ ts, status, note: clean(event.note, 1000) });
    if (item.updates.length > 50) item.updates.shift();
  } else if (type === "attach_diagnostics") {
    const diagnostics = diagnosticsOf(event.diagnostics);
    if (diagnostics) item.diagnostics = diagnostics;
  }
}

function summarize(item: Item): Item {
  const diagnostics = item.diagnostics;
  if (!diagnostics || Array.isArray(diagnostics) || diagnostics.schema !== DIAGNOSTICS_SCHEMA) return item;
  return {
    ...item,
    diagnostics: {
      schema: diagnostics.schema, formatVersion: diagnostics.formatVersion, generatedAt: diagnostics.generatedAt,
      bytesApprox: Buffer.byteLength(JSON.stringify(diagnostics)), summary: true,
    },
  };
}

export async function listFeedback(dataFile: string, query: URLSearchParams) {
  const items = new Map<string, Item>();
  let storage: { ok: boolean; error?: string } = { ok: true };
  const input = createReadStream(join(dirname(dataFile), "feedback.jsonl"));
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (Buffer.byteLength(line) > 16 * 1024 * 1024) throw new Error("feedback row exceeds the legacy read limit");
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (value && typeof value === "object") replay(items, value as Record<string, unknown>);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      storage = { ok: false, error: "Feedback storage needs repair and a restart; saved files have been preserved." };
    }
  } finally {
    lines.close();
    input.destroy();
  }

  const counts = { total: items.size, byKind: {} as Record<string, number>, byStatus: {} as Record<string, number>, open: 0 };
  for (const item of items.values()) {
    counts.byKind[item.kind] = (counts.byKind[item.kind] ?? 0) + 1;
    counts.byStatus[item.status] = (counts.byStatus[item.status] ?? 0) + 1;
    if (item.status !== "done" && item.status !== "declined") counts.open++;
  }
  const kind = query.get("kind") ?? "";
  const status = query.get("status") ?? "";
  const visible = [...items.values()].reverse().filter((item) =>
    (!KINDS.includes(kind) || item.kind === kind) && (!STATUSES.includes(status) || item.status === status),
  );
  visible.sort((first, second) => second.ts - first.ts);
  return { ok: true, items: visible.slice(0, 200).map(summarize), counts, storage, kinds: KINDS, statuses: STATUSES };
}
