import { randomUUID } from "node:crypto";
import { LiqRing, type LiqPrintInput, type SourceReceipt } from "./ring.ts";

type Row = Record<string, any>;

export const PING_MS = 20_000;
export const STALE_MS = 70_000;
export const BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 60_000;

export type FeedHealth = "off" | "connecting" | "stale" | "live";

export interface LiqFeedFacts {
  readonly health: FeedHealth;
  readonly prints: number;
}

/**
 * The slice of `WebSocket` this module uses, so a test (or a future runtime) can
 * hand in its own. Node's global `WebSocket` satisfies it as it stands.
 */
export interface LiqSocket {
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
}

export type SocketFactory = (url: string) => LiqSocket;

type SubscriptionOperation = "subscribe" | "unsubscribe";

interface SubscriptionReply {
  readonly id: string;
  readonly operation?: SubscriptionOperation;
  readonly error?: string;
}

export interface LiqStreamOptions {
  readonly ring?: LiqRing;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** The dial. Injectable so nothing here needs a network to be exercised. */
  readonly connect?: SocketFactory;
  readonly random?: () => number;
  readonly newId?: () => string;
  readonly staleMs?: number;
  readonly pingMs?: number;
  readonly backoffMs?: number;
  readonly maxBackoffMs?: number;
}

interface StreamOptions extends LiqStreamOptions {
  readonly source: string;
  readonly urls: readonly string[];
  readonly topics?: readonly string[];
  readonly decode: (message: unknown, now: number, newId: () => string) => Iterable<LiqPrintInput>;
  readonly subscription?: (operation: SubscriptionOperation, topics: string[], id: string) => string;
  readonly subscriptionReply?: (message: Row) => SubscriptionReply | undefined;
  readonly ping?: string;
}

/**
 * `dy` (`:14220`-ish): a delay plus up to 500 ms of jitter.
 *
 * Jitter is not decoration: an install that reconnects in lockstep with every
 * other install reconnects in a thundering herd.
 */
export function backoffDelay(base: number, random: () => number = Math.random): number {
  const roll = Number(random());
  const fraction = Number.isFinite(roll) ? Math.max(0, Math.min(1, roll)) : 0;
  return base + Math.floor(fraction * Math.min(500, base));
}

/**
 * One public socket with subscription acknowledgements, heartbeat and retry.
 */
export class PublicLiqStream {
  readonly ring: LiqRing;
  readonly source: string;
  readonly staleMs: number;
  readonly pingMs: number;
  readonly backoffMs: number;
  readonly maxBackoffMs: number;

  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly dial: SocketFactory;
  private readonly random: () => number;
  private readonly newId: () => string;
  private readonly options: StreamOptions;
  private readonly events = new Map<string, SourceReceipt>();
  private socket: LiqSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null = null;
  private backoff: number;
  private phase: "off" | "dialing" | "open" | "retrying" = "off";
  private lastMessageAt = 0;
  private lastError: string | null = null;
  private urlIndex = 0;
  private topics = new Set<string>();
  private readonly pending = new Map<string, { operation: SubscriptionOperation; sentAt: number }>();
  private requestSequence = 0;

  constructor(options: StreamOptions) {
    this.options = options;
    this.topics = new Set(options.topics);
    this.ring = options.ring ?? new LiqRing();
    this.source = options.source;
    this.staleMs = options.staleMs ?? STALE_MS;
    this.pingMs = options.pingMs ?? PING_MS;
    this.backoffMs = options.backoffMs ?? BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
    this.clock = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line) => console.log(line));
    this.dial = options.connect ?? ((url) => new WebSocket(url) as unknown as LiqSocket);
    this.random = options.random ?? Math.random;
    this.newId = options.newId ?? randomUUID;
    this.backoff = this.backoffMs;
  }

  /** Prints received inside the accept rule: `liqPrints` in the state document. */
  get prints(): number {
    return this.ring.prints;
  }

  /** The last failure sentence, or null. Never thrown, only reported. */
  get error(): string | null {
    return this.lastError;
  }

  /** Distinct events and the latest event time for one status row. */
  receipt(source = this.source): SourceReceipt {
    return this.events.get(source) ?? { events: 0, lastAt: null };
  }

  /** `wsHealth()` (`:10698791`): off, connecting, stale or live. */
  health(): FeedHealth {
    if (this.phase === "off") return "off";
    if (this.clock() - this.lastMessageAt > this.staleMs && this.phase === "open") return "stale";
    if (this.phase !== "open") return this.lastError ? "stale" : "connecting";
    if (this.pending.size || (this.options.subscription && !this.topics.size)) return "connecting";
    return "live";
  }

  /** The facts the state document takes (`buildStateDocument`, optional argument). */
  facts(): LiqFeedFacts {
    return { health: this.health(), prints: this.prints };
  }

  /**
   * One decoded message in: a Bybit frame, or a test's replay of one.
   *
   * The frame is `{ tropic?, topic, type, ts, data }` where `data` is an array of
   * liquidation rows. A single object is accepted too: the venue has published
   * both shapes, and dropping one because of its wrapper would lose a print.
   * Anything else — a pong, a subscribe acknowledgement — carries no rows and is
   * a quiet zero.
   */
  receive(message: unknown): number {
    let stored = 0;
    const now = this.clock();
    for (const print of this.options.decode(message, now, this.newId)) {
      const row = this.ring.ingest(print, now, this.source);
      if (!row) continue;
      const receipt = this.receipt(row.src);
      this.events.set(row.src, { events: receipt.events + 1, lastAt: row.ts });
      stored += 1;
    }
    return stored;
  }

  /** One raw frame in. A frame that is not JSON, or is a pong, is a quiet zero. */
  receiveText(text: string): number {
    const payload = String(text ?? "");
    if (!payload || payload === "pong") return 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return 0;
    }
    return this.receive(parsed);
  }

  /** Dial and subscribe. Idempotent, and it never throws. */
  start(): void {
    if (this.phase !== "off") return;
    this.lastError = null;
    this.backoff = this.backoffMs;
    this.dialOnce();
  }

  /** Close the socket and forget the retry clock. Never throws. */
  stop(): void {
    this.phase = "off";
    this.clearTimer();
    this.detach();
  }

  protected setTopics(topics: readonly string[]): void {
    const next = new Set(topics);
    const previous = this.topics;
    this.topics = next;
    const socket = this.socket;
    if (this.phase !== "open" || !socket) return;
    this.sendTopics(socket, "unsubscribe", [...previous].filter((topic) => !next.has(topic)));
    if (this.socket === socket) {
      this.sendTopics(socket, "subscribe", [...next].filter((topic) => !previous.has(topic)));
    }
  }

  private detach(): void {
    const socket = this.socket;
    this.socket = null;
    this.pending.clear();
    try {
      socket?.close();
    } catch {
      // A socket that refuses to close is already gone for our purposes.
    }
  }

  private dialOnce(): void {
    this.phase = "dialing";
    this.timer = null;
    let socket: LiqSocket;
    try {
      socket = this.dial(this.options.urls[this.urlIndex]);
    } catch (error) {
      this.failed("dial", error);
      return;
    }
    this.socket = socket;
    socket.onopen = () => this.opened(socket);
    socket.onmessage = (event) => this.frame(socket, event);
    socket.onerror = (event) => {
      if (this.socket === socket) this.failed("socket", event);
    };
    socket.onclose = () => {
      if (this.socket === socket) this.failed("close", "connection closed");
    };
    this.timer = setTimeout(() => this.failed("dial", "connection timed out"), 15_000);
    this.timer.unref?.();
  }

  private opened(socket: LiqSocket): void {
    if (this.socket !== socket || this.phase !== "dialing") return;
    this.clearTimer();
    this.phase = "open";
    this.lastMessageAt = this.clock();
    this.lastError = null;
    this.backoff = this.backoffMs;
    this.sendTopics(socket, "subscribe", [...this.topics]);
    if (this.socket === socket && this.options.ping) this.startPing(socket);
  }

  private sendTopics(socket: LiqSocket, op: SubscriptionOperation, topics: string[]): void {
    const command = this.options.subscription;
    if (!command) return;
    // Bound each Bybit request well below the venue's aggregate args limit.
    try {
      for (let index = 0; index < topics.length; index += 100) {
        const id = String(++this.requestSequence);
        this.pending.set(id, { operation: op, sentAt: this.clock() });
        socket.send(command(op, topics.slice(index, index + 100), id));
      }
    } catch (error) {
      this.failed(op, error);
    }
  }

  private startPing(socket: LiqSocket): void {
    const ping = this.options.ping;
    if (!ping) return;
    const timer = setInterval(() => {
      if (this.socket !== socket) return;
      const oldest = this.pending.values().next().value;
      if (oldest && this.clock() - oldest.sentAt > this.staleMs) {
        this.failed("subscription", "no acknowledgement from the venue");
        return;
      }
      if (this.clock() - this.lastMessageAt > this.staleMs) {
        this.failed("heartbeat", "no frames from the venue");
        return;
      }
      try {
        socket.send(ping);
      } catch (error) {
        this.failed("ping", error);
      }
    }, this.pingMs);
    timer.unref?.();
    this.timer = timer;
  }

  private frame(socket: LiqSocket, event: { data?: unknown }): void {
    if (this.socket !== socket || this.phase !== "open") return;
    this.lastMessageAt = this.clock();
    const data = event?.data;
    const text = typeof data === "string" ? data : String(data ?? "");
    try {
      if (!text || text === "pong") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const reply = this.options.subscriptionReply?.(parsed as Row);
        const pending = reply && this.pending.get(reply.id);
        if (reply && pending && (reply.operation === pending.operation || (reply.operation === undefined && reply.error))) {
          if (reply.error) {
            this.failed("subscription", reply.error);
            return;
          }
          this.pending.delete(reply.id);
        }
      }
      this.receive(parsed);
    } catch (error) {
      // A decoder bug must not take the socket down with it.
      this.log(`[liq] ${this.source}: a frame could not be read (${messageOf(error)})`);
    }
  }

  private failed(stage: string, error: unknown): void {
    if (this.phase === "off" || this.phase === "retrying") return;
    if (this.phase === "dialing") this.urlIndex = (this.urlIndex + 1) % this.options.urls.length;
    this.phase = "retrying";
    this.lastError = `${stage}: ${messageOf(error)}`;
    this.log(`[liq] ${this.source} ${this.lastError}; retrying`);
    this.clearTimer();
    this.detach();
    const wait = backoffDelay(this.backoff, this.random);
    this.timer = setTimeout(() => this.dialOnce(), wait);
    this.timer.unref?.();
    this.backoff = Math.min(this.backoff * 2, this.maxBackoffMs);
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}

export function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  const record = error as Row;
  const message = record?.message ?? record?.error?.message;
  return typeof message === "string" && message ? message : "no detail";
}
