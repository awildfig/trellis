/**
 * The state document: `GET /api/state`.
 *
 * The handler merges a large literal with the live context and then filters it,
 * in this order: clone the literal, substitute the values
 * that belong to this process, then replace every block the literal can only
 * guess at with one derived from the install's own stores.
 *
 * The literal is `seed-state.json`. It is data, not logic.
 *
 * What the literal cannot know, and this module answers from the stores:
 *
 *   - the context's account, label and primary status (`state/account-view.ts`);
 *   - the bot roster, the capacity it implies and the running instances;
 *   - the open positions, the closed trades, the day figure and the P&L block
 *     (`state/deal-view.ts` over the per-context deal books);
 *   - the chips and counters that follow from "is a deal bot running here".
 *
 * What it still cannot know is the venue: the margin and wallet reads need a
 * connected exchange, so the literal's empty values stand.
 */

import { readFileSync } from "node:fs";
import { botSlot, type ContextSettings, type Settings, settingsForApi } from "./store.ts";
import { BOOT_AT, WEBHOOK_SECRET } from "./runtime.ts";
import { accountForContext, accountIdOf, accountLabelFor, tradingBlockedFor } from "./account-view.ts";
import { type DealProblem, type OwnedRow, openDeals, readDealBooks } from "./deals.ts";
import type { UniverseFacts } from "../feed/universe.ts";
import type { LiqFeedFacts } from "../feed/liq.ts";

/**
 * What the state document needs to know about the decision core right now.
 *
 * Passed in rather than imported so the document stays a pure function of its
 * arguments: the tests build one without a core, and a server with no client
 * keeps the captured literal.
 */
export interface CoreFacts {
  readonly ready: boolean;
  readonly reason: string | null;
  readonly transport: string | null;
  readonly protocolVersion: number | null;
  readonly build: string | null;
  readonly restarts: number;
}
import {
  bestWorstAverage,
  botNameLookup,
  closedStateRow,
  dayPnl,
  pnlSummary,
  positionRow,
  recentOpens,
} from "./deal-view.ts";

type Node = null | boolean | number | string | Node[] | { [key: string]: Node };
type Row = Record<string, any>;

/** Cards on the roster that hold deals, and the types the UI does not show. */
const DEAL_BOTS = new Set(["liq-scalper", "tv-signal", "strategy-builder", "manual", "opt-liq"]);
// The old TradingView and Strategy builder slots are replaced by averaging bots
// that start on an alert or on a saved strategy (`runtime/start-gate.ts`).
const HIDDEN_BOTS = new Set(["ai-strategy", "tv-signal", "strategy-builder"]);

function readSeed(): Node {
  const url = new URL("./seed-state.json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Node;
}

interface Substitutions {
  readonly now: number;
  readonly version: string;
  readonly refreshMs: number;
  readonly settings: Settings;
}

function restore(node: Node, subs: Substitutions): unknown {
  if (typeof node === "string") {
    switch (node) {
      case "__NOW__":
        return subs.now;
      case "__BOOT_AT__":
        return BOOT_AT;
      case "__NEXT_REFRESH__":
        return BOOT_AT + subs.refreshMs;
      case "__SECRET__":
        return WEBHOOK_SECRET;
      case "__VERSION__":
        return subs.version;
      case "__SETTINGS__":
        // The live document's API view, not a copy: a PATCH and a state read
        // must agree, and neither may carry the account store.
        return subs.settings;
      default:
        return node;
    }
  }
  if (Array.isArray(node)) return node.map((item) => restore(item, subs));
  if (node && typeof node === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      copy[key] = restore(value as Node, subs);
    }
    return copy;
  }
  return node;
}

/**
 * Rewrite the context keys. They exist at the top level only, they all
 * describe "the context this document is about", and leaving the seed's values
 * in place would answer about a context the caller did not ask for.
 */
function scopeTo(document: Row, ctx: ContextSettings, accountId: string): void {
  document.ctx = ctx.id;
  document.runCtx = ctx.id;
  document.viewCtx = ctx.id;
  document.runAccountId = accountId;
  document.viewAccountId = accountId;
  document.viewIsOtherAccount = false;
  document.runMarket = ctx.market;
  document.viewMarket = ctx.market;
  document.runMarketLabel = ctx.market === "spot" ? "Spot" : "Futures USDT";
  document.viewMarketLabel = document.runMarketLabel;
}

/* ------------------------------------------------------------------ */
/* Bots                                                                */
/* ------------------------------------------------------------------ */

interface Registration {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly ctx: string;
  readonly created: boolean;
  readonly enabled: boolean;
  readonly namespace: string;
  /** The stored scope, when the registration carries one (a seeded grid does). */
  readonly symbolScope?: Row;
}

function registrations(settings: Settings): Registration[] {
  const list = Array.isArray(settings.bots) ? (settings.bots as Row[]) : [];
  const rows: Registration[] = [];
  for (const bot of list) {
    if (!bot || typeof bot.id !== "string") continue;
    const type = String(bot.type ?? "");
    if (HIDDEN_BOTS.has(type)) continue;
    rows.push({
      id: bot.id,
      type,
      name: String(bot.name ?? bot.id),
      ctx: typeof bot.ctx === "string" ? bot.ctx : "",
      created: Boolean(bot.created),
      enabled: Boolean(bot.enabled),
      namespace: String(bot.configNamespace ?? "root"),
      symbolScope:
        bot.symbolScope && typeof bot.symbolScope === "object" && !Array.isArray(bot.symbolScope)
          ? (bot.symbolScope as Row)
          : undefined,
    });
  }
  return rows;
}

/** The literal's own card for a bot, which is where every word on the card lives. */
function cardTemplate(templates: Row[], id: string, created: boolean): Row | null {
  const candidates = templates.filter((card) => String(card.id ?? "") === id);
  if (created) {
    return candidates.find((card) => card.created === true) ?? candidates[0] ?? null;
  }
  return candidates.find((card) => card.created === false) ?? candidates[0] ?? null;
}

/** A slot placeholder is a card for a fixed bot that is not created here. */
function isSlot(id: string): boolean {
  return id === "bot1" || id === "bot3" || id === "bot6" || id === "bot90";
}

/**
 * The roster: one card per registration, in the order the settings list them,
 * with a slot placeholder ahead of a created slot.
 *
 * A created slot shows two cards, the empty one and the live one; a slot
 * created on a different context shows only the empty one, because a card is
 * about this context and not about the install.
 *
 * `openPositions` is derived from this context's open rows. `closedTrades` is
 * not: the literal's value stays in place even after a close, because the
 * runtime that counts closed trades is not the state read.
 */
/**
 * Whether this process runs the bot loop. Set once at boot by `server.ts` when
 * the tick scheduler starts. A bot is only reported running when the loop that
 * would run it is on: an enabled bot with no loop is enabled, not running.
 */
let botLoopActive = false;
export function setBotLoopActive(active: boolean): void {
  botLoopActive = active;
}
/** Whether the bot loop runs in this process. */
export function isBotLoopActive(): boolean {
  return botLoopActive;
}

function roster(
  settings: Settings,
  ctx: ContextSettings,
  templates: Row[],
  openCount: number,
): { cards: Row[]; instances: Row[] } {
  const cards: Row[] = [];
  const instances: Row[] = [];
  const slotsUsed = new Set<string>();

  const addCard = (registration: Registration, created: boolean): void => {
    const template = cardTemplate(templates, registration.id, created);
    if (!template) return;
    const card: Row = { ...template, created, enabled: created ? registration.enabled : false };
    // A created card wears the registration's own name and scope: a seeded grid
    // called "Seed Grid" on BTCUSDT is shown as that, and a card that
    // printed the template name would be answering about a bot nobody made.
    if (created) {
      if (registration.name) card.name = registration.name;
      if (registration.symbolScope) card.symbolScope = structuredClone(registration.symbolScope);
    }
    const running = botLoopActive && created && registration.enabled && registration.type !== "grid";
    card.running = running;
    if (created) {
      card.ctx = ctx.id;
      card.ctxs = [ctx.id];
    } else {
      delete card.ctx;
      card.ctxs = [];
    }
    if (registration.type === "tv-signal" || registration.type === "grid") {
      // Context-scoped bots are always bound to the context being read; a
      // halted tv-signal is halted here, not somewhere else.
      card.ctx = ctx.id;
      card.ctxs = [ctx.id];
      card.haltedIn = registration.type === "tv-signal" ? [ctx.id] : [];
    } else if (created) {
      card.haltedIn = [];
    } else {
      card.haltedIn = [];
    }
    if (card.stats && typeof card.stats === "object") {
      card.stats = {
        ...card.stats,
        openPositions: created ? openCount : 0,
        running,
      };
    }
    cards.push(card);
    if (running) {
      instances.push({
        botId: `${registration.id}:${ctx.id}`,
        ctx: ctx.id,
        id: registration.id,
        name: registration.name,
        running: true,
        type: registration.type,
        virtual: false,
      });
    }
  };

  for (const listed of registrations(settings)) {
    // A fixed slot's state is per context (`contexts[ctx].botSlots`), so the
    // same bot can be set up on one account and not on another.
    const slot = isSlot(listed.id) ? botSlot(settings, ctx.id, listed.id) : undefined;
    const registration: Registration = slot
      ? { ...listed, ctx: ctx.id, created: slot.created === true, enabled: slot.created === true && slot.enabled === true,
          name: typeof slot.name === "string" && slot.name ? slot.name : listed.name }
      : listed;
    const createdHere = registration.created && registration.ctx === ctx.id;
    if (isSlot(registration.id)) {
      if (!slotsUsed.has(registration.id)) {
        slotsUsed.add(registration.id);
        addCard(registration, false);
      }
      if (createdHere) addCard(registration, true);
      continue;
    }
    // A context-scoped bot (tv-signal, grid, strategy-builder) answers this
    // context whether or not it is created, because its card is the button that
    // creates it.
    addCard(registration, registration.created);
  }

  return { cards, instances };
}

/**
 * Capacity: the active bots' `maxOpenPairs`, capped by an account limit when one
 * exists.
 */
function capacityBlock(settings: Settings, ctx: ContextSettings, cards: Row[]): { maxOpen: number; detail: Row } {
  const contextDocument = (settings.contexts?.[ctx.id] ?? {}) as Row;
  const accountCap = Number((settings as Row).marketCaps?.[ctx.id]?.maxDeals);
  const cap = Number.isFinite(accountCap) ? accountCap : null;

  const rows: Row[] = [];
  for (const card of cards) {
    if (!card.created || !card.running) continue;
    const type = String(card.type ?? "");
    if (!DEAL_BOTS.has(type)) continue;
    const registration = registrations(settings).find((entry) => entry.id === card.id);
    const perBot = Number(
      contextDocument?.botConfigs?.[registration?.namespace ?? "root"]?.entry?.maxOpenPairs ??
        contextDocument?.entry?.maxOpenPairs ??
        0,
    );
    rows.push({ id: card.id, maxOpenPairs: Number.isFinite(perBot) ? perBot : 0, name: card.name });
  }

  const botCapacity = rows.reduce((sum, row) => sum + Number(row.maxOpenPairs ?? 0), 0);
  const effective = cap === null ? botCapacity : botCapacity > 0 ? Math.min(cap, botCapacity) : 0;
  let binding = "none";
  if (cap !== null) {
    if (botCapacity === 0) binding = "account";
    else if (cap === botCapacity) binding = "equal";
    else if (cap < botCapacity) binding = "account";
    else binding = "bots";
  } else if (botCapacity > 0) {
    binding = "bots";
  }

  return {
    maxOpen: effective,
    detail: {
      effective,
      accountCap: cap,
      botCapacity,
      configuredBotCapacity: botCapacity,
      configuredBots: rows,
      binding,
      bots: rows,
    },
  };
}

/* ------------------------------------------------------------------ */
/* The document                                                        */
/* ------------------------------------------------------------------ */

function logProblems(ctx: string, problems: readonly DealProblem[]): void {
  for (const problem of problems) {
    console.warn(`[deals] ${ctx}: ${problem.file} ${problem.reason}; the rest of the book is served`);
  }
}

function openCountOf(open: readonly OwnedRow[]): number {
  // Hedge-only and exchange-only rows never consume capacity.
  return open.filter((row) => !row.mainExposureClosed && !row.exchangeClosed).length;
}

export function buildStateDocument(
  settings: Settings,
  ctx: ContextSettings,
  version: string,
  dataFile: string,
  core?: CoreFacts | null,
  universe?: UniverseFacts | null,
  liq?: LiqFeedFacts | null,
): Record<string, unknown> {
  const refreshMin = Number(settings.filters?.refreshMin ?? 60);
  const subs: Substitutions = {
    now: Date.now(),
    version,
    refreshMs: (Number.isFinite(refreshMin) ? refreshMin : 60) * 60_000,
    settings: settingsForApi(settings),
  };
  const document = restore(readSeed(), subs) as Row;

  // The core's status is a live fact, not a captured one. The seed carries what
  // a licence-less install reports (not ready, no worker binary), and an
  // install that starts its own core would keep saying that forever. When a
  // client is wired, its own verdict replaces the literal; the rest of the block
  // (counts, lease fields) stays as captured.
  if (core) {
    const authority = (document.nativeCoreAuthority ?? {}) as Row;
    document.nativeCoreAuthority = {
      ...authority,
      build: core.build,
      enabled: true,
      protocolVersion: core.protocolVersion,
      ready: core.ready,
      reason: core.ready ? null : core.reason,
      restartCount: core.restarts,
      workerChannel: core.transport,
    };
  }

  // The universe is a live fact as well. A worker that has carved this context's
  // pairs replaces the literal's empty lists; with no worker the literal stands,
  // which is what an install with no venue access reports. There are sixteen
  // universe and watch-budget keys. The split
  // they encode is the contract: `filteredOut + watched === universeCount`, and
  // `notSubscribed` holds the pairs that passed every filter and lost on budget.
  if (universe) {
    document.watched = [...universe.watched];
    document.watchedCount = universe.watched.length;
    document.universeCount = universe.universeCount;
    document.refreshMin = universe.refreshMin;
    document.nextUniverseRefresh = universe.nextUniverseRefresh;
    document.lastUniverseRefresh = universe.lastUniverseRefresh;
    document.refreshPending = universe.refreshPending;
    document.nativeUniverseWarmFailure = universe.nativeUniverseWarmFailure;
    document.watchBudget = universe.watchBudget;
    document.filteredOut = universe.filteredOut;
    document.notSubscribed = universe.notSubscribed;
    document.noLiqCoverage = universe.noLiqCoverage;
  }

  const account = accountForContext(settings, ctx.id);
  const accountId = account?.id ?? accountIdOf(ctx.id);
  const accountLabel = accountLabelFor(settings, ctx.id);  scopeTo(document, ctx, accountId);

  // ---- the books --------------------------------------------------------
  const books = readDealBooks(dataFile, ctx.id);
  for (const book of books) logProblems(ctx.id, book.problems);
  const open: OwnedRow[] = openDeals(dataFile, ctx.id);
  const closedAll: OwnedRow[] = books
    .flatMap((book) => book.closed.map((row) => ({ ...row, botId: book.botId })))
    .sort((left, right) => Number(right.ts ?? 0) - Number(left.ts ?? 0));
  const realizedTotal = books.reduce((sum, book) => sum + book.realizedTotal, 0);
  const openCount = openCountOf(open);
  const nameOf = botNameLookup(Array.isArray(settings.bots) ? (settings.bots as Row[]) : [], "Liq Scalper");

  // ---- roster and the counters that follow it ---------------------------
  const templates = Array.isArray(document.bots) ? (document.bots as Row[]) : [];
  const { cards, instances } = roster(settings, ctx, templates, openCount);
  document.bots = cards;
  document.botInstances = instances;

  const capacity = capacityBlock(settings, ctx, cards);
  document.maxOpen = capacity.maxOpen;
  document.maxOpenDetail = capacity.detail;

  const liqRunning = cards.some((card) => card.id === "bot1" && card.created && card.running);
  document.liqActive = liqRunning;
  document.closestUnpriced = liqRunning
    ? ((document.closestUnpriced as Row[]) ?? []).map((row) => ({
        ...row,
        ctx: ctx.id,
        botId: "bot1",
        botName: nameOf("bot1"),
      }))
    : [];

  document.tvBots = Array.isArray(document.tvBots)
    ? (document.tvBots as Row[]).map((row) => ({ ...row, ctx: ctx.id }))
    : [];

  // ---- deals and P&L ----------------------------------------------------
  document.positions = open.map((row) => positionRow(row, ctx.id, ctx.market, subs.now));
  document.openCount = openCount;
  document.closed = closedAll
    .slice(0, 20)
    .map((row) => closedStateRow(row, ctx.market));
  document.recentOpens = recentOpens(open, closedAll);
  document.dayPnl = dayPnl(closedAll, subs.now);
  const stats = bestWorstAverage(closedAll);
  document.best = stats.best;
  document.worst = stats.worst;
  document.avgDurMs = stats.avgDurMs;
  document.pnl = pnlSummary(open, closedAll, realizedTotal);

  // ---- the context row --------------------------------------------------
  const contexts = Array.isArray(document.contexts) ? (document.contexts as Row[]) : [];
  const base = contexts[0] ?? {};
  document.contexts = [
    {
      ...base,
      accountId,
      accountLabel,
      accountLocked: account?.accountLocked ?? null,
      bitunixMultiTrade: [],
      bots: cards.filter((card) => card.created).length,
      botsRunning: cards.filter((card) => card.running).length,
      deals: openCount,
      key: ctx.id,
      keysAccountId: accountId,
      label: ctx.market === "spot" ? "Spot" : "Futures USDT",
      market: ctx.market,
      noTrade: Boolean(tradingBlockedFor(settings, ctx.id) ?? !account),
      primary: true,
      venue: null,
      ...(liq ? { feedHealth: liq.health, liqPrints: liq.prints } : {}),
      ...(universe
        ? {
            watched: [...universe.watched],
            lastUniverseRefresh: universe.lastUniverseRefresh,
            refreshPending: universe.refreshPending,
          }
        : {}),
    },
  ];

  // ---- identity, chips and the entry gate -------------------------------
  document.liveAccounts = [{ id: accountId, label: accountLabel }];

  const blocked = tradingBlockedFor(settings, ctx.id);
  if (blocked) document.tradingBlocked = blocked;

  if (document.entryGate && typeof document.entryGate === "object") {
    const gate = document.entryGate as Row;
    gate.ctx = ctx.id;
    gate.accountLabel = accountLabel;
    if (Array.isArray(gate.reasons)) {
      gate.reasons = (gate.reasons as Row[]).map((reason) => ({ ...reason, accountLabel }));
    }
  }

  return document;
}
