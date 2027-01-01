/**
 * Moving a desk's settings to another computer.
 *
 *   GET  /api/settings/export-bundle            a settings file to download
 *   POST /api/settings/import-bundle[?replace=1] { bundle, ctx? }
 *
 * A bundle carries trading defaults, saved strategies, averaging bots and the
 * selected account's Manual bot settings.
 * It never carries exchange keys, the install secret, the sign-in password,
 * TradingView secrets or the Discord address: those stay on the computer they
 * were made on. Imported bots always arrive switched off.
 *
 * Without `replace`, imported strategies and bots are added beside what is
 * here. With `replace`, the strategies and averaging bots here are replaced,
 * which is refused while any bot has a trade open.
 */

import { randomBytes } from "node:crypto";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import { saveSettings, type ContextSettingsPublished } from "../../state/store.ts";
import { applyAveragingDraft, AVERAGING_DEFAULT, validateAveraging } from "../../domain/averaging-bot.ts";
import { applyManualDraft, MANUAL_DEFAULT, validateManual } from "../../domain/manual-bot.ts";
import { manualCapabilityProblems } from "../../runtime/manual-runner.ts";
import { validatePairFilters } from "../../domain/pair-filters.ts";
import { readyStrategy, strategiesOf, strategyId, validateStrategy, MAX_STRATEGIES } from "../../domain/strategy.ts";
import { CRUISER } from "../../domain/cruiser.ts";
import { cruiserContext, cruiserDeals, cruiserSettings } from "../../runtime/cruiser-preset.ts";
import { dealIsOpen, dealStoreFor } from "../../runtime/deal-manager.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

type Body = Record<string, any>;
type Deps = FamilyDeps & { readonly onSettingsPublished?: ContextSettingsPublished };

export const BUNDLE_KIND = "trellis-settings";
const KINDS = new Set([BUNDLE_KIND, "currents-settings"]);
export const BUNDLE_SCHEMA = 4;
/** Trading defaults a new bot starts from; the only root blocks a bundle carries. */
const DEFAULT_BLOCKS = ["entry", "strategy", "filters"] as const;

function versionNewer(candidate: string, mine: string): boolean {
  const parts = (v: string) => v.split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [parts(candidate), parts(mine)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

function exportBundle(rc: RequestContext, deps: Deps): Response {
  const settings = deps.settings as Body;
  const defaults: Body = {};
  for (const key of DEFAULT_BLOCKS) if (settings[key] && typeof settings[key] === "object") defaults[key] = structuredClone(settings[key]);
  const selected = rc.url.searchParams.get("ctx");
  const savedManual = selected ? settings.contexts?.[selected]?.manualBot : null;
  const manualBot = savedManual ? {
    name: savedManual.name,
    settings: applyManualDraft(MANUAL_DEFAULT, savedManual.settings),
  } : null;
  const bots: Body[] = [];
  for (const [ctx, context] of Object.entries((settings.contexts ?? {}) as Record<string, Body>)) {
    for (const bot of Object.values((context?.averagingBots ?? {}) as Record<string, Body>)) {
      const strategy = strategiesOf(settings).find((x) => x.id === bot.settings?.strategyId);
      bots.push({ market: ctx.slice(ctx.lastIndexOf(":") + 1), name: bot.name, starter: bot.starter ?? null, settings: bot.settings, strategyKey: strategy?.id ?? null, strategyName: strategy?.name ?? null });
    }
  }
  return json(200, {
    ok: true,
    bundle: {
      kind: BUNDLE_KIND, schemaVersion: BUNDLE_SCHEMA, app: deps.config.version, exportedAt: new Date().toISOString(),
      defaults,
      strategies: strategiesOf(settings).map((s) => ({ key: s.id, name: s.name, def: s.def })),
      bots,
      ...(manualBot ? { manualBot } : {}),
    },
  });
}

function parse(rc: RequestContext): Body | null {
  try {
    const value = JSON.parse(rc.body.trim() || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function importBundle(rc: RequestContext, deps: Deps): Response {
  const body = parse(rc);
  if (!body) return json(400, { ok: false, error: "The request was not readable. Reload the page and try again." });
  const bundle = body.bundle as Body | undefined;
  const replace = rc.url.searchParams.get("replace") === "1";
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) return json(400, { ok: false, error: "Choose a settings file to import." });
  if (!KINDS.has(bundle.kind)) return json(400, { ok: false, error: "This file is not a Trellis settings file." });
  const schema = bundle.schemaVersion;
  if (!Number.isInteger(schema) || schema < 1) return json(400, { ok: false, error: "This settings file has no readable version." });
  if (schema > BUNDLE_SCHEMA || versionNewer(String(bundle.app ?? "0"), deps.config.version)) {
    return json(409, { ok: false, error: `This file comes from a newer Trellis (${bundle.app}). Update this desk first, then import it.` });
  }

  const settings = deps.settings as Body;
  const contexts = Object.keys(settings.contexts ?? {});
  if (replace) {
    const store = dealStoreFor(deps.config.dataFile);
    const busy = contexts.flatMap((ctx) => Object.entries((settings.contexts[ctx]?.averagingBots ?? {}) as Record<string, Body>)
      .filter(([id, bot]) => dealIsOpen(store.get(id)) || (bot.starter === CRUISER.id && cruiserDeals(store, id, ctx).some(dealIsOpen))));
    if (busy.length) return json(409, { ok: false, error: `${busy.map(([, b]) => b.name).join(", ")} still ${busy.length === 1 ? "has a trade" : "have trades"} open. Wait for ${busy.length === 1 ? "it" : "them"} to close before replacing everything.` });
  }

  const next = structuredClone(settings);
  const problems: string[] = [];

  // Trading defaults.
  const defaults = bundle.defaults && typeof bundle.defaults === "object" ? bundle.defaults : {};
  for (const key of DEFAULT_BLOCKS) if (defaults[key] && typeof defaults[key] === "object" && !Array.isArray(defaults[key])) next[key] = { ...(next[key] ?? {}), ...defaults[key] };
  const filterProblems = validatePairFilters(defaults.filters, next.filters);
  if (filterProblems.length) return json(400, { ok: false, error: filterProblems[0].message, problems: filterProblems });

  // Strategies, with maps from the file's keys (and, for older files, names) to the ids here.
  if (replace) next.strategies = {};
  next.strategies = next.strategies ?? {};
  const strategyIds = new Map<string, string>();
  const strategyKeys = new Map<string, string>();
  let strategies = 0;
  for (const raw of Array.isArray(bundle.strategies) ? bundle.strategies : []) {
    const name = String(raw?.name ?? "").trim().slice(0, 48);
    const checked = validateStrategy(raw?.def);
    if (!name || !checked.ok) { problems.push(`Strategy "${name || "unnamed"}" was skipped: ${checked.ok ? "it has no name." : checked.errors[0]}`); continue; }
    if (Object.keys(next.strategies).length >= MAX_STRATEGIES) { problems.push(`Strategy "${name}" was skipped: the desk keeps up to ${MAX_STRATEGIES}.`); continue; }
    const id = strategyId(name, Object.keys(next.strategies));
    next.strategies[id] = { name, def: checked.def, updatedAt: Date.now() };
    strategies += 1;
    if (!strategyIds.has(name)) strategyIds.set(name, id);
    if (typeof raw?.key === "string" && raw.key) strategyKeys.set(raw.key, id);
  }
  const oldNames = new Map<string, string>();
  for (const [id, s] of Object.entries((settings.strategies ?? {}) as Record<string, Body>)) oldNames.set(String(s.name), id);

  // Averaging bots, onto a market of the same kind, switched off.
  if (replace) for (const ctx of contexts) next.contexts[ctx].averagingBots = {};
  // The market the person is looking at comes first, then any connected account's; the
  // market from before an account was connected is the last resort, as its bots are
  // not shown once there is an account.
  const shown = typeof body.ctx === "string" && contexts.includes(body.ctx) ? [body.ctx] : [];
  const places = [...shown, ...contexts.filter((c) => !c.startsWith("env:")), ...contexts];
  let bots = 0;
  for (const raw of Array.isArray(bundle.bots) ? bundle.bots : []) {
    const market = String(raw?.market ?? "futures");
    const ctx = places.find((c) => c.endsWith(`:${market}`)) ?? places.find((c) => c.endsWith(":futures"));
    const name = String(raw?.name ?? "").trim().slice(0, 48) || "Imported bot";
    if (!ctx) { problems.push(`"${name}" was skipped: this desk has no ${market} market yet. Connect an account first.`); continue; }
    if (raw?.starter === CRUISER.id) {
      const target = places.find((place) => cruiserContext(next, place));
      if (!target) { problems.push(`"${name}" was skipped: Cruiser needs a Bybit Futures account.`); continue; }
      const book = next.contexts[target].averagingBots ?? {};
      if (Object.values(book).some((bot: any) => bot?.starter === CRUISER.id)) {
        problems.push(`"${name}" was skipped: this account already has a Cruiser bot.`); continue;
      }
      book[`avg-${randomBytes(4).toString("hex")}`] = { name, state: "off", enabled: false,
        starter: CRUISER.id, settings: cruiserSettings(), createdAt: Date.now() };
      next.contexts[target].averagingBots = book;
      bots++;
      continue;
    }
    const fromFile = raw?.settings ?? {};
    // A strategy follows its bot by its key in the file (two strategies may share a
    // name); files without keys fall back to the name: the one imported with it,
    // else one already here.
    const key = typeof raw?.strategyKey === "string" ? raw.strategyKey : "";
    const wanted = typeof raw?.strategyName === "string" ? raw.strategyName : "";
    const byKey = key ? strategyKeys.get(key) : undefined;
    const draft = { ...fromFile, strategyId: readyStrategy(fromFile.strategyId)?.id ?? byKey ?? (wanted ? strategyIds.get(wanted) ?? oldNames.get(wanted) ?? "" : "") };
    const botSettings = applyAveragingDraft(AVERAGING_DEFAULT, draft);
    if (botSettings.startWhen === "rules" && !next.strategies[botSettings.strategyId] && !readyStrategy(botSettings.strategyId)) botSettings.strategyId = "";
    const issues = validateAveraging(botSettings).filter((p) => p.path !== "strategyId");
    if (issues.length) { problems.push(`"${name}" was skipped: ${issues[0].message}`); continue; }
    const bots0 = next.contexts[ctx].averagingBots ?? {};
    bots0[`avg-${randomBytes(4).toString("hex")}`] = { name, state: "off", enabled: false, starter: raw?.starter ?? null, settings: botSettings, createdAt: Date.now() };
    next.contexts[ctx].averagingBots = bots0;
    bots++;
  }

  let manualBot = false;
  if (bundle.manualBot != null) {
    const [ctx] = shown;
    const venue = ctx ? deps.trading?.manualVenue(ctx) : null;
    if (!ctx || !venue) {
      problems.push("Manual bot skipped. Choose a connected Bybit or BloFin Demo account to import it.");
    } else if (next.contexts[ctx].manualBot) {
      problems.push("Manual bot skipped. This account already has one.");
    } else if (typeof bundle.manualBot !== "object" || Array.isArray(bundle.manualBot) ||
      !bundle.manualBot.settings || typeof bundle.manualBot.settings !== "object" || Array.isArray(bundle.manualBot.settings)) {
      problems.push("Manual bot skipped. Its settings could not be read.");
    } else {
      const draft = applyManualDraft(MANUAL_DEFAULT, bundle.manualBot.settings);
      const issues = [...validateManual(draft), ...manualCapabilityProblems(venue, draft)];
      if (issues.length) {
        problems.push(`Manual bot skipped. ${issues[0].message}`);
      } else {
        next.contexts[ctx].manualBot = {
          name: String(bundle.manualBot.name ?? "").trim().slice(0, 48) || "Manual bot",
          state: "off", enabled: false, settings: draft, takesFrom: 0, createdAt: Date.now(),
        };
        manualBot = true;
      }
    }
  }

  try {
    saveSettings(deps.config.dataFile, next);
  } catch (error) {
    return json(500, { ok: false, error: `The settings could not be written: ${(error as Error).message}` });
  }
  const previous = deps.settings.contexts;
  for (const key of Object.keys(deps.settings)) delete (deps.settings as Body)[key];
  Object.assign(deps.settings, next);
  deps.onSettingsPublished?.(previous, deps.settings.contexts);
  return json(200, { ok: true, imported: { strategies, bots, ...(manualBot ? { manualBot } : {}) }, replaced: replace, problems });
}

export const routes: FamilyRoute[] = [
  { method: "GET", path: "/api/settings/export-bundle", handle: (rc, deps) => exportBundle(rc, deps as Deps) },
  { method: "POST", path: "/api/settings/import-bundle", handle: (rc, deps) => importBundle(rc, deps as Deps) },
];
