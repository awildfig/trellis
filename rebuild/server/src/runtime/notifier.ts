/**
 * Trade alerts to Discord.
 *
 * One webhook for the whole desk, kept sealed in `alerts.json` beside the data
 * file with the same install secret that seals exchange keys. Only official
 * Discord webhook addresses are accepted, so the desk can never be pointed at
 * another server. Sending never throws and never blocks a bot: a failed alert
 * is noted and dropped.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installSecret, openCredential, sealCredential } from "../state/account-store.ts";

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/** Why a Discord webhook address is refused, or null when it is fine. */
export function webhookProblem(raw: string): string | null {
  const value = raw.trim();
  if (!value) return "Enter a Discord webhook address.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "That is not a web address. Copy the webhook address from Discord.";
  }
  const host = url.hostname.toLowerCase();
  const official = ["discord.com", "www.discord.com", "canary.discord.com", "ptb.discord.com", "discordapp.com", "www.discordapp.com"].includes(host);
  if (url.protocol !== "https:" || !official || url.username || url.password || url.hash) {
    return "Use the webhook address Discord gives you; it starts with https://discord.com/api/webhooks/.";
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "api" || parts[1] !== "webhooks" || !/^[0-9]{5,32}$/.test(parts[2] ?? "") || !/^[A-Za-z0-9._-]{20,256}$/.test(parts[3] ?? "")) {
    return "The address is incomplete. It should look like https://discord.com/api/webhooks/<numbers>/<long code>.";
  }
  return null;
}

export interface Notifier {
  /** Whether a webhook is saved, and when. The address itself is never read back. */
  status(): { configured: boolean; savedAt: number | null; lastSentAt: number | null; lastError: string | null };
  /** Save a webhook address, or clear it with an empty string. Throws with a plain sentence when it cannot. */
  save(url: string): void;
  send(text: string): Promise<{ ok: boolean; error?: string }>;
}

const notifiers = new Map<string, Notifier>();

export function notifierFor(dataFile: string, options: { fetch?: Fetch; secret?: () => string } = {}): Notifier {
  const directory = dirname(dataFile);
  const file = join(directory, "alerts.json");
  const cacheKey = options.fetch ? "" : file;
  const known = cacheKey ? notifiers.get(cacheKey) : undefined;
  if (known) return known;
  const secret = options.secret ?? (() => (process.env.TRELLIS_SECRET ?? "").trim() || installSecret(directory));
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  let lastSentAt: number | null = null;
  let lastError: string | null = null;

  const read = (): { salt: string; webhook: { iv: string; tag: string; data: string }; savedAt: number } | null => {
    try {
      if (!existsSync(file)) return null;
      const value = JSON.parse(readFileSync(file, "utf8"));
      return value && value.webhook && value.salt ? value : null;
    } catch {
      return null;
    }
  };
  const address = (): string | null => {
    const saved = read();
    if (!saved) return null;
    try {
      return openCredential(secret(), saved.salt, saved.webhook);
    } catch {
      lastError = "The saved webhook could not be opened. Save it again.";
      return null;
    }
  };

  const notifier: Notifier = {
    status() {
      const saved = read();
      return { configured: Boolean(saved), savedAt: saved?.savedAt ?? null, lastSentAt, lastError };
    },
    save(url) {
      const value = url.trim();
      if (!value) {
        writeFileSync(file, "{}\n", { mode: 0o600 });
        lastError = null;
        return;
      }
      const problem = webhookProblem(value);
      if (problem) throw new Error(problem);
      const key = secret();
      if (!key) throw new Error("This install has no key to lock the webhook with, so it was not saved.");
      const salt = randomBytes(16).toString("hex");
      const next = `${file}.tmp`;
      writeFileSync(next, JSON.stringify({ salt, webhook: sealCredential(key, salt, value), savedAt: Date.now() }) + "\n", { mode: 0o600 });
      renameSync(next, file);
      lastError = null;
    },
    async send(text) {
      const url = address();
      if (!url) return { ok: false, error: lastError ?? "No Discord webhook is saved yet." };
      try {
        const answer = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: String(text).slice(0, 1800), allowed_mentions: { parse: [] } }),
          signal: AbortSignal.timeout(8000),
        });
        if (!answer.ok) {
          lastError = answer.status === 404 || answer.status === 401
            ? "Discord says this webhook no longer exists. Make a new one in Discord and save it here."
            : `Discord did not accept the alert (it answered ${answer.status}).`;
          return { ok: false, error: lastError };
        }
        lastSentAt = Date.now();
        lastError = null;
        return { ok: true };
      } catch {
        lastError = "Discord could not be reached from this computer.";
        return { ok: false, error: lastError };
      }
    },
  };
  if (cacheKey) notifiers.set(cacheKey, notifier);
  return notifier;
}
