/**
 * The listener.
 *
 * Node's own HTTP server, no framework. The order is the contract: security
 * headers, gate chain, dispatch, and one place that writes the answer. A
 * thrown error becomes a 500 with a plain sentence, never a stack trace to the
 * client.
 */

import { activityFor } from "./runtime/activity.ts";
import { notifierFor } from "./runtime/notifier.ts";
import { sentenceFor, watchedDealStore, type DealEvent } from "./runtime/deal-events.ts";
import { ownerOf } from "./state/desk-book.ts";
import { averagingPairTaken, botsHalted, otherBotsOwn } from "./runtime/bot-safety.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { existsSync, readFileSync } from "node:fs";
import { authGate, ensurePassword } from "./http/auth.ts";
import { loadConfig } from "./env.ts";
import { applySecurityHeaders, json, runGates, text, unsupportedGates } from "./http/pipeline.ts";
import { dispatch, type Deps } from "./http/dispatch.ts";
import { accounts as deskAccounts, loadSettings, resolveContext } from "./state/store.ts";
import { lockDataFolder } from "./state/data-folder-lock.ts";
import { freezeRestoredDeals } from "./state/deals.ts";
import { AccountStore, loadAccountStore } from "./state/account-store.ts";
import { ExecutionService } from "./execution/service.ts";
import { TradingDesk } from "./trading/desk.ts";
import { OTHER_VENUES, previewExchangesOn } from "./trading/other-venues.ts";
import { startBotRunner } from "./runtime/bot-runner.ts";
import { manualHolds, manualStoreFor, startManualRunner, tradingBotsOwn } from "./runtime/manual-runner.ts";
import { dealStoreFor, type DealRecord, type DealPosition } from "./runtime/deal-manager.ts";
import { bybitBars } from "./runtime/candles.ts";
import { createStartGate, signalStoreFor } from "./runtime/start-gate.ts";
import { hedgeKey, hedgeStoreFor, startHedgeRunner } from "./runtime/hedge-runner.ts";
import { gridStoreFor, startGridRunner } from "./runtime/grid-runner.ts";
import { InFlight } from "./runtime/in-flight.ts";
import { hedgeConfigOf } from "./domain/hedge-engine.ts";
import { EngineClient, loadEngineConfig } from "./engine/index.ts";
import { contextWatchList } from "./runtime/scheduler.ts";
import { UniverseWorker, universeEnabled } from "./feed/universe.ts";
import { setUniverseFacts } from "./state/runtime.ts";
import { ensureLiqFeed, liqSourceStatus, stopLiqFeed } from "./feed/liq.ts";
import { selectedLiqSources } from "./runtime/liq-overlay.ts";
import { BybitMarketData } from "./feed/market.ts";
import { botBandsOn, createBotBands, setBotBands, type BotBandSource } from "./runtime/bot-bands.ts";

/**
 * A failure nobody was waiting for is reported, not fatal. Node ends the
 * process on one by default, and that would leave every open trade unattended.
 */
process.on("unhandledRejection", (reason) => {
  console.error(`[server] a background task failed: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
});

const config = loadConfig();
const unsupported = unsupportedGates(config);
if (unsupported) {
  console.error(`[boot] ${unsupported}`);
  process.exit(1);
}
try {
  lockDataFolder(config.dataFile);
} catch (error) {
  console.error(`[boot] ${(error as Error).message}`);
  process.exit(1);
}
if (config.mode === "public") {
  // First start of a server install with no password anywhere: make one and
  // show it once. `trellis password` (or Settings) changes it.
  const first = ensurePassword(config);
  if (first) {
    console.log("[auth] ============================================================");
    console.log(`[auth] First sign-in password: ${first}`);
    console.log("[auth] It is shown only this once. Change it with: trellis password");
    console.log("[auth] ============================================================");
  }
}

/**
 * The decision core. It is a child process, so it is started
 * beside the listener rather than inside a request: a route that needs a
 * decision calls `engine.call(op, body)`, and a route that finds the engine
 * degraded gets a refusal with the engine's real state instead of a made-up
 * answer. A failure to start is logged, not fatal — the HTTP surface, health
 * included, must still come up so an operator can see what is wrong.
 */
const engine = new EngineClient(loadEngineConfig(), {
  onStatusChange: (status) => {
    if (status.state === "degraded") console.error(`[engine] degraded: ${status.lastError ?? "no detail"}`);
    if (status.lastRefusal) {
      console.log(`[engine] refused ${status.lastRefusal.op}`);
    }
  },
});
engine.start();
engine.ready().then(
  () => {
    const status = engine.status();
    console.log(`[engine] ${status.build} ready over ${status.transport} (pid ${status.pid}, protocol ${status.protocolVersion}, algorithm ${status.algorithmVersion})`);
  },
  (error: Error) => {
    console.error(`[engine] not running: ${error.message}`);
  },
);

/**
 * The execution service. Built once, from the key store (`TRELLIS_ACCOUNTS`,
 * `TRELLIS_SECRET`) and the `TRELLIS_<VENUE>_REST` overrides, so a route
 * that prices or sends an order is reading the same facts an operator's install
 * would. It is constructed whether or not any key is stored: a store that will
 * not open refuses at the first order with its own sentence, which is better
 * than a boot that dies on a missing file.
 *
 * `TRELLIS_ORDER_TIMEOUT_MS` is the caller's budget for one venue request (the
 * transport adds its own 5000 ms on top).
 */
const orderTimeoutMs = Number((process.env.TRELLIS_ORDER_TIMEOUT_MS ?? "").trim());
const accounts = loadAccountStore({ dataFile: config.dataFile });
const execution = new ExecutionService({
  accounts,
  dataFile: config.dataFile,
  ...(Number.isFinite(orderTimeoutMs) && orderTimeoutMs > 0 ? { requestTimeoutMs: orderTimeoutMs } : {}),
});

const loaded = loadSettings(config.dataFile);
/** Manual trading on Bybit. `TRELLIS_BYBIT_REST` points it somewhere else, for tests. */
const trading = new TradingDesk({
  accounts,
  settings: loaded.settings,
  dataFile: config.dataFile,
  ownerOf: (ctx, symbol, side) => ownerOf(config.dataFile, loaded.settings as any, ctx, symbol, side),
  previewExchanges: previewExchangesOn(process.env),
  otherBaseUrls: Object.fromEntries(OTHER_VENUES
    .map((venue) => [venue, (process.env[`TRELLIS_${venue.toUpperCase()}_REST`] ?? "").trim()])
    .filter(([, url]) => url)),
  ...((process.env.TRELLIS_BYBIT_REST ?? "").trim() ? { bybitBaseUrl: (process.env.TRELLIS_BYBIT_REST ?? "").trim() } : {}),
});
/**
 * The start gate: a bot set to start on its strategy's rules or on a
 * TradingView alert opens a trade only when the gate says so.
 */
const bars = bybitBars();
/** Set once the band source for band bots is built (null while switched off). */
let botBandSource: BotBandSource | null = null;
/** Set once the liquidation feed is up (or known to be off). */
let liqFeedOrNull: () => ReturnType<typeof ensureLiqFeed> = () => null;
// Read lazily: the feed starts further down, and stays null when switched off.
const liquidations = () => {
  const feed = liqFeedOrNull();
  return feed ? {
    live: () => feed.facts().health === "live",
    liveSources: (selected: readonly string[]) => liqSourceStatus(feed, selected).filter((source) => source.enabled && source.state === "live").map(({ id }) => id),
    recent: () => feed.ring.all(),
    ring: feed.ring,
  } : null;
};
const startGate = createStartGate({
  settings: () => deps.settings,
  signals: signalStoreFor(config.dataFile),
  bars,
  liquidations,
  lastTradeAt: (id) => dealStoreFor(config.dataFile).get(id)?.openedAt,
  liquidationSources: (id) => {
    const ctx = resolveContext(deps.settings, id);
    if (!ctx) return [];
    const venue = deskAccounts(deps.settings).find((account) => account.contextId === id)?.venue;
    return selectedLiqSources(ctx.liqSources.length ? ctx.liqSources : undefined, ctx.market, venue);
  },
  bands: () => botBandSource,
});

const deps: Deps = {
  config, ...loaded, accountStore: accounts, execution, engine, trading, bars, startGate, liquidations,
};

/**
 * A deal row saved without a frozen strategy gets one written on load, because
 * the read paths here draw the ladder and the take profit from
 * that frozen block, so the freeze happens once at boot rather than being
 * re-derived on every state read. A failure is reported and boot continues: a
 * deal book that will not freeze is a fact an operator needs to see, not a
 * reason for health to stop answering.
 */
try {
  freezeRestoredDeals(config.dataFile, deps.settings);
} catch (error) {
  console.warn(`[deals] could not freeze a restored strategy: ${(error as Error)?.message ?? String(error)}`);
}

/**
 * The Bybit candle read the band bots need. Null when bands are off, which is
 * what keeps every offline check offline.
 */
const market = botBandsOn()
  ? new BybitMarketData({ log: (line) => console.log(line), ...((process.env.TRELLIS_BYBIT_REST ?? "").trim() ? { baseUrl: (process.env.TRELLIS_BYBIT_REST ?? "").trim() } : {}) })
  : null;
/**
 * Liquidation bands for averaging bots that start on them: one small warm
 * loop per such bot, started the first time its band is asked for. On unless
 * `TRELLIS_BANDS=0` or `TRELLIS_OFFLINE=1`.
 */
botBandSource = createBotBands({ engine, fetchCandles: market ? market.fetcher() : null });
setBotBands(botBandSource);

const liqFeed = ensureLiqFeed();
liqFeedOrNull = () => liqFeed;
const watchByContext = new Map<string, readonly string[]>();
function refreshHomeTopics(): void {
  if (!liqFeed) return;
  const symbols = new Set<string>();
  for (const id of Object.keys(deps.settings.contexts ?? {})) {
    if (id.endsWith(":spot")) continue;
    for (const symbol of contextWatchList(deps.settings, id, watchByContext.get(id))) {
      symbols.add(symbol);
    }
    // A bot that starts on forced closes must hear them on its own pair.
    for (const bot of Object.values(((deps.settings.contexts as any)?.[id]?.averagingBots ?? {}) as Record<string, any>)) {
      if ((bot?.settings?.startWhen === "liquidation" || bot?.settings?.startWhen === "bands") && bot.settings.symbol) symbols.add(String(bot.settings.symbol));
    }
  }
  liqFeed.watchHome([...symbols]);
}
refreshHomeTopics();
const homeTopicTimer = liqFeed ? setInterval(refreshHomeTopics, 30_000) : undefined;
homeTopicTimer?.unref();

/**
 * The bot runner: looks after averaging bots' deals on the exchange. On by
 * default so a bot that was switched on keeps trading after a restart, and an
 * open deal is always looked after. `TRELLIS_BOTS=0` turns it off.
 */
const botsOff = (process.env.TRELLIS_BOTS ?? "").trim() === "0";
/**
 * Every bot trade that opens, closes or gets its result goes to the activity
 * list and, when a Discord webhook is saved, to Discord.
 */
const activity = activityFor(config.dataFile);
if (!loaded.settingsAvailableAtBoot && existsSync(config.dataFile)) {
  activity.record("warn", "The settings file could not be read, so the desk started with fresh settings: your averaging bots are not loaded and their open trades are not being looked after. The old file has not been changed; the log says what is wrong with it.");
}
function botNameOf(botId: string): string {
  for (const context of Object.values((deps.settings.contexts ?? {}) as Record<string, any>)) {
    const bot = context?.averagingBots?.[botId];
    if (bot) return String(bot.name || "A bot");
  }
  return "A bot";
}
function tellDealEvent(event: DealEvent): void {
  const sentence = sentenceFor(event, botNameOf(event.botId));
  activity.record(event.kind === "unprotected" ? "warn" : "trade", sentence);
  const notifier = notifierFor(config.dataFile);
  if (notifier.status().configured) void notifier.send(sentence);
}
/** A runner's own line, kept in the activity list as well as the console. */
const runnerLog = (tag: string) => (line: string) => { console.log(`[${tag}] ${line}`); activity.record(/fail|could not|refus|error/i.test(line) ? "warn" : "info", tag === "bots" ? line.replace(/^(avg-[a-z0-9]+)/, (id) => botNameOf(id)) : `${tag === "hedge" ? "Hedge" : "Grid"} ${line}`); };
/** The exchange calls the runners have open, and the requests being answered. */
const inFlight = new InFlight();
const stopRunners: (() => void)[] = [];
/** Called once the port is ours, so a second copy started by mistake never trades. */
function startRunners(): void {
  if (botsOff) return;
  const otherBots = otherBotsOwn(config.dataFile);
  const hedgeForTrade = (deal: DealRecord, position: DealPosition) => {
    if (!deal.account || !deal.positionOpenedAt || position.openedAt !== deal.positionOpenedAt) return null;
    const hedge = hedgeStoreFor(config.dataFile).get(hedgeKey(deal.account, deal.symbol));
    return hedge?.autoFor?.botId === deal.botId && hedge.autoFor.seq === deal.seq && hedge.autoFor.openedAt === position.openedAt && hedge.mainSide === deal.side ? hedge : null;
  };
  stopRunners.push(startBotRunner({
    settings: () => deps.settings,
    venueFor: (ctx) => inFlight.watch(trading.botVenue(ctx)),
    store: watchedDealStore(dealStoreFor(config.dataFile), tellDealEvent),
    gate: startGate,
    pairTaken: averagingPairTaken(config.dataFile),
    hedgeOwnsTarget: (deal, position) => {
      const hedge = hedgeForTrade(deal, position);
      if (!hedge) return null;
      const cfg = hedgeConfigOf(deps.settings.contexts?.[hedge.ctx]?.hedge ?? deps.settings.hedge);
      return cfg.takeProfitOwnership && cfg.sharedTarget > 0 && hedge.legs.some((leg) => leg.state === "protected" || leg.state === "open") ? hedge.hid : null;
    },
    hedgeRequestsClose: (deal, position) => hedgeForTrade(deal, position)?.mainExitRequested === true,
    ownedElsewhere: (ctx, symbol, side) => otherBots(ctx, symbol, side) || manualHolds(config.dataFile, deps.settings, ctx, symbol, side),
    log: runnerLog("bots"),
  }));
  // The Manual bot: your own trades get their take profit and stop loss.
  stopRunners.push(startManualRunner({
    settings: () => deps.settings,
    venueFor: (ctx) => inFlight.watch(trading.manualVenue(ctx)),
    store: manualStoreFor(config.dataFile),
    ownedByBot: tradingBotsOwn(config.dataFile),
    halted: () => botsHalted(deps.settings),
    onEvent: (event) => {
      activity.record(event.kind === "attention" || event.kind === "warning" || event.kind === "closing" ? "warn" : "trade", event.sentence);
      const notifier = notifierFor(config.dataFile);
      if (notifier.status().configured) void notifier.send(event.sentence);
    },
    log: (line) => { console.log(`[manual] ${line}`); activity.record("warn", `Manual bot: ${line}`); },
  }));
  /**
   * The Hedge bot and grid runners: they look after hedged pairs and grids on
   * the exchange every few seconds. On by default, so a hedge or grid keeps
   * running after a restart; `TRELLIS_BOTS=0` turns them off.
   */
  stopRunners.push(startHedgeRunner({
    settings: () => deps.settings,
    configFor: (ctx) => hedgeConfigOf((deps.settings as any).contexts?.[ctx]?.hedge ?? (deps.settings as any).hedge),
    venueFor: (ctx) => inFlight.watch(trading.legVenue(ctx)),
    store: hedgeStoreFor(config.dataFile),
    autoDeals: () => dealStoreFor(config.dataFile).all().flatMap((deal) => {
      const { account: ctx, botId, seq, symbol, side, positionOpenedAt } = deal;
      if (!ctx || deal.state !== "open" || !positionOpenedAt || otherBots(ctx, symbol) || manualHolds(config.dataFile, deps.settings, ctx, symbol, side)) return [];
      return [{ ctx, botId, seq, symbol, side, openedAt: positionOpenedAt }];
    }),
    halted: () => botsHalted(deps.settings),
    log: runnerLog("hedge"),
  }));
  stopRunners.push(startGridRunner({
    venueFor: (ctx) => inFlight.watch(trading.gridVenue(ctx)),
    store: gridStoreFor(config.dataFile),
    halted: () => botsHalted(deps.settings),
    log: runnerLog("grids"),
  }));
}

/**
 * The universe worker (`TRELLIS_UNIVERSE=1`): the pairs this install watches.
 *
 * Off by default, on purpose. Every test runs offline, and a server that
 * reached out to a venue on boot would answer the same routes with
 * different numbers depending on the network. Switched on, it carves once at
 * boot and then whenever the context's own `refreshMin` says the carve is stale.
 */
if (universeEnabled()) {
  // Read live: an account connected after boot gets its pair list without a restart.
  const contextIds = () => Object.keys(deps.settings.contexts ?? {});
  const started = new Set<string>();
  const universe = new UniverseWorker({
    settingsFor: () => deps.settings as unknown as Record<string, any>,
    log: (line) => console.log(line),
    // The same override manual trading uses, so a practice install stays on its practice exchange.
    ...((process.env.TRELLIS_BYBIT_REST ?? "").trim() ? { baseUrl: (process.env.TRELLIS_BYBIT_REST ?? "").trim() } : {}),
  });
  const refreshContext = async (id: string): Promise<void> => {
    const facts = await universe.refresh(id);
    if (facts) {
      watchByContext.set(id, facts.watched);
      setUniverseFacts(id, facts);
      refreshHomeTopics();
    }
  };
  const sweep = () => {
    for (const id of contextIds()) {
      if (!started.has(id)) { started.add(id); void refreshContext(id); }
      else if (universe.isStale(id)) void refreshContext(id);
    }
  };
  sweep();
  const poll = setInterval(sweep, 30_000);
  poll.unref();
}


function toRequest(req: IncomingMessage): Request {
  const host = req.headers.host ?? `${config.host}:${config.port}`;
  const url = `http://${host}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) headers.set(key, value.join(", "));
    else if (value !== undefined) headers.set(key, String(value));
  }
  return new Request(url, { method: req.method ?? "GET", headers });
}

/** Buffered because every handler that reads a body needs it whole. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    // A settings patch is small; anything past a megabyte is not one.
    if (size > 1024 * 1024) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Who is asking, for sign-in attempt limits. Behind a reverse proxy on this
 * machine or a private network (Caddy, nginx, Docker), the proxy's own address is
 * the same for everyone, so its X-Forwarded-For is used instead; from anywhere
 * else that header is ignored, because a client can write anything in it.
 */
function remoteAddress(req: IncomingMessage): string {
  const direct = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  const privateHop = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(direct);
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim();
  return privateHop && forwarded ? forwarded : direct;
}

const tlsFiles = process.env.TRELLIS_TLS_CERT?.trim() && process.env.TRELLIS_TLS_KEY?.trim()
  ? { cert: readFileSync(process.env.TRELLIS_TLS_CERT.trim()), key: readFileSync(process.env.TRELLIS_TLS_KEY.trim()) }
  : null;
/** Set by the first stop signal. */
let shuttingDown = false;
const strictTransport = config.publicOrigin?.protocol === "https:";

const handler = async (req: IncomingMessage, res: ServerResponse) => {
  // Over when the answer has left, or the browser has gone away.
  res.once("close", inFlight.begin());
  let answer;
  try {
    const body = await readBody(req);
    const request = toRequest(req);
    const gate = runGates(request, config, body, remoteAddress(req));
    if (gate.kind === "answer") answer = gate.response;
    else answer = authGate(gate.ctx, config) ?? (await dispatch(gate.ctx, deps));
  } catch (err) {
    answer = text(400, err instanceof Error ? err.message : "malformed request");
  }
  const final = applySecurityHeaders(answer);
  const headers: Record<string, string> = { ...(final.headers ?? {}) };
  if (strictTransport) headers["strict-transport-security"] = "max-age=31536000";
  if (final.contentType) headers["content-type"] = final.contentType;
  res.writeHead(final.status, headers);
  res.end(req.method === "HEAD" ? undefined : final.body);
};
const server = tlsFiles ? createTlsServer(tlsFiles, handler) : createServer(handler);

server.on("error", (error: NodeJS.ErrnoException) => {
  if (server.listening) {
    console.error(`[server] ${error.message}`);
    return;
  }
  console.error(error.code === "EADDRINUSE"
    ? `[server] port ${config.port} on ${config.host} is already in use. Trellis may already be running there; open it in your browser, or set PORT to another number.`
    : `[server] could not listen on ${config.host}:${config.port}: ${error.message}`);
  process.exit(1);
});
server.listen(config.port, config.host, () => {
  if (shuttingDown) return;
  startRunners();
  console.log(`[server] listening on ${tlsFiles ? "https" : "http"}://${config.host}:${config.port} mode=${config.mode}`);
  if (config.publicOrigin) console.log(`[server] open it at ${config.publicOrigin.origin}`);
  console.log(`[server] data ${config.dataFile}`);
});

/**
 * Stopping. Every save here is written before the call that makes it returns,
 * so what can be cut short is work waiting on an exchange: the runners start no
 * new round, and the round, order or request already under way gets a moment to
 * finish. The wait is short of the five seconds `trellis stop` allows; anything
 * cut off is picked up from its saved record on the next start.
 */
const SHUTDOWN_WAIT_MS = 3_500;
async function shutDown(): Promise<void> {
  shuttingDown = true;
  for (const stop of stopRunners) stop();
  clearInterval(homeTopicTimer);
  botBandSource?.stop();
  stopLiqFeed();
  server.close();
  if (!(await inFlight.settled(SHUTDOWN_WAIT_MS))) {
    console.warn("[server] stopping with an exchange call still open; its record is checked on the next start");
  }
  // A browser keeps connections open that carry nothing; they must not hold the exit.
  server.closeAllConnections();
  await engine.stop();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // A second signal must not end the process while the first is still draining work.
    if (!shuttingDown) void shutDown().finally(() => process.exit(0));
  });
}

export { config, engine, server, execution };
