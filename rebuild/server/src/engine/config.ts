/**
 * Where the decision core is, and how to start it.
 *
 * The core is a separate process spoken to over stdio (spec/protocol.md,
 * spec/workerloop.md). Two facts shape this module:
 *
 *   1. The Windows release build is native. A Linux build on Windows runs
 *      through WSL, and the status reports the transport used.
 *   2. A wrong path is a real failure with a real errno, not something to paper
 *      over. Nothing here throws at load time: a missing binary is discovered
 *      when the spawn fails, and reported from `EngineClient.status()`.
 */

import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type EngineTransport = "native" | "wsl";

export interface EngineConfig {
  /** Absolute path to the core, as this host understands it. */
  readonly binary: string;
  /** Flags after the binary, e.g. ["-workers", "1"]. */
  readonly args: readonly string[];
  /** Full argv: program, then every argument. */
  readonly command: readonly string[];
  /** How the binary is reached: directly, or through WSL for a Linux ELF. */
  readonly transport: EngineTransport;
  /** Working directory for the child. */
  readonly cwd: string;
  /** Per-request budget in milliseconds, sent as expiry and enforced locally. */
  readonly deadlineMs: number;
  /** How long the handshake frame may take before the start is a failure. */
  readonly handshakeTimeoutMs: number;
  /** First restart delay; doubles per restart. */
  readonly restartBackoffMs: number;
  /** Restarts allowed before the client settles into `degraded`. */
  readonly maxRestarts: number;
}

const ELF_MAGIC = "7f454c46"; // "\x7fELF": a Linux binary, not runnable on win32.
const DEFAULT_DEADLINE_MS = 5000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;
const DEFAULT_RESTART_BACKOFF_MS = 250;
const DEFAULT_MAX_RESTARTS = 5;

/** Locate the native release build or the existing extensionless developer build. */
export function defaultEngineBinary(): string {
  const base = resolve(dirname(fileURLToPath(import.meta.url)), "../../../engine/currents-engine");
  const windowsBinary = `${base}.exe`;
  return process.platform === "win32" && existsSync(windowsBinary) ? windowsBinary : base;
}

function readMagic(path: string): string | null {
  try {
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(4);
      readSync(fd, head, 0, 4, 0);
      return head.toString("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing or unreadable: not our call to make here. The spawn reports it.
    return null;
  }
}

function toWslPath(winPath: string): string {
  const absolute = resolve(winPath);
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(absolute);
  if (!drive) return absolute.replaceAll("\\", "/");
  return `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll("\\", "/")}`;
}

function envNumber(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number, got ${raw}`);
  }
  return value;
}

function splitArgs(raw: string): string[] {
  const trimmed = raw.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/**
 * Resolve the engine configuration. Environment first, then overrides (which is
 * what tests use), then the defaults above.
 *
 * | Variable                    | Meaning                                    |
 * |-----------------------------|--------------------------------------------|
 * | `CURRENTS_ENGINE_BIN`               | path to the core (default `engine/currents-engine`) |
 * | `CURRENTS_ENGINE_ARGS`              | whitespace-separated flags for the core     |
 * | `CURRENTS_ENGINE_DEADLINE_MS`       | per-request budget                          |
 * | `CURRENTS_ENGINE_HANDSHAKE_MS`      | handshake budget                            |
 * | `CURRENTS_ENGINE_RESTART_BACKOFF_MS`| first restart delay                         |
 * | `CURRENTS_ENGINE_MAX_RESTARTS`      | restarts before giving up                   |
 */
export function loadEngineConfig(overrides: Partial<EngineConfig> = {}): EngineConfig {
  const binary = overrides.binary ?? ((process.env.CURRENTS_ENGINE_BIN ?? "").trim() || defaultEngineBinary());
  const args = overrides.args ? [...overrides.args] : splitArgs(process.env.CURRENTS_ENGINE_ARGS ?? "");

  const transport: EngineTransport =
    overrides.transport ??
    (process.platform === "win32" && readMagic(binary) === ELF_MAGIC ? "wsl" : "native");

  const command =
    overrides.command ??
    (transport === "wsl" ? ["wsl", "-e", toWslPath(binary), ...args] : [binary, ...args]);

  return {
    binary,
    args,
    command,
    transport,
    cwd: overrides.cwd ?? dirname(binary),
    deadlineMs: overrides.deadlineMs ?? envNumber("CURRENTS_ENGINE_DEADLINE_MS", DEFAULT_DEADLINE_MS),
    handshakeTimeoutMs:
      overrides.handshakeTimeoutMs ?? envNumber("CURRENTS_ENGINE_HANDSHAKE_MS", DEFAULT_HANDSHAKE_TIMEOUT_MS),
    restartBackoffMs:
      overrides.restartBackoffMs ?? envNumber("CURRENTS_ENGINE_RESTART_BACKOFF_MS", DEFAULT_RESTART_BACKOFF_MS),
    maxRestarts: overrides.maxRestarts ?? envNumber("CURRENTS_ENGINE_MAX_RESTARTS", DEFAULT_MAX_RESTARTS),
  };
}
