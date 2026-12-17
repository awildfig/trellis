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

import { applyAveragingDraft, AVERAGING_DEFAULT } from "../domain/averaging-bot.ts";
import { botStateOf, opensTrades } from "../domain/lifecycle.ts";
import type { StartGate } from "./start-gate.ts";
import { closeDeal, dealCanClose, dealIsOpen, tickAveraging, type AveragingBotRun, type DealStore, type DealVenue, type TickReport } from "./deal-manager.ts";

/** True while a runner is going in this process: averaging bots can trade. */
export let runnerActive = false;

export interface RunnerOptions {
  /** Read live on every round, so switching a bot off takes effect at once. */
  readonly settings: () => Record<string, any>;
  readonly venueFor: (ctx: string) => DealVenue | null;
  readonly store: DealStore;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /**
   * Whether a flat bot may open its next trade now (a strategy's rules, a
   * TradingView alert). Without one, a running bot opens straight away.
   */
  readonly gate?: StartGate;
}

/** The bots to tick this round, per market. */
export function averagingRuns(settings: Record<string, any>, store: DealStore, current: () => Record<string, any> = () => settings): Map<string, AveragingBotRun[]> {
  const opensNow = (ctx: string, id: string) => {
    const bot = current().contexts?.[ctx]?.averagingBots?.[id];
    return !!bot && opensTrades(botStateOf({ created: true, enabled: bot.enabled, state: bot.state }));
  };
  const out = new Map<string, AveragingBotRun[]>();
  for (const [ctx, context] of Object.entries((settings.contexts ?? {}) as Record<string, any>)) {
    for (const [id, bot] of Object.entries((context?.averagingBots ?? {}) as Record<string, any>)) {
      const state = botStateOf({ created: true, enabled: bot.enabled, state: bot.state });
      const record = store.get(id);
      // A deal is only ever managed on the account it opened on.
      if (record?.account && record.account !== ctx && dealIsOpen(record)) continue;
      const dealOpen = dealIsOpen(record);
      if (!opensTrades(state) && !dealOpen) continue;
      const list = out.get(ctx) ?? [];
      list.push({ id, settings: applyAveragingDraft(AVERAGING_DEFAULT, bot.settings ?? {}), opensTrades: opensTrades(state), account: ctx, stillOpens: () => opensNow(ctx, id) });
      out.set(ctx, list);
    }
  }
  return out;
}

/** One round over every market. Returns each bot's report, or its error. */
export async function runOnce(options: RunnerOptions): Promise<Map<string, TickReport | { error: string }>> {
  const now = options.now ?? Date.now;
  const results = new Map<string, TickReport | { error: string }>();
  const runs = averagingRuns(options.settings(), options.store, options.settings);
  await Promise.all([...runs].map(async ([ctx, bots]) => {
    const venue = options.venueFor(ctx);
    if (!venue) {
      for (const bot of bots) results.set(bot.id, { error: "This market has no exchange key the desk can use." });
      return;
    }
    for (const bot of bots) {
      try {
        let run = bot;
        const before = options.store.get(bot.id);
        // The store may hand back the live record, which the tick changes: keep the number.
        const seqBefore = before?.seq ?? 0;
        if (options.gate) {
          const at = now();
          // A "close" alert moves an open trade to closing; this tick sends the close.
          const trade = !dealIsOpen(before) ? "none" : dealCanClose(before) ? "closable" : "settling";
          if (options.gate.takeClose(bot.id, at, trade) && (await closeDeal(bot.id, options.store, at))) {
            options.log?.(`${bot.id}: closing on a TradingView alert`);
          }
          const flat = !before || before.state === "flat" || before.state === "cooldown";
          if (bot.opensTrades && flat && !(await options.gate.allows(bot, at))) run = { ...bot, opensTrades: false };
        }
        const report = await tickAveraging(run, venue, options.store, now());
        const after = options.store.get(bot.id);
        if (options.gate && after && after.seq > seqBefore) options.gate.opened(bot.id, now());
        results.set(bot.id, report);
        if (report.actions.length) options.log?.(`${bot.id}: ${report.actions.join("; ")}`);
      } catch (error) {
        results.set(bot.id, { error: (error as Error).message });
        options.log?.(`${bot.id}: ${(error as Error).message}`);
      }
    }
  }));
  return results;
}

/** Start the runner. Rounds never overlap. Returns a stop function. */
export function startBotRunner(options: RunnerOptions & { intervalMs?: number }): () => void {
  let stopped = false;
  runnerActive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const round = async () => {
    if (stopped) return;
    try {
      await runOnce(options);
    } finally {
      if (!stopped) schedule(options.intervalMs ?? 5000);
    }
  };
  // The runner never keeps the process alive on its own: the HTTP server does.
  const schedule = (ms: number) => { timer = setTimeout(round, ms); timer.unref?.(); };
  schedule(0);
  return () => { stopped = true; runnerActive = false; if (timer) clearTimeout(timer); };
}
