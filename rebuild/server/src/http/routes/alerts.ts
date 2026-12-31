/**
 * Alerts, the activity list and problem notes.
 *
 *   /api/notify/*              retired external alert routes
 *   GET   /api/logs             what the desk did, newest first
 *   POST  /api/feedback         { text }  keep a problem note on this computer
 */

import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";
import { localAlertNotice, localAlertStatus } from "../../runtime/notifier.ts";
import { activityFor } from "../../runtime/activity.ts";

function bodyOf(rc: RequestContext): Record<string, any> | null {
  const raw = rc.body.trim();
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
const badBody = () => json(400, { ok: false, error: "The request could not be read." });

function routingRead(): Response {
  return json(200, { ok: true, ...localAlertStatus, webhookUrl: null });
}

function localOnly(): Response {
  return json(410, { ok: false, error: localAlertNotice });
}

function logs(rc: RequestContext, deps: FamilyDeps): Response {
  const limit = Number(rc.url.searchParams.get("limit")) || 200;
  return json(200, { ok: true, rows: activityFor(deps.config.dataFile).recent(limit) });
}

function feedback(rc: RequestContext, deps: FamilyDeps): Response {
  const body = bodyOf(rc);
  if (!body) return badBody();
  const text = String(body.text ?? "").replace(/\u0000/g, "").trim().slice(0, 4000);
  if (!text) return json(400, { ok: false, error: "Write what happened first." });
  const row = { ts: Date.now(), type: "submit", id: `f${randomBytes(5).toString("hex")}`, text, kind: "note" };
  try {
    appendFileSync(join(dirname(deps.config.dataFile), "feedback.jsonl"), JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch (error) {
    return json(500, { ok: false, error: `The note could not be saved on this computer: ${(error as Error).message}` });
  }
  return json(200, { ok: true, id: row.id, savedAt: row.ts });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/notify/routing", handle: routingRead },
  { method: "PATCH", path: "/api/notify/routing", handle: localOnly },
  { method: "POST", path: "/api/notify/test", handle: localOnly },
  { method: "GET", path: "/api/logs", handle: logs },
  { method: "POST", path: "/api/feedback", handle: feedback },
];
