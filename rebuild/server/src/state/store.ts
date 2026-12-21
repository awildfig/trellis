/**
 * The settings document.
 *
 * One JSON document, one writer, and every route reads through it. The
 * first-run seed is data, not logic; its webhook secret is a token, because
 * every install mints its own.
 *
 * Persistence: the live document is `<data dir>/trellis.json`, the same file
 * created from the seed on first boot and rewritten by
 * the one writer (`PATCH /api/config`). The seed itself is only a template; it
 * is never edited at run time, which is what stops a checkout from turning into
 * an install.
 *
 * Accounts live inside this document. They are stripped from every API view of
 * the settings, because credentials are never served through one.
 */

import { closeSync, copyFileSync, constants, fsyncSync, openSync, readFileSync, renameSync } from "node:fs";
import { readJsonObject, writeJsonObject } from "./files.ts";
import { WEBHOOK_SECRET } from "./runtime.ts";

export type Settings = Record<string, any>;
type ContextDocuments = Readonly<Record<string, Settings | undefined>>;
export type ContextSettingsPublished = (previous: ContextDocuments | undefined, current: ContextDocuments | undefined) => void;

interface SettingsLoad {
  readonly settings: Settings;
  readonly settingsAvailableAtBoot: boolean;
}

export interface ContextSettings {
  readonly id: string;
  readonly market: "futures" | "spot";
  /** Liquidation print sources the context listens to. */
  readonly liqSources: readonly string[];
}

export interface Account {
  readonly id: string;
  readonly venue: string;
  readonly contextId: string;
  readonly label: string;
}

function readSeed(): Settings {
  const url = new URL("./seed-settings.json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Settings;
}

function restoreTokens<T>(node: T): T {
  if (typeof node === "string") {
    return (node === "__SECRET__" ? WEBHOOK_SECRET : node) as unknown as T;
  }
  if (Array.isArray(node)) {
    return node.map((item) => restoreTokens(item)) as unknown as T;
  }
  if (node && typeof node === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      copy[key] = restoreTokens(value);
    }
    return copy as T;
  }
  return node;
}

export function seedSettings(): Settings {
  return restoreTokens(readSeed());
}

/** Settings files that were there at boot but could not be used. */
const unusableAtBoot = new Set<string>();

/**
 * The live document for a data file, created from the seed when it does not
 * exist yet.
 *
 * A file that exists but will not parse is reported and left alone: the seed is
 * served so the control plane can start and say what is wrong, but nothing is
 * written over the evidence. A boot that overwrote it would make the one
 * recoverable failure in this store unrecoverable. The first save after such a
 * boot copies the file aside before it replaces it.
 */
export function loadSettings(dataFile: string): SettingsLoad {
  const read = readJsonObject(dataFile, { verifyAbsence: true });
  if (!read.exists) {
    const settings = seedSettings();
    try {
      saveSettings(dataFile, settings);
      console.log(`[state] created ${dataFile} from the seed`);
      return { settings, settingsAvailableAtBoot: true };
    } catch (error) {
      console.warn(`[state] could not create ${dataFile}: ${(error as Error).message}`);
      return { settings, settingsAvailableAtBoot: false };
    }
  }
  if (read.problem) {
    console.warn(`[state] ${dataFile} ${read.problem}; serving the seed and leaving the file untouched`);
    unusableAtBoot.add(dataFile);
    return { settings: seedSettings(), settingsAvailableAtBoot: false };
  }
  return { settings: read.value as Settings, settingsAvailableAtBoot: true };
}

const settingsRenameWait = new Int32Array(new SharedArrayBuffer(4));
const settingsRenameDelaysMs = [5, 10, 20];

function replaceWindowsSettings(temporary: string, dataFile: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, dataFile);
      return;
    } catch (error) {
      const delay = settingsRenameDelaysMs[attempt];
      if (delay === undefined || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // Keep the request synchronous so another save cannot reuse this temporary file.
      Atomics.wait(settingsRenameWait, 0, 0, delay);
    }
  }
}

/**
 * Write the live document, with a short Windows retry only at the final rename.
 * The new file is on the disk before it takes the old one's place, so a power
 * cut cannot leave an empty one.
 */
export function saveSettings(dataFile: string, settings: Settings): void {
  if (unusableAtBoot.has(dataFile)) keepUnusableSettings(dataFile);
  writeJsonObject(dataFile, settings, (temporary, path) => {
    const file = openSync(temporary, "r+");
    try { fsyncSync(file); } finally { closeSync(file); }
    (process.platform === "win32" ? replaceWindowsSettings : renameSync)(temporary, path);
  });
}

/** Copy settings that could not be used at boot aside. If that fails, so does the save. */
function keepUnusableSettings(dataFile: string): void {
  // Someone may have repaired or removed the file since; either way it is only replaced after a copy.
  if (readJsonObject(dataFile, { verifyAbsence: true }).exists) {
    const aside = `${dataFile}.unreadable-${Date.now()}`;
    copyFileSync(dataFile, aside, constants.COPYFILE_EXCL);
    console.warn(`[state] ${dataFile} could not be used when the desk started; kept as ${aside} before saving new settings`);
  }
  unusableAtBoot.delete(dataFile);
}

/**
 * The settings as an API view: the live document without the parts that are
 * never served from it.
 *
 * `accounts` is the credential plane and is not part of any settings response.
 * `runMarkets` (account id to the markets that account may trade) IS served once
 * it exists: a fresh install has no such key, and the first `POST
 * /api/contexts/run-markets` creates it as `{}` on the stored document, after
 * which `GET /api/config`, `PATCH /api/config` and `GET /api/state` all report
 * it: absent before the call, `{}` after it, and the settings patch that
 * follows carries it too.
 */
export function settingsForApi(settings: Settings): Settings {
  const copy = structuredClone(settings) as Settings;
  delete copy.accounts;
  delete copy.botCommandWebhooks;
  return copy;
}

/** The context keys in document order: the first one is the primary. */
export function contextIds(settings: Settings): string[] {
  return Object.keys(settings.contexts ?? {});
}

export function primaryContext(settings: Settings): string {
  return contextIds(settings)[0] ?? "";
}

/**
 * Accounts are empty in the seed, and stay empty until `POST /api/accounts/adopt`
 * lands. A helper rather than an inline `[]` so the route that fills it has one
 * place to write.
 */
export function accounts(settings: Settings): Account[] {
  return (settings.accounts as Account[] | undefined) ?? [];
}

function marketOfContextId(id: string): "futures" | "spot" {
  const suffix = id.slice(id.lastIndexOf(":") + 1).toLowerCase();
  return suffix === "spot" ? "spot" : "futures";
}

/**
 * Resolve a context id from a query parameter.
 *
 * "Exact ctx" is not decoration: a read that names no context is refused, and
 * so is a context that does not exist, with a route-specific sentence. Both are
 * handled by the caller so each route can word its own refusal.
 */
export function resolveContext(settings: Settings, raw: string | null): ContextSettings | null {
  if (!raw) return null;
  if (!Object.hasOwn(settings.contexts ?? {}, raw)) return null;
  const document = settings.contexts?.[raw];
  if (!document) return null;
  return {
    id: raw,
    market: marketOfContextId(raw),
    liqSources: document.entry?.liqSources ?? [],
  };
}

type ExactContext = { ok: true; ctx: ContextSettings } | { ok: false; status: number; error: string };

/** The exact-context gate used by the supplemental reads and bot order read. */
export function exactContext(settings: Settings, raw: unknown, label: string): ExactContext {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id) return { ok: false, status: 400, error: `${label} requires an exact ctx.` };
  const ctx = resolveContext(settings, id);
  return ctx ? { ok: true, ctx } : {
    ok: false,
    status: 409,
    error: `${label} refused: context ${id} is not available anymore.`,
  };
}

/** A context may override a section or add local keys to a bot namespace. */
export function scopedSection(settings: Settings, ctx: string, section: string): Settings {
  return { ...settings[section], ...settings.contexts?.[ctx]?.[section] };
}

export function botNamespace(settings: Settings, ctx: string, namespace: string): Settings {
  return { ...settings.botConfigs?.[namespace], ...settings.contexts?.[ctx]?.botConfigs?.[namespace] };
}

export const CONTEXT_BOT_SLOTS = new Set(["bot1", "bot3", "bot6", "bot90"]);

export function botSlot(settings: Settings, ctx: string, id: string): Settings | undefined {
  const slots = settings.contexts?.[ctx]?.botSlots;
  if (slots) return slots[id];
  // Older settings, including the bundled bootstrap seed, store the slot on
  // its registration before the first per-context slot migration is written.
  return Array.isArray(settings.bots) ? settings.bots.find((bot) => bot?.id === id && bot.ctx === ctx) : undefined;
}

export function marketLabel(ctx: string): string {
  switch (ctx.slice(ctx.lastIndexOf(":") + 1)) {
    case "spot": return "Spot";
    case "usdc": return "Futures USDC";
    case "inverse": return "Coin-margined";
    default: return "Futures USDT";
  }
}

/**
 * The single-context shortcut the config route uses: with one context
 * there is nothing to be ambiguous about, so a write with no `ctx` lands there.
 */
export function soleContext(settings: Settings): ContextSettings | null {
  const ids = contextIds(settings);
  if (ids.length !== 1) return null;
  return resolveContext(settings, ids[0]);
}
