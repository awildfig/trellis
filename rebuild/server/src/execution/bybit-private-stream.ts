/**
 * Bybit's private feed: one signed WebSocket per account that says the moment a
 * position changes, so nothing has to wait for the next read.
 *
 * Written from Bybit's public V5 documents (websocket/connect and
 * websocket/private/position), checked 29 December 2026:
 *   - `wss://stream.bybit.com/v5/private`, `wss://stream-demo.bybit.com/v5/private`
 *     for a Demo Trading key;
 *   - sign in with `{op:"auth", args:[key, expires, HMAC_SHA256(secret, "GET/realtime"+expires)]}`,
 *     then subscribe to `position`; a ping every 20 seconds keeps it open;
 *   - a position message also follows every order made, changed or cancelled,
 *     whether or not the position changed.
 *
 * It only listens. A feed that is down is never an error for a trade: the
 * runner keeps reading the account on a timer, faster while the feed is away.
 */

import { step, type Machine } from "../domain/lifecycle.ts";
import { backoffDelay, type LiqSocket, type SocketFactory } from "../feed/liq-stream.ts";

export type FeedState = "off" | "dialing" | "signing" | "listening" | "waiting";
export type FeedEvent = "start" | "opened" | "signed" | "dropped" | "retry" | "stop";

export const PRIVATE_FEED: Machine<FeedState, FeedEvent> = {
  name: "Live feed",
  initial: "off",
  moves: {
    off: { start: "dialing" },
    dialing: { opened: "signing", dropped: "waiting", stop: "off" },
    signing: { signed: "listening", dropped: "waiting", stop: "off" },
    listening: { dropped: "waiting", stop: "off" },
    waiting: { retry: "dialing", stop: "off" },
  },
  words: { off: "off", dialing: "connecting", signing: "signing in", listening: "listening", waiting: "reconnecting shortly" },
};

const PING_MS = 20_000;
/** Pings are answered, so this long without a word means the line is dead. */
const SILENT_MS = 45_000;
const SIGN_IN_MS = 15_000;
const BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export interface PrivateFeedOptions {
  readonly url: string;
  /** A fresh signature for every connection. */
  readonly signIn: () => Promise<{ key: string; expires: number; signature: string }>;
  /** Raw `position` rows, as Bybit sends them. */
  readonly onPositions: (rows: unknown[]) => void;
  /** Called every time the feed starts listening: read the account once, in case something was missed. */
  readonly onListening?: () => void;
  readonly log?: (line: string) => void;
  readonly connect?: SocketFactory;
  readonly backoffMs?: number;
}

export class BybitPrivateFeed {
  private current: FeedState = PRIVATE_FEED.initial;
  private socket: LiqSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private heardAt = 0;
  private backoff: number;
  private lastSaid: string | null = null;
  private readonly options: PrivateFeedOptions;

  constructor(options: PrivateFeedOptions) {
    this.options = options;
    this.backoff = options.backoffMs ?? BACKOFF_MS;
  }

  get state(): FeedState {
    return this.current;
  }

  start(): void {
    if (this.current !== "off") return;
    this.move("start");
    this.dial();
  }

  stop(): void {
    if (this.current === "off") return;
    this.move("stop");
    this.release();
  }

  private move(event: FeedEvent): void {
    this.current = step(PRIVATE_FEED, this.current, event);
  }

  private release(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.pinger) clearInterval(this.pinger);
    this.timer = this.pinger = null;
    const socket = this.socket;
    this.socket = null;
    try { socket?.close(); } catch { /* already gone */ }
  }

  private after(ms: number, run: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(run, ms);
    this.timer.unref?.();
  }

  private dial(): void {
    let socket: LiqSocket;
    try {
      socket = (this.options.connect ?? ((url) => new WebSocket(url) as unknown as LiqSocket))(this.options.url);
    } catch (error) {
      return this.dropped((error as Error).message);
    }
    this.socket = socket;
    const mine = () => this.socket === socket;
    socket.onopen = () => { if (mine()) void this.signIn(socket); };
    socket.onmessage = (event) => { if (mine()) this.heard(socket, String(event.data ?? "")); };
    socket.onerror = () => { if (mine()) this.dropped("the connection failed"); };
    socket.onclose = () => { if (mine()) this.dropped("the connection closed"); };
    this.after(SIGN_IN_MS, () => this.dropped("no answer"));
  }

  private async signIn(socket: LiqSocket): Promise<void> {
    this.move("opened");
    try {
      const { key, expires, signature } = await this.options.signIn();
      if (this.socket === socket) socket.send(JSON.stringify({ op: "auth", args: [key, expires, signature] }));
    } catch (error) {
      if (this.socket === socket) this.dropped((error as Error).message);
    }
  }

  private heard(socket: LiqSocket, text: string): void {
    this.heardAt = Date.now();
    let message: Record<string, any>;
    try { message = JSON.parse(text); } catch { return; }
    if (!message || typeof message !== "object") return;
    if (message.topic === "position" && Array.isArray(message.data)) {
      this.options.onPositions(message.data);
    } else if (message.op === "auth") {
      if (message.success !== true) {
        // A refused key is not worth asking about every second.
        this.backoff = MAX_BACKOFF_MS;
        return this.dropped(`Bybit refused the sign-in: ${message.ret_msg || "no reason given"}`);
      }
      socket.send(JSON.stringify({ op: "subscribe", args: ["position"] }));
    } else if (message.op === "subscribe" && this.current === "signing") {
      if (message.success !== true) return this.dropped(`Bybit refused the subscription: ${message.ret_msg || "no reason given"}`);
      if (this.timer) clearTimeout(this.timer);
      this.move("signed");
      this.backoff = this.options.backoffMs ?? BACKOFF_MS;
      this.lastSaid = null;
      this.pinger = setInterval(() => {
        if (Date.now() - this.heardAt > SILENT_MS) return this.dropped("the connection went silent");
        try { socket.send(JSON.stringify({ op: "ping" })); } catch { this.dropped("the connection failed"); }
      }, PING_MS);
      this.pinger.unref?.();
      this.options.onListening?.();
    }
  }

  private dropped(why: string): void {
    if (this.current === "off" || this.current === "waiting") return;
    this.move("dropped");
    this.release();
    if (this.lastSaid !== why) { this.lastSaid = why; this.options.log?.(`live feed: ${why}. Reading the account every second until it is back.`); }
    this.after(backoffDelay(this.backoff), () => { this.move("retry"); this.dial(); });
    this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff * 2);
  }
}
