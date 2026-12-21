/**
 * The client for the Go decision core.
 *
 * It owns one child process and one conversation: spawn it, read the handshake,
 * write framed requests, match replies by `requestId`, enforce a deadline, and
 * restart on a crash with exponential backoff. Everything it knows is in
 * `status()`, and a call it cannot honour is refused with the reason it really
 * has — never answered with a made-up decision. Refusing to open is a business
 * decision, refusing to close is how you lose money, and the same rule applies
 * to a control plane that cannot reach its core.
 *
 * The wire is a 4-byte big-endian length prefix
 * (16 MiB cap) and a JSON body. Replies may arrive in any order — the core runs
 * N workers and writes in completion order — so `requestId` is the only way to
 * match them, which is why it is a non-empty string on every request.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { EngineConfig, EngineTransport } from "./config.ts";

/** Largest frame either side accepts: 16 MiB. */
const MAX_FRAME_BYTES = 0x1000000;

/** An engine that ran this long before it stopped gets a fresh restart budget. */
const STABLE_RUN_MS = 5 * 60_000;

/** Envelope keys the client writes itself; a body may not smuggle them in. */
const ENVELOPE_KEYS = new Set(["op", "requestId", "protocolVersion", "algorithmVersion", "expiresAtMs"]);

export type EngineState = "idle" | "starting" | "ready" | "degraded" | "stopped";

export interface EngineRefusal {
  /** The op whose reply this was; "" when the reply carried no request id. */
  readonly op: string;
  /** The reply frame verbatim. Nothing added, nothing dropped. */
  readonly reply: Readonly<Record<string, unknown>>;
  readonly at: number;
}

/**
 * The whole observable state of the engine link. `state` is the short answer:
 *
 * - `idle`      never started;
 * - `starting`  a child exists, the handshake has not arrived yet;
 * - `ready`     the handshake arrived and requests are being served;
 * - `degraded`  it will not run, or it died and the restart budget is spent —
 *               `lastError` says what happened;
 * - `stopped`   stopped on request.
 */
export interface EngineStatus {
  readonly state: EngineState;
  readonly build: string | null;
  readonly protocolVersion: number | null;
  readonly algorithmVersion: number | null;
  readonly capabilities: readonly string[];
  readonly channel: string | null;
  readonly sessionNonce: string | null;
  readonly pid: number | null;
  readonly binary: string;
  readonly transport: EngineTransport;
  readonly command: readonly string[];
  readonly restarts: number;
  readonly lastError: string | null;
  readonly lastErrorCode: EngineTransportCode | null;
  readonly lastStderr: string | null;
  readonly lastRefusal: EngineRefusal | null;
  readonly lastReplyAt: number | null;
  readonly startedAt: number | null;
  readonly readyAt: number | null;
  readonly nextRestartAt: number | null;
  readonly pending: number;
  readonly strayReplies: number;
  readonly deadlineMisses: number;
}

export type EngineTransportCode =
  | "spawn_failed"
  | "handshake_timeout"
  | "handshake_invalid"
  | "engine_exited"
  | "deadline_exceeded"
  | "write_failed"
  | "protocol_violation"
  | "engine_stopped";

/** A call that did not produce a reply. Never a decision, so never a result. */
export class EngineTransportError extends Error {
  readonly code: EngineTransportCode;
  readonly status: EngineStatus;

  constructor(code: EngineTransportCode, message: string, status: EngineStatus) {
    super(message);
    this.name = "EngineTransportError";
    this.code = code;
    this.status = status;
  }
}

/** The engine is not running, so nothing was asked of it. */
export class EngineUnavailableError extends EngineTransportError {
  constructor(message: string, status: EngineStatus, code: EngineTransportCode = "engine_exited") {
    super(code, message, status);
    this.name = "EngineUnavailableError";
  }
}

export interface EngineOptions {
  /** Called on every state change and on every refusal, for logging. */
  readonly onStatusChange?: (status: EngineStatus) => void;
}

interface PendingCall {
  readonly op: string;
  readonly resolve: (reply: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface CallOptions {
  /** Overrides the configured per-request budget for this call. */
  readonly timeoutMs?: number;
  /** The caller's usefulness deadline; defaults to now + timeoutMs. */
  readonly expiresAtMs?: number;
}

export class EngineClient {
  readonly config: EngineConfig;
  readonly options: EngineOptions;

  state: EngineState = "idle";
  build: string | null = null;
  protocolVersion: number | null = null;
  algorithmVersion: number | null = null;
  capabilities: string[] = [];
  channel: string | null = null;
  sessionNonce: string | null = null;
  pid: number | null = null;
  restarts = 0;
  lastError: string | null = null;
  lastErrorCode: EngineTransportCode | null = null;
  lastStderr: string | null = null;
  lastRefusal: EngineRefusal | null = null;
  lastReplyAt: number | null = null;
  startedAt: number | null = null;
  readyAt: number | null = null;
  nextRestartAt: number | null = null;
  strayReplies = 0;
  deadlineMisses = 0;
  spawnFailed = false;

  child: ChildProcessWithoutNullStreams | null = null;
  pending = new Map<string, PendingCall>();
  buffer: Buffer = Buffer.alloc(0);
  sequence = 0;
  stopRequested = false;
  restartTimer: ReturnType<typeof setTimeout> | null = null;
  handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(config: EngineConfig, options: EngineOptions = {}) {
    this.config = config;
    this.options = options;
  }

  /* ------------------------------------------------------------- lifecycle */

  /** Spawn the core. Idempotent; failures end up in `status()`, not in a throw. */
  start(): void {
    if (this.state === "starting" || this.state === "ready") return;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.stopRequested = false;
    this.restarts = 0;
    this.lastError = null;
    this.nextRestartAt = null;
    this.spawnChild();
  }

  /**
   * Resolve once the handshake has been read. Rejects with the real reason when
   * the core will not run — a caller that needs an engine has to know.
   */
  ready(timeoutMs = this.config.handshakeTimeoutMs): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    if (this.state === "idle") this.start();
    if (this.state === "degraded" && !this.restartTimer) {
      return Promise.reject(new EngineUnavailableError(
        `trellis-engine is degraded${this.lastError ? `: ${this.lastError}` : ""}`,
        this.status(),
        this.lastErrorCode ?? "engine_exited",
      ));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((entry) => entry !== waiter);
        reject(new EngineUnavailableError(
          `no handshake from trellis-engine within ${timeoutMs} ms (state: ${this.state})`,
          this.status(),
          "handshake_timeout",
        ));
      }, Math.max(1, timeoutMs));
      this.readyWaiters.push(waiter);
    });
  }

  /**
   * Ask the core one question. Resolves with the reply frame — including a
   * refusal, which is an answer (`kind: "error"`, or `ok: false`, or
   * `accepted: false`). Rejects only when no reply arrived at all.
   */
  async call<T = Record<string, unknown>>(
    op: string,
    body: Record<string, unknown> = {},
    options: CallOptions = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.config.deadlineMs;
    await this.ready(timeoutMs);

    for (const key of Object.keys(body)) {
      if (ENVELOPE_KEYS.has(key)) {
        throw new TypeError(`engine call body may not set envelope key "${key}"`);
      }
    }

    const requestId = this.nextRequestId();
    const expiresAtMs = options.expiresAtMs ?? Date.now() + Math.floor(timeoutMs);

    // The envelope key order is part of the contract: the core's queue-deadline
    // peek only accepts op/expiresAtMs/protocolVersion/algorithmVersion before
    // `requestId`, and it stops at the first key it does not know.
    // Anything else and the request loses its id.
    const payload: Record<string, unknown> = {
      op,
      expiresAtMs,
      requestId,
      protocolVersion: this.protocolVersion ?? 1,
      algorithmVersion: this.algorithmVersion ?? 1,
    };
    for (const [key, value] of Object.entries(body)) payload[key] = value;

    const reply = await this.sendFrame(requestId, op, payload, timeoutMs);
    return reply as T;
  }

  /** Stop the child the way the core asks to be stopped: EOF, then signals. */
  async stop(graceMs = 1000): Promise<void> {
    this.stopRequested = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.nextRestartAt = null;
    const child = this.child;
    if (!child) {
      this.setState("stopped");
      return;
    }

    // A child that failed to spawn emits `error` and `close` and may never emit
    // `exit`, so the wait is bounded: a stop must not be able to hang a server
    // shutdown on a process that was never there.
    let settle = () => {};
    const exited = new Promise<void>((resolve) => {
      settle = resolve;
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
    });
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    const grace = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }, graceMs);
    const hardStop = setTimeout(() => settle(), graceMs + 250);
    try {
      await exited;
    } finally {
      clearTimeout(grace);
      clearTimeout(hardStop);
    }
    this.child = null;
    this.pid = null;
    this.setState("stopped");
  }

  status(): EngineStatus {
    return {
      state: this.state,
      build: this.build,
      protocolVersion: this.protocolVersion,
      algorithmVersion: this.algorithmVersion,
      capabilities: [...this.capabilities],
      channel: this.channel,
      sessionNonce: this.sessionNonce,
      pid: this.pid,
      binary: this.config.binary,
      transport: this.config.transport,
      command: [...this.config.command],
      restarts: this.restarts,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode,
      lastStderr: this.lastStderr,
      lastRefusal: this.lastRefusal,
      lastReplyAt: this.lastReplyAt,
      startedAt: this.startedAt,
      readyAt: this.readyAt,
      nextRestartAt: this.nextRestartAt,
      pending: this.pending.size,
      strayReplies: this.strayReplies,
      deadlineMisses: this.deadlineMisses,
    };
  }

  /* ------------------------------------------------------------------ spawn */

  spawnChild(): void {
    this.setState("starting");
    this.startedAt = Date.now();
    this.spawnFailed = false;
    this.buffer = Buffer.alloc(0);

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.config.command[0] ?? "", this.config.command.slice(1), {
        cwd: this.config.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.fail(`trellis-engine could not be started: ${messageOf(error)}`, "spawn_failed");
      return;
    }

    this.child = child;
    this.pid = child.pid ?? null;

    child.on("error", (error) => {
      // A stale child object (one a restart has already replaced) must not be
      // able to speak for the live one.
      if (this.child !== child) return;
      this.fail(`trellis-engine could not be started (${this.config.command[0]}): ${messageOf(error)}`, "spawn_failed");
    });
    child.on("exit", (code, signal) => {
      if (this.child !== null && this.child !== child) return;
      this.onExit(code, signal);
    });
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => this.onStderr(chunk));
    child.stdin.on("error", (error) => {
      this.lastError = `write to trellis-engine failed: ${messageOf(error)}`;
    });

    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.state !== "starting") return;
      this.fail(
        `trellis-engine wrote no handshake within ${this.config.handshakeTimeoutMs} ms`,
        "handshake_timeout",
      );
      this.killChild();
    }, this.config.handshakeTimeoutMs);
  }

  /**
   * A spawn failure is not a crash: retrying a path that does not exist only
   * produces noise. The engine is reported degraded, with the real errno text,
   * and stays there until `start()` is called again.
   */
  fail(message: string, code: EngineTransportCode): void {
    this.lastError = message;
    this.lastErrorCode = code;
    if (code === "spawn_failed") {
      // A process that never started is not a process we hold: drop the handle
      // so stop() and status() describe reality.
      this.spawnFailed = true;
      this.child = null;
      this.pid = null;
    }
    this.rejectPending(code, message);
    this.rejectWaiters(code, message);
    this.setState("degraded");
  }

  killChild(): void {
    const child = this.child;
    if (!child) return;
    try {
      child.kill();
    } catch {
      // already gone; the exit event still runs
    }
  }

  onExit(code: number | null, signal: string | null): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    this.child = null;
    this.pid = null;

    const how = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
    this.rejectPending("engine_exited", `trellis-engine exited (${how}) before answering`);

    if (this.stopRequested) {
      this.setState("stopped");
      return;
    }
    if (this.spawnFailed) {
      // The spawn itself failed (missing path, no permission): retrying the same
      // command would only repeat the same errno. `lastError` already has it.
      this.setState("degraded");
      return;
    }

    // The budget is for an engine that cannot stay up, not for a few stops
    // spread over months: those would add up and switch the bands off for good.
    if (this.readyAt !== null && this.readyAt >= (this.startedAt ?? 0) && Date.now() - this.readyAt >= STABLE_RUN_MS) {
      this.restarts = 0;
      this.lastError = null;
    }
    this.restarts += 1;
    this.lastError = this.lastError
      ? `${this.lastError}; trellis-engine exited (${how})`
      : `trellis-engine exited (${how})`;
    this.lastErrorCode = "engine_exited";
    if (this.restarts > this.config.maxRestarts) {
      this.lastError = `${this.lastError}; giving up after ${this.config.maxRestarts} restarts`;
      this.setState("degraded");
      return;
    }

    const delay = Math.min(
      this.config.restartBackoffMs * 2 ** (this.restarts - 1),
      30_000,
    );
    this.nextRestartAt = Date.now() + delay;
    this.setState("degraded");
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopRequested) return;
      this.spawnChild();
    }, delay);
  }

  /* ---------------------------------------------------------------- reading */

  onStdout(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > MAX_FRAME_BYTES) {
        // The core never writes one of these; treating it as a boundary means
        // the stream is no longer trustworthy, so the session ends.
        this.fail(`trellis-engine declared a ${length}-byte frame, above the 16 MiB cap`, "protocol_violation");
        this.killChild();
        return;
      }
      if (this.buffer.length < 4 + length) return;

      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);

      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      } catch (error) {
        this.fail(`trellis-engine wrote a frame that is not JSON: ${messageOf(error)}`, "protocol_violation");
        this.killChild();
        return;
      }
      this.onFrame(frame);
    }
  }

  onFrame(frame: Record<string, unknown>): void {
    if (frame.kind === "handshake") {
      this.onHandshake(frame);
      return;
    }

    this.lastReplyAt = Date.now();
    const requestId = typeof frame.requestId === "string" ? frame.requestId : null;
    const pending = requestId ? this.pending.get(requestId) : undefined;

    if (!pending) {
      // A reply nobody is waiting for is a fact about the link, not an answer to
      // anyone's question: count it, keep it, never hand it to a caller.
      this.strayReplies += 1;
      this.lastError = `trellis-engine replied to ${
        requestId ? `unknown requestId "${requestId}"` : "a frame with no requestId"
      }: ${describeReply(frame)}`;
      return;
    }

    this.pending.delete(requestId as string);
    clearTimeout(pending.timer);

    if (isRefusal(frame)) {
      this.lastRefusal = { op: pending.op, reply: frame, at: Date.now() };
      this.options.onStatusChange?.(this.status());
    }
    pending.resolve(frame);
  }

  onHandshake(frame: Record<string, unknown>): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.state !== "starting") {
      this.strayReplies += 1;
      this.lastError = "trellis-engine sent a second handshake";
      return;
    }
    const protocol = frame.protocolVersion;
    const algorithm = frame.algorithmVersion;
    if (typeof protocol !== "number" || typeof algorithm !== "number" || typeof frame.build !== "string") {
      this.fail(
        `trellis-engine's handshake is not one this client understands: ${describeReply(frame)}`,
        "handshake_invalid",
      );
      this.killChild();
      return;
    }

    this.build = frame.build;
    this.protocolVersion = protocol;
    this.algorithmVersion = algorithm;
    this.capabilities = Array.isArray(frame.capabilities) ? frame.capabilities.filter(isString) : [];
    this.channel = typeof frame.channel === "string" ? frame.channel : null;
    this.sessionNonce = typeof frame.sessionNonce === "string" ? frame.sessionNonce : null;
    this.readyAt = Date.now();
    // `lastError` is deliberately not cleared here: it answers "what was the last
    // thing that went wrong", and `state` answers "is it healthy now". A restart
    // that succeeds should still show why it was needed.
    this.setState("ready");

    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const waiter of waiters) waiter.resolve();
  }

  onStderr(chunk: Buffer): void {
    const text = chunk.toString("utf8").trim();
    if (text) this.lastStderr = text.slice(-2000);
  }

  /* ---------------------------------------------------------------- writing */

  nextRequestId(): string {
    this.sequence += 1;
    return `cd-${this.sequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  sendFrame(
    requestId: string,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child || this.state !== "ready" || !child.stdin.writable) {
      return Promise.reject(new EngineUnavailableError(
        `trellis-engine is not ready (state: ${this.state})${this.lastError ? `: ${this.lastError}` : ""}`,
        this.status(),
        this.state === "stopped" ? "engine_stopped" : "engine_exited",
      ));
    }

    const body = Buffer.from(JSON.stringify(payload), "utf8");
    if (body.length > MAX_FRAME_BYTES) {
      return Promise.reject(new EngineTransportError(
        "protocol_violation",
        `request body is ${body.length} bytes, above the 16 MiB frame cap`,
        this.status(),
      ));
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.deadlineMisses += 1;
        reject(new EngineTransportError(
          "deadline_exceeded",
          `trellis-engine did not answer "${op}" within ${timeoutMs} ms (requestId ${requestId})`,
          this.status(),
        ));
      }, Math.max(1, timeoutMs));

      this.pending.set(requestId, { op, resolve, reject, timer });

      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      try {
        child.stdin.write(Buffer.concat([header, body]));
      } catch (error) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(new EngineTransportError(
          "write_failed",
          `could not write to trellis-engine: ${messageOf(error)}`,
          this.status(),
        ));
      }
    });
  }

  rejectPending(code: EngineTransportCode, message: string): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(new EngineTransportError(code, message, this.status()));
    }
  }

  rejectWaiters(code: EngineTransportCode, message: string): void {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const waiter of waiters) {
      waiter.reject(new EngineUnavailableError(message, this.status(), code));
    }
  }

  setState(next: EngineState): void {
    this.state = next;
    if (next === "degraded" || next === "stopped") {
      // The precise cause was already reported by fail()/onExit() when there was
      // one; this is the fallback for a state change with no message of its own.
      this.rejectWaiters(
        next === "stopped" ? "engine_stopped" : "engine_exited",
        `trellis-engine is ${next}${this.lastError ? `: ${this.lastError}` : ""}`,
      );
    }
    this.options.onStatusChange?.(this.status());
  }
}

/* ------------------------------------------------------------------ helpers */

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

/** A refusal is a reply the core sent *as* an answer: error frame, ok:false, or
 * accepted:false. It is recorded so it can be reported, never swallowed. */
function isRefusal(frame: Record<string, unknown>): boolean {
  return frame.kind === "error" || frame.ok === false || frame.accepted === false;
}

function describeReply(frame: Record<string, unknown>): string {
  const code = typeof frame.code === "string" ? frame.code : undefined;
  const detail = typeof frame.detail === "string" ? frame.detail : undefined;
  const reason = typeof frame.reason === "string" ? frame.reason : undefined;
  const message = typeof frame.message === "string" ? frame.message : undefined;
  const parts = [code, reason ? `reason: ${reason}` : undefined, detail ? `detail: ${detail}` : undefined, message]
    .filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" — ") : JSON.stringify(frame).slice(0, 400);
}
