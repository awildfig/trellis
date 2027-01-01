/**
 * The shape every route family module exports.
 *
 * Dispatch keeps one ordered table (see `dispatch.ts`): order is part of the
 * contract, so a family module does not register itself. It exports a list and
 * the table includes it at the position where the family sits.
 *
 * Handlers are synchronous and answer with a `Response`. The body has already
 * been read into `ctx.body`, so nothing here needs the request
 * stream.
 */

import type { Config } from "../../env.ts";
import type { Settings } from "../../state/store.ts";
import type { AccountStore } from "../../state/account-store.ts";
import type { ExecutionService } from "../../execution/service.ts";
import type { TradingDesk } from "../../trading/desk.ts";
import type { RequestContext, Response } from "../pipeline.ts";
import type { CruiserFeed } from "../../runtime/cruiser-feed.ts";
import type { BarSource } from "../../runtime/candles.ts";
import type { FundingSource } from "../../runtime/funding.ts";
import type { LiquidationSource, StartGate } from "../../runtime/start-gate.ts";

export interface FamilyDeps {
  readonly settings: Settings;
  /** Startup read or created the settings successfully. */
  readonly settingsAvailableAtBoot?: boolean;
  readonly config: Config;
  readonly accountStore?: AccountStore;
  /**
   * The execution service the server boots with. Optional because a route test
   * drives a family module alone and a credential-free install has no keys to
   * give it; a route that needs it refuses with its own sentence rather than
   * reaching for a stub.
   */
  readonly execution?: ExecutionService;
  /** Manual trading on Bybit: accounts, live reads and the order ticket. */
  readonly trading?: TradingDesk;
  /** Candles for the Strategy builder; Bybit's public market data unless a test gives its own. */
  readonly bars?: BarSource;
  /** Past funding payments for tests on past prices; Bybit's when absent. */
  readonly funding?: FundingSource;
  /** The liquidation feed, for rules that read forced closes; null while it is off. */
  readonly liquidations?: () => LiquidationSource | null;
  /** The bot runner's start gate, for a bot page's latest rules check. */
  readonly startGate?: StartGate;
  readonly cruiserFeed?: CruiserFeed;
}

export interface FamilyRoute {
  readonly method: string;
  readonly path: string;
  handle: (ctx: RequestContext, deps: FamilyDeps) => Response | Promise<Response>;
}
