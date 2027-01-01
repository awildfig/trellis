/**
 * The bot runner: every few seconds, each averaging bot that is running, or
 * that still has a deal open, gets one deal-manager tick.
 *
 * Bots on one market run one after another, so two bots never race on the same
 * account. A tick that throws is logged and retried next round; it never stops
 * the other bots.
 *
 * The runner knows nothing about exchanges: `venueFor(ctx)` hands it the
 * market's `DealVenue`, or null when the market has no usable key.
 */

import { CRUISER } from "../domain/cruiser.ts";
import { cruiserContext, cruiserDealId, cruiserOwnsDeal, cruiserSettings } from "./cruiser-preset.ts";
import type { CruiserFeed } from "./cruiser-feed.ts";
import { accounts } from "../state/store.ts";
import { applyAveragingDraft, AVERAGING_DEFAULT } from "../domain/averaging-bot.ts";
import { botStateOf, opensTrades } from "../domain/lifecycle.ts";
import type { StartGate } from "./start-gate.ts";
import { botsHalted, reconcile } from "./bot-safety.ts";
import { closeDeal, dealCanClose, dealIsOpen, tickAveraging, type AveragingBotRun, type DealStore, type DealVenue, type TickReport } from "./deal-manager.ts";

/** True while a runner is going in this process: averaging bots can trade. */
export let runnerActive = false;

export interface RunnerOptions {
  /** Read live on every round, so switching a bot off takes effect at once. */
  readonly settings: () => Record<string, any>;
  readonly venueFor: (ctx: string) => DealVenue | null;
  readonly store: DealStore;
  readonly now?: () => number;
  /**
   * True when something other than an averaging bot (a grid, a hedge bot) owns
   * this pair on this account, so no averaging deal opens there.
   */
  readonly pairTaken?: (ctx: string, symbol: string, side?: "long" | "short") => boolean;
  readonly hedgeOwnsTarget?: NonNullable<AveragingBotRun["hedgeOwnsTarget"]>;
  readonly hedgeRequestsClose?: NonNullable<AveragingBotRun["hedgeRequestsClose"]>;
  /** How often to check every account against the deal book; the first check is at start. */
  readonly reconcileMs?: number;
  /** Positions other kinds of bot hold, for the account check. Defaults to `pairTaken`. */
  readonly ownedElsewhere?: (ctx: string, symbol: string, side?: "long" | "short") => boolean;
  readonly log?: (line: string) => void;
  /**
   * Whether a flat bot may open its next trade now (a strategy's rules, a
   * TradingView alert). Without one, a running bot opens straight away.
   */
  readonly gate?: StartGate;
  readonly cruiserFeed?: CruiserFeed;
  readonly cruiserMayScan?: (ctx: string) => boolean;
}

/** The bots to tick this round, per market. */
export function averagingRuns(
  settings: Record<string, any>, store: DealStore, current: () => Record<string, any> = () => settings,
  pairTaken?: (ctx: string, symbol: string) => boolean,
  cruiser?: Pick<RunnerOptions, "cruiserFeed" | "cruiserMayScan"> & { now: () => number },
): Map<string, AveragingBotRun[]> {
  const opensNow = (ctx: string, id: string) => {
    const live = current();
    const bot = live.contexts?.[ctx]?.averagingBots?.[id];
    return !!bot && !botsHalted(live) && opensTrades(botStateOf({ created: true, enabled: bot.enabled, state: bot.state }));
  };
  const halted = botsHalted(settings);
  const out = new Map<string, AveragingBotRun[]>();
  const candidates = cruiser?.cruiserFeed?.candidates(cruiser.now()) ?? [];
  let records: ReturnType<DealStore["all"]> | undefined;
  for (const [ctx, context] of Object.entries((settings.contexts ?? {}) as Record<string, any>)) {
    for (const [id, bot] of Object.entries((context?.averagingBots ?? {}) as Record<string, any>)) {
      // A damaged row is passed over, so it cannot stop the other bots' rounds.
      if (!bot || typeof bot !== "object") continue;
      const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
      if (bot.starter === CRUISER.id) {
        const time = cruiser?.now ?? Date.now;
        const at = time();
        const cutoff = Math.max(Number(bot.cruiserEnabledAt ?? 0), Number(settings.cruiserResumedAt ?? 0));
        const opens = !halted && opensTrades(state) && cruiserContext(settings, ctx) && !!cruiser?.cruiserMayScan?.(ctx);
        const bySymbol = new Map(opens ? candidates.filter(({ signal }) => signal.at > cutoff).map(({ symbol, signal }) => [symbol, signal]) : []);
        records ??= store.all();
        const children = records.filter((row) => cruiserOwnsDeal(id, ctx, row) && (dealIsOpen(row)
          || row.trades?.some((trade) => trade.pnl === null && at - trade.closedAt < 60 * CRUISER.minuteMs && trade.seq === row.seq)));
        const symbols = new Set([...children.map((row) => row.symbol), ...bySymbol.keys()]);
        if (!symbols.size) continue;
        const list = out.get(ctx) ?? [];
        for (const symbol of symbols) {
          const signal = bySymbol.get(symbol);
          list.push({ id: cruiserDealId(id, symbol), settings: cruiserSettings(symbol), account: ctx, cruiserParent: id,
            cruiser: signal, opensTrades: !!signal, pairTaken: (pair) => pairTaken?.(ctx, pair) ?? false,
            stillOpens: () => {
              const live = current();
              const parent = live.contexts?.[ctx]?.averagingBots?.[id];
              return !!signal && !!parent && parent.starter === CRUISER.id
                && opensNow(ctx, id) && cruiserContext(live, ctx) && !!cruiser?.cruiserMayScan?.(ctx)
                && signal.at > Math.max(Number(parent.cruiserEnabledAt ?? 0), Number(live.cruiserResumedAt ?? 0))
                && !!cruiser?.cruiserFeed?.isCurrent(symbol, signal, time());
            },
          });
        }
        out.set(ctx, list);
        continue;
      }
      const record = store.get(id);
      // A deal is only ever managed on the account it opened on.
      if (record?.account && record.account !== ctx && dealIsOpen(record)) continue;
      const dealOpen = dealIsOpen(record);
      const opens = opensTrades(state) && !halted;
      if (!opens && !dealOpen) continue;
      const list = out.get(ctx) ?? [];
      list.push({ id, settings: applyAveragingDraft(AVERAGING_DEFAULT, bot.settings ?? {}), opensTrades: opens, account: ctx, stillOpens: () => opensNow(ctx, id),
        ...(pairTaken ? { pairTaken: (symbol: string) => pairTaken(ctx, symbol) } : {}) });
      out.set(ctx, list);
    }
  }
  return out;
}

/**
 * One round over every market. Returns each bot's report, or its error.
 * `busy` holds the markets an earlier round is still working on: they are
 * left out, so a slow account never holds up the others or runs twice at once.
 */
export async function runOnce(options: RunnerOptions, busy: Set<string> = new Set()): Promise<Map<string, TickReport | { error: string }>> {
  const now = options.now ?? Date.now;
  const results = new Map<string, TickReport | { error: string }>();
  const runs = averagingRuns(options.settings(), options.store, options.settings, options.pairTaken, { cruiserFeed: options.cruiserFeed, cruiserMayScan: options.cruiserMayScan, now });
  await Promise.all([...runs].filter(([ctx]) => !busy.has(ctx)).map(async ([ctx, bots]) => {
    busy.add(ctx);
    try { await runMarket(ctx, bots); } finally { busy.delete(ctx); }
  }));
  return results;

  async function runMarket(ctx: string, bots: AveragingBotRun[]): Promise<void> {
    let venue: DealVenue | null = null;
    try {
      venue = options.venueFor(ctx);
    } catch (error) {
      options.log?.(`${ctx}: the account could not be opened: ${(error as Error).message}`);
    }
    if (!venue) {
      for (const bot of bots) results.set(bot.id, { error: "This market has no exchange key the desk can use." });
      return;
    }
    for (const bot of bots) {
      let seqBefore: number | null = null;
      let told = false;
      try {
        let run = { ...bot, hedgeOwnsTarget: options.hedgeOwnsTarget, hedgeRequestsClose: options.hedgeRequestsClose };
        const before = options.store.get(bot.id);
        // The store may hand back the live record, which the tick changes: keep the number.
        seqBefore = before?.seq ?? 0;
        if (bot.cruiserParent && bot.cruiser?.replaces && before?.cruiserEntry
          && bot.cruiser.at > before.cruiserEntry.at && dealIsOpen(before) && bot.stillOpens?.()) {
          await closeDeal(bot.id, options.store, now());
        }
        if (options.gate && !bot.cruiserParent) {
          const at = now();
          const signalBot = { id: bot.id, account: ctx, mayOpen: bot.opensTrades && (bot.stillOpens?.() ?? true), settings: bot.settings };
          const signalMode = bot.settings.startWhen === "alert" && options.gate.signalEntry && options.gate.takeSignalEntry;
          let signal: ReturnType<NonNullable<StartGate["signalEntry"]>> = null;
          // A "close" alert moves an open trade to closing; this tick sends the close.
          const trade = !dealIsOpen(before) ? "none" : dealCanClose(before) ? "closable" : "settling";
          const closing = options.gate.signalClose ? options.gate.signalClose(signalBot, at, before, trade) : options.gate.takeClose(bot.id, at, trade);
          if (closing && (await closeDeal(bot.id, options.store, at))) {
            options.log?.(`${bot.id}: closing on a TradingView alert`);
          }
          if (before && dealIsOpen(before) && options.gate.signalExits) {
            run = { ...run, settings: { ...run.settings, ...options.gate.signalExits(signalBot, before) } };
          }
          const flat = !before || before.state === "flat" || before.state === "cooldown";
          if (bot.opensTrades && flat) {
            if (signalMode) signal = options.gate.signalEntry!(signalBot, at, before);
            const go = signalMode ? (signal?.command?.direction ?? !!signal) : await options.gate.allows(bot, at, ctx);
            if (!go) run = { ...run, opensTrades: false };
            // A two-way bot opens in the direction its rules are met for; the deal keeps it.
            else if (go !== true) run = { ...run, settings: { ...run.settings, side: go } };
            if (signal?.command?.firstOrderPct !== undefined) run = { ...run, settings: { ...run.settings, firstOrderPct: signal.command.firstOrderPct } };
          }
          // The alert is marked used just before the entry is written down and
          // sent, so a crash in between can lose it but never use it twice.
          run = { ...run, stillOpens: () => {
            if (bot.stillOpens && !bot.stillOpens()) return false;
            if (signalMode) {
              const current = options.settings().contexts?.[ctx]?.averagingBots?.[bot.id];
              if (!signal || !current || !options.gate!.takeSignalEntry!({ ...signalBot, settings: applyAveragingDraft(AVERAGING_DEFAULT, current.settings ?? {}) }, now(), options.store.get(bot.id), signal.id)) return false;
            } else options.gate!.opened(bot.id, now());
            told = true;
            return true;
          } };
        }
        const report = await tickAveraging(run, venue, options.store, now());
        results.set(bot.id, report);
        if (report.actions.length) options.log?.(`${bot.id}: ${report.actions.join("; ")}`);
      } catch (error) {
        results.set(bot.id, { error: (error as Error).message });
        options.log?.(`${bot.id}: ${(error as Error).message}`);
      } finally {
        // An entry was started (even if the exchange then failed): the alert that opened it is used.
        const after = told || seqBefore === null ? null : options.store.get(bot.id);
        if (options.gate && !bot.cruiserParent && after && seqBefore !== null && after.seq > seqBefore) options.gate.opened(bot.id, now());
      }
    }
  }
}

/** Start the runner. Rounds on one account never overlap. Returns a stop function. */
export function startBotRunner(options: RunnerOptions & { intervalMs?: number }): () => void {
  let stopped = false;
  runnerActive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastCheck = -Infinity;
  let checking = false;
  const now = options.now ?? Date.now;
  const busy = new Set<string>();
  let waited = false;
  const interval = options.intervalMs ?? 5000;
  const round = async () => {
    if (stopped) return;
    try {
      if (options.cruiserFeed) {
        const settings = options.settings();
        const scan = !botsHalted(settings) && Object.entries(settings.contexts ?? {}).some(([ctx, value]) => {
          if (!cruiserContext(settings, ctx) || !options.cruiserMayScan?.(ctx)) return false;
          const parent = Object.values((value as { averagingBots?: Record<string, any> } | null)?.averagingBots ?? {})
            .find((bot) => bot?.starter === CRUISER.id);
          return !!parent && opensTrades(botStateOf({ created: true, enabled: parent.enabled, state: parent.state }));
        });
        options.cruiserFeed.setActive(scan);
        if (scan) void options.cruiserFeed.poll().catch((error) => options.log?.(`Cruiser: ${(error as Error).message}`));
      }
      // An account that is slow to answer is left to finish on its own; the
      // others get their next round on time.
      let patience: ReturnType<typeof setTimeout> | undefined;
      waited = false;
      await Promise.race([
        runOnce(options, busy).catch((error) => options.log?.(`round: ${(error as Error).message}`)),
        new Promise<void>((resolve) => { patience = setTimeout(() => { waited = true; resolve(); }, Math.min(interval, 5000)); patience.unref?.(); }),
      ]);
      clearTimeout(patience);
      // The account check runs beside the rounds, never inside one: a slow or
      // unreachable account must not hold up looking after open trades.
      if (!checking && now() - lastCheck >= (options.reconcileMs ?? 30_000)) {
        lastCheck = now();
        checking = true;
        // Every saved exchange account, by the market it trades.
        const contexts = [...new Set(accounts(options.settings()).map((row) => row.contextId).filter(Boolean))];
        void reconcile(contexts, (ctx) => {
          const venue = options.venueFor(ctx);
          return venue?.positions ? { positions: () => venue.positions!() } : null;
        }, options.store, now(), options.ownedElsewhere ?? options.pairTaken)
          .catch((error) => options.log?.(`account check: ${(error as Error).message}`))
          .finally(() => { checking = false; });
      }
    } finally {
      if (!stopped) schedule(waited ? 0 : interval);
    }
  };
  // The runner never keeps the process alive on its own: the HTTP server does.
  const schedule = (ms: number) => { timer = setTimeout(round, ms); timer.unref?.(); };
  schedule(0);
  return () => { stopped = true; runnerActive = false; options.cruiserFeed?.setActive(false); if (timer) clearTimeout(timer); };
}
