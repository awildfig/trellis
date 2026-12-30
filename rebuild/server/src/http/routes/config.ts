/**
 * `PATCH /api/config`: the single write path for trading settings.
 *
 * The pipeline is: resolve the context, drop the
 * scope key, refuse the two shapes that are not settings at all (bot
 * registrations and credentials), merge into a deep copy, validate the edits,
 * commit, and answer with the full document plus its scope.
 */

import { savedSettings, validate } from "../../domain/bot-builder.ts";
import { validatePairFilters } from "../../domain/pair-filters.ts";
import type { Config } from "../../env.ts";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import {
  botNamespace, botSlot, CONTEXT_BOT_SLOTS, exactContext, marketLabel, saveSettings, scopedSection,
  settingsForApi, soleContext, type ContextSettingsPublished, type Settings,
} from "../../state/store.ts";

/** Credentials are refused by name, not silently ignored. */
const CREDENTIAL_KEYS = new Set(["botCommandWebhooks", "webhookUrl", "secret", "apiKey", "apiSecret"]);

const EXPORT_TYPES = new Map([
  ["liq-scalper", "bot1"], ["tv-signal", "tv"], ["opt-liq", "olb"],
  ["strategy-builder", "sb"], ["manual", "bot90"], ["hedge-attach", "bot3"],
]);

// Export only settings that can be shared. The recursive filter also covers
// legacy credentials stored inside a section that is normally shareable.
const PRIVATE_EXPORT_FIELDS = /^(?:accounts?|credentials?|apiKey(?:Enc)?|apiSecret(?:Enc)?|(?:api)?passphrase(?:Enc)?|secret|password(?:Hash)?|token|webhook(?:Url|Secret|Token)?|botCommandWebhooks|license(?:Key)?|privateKey|authorization)$/i;

function shareable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shareable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !PRIVATE_EXPORT_FIELDS.test(key))
    .map(([key, item]) => [key, shareable(item)]));
}

function belongsInExport(bot: Settings, settings: Settings, ctx: string): boolean {
  if (CONTEXT_BOT_SLOTS.has(bot.id)) return botSlot(settings, ctx, bot.id)?.created === true;
  return Boolean(bot.created && !bot.retired && (!bot.ctx || bot.ctx === ctx));
}

function exportBot(bot: Settings, settings: Settings, ctx: string) {
  const label = botSlot(settings, ctx, bot.id)?.name || bot.name || bot.id;
  const type = EXPORT_TYPES.get(bot.type);
  const saved = botNamespace(settings, ctx, bot.configNamespace);
  let config: Settings;
  if (bot.id === "bot1") {
    config = Object.fromEntries(["entry", "strategy", "filters"].map((key) => [key, scopedSection(settings, ctx, key)]));
  } else if (bot.type === "hedge-attach") {
    const own = bot.id === "bot3" ? {} : saved;
    const hedge = own.hedge ?? scopedSection(settings, ctx, "hedge");
    const mode = own.hedgeSideMode ?? (own.hedge ? "one" : settings.contexts?.[ctx]?.hedgeSideMode ?? settings.hedgeSideMode);
    const short = own.hedgeShort ?? (own.hedge ? {} : scopedSection(settings, ctx, "hedgeShort"));
    const split = mode === "split";
    config = {
      hedge,
      hedgeSideMode: split ? "split" : "one",
      ...(split ? { hedgeShort: short.levels?.length ? short : hedge } : {}),
      attach: bot.id === "bot3" ? saved : { autoAttach: Boolean(saved.autoAttach), blacklist: saved.blacklist ?? [] },
    };
  } else {
    const { entry = {}, strategy = scopedSection(settings, ctx, "strategy"), filters = scopedSection(settings, ctx, "filters") } = saved;
    if (bot.type === "strategy-builder") {
      config = { def: saved.def ?? { long: [], short: [] }, pairs: saved.pairs ?? [], cooldownSec: saved.cooldownSec ?? 900, entry, strategy };
    } else {
      config = { entry, strategy, filters, ...(bot.type === "manual" ? { adoption: saved.adoption ?? {} } : {}) };
    }
  }
  return { type, config: shareable(config), label };
}

export function configExport(rc: RequestContext, settings: Settings, version: string): Response {
  const query = rc.url.searchParams;
  const scope = exactContext(settings, query.get("ctx"), "Config export");
  if (!scope.ok) return json(scope.status, { ok: false, error: scope.error });
  const ctx = scope.ctx.id;
  const all = query.get("all") === "1";
  const id = (query.get("bot") ?? "").trim();
  if (!all && !id) return json(400, { ok: false, error: "pass ?bot=<id> or ?all=1" });

  const bots = (Array.isArray(settings.bots) ? settings.bots : []).filter(
    (bot) => bot && belongsInExport(bot, settings, ctx) && (all || bot.id === id),
  );
  if (!all && !bots.length) return json(404, { ok: false, error: "unknown bot on this account and market" });
  if (!all && !EXPORT_TYPES.has(bots[0].type)) {
    return json(400, { ok: false, error: `${bots[0].type ?? id} bots cannot be exported` });
  }
  const exported = bots.filter((bot) => EXPORT_TYPES.has(bot.type)).map((bot) => exportBot(bot, settings, ctx));
  if (!exported.length) return json(404, { ok: false, error: "no shareable bots are configured on this account and market" });
  return json(200, {
    ok: true, kind: "trellis-config", v: 1, categoryMarker: "etf-category-v1",
    name: all ? `All bots \u2014 ${marketLabel(ctx)}` : exported[0].label,
    exportedAt: Date.now(), app: version, bots: exported,
  });
}

function findKey(node: unknown, wanted: string, path: string[] = []): string[] | null {
  if (!node || typeof node !== "object") return null;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === wanted) return [...path, key];
    const found = findKey(value, wanted, [...path, key]);
    if (found) return found;
  }
  return null;
}

/**
 * A patch is merged, not replaced. In `hedgeOverrides` there are two deletion
 * spellings: a `null` deletes one key, and an empty object deletes the
 * whole override.
 */
function merge(target: Record<string, any>, patch: Record<string, any>, path: string[]): void {
  for (const [key, value] of Object.entries(patch)) {
    const here = [...path, key];
    if (here.join(".") === "hedgeOverrides" && value && typeof value === "object" && !Array.isArray(value)) {
      const overrides = (target.hedgeOverrides ??= {});
      for (const [botId, botPatch] of Object.entries(value as Record<string, unknown>)) {
        if (botPatch === null) {
          delete overrides[botId];
        } else if (botPatch && typeof botPatch === "object" && Object.keys(botPatch).length === 0) {
          delete overrides[botId];
        } else if (botPatch && typeof botPatch === "object") {
          merge((overrides[botId] ??= {}), botPatch as Record<string, any>, [...here, botId]);
        } else {
          overrides[botId] = botPatch;
        }
      }
      continue;
    }
    if (value === null) {
      delete target[key];
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const base = target[key];
      if (base && typeof base === "object" && !Array.isArray(base)) {
        merge(base, value as Record<string, any>, here);
      } else {
        target[key] = structuredClone(value);
      }
      continue;
    }
    target[key] = Array.isArray(value) ? structuredClone(value) : value;
  }
}

/** Commit in place: readers hold the same object, so no route sees a stale copy. */
function replaceContents(target: Record<string, any>, next: Record<string, any>): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, next);
}

/**
 * `GET /api/config`.
 *
 * A read without `ctx` answers
 * `400 {"ok":false,"error":"Configuration load requires an exact ctx.","ctx":null}`,
 * an unknown context answers `409` with the same "not available anymore"
 * sentence every scope read uses, and a real one answers the settings document
 * with `ctx` appended.
 */
export function configLoad(rc: RequestContext, settings: Settings): Response {
  const raw = rc.url.searchParams.get("ctx");
  if (!raw || !raw.trim()) {
    return json(400, { ok: false, error: "Configuration load requires an exact ctx.", ctx: raw ?? null });
  }
  if (!settings.contexts?.[raw]) {
    return json(409, {
      ok: false,
      error: `Configuration load refused: context ${raw} is not available anymore.`,
      ctx: raw,
    });
  }
  return json(200, { ...settingsForApi(settings), ctx: raw });
}

export function configPatch(
  rc: RequestContext, settings: Settings, config: Config, onSettingsPublished?: ContextSettingsPublished,
): Response {
  const raw = rc.url.searchParams.get("ctx");
  const ctx = raw ? (settings.contexts?.[raw] ? raw : null) : soleContext(settings)?.id ?? null;
  if (!ctx) {
    return json(409, { error: "Choose an account and market first.", ok: false });
  }
  let patch: Record<string, any> = {};
  const text = rc.body.trim();
  if (text) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return json(400, { error: "invalid JSON body", ok: false });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json(400, { error: "invalid JSON body", ok: false });
    }
    patch = parsed as Record<string, any>;
  }

  delete patch.ctx;

  if ("bots" in patch || "__botSeq" in patch) {
    return json(400, { error: "Use bot create, update or delete to change bot registrations.", ok: false });
  }

  const credential = [...CREDENTIAL_KEYS].map((key) => findKey(patch, key)).find(Boolean);
  if (credential) {
    const sentence =
      credential[credential.length - 1] === "webhookUrl"
        ? "Save Discord webhooks through the exact notification scope route; settings never store or return that credential."
        : "Bot webhook addresses and secrets are managed from the bot's own settings (Enable, Rotate, Turn off), never through a settings save.";
    return json(400, { error: sentence, ok: false });
  }

  // Bots are created, started and deleted through the bot builder, which runs
  // the safety checks. A settings save may only switch a bot off, or back on
  // once trading with exchange-side protection is ready.
  for (const [id, change] of Object.entries((patch.contexts ?? {}) as Record<string, any>)) {
    if (change?.averagingBots !== undefined) {
      return json(400, { ok: false, error: "Use the bot builder to change averaging bots." });
    }
    if (change?.manualBot !== undefined) {
      return json(400, { ok: false, error: "Use the bot builder to change the Manual bot." });
    }
    for (const [slotId, slot] of Object.entries((change?.botSlots ?? {}) as Record<string, any>)) {
      if (slot && typeof slot === "object" && ("created" in slot || "state" in slot)) {
        return json(400, { ok: false, error: "Use the bot builder to create a bot or change its state." });
      }
      const wasOn = settings.contexts?.[id]?.botSlots?.[slotId]?.enabled === true;
      if (slot?.enabled === true && !wasOn) {
        return json(410, { ok: false, error: "The old one-per-account scalper is retired. Make a liquidation scalper under Create a bot instead." });
      }
    }
  }

  const next = structuredClone(settings);
  merge(next, patch, []);

  const problems = validatePairFilters(patch.filters, next.filters);
  for (const [id, change] of Object.entries((patch.contexts ?? {}) as Record<string, any>)) {
    const context = next.contexts?.[id];
    problems.push(...validatePairFilters(change?.filters, context?.filters));
    for (const [namespace, config] of Object.entries((change?.botConfigs ?? {}) as Record<string, any>)) {
      problems.push(...validatePairFilters(config?.filters, context?.botConfigs?.[namespace]?.filters));
    }
  }

  // Older settings may predate some rules. Reject new trading-default problems
  // without making a valid, unrelated edit depend on repairing those old values.
  if (patch.entry !== undefined || patch.strategy !== undefined) {
    const prior = validate(savedSettings(settings));
    problems.push(...validate(savedSettings(next)).filter((problem) =>
      !prior.some((old) => old.path === problem.path && old.message === problem.message)));
  }

  if (problems.length) return json(400, { ok: false, error: problems[0].message, problems });

  // A created liquidation scalper's settings go through the same checks as the
  // bot builder, so a raw settings save cannot remove its stop.
  for (const id of Object.keys(patch.contexts ?? {})) {
    const context = next.contexts?.[id];
    if (context?.botSlots?.bot1?.created !== true) continue;
    const touched = ["entry", "strategy", "filters"].some((section) => patch.contexts[id]?.[section] !== undefined);
    if (!touched) continue;
    const problems = validate(savedSettings(context));
    if (problems.length) {
      return json(400, { ok: false, error: problems[0].message, problems });
    }
  }

  // Publish the draft to live readers only after the atomic file write succeeds.
  try {
    saveSettings(config.dataFile, next);
  } catch (error) {
    return json(500, {
      ok: false,
      error: `The settings could not be written: ${(error as Error).message}`,
    });
  }

  const previousContexts = settings.contexts;
  replaceContents(settings, next);
  onSettingsPublished?.(previousContexts, settings.contexts);
  return json(200, { ...settingsForApi(settings), ctx });
}
