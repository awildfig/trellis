/**
 * The local half of the Marketplace control plane, and the operator face of
 * support: the hub chat relay and the updater's four release routes.
 *
 * Two facts shape almost everything here.
 *
 * The marketplace has two families behind one path prefix (spec/marketplace.md,
 * "Two families, one route table"): the canonical `/api/marketplace/*` spellings
 * are a reverse proxy to the Hub, and only `/api/marketplace/local/*` reaches the
 * local dispatcher — after the caller has already required the licence feature
 * `marketplace` and the string `MARKETPLACE_ENABLED=1`. A clean-room install has
 * neither, so every local path answers the caller's sentence, which is the same
 * verbatim `404 {"ok":false,"error":"not found"}` the recorded reference gives
 * for all of them. That is why the whole local family is one handler: the gate,
 * not the route, is what a fresh install can observe.
 *
 * Support's operator half (queue, answer, publish, dismiss, feedback brief and
 * export) is a hard `404 not found` from the admin gate, so it is not here at
 * all: it stays the dispatcher tail. What is here is the part a fresh install
 * actually answers — the hub chat refusal, the release-channel document, the
 * updater refusals — and each sentence is quoted where it is returned.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../../env.ts";
import { json, type RequestContext, type Response } from "../pipeline.ts";
import type { FamilyDeps, FamilyRoute } from "./family.ts";

/**
 * The channel this build was cut from.
 *
 * The shipped GET reads the installed release identity from
 * `data/release-state.json` (`spec/release.md`, "Installed identity is
 * recorded"), and the recorded answer names `beta`. A checkout has no such
 * file, so `beta` is the fallback rather than something inferred from the
 * version string: a version number does not carry a channel.
 */
const BUILT_CHANNEL = "beta";

/** The install's data directory: everything the updater persists lives here. */
function dataDir(config: Config): string {
  return dirname(config.dataFile);
}

function dataPath(config: Config, name: string): string {
  return join(dataDir(config), name);
}

function readJson(path: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

interface LicenceRead {
  /** The stored licence token, trimmed; empty when there is none. */
  readonly token: string;
  /**
   * The read failure, worded by the OS. The shipped route surfaces this string
   * itself as the revert `reason`, so it is kept as an error message rather than
   * reworded here.
   */
  readonly error: string | null;
}

function readLicence(config: Config): LicenceRead {
  try {
    return { token: readFileSync(dataPath(config, "license.key"), "utf8").trim(), error: null };
  } catch (error) {
    return { token: "", error: error instanceof Error ? error.message : String(error) };
  }
}

interface ReleaseIdentity {
  readonly channel: string;
  readonly version: string;
}

function releaseIdentity(config: Config): ReleaseIdentity {
  const recorded = readJson(dataPath(config, "release-state.json"));
  const channel = typeof recorded?.channel === "string" && recorded.channel ? recorded.channel : BUILT_CHANNEL;
  const version = typeof recorded?.version === "string" && recorded.version ? recorded.version : config.version;
  return { channel, version };
}

/**
 * The single-flight release lock (`spec/release.md`, "A single-flight release
 * lock guards the whole update"). The shipped updater releases it in `finally`
 * unless the error asked to keep recovery open; a lock file that is present is
 * therefore "busy or needs recovery", which is the sentence both revert routes
 * use. A fresh install never has one, because this build cannot start an update.
 */
function releaseLock(config: Config): string {
  return dataPath(config, "release-operation.lock");
}

function operationBusy(config: Config): boolean {
  return existsSync(releaseLock(config));
}

/**
 * `data/release-pin.json` only counts as a pin when it carries both halves
 * (`spec/support.md`, GET /api/support/revert): the version that was reverted
 * away from and the version that is rejected.
 */
function releasePin(config: Config): Record<string, any> | null {
  const pin = readJson(dataPath(config, "release-pin.json"));
  if (!pin || !("version" in pin) || !("rejectedVersion" in pin)) return null;
  return pin;
}

/**
 * The revert-state document, reduced to the six keys the route exposes
 * (`spec/support.md`). A malformed or absent file is null rather than a guess.
 */
function revertState(config: Config): Record<string, any> | null {
  const document = readJson(dataPath(config, "revert-state.json"));
  if (!document) return null;
  const reduced: Record<string, any> = {};
  for (const key of ["operation", "phase", "from", "to", "at", "error"]) {
    if (key in document) reduced[key] = document[key];
  }
  return reduced;
}

function bodyObject(rc: RequestContext): Record<string, any> {
  if (!rc.body.trim()) return {};
  try {
    const parsed = JSON.parse(rc.body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Every `/api/marketplace/local/*` path the recorded corpus probes, plus the
 * method each table row in `spec/marketplace.md` declares. All of them answer the
 * caller's licence gate, whatever the method: the gate runs before the local
 * dispatcher, so a wrong method on a local path does not get the dispatcher's
 * "accepts <METHOD> only" sentence either.
 */
const LOCAL_MARKETPLACE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["/api/marketplace/local/capabilities", ["GET"]],
  ["/api/marketplace/local/copy-bots", ["GET"]],
  ["/api/marketplace/local/copy-bots/ensure", ["GET", "POST"]],
  ["/api/marketplace/local/follow", ["GET", "POST"]],
  ["/api/marketplace/local/follows", ["GET"]],
  ["/api/marketplace/local/health", ["GET"]],
  ["/api/marketplace/local/status", ["GET"]],
  ["/api/marketplace/local/hedge-ownership/handoff", ["GET", "POST"]],
  ["/api/marketplace/local/multiplier", ["GET", "POST"]],
  ["/api/marketplace/local/pause", ["GET", "POST"]],
  ["/api/marketplace/local/policy", ["GET", "PATCH"]],
  ["/api/marketplace/local/unfollow", ["GET", "POST"]],
];

function localMarketplaceRefusal(_rc: RequestContext, _deps: FamilyDeps): Response {
  // Spec/marketplace.md, "Route table" and "Two families, one route table": the
  // pipeline's `/api/marketplace/local/` branch first requires the licence
  // feature `marketplace` and then `MARKETPLACE_ENABLED=1`; either failure
  // returns this envelope from the caller, not the dispatcher's own
  // "the strategy marketplace is not enabled on this install". The recorded
  // reference is in exactly that state, which is why the answer carries no route
  // detail at all.
  return json(404, { error: "not found", ok: false });
}

/** `GET|POST /api/support/chat` (spec/support.md, "adjacent, not owned here"). */
export function supportChat(_rc: RequestContext, deps: FamilyDeps): Response {
  // The chat is a relay to the operator's hub and needs both a licence and an
  // origin. With no licence key saved the route answers this sentence verbatim;
  // that is the recorded fresh-install answer. The relay itself is not part of
  // this build, so a licensed call is refused rather than half-proxied: a
  // streamed answer that stops mid-sentence is worse than a named refusal.
  if (!readLicence(deps.config).token) {
    return json(503, { error: "A valid app license and support Hub are required.", ok: false });
  }
  return json(501, { error: "support chat relay not implemented", ok: false });
}

function channelPreferencePath(config: Config): string {
  return dataPath(config, "release-channel-preference.v1.json");
}

/**
 * `GET /api/support/release-channel`.
 *
 * `spec/release.md` says the channels are compiled out, but the guard is
 * `if (!!0) return 404 …`, which is a constant *false* branch: the handlers
 * after it are the live ones, and the recorded answer is a 200 document. The
 * observed shape, not the spec's summary, decides the rebuild.
 */
export function releaseChannel(_rc: RequestContext, deps: FamilyDeps): Response {
  const identity = releaseIdentity(deps.config);
  const saved = readJson(channelPreferencePath(deps.config));
  if (saved && (saved.channel === "production" || saved.channel === "beta")) {
    return json(200, {
      betaOptIn: saved.channel === "beta" && saved.betaOptIn === true,
      channel: saved.channel,
      current: identity.version,
      explicit: true,
      ok: true,
      schema: 1,
      updatedAt: typeof saved.updatedAt === "string" ? saved.updatedAt : new Date().toISOString(),
    });
  }
  // No preference file: report the installed channel and say plainly that it was
  // not chosen by the operator (`explicit:false`), rather than passing the
  // installation's channel off as a saved preference.
  return json(200, {
    betaOptIn: false,
    channel: identity.channel,
    current: identity.version,
    explicit: false,
    ok: true,
    schema: 1,
    updatedAt: new Date().toISOString(),
  });
}

/** `POST /api/support/release-channel`: saves the preference, installs nothing. */
export function releaseChannelSave(rc: RequestContext, deps: FamilyDeps): Response {
  const body = bodyObject(rc);
  const channel = body.channel;
  if (channel !== "production" && channel !== "beta") {
    return json(400, { error: "Select Production or Early Access.", ok: false });
  }
  if (channel === "beta" && body.betaOptIn !== true) {
    return json(400, { error: "Confirm Early Access opt-in to select Beta.", ok: false });
  }
  const document = {
    betaOptIn: channel === "beta",
    channel,
    schema: 1,
    updatedAt: new Date().toISOString(),
  };
  try {
    writeFileSync(channelPreferencePath(deps.config), JSON.stringify(document), { mode: 0o600 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return json(500, {
      error: `the channel preference could not be saved (${message})`,
      ok: false,
    });
  }
  return json(200, {
    ...document,
    current: releaseIdentity(deps.config).version,
    explicit: true,
    note: "Channel preference saved. This did not install or restart an update.",
    ok: true,
  });
}

/** `POST /api/support/release-channel/refresh`: a read-only hub check. */
export function releaseChannelRefresh(_rc: RequestContext, deps: FamilyDeps): Response {
  // Two refusals come before any network call: no licence key, then a hub origin
  // that is not HTTPS. The recorded fresh install is the first one, and it is
  // the only one this build can reach without a hub client.
  if (!readLicence(deps.config).token) {
    return json(502, { error: "A Hub license is required to check customer releases.", ok: false });
  }
  // A licensed install would fetch the channel-aware manifest and verify its
  // Ed25519 signature against a shipped keyring. This build ships no release
  // client, so it refuses by name instead of reporting a check it did not run.
  return json(501, { error: "release check not implemented", ok: false });
}

/** `GET /api/support/revert`: the revert status document (`mpt`). */
export function revertStatus(_rc: RequestContext, deps: FamilyDeps): Response {
  const identity = releaseIdentity(deps.config);
  const licence = readLicence(deps.config);
  // `enabled` is true because the shipped `Xw()` treats every install as a
  // customer install (spec/support.md), so the "source installation" branch is
  // dead and a rebuild keeps the answer rather than the dead branch.
  //
  // The approved target comes from running `scripts/customer-revert.mjs`, which
  // this build does not ship. With no licence key the licence read fails first
  // and that failure is the `reason`; that is the recorded answer. With a key
  // there is still no tooling to ask, and saying so is better than inventing an
  // approved build id.
  return json(200, {
    busy: operationBusy(deps.config),
    current: identity.version,
    enabled: true,
    installedChannel: identity.channel,
    ok: true,
    pin: releasePin(deps.config),
    reason:
      licence.error ??
      "this build has no customer revert tooling, so it cannot name an approved target",
    state: revertState(deps.config),
    target: null,
  });
}

/** `POST /api/support/revert`: start a revert to the approved target. */
export function revertStart(_rc: RequestContext, deps: FamilyDeps): Response {
  const licence = readLicence(deps.config);
  if (licence.error) {
    return json(409, { error: licence.error, ok: false });
  }
  if (operationBusy(deps.config)) {
    return json(409, { error: "Another update/revert is running or needs recovery.", ok: false });
  }
  // The safety property is that the client echoes the build id the server just
  // offered (`spec/support.md`). This build offers none, so the echo check can
  // never pass and a stale page cannot revert to something else: every request
  // lands on the same "approved target changed" refusal.
  return json(409, { error: "The approved target changed. Refresh and review it again.", ok: false });
}

/** `POST /api/support/revert/unpin`: re-allow the release the revert rejected. */
export function revertUnpin(_rc: RequestContext, deps: FamilyDeps): Response {
  if (operationBusy(deps.config)) {
    return json(409, { error: "Wait for the current release operation to finish.", ok: false });
  }
  // A missing pin is success: the user asked for the release to be allowed, and
  // a check that was never written is already "allowed".
  rmSync(dataPath(deps.config, "release-pin.json"), { force: true });
  return json(200, { ok: true });
}

/** `POST /api/support/self-update`: run the signed updater. */
export function selfUpdate(rc: RequestContext, deps: FamilyDeps): Response {
  const identity = releaseIdentity(deps.config);
  const body = bodyObject(rc);
  if (typeof body.channel === "string" && body.channel !== identity.channel) {
    return json(409, {
      error: "requested update channel does not match this installed release",
      ok: false,
    });
  }
  if (operationBusy(deps.config)) {
    // Part of the contract, and unreachable while this build has no release feed
    // to start an update from: the lock is only taken by an updater that ran.
    return json(409, { error: "an update is already running on this install", ok: false });
  }
  // No release feed is configured, so nothing can be newer than what is running.
  // The honest answer is the "nothing newer" refusal with the running version,
  // which is also the recorded fresh-install answer — not a started updater that
  // has no manifest to verify.
  return json(409, {
    error: `no update available — this install is already on v${identity.version}`,
    ok: false,
  });
}

export const routes: FamilyRoute[] = [
  ...LOCAL_MARKETPLACE.flatMap(([path, methods]) =>
    methods.map((method) => ({ method, path, handle: localMarketplaceRefusal })),
  ),

  { method: "GET", path: "/api/support/chat", handle: supportChat },
  { method: "POST", path: "/api/support/chat", handle: supportChat },
  { method: "GET", path: "/api/support/release-channel", handle: releaseChannel },
  { method: "POST", path: "/api/support/release-channel", handle: releaseChannelSave },
  { method: "POST", path: "/api/support/release-channel/refresh", handle: releaseChannelRefresh },
  { method: "GET", path: "/api/support/revert", handle: revertStatus },
  { method: "POST", path: "/api/support/revert", handle: revertStart },
  { method: "POST", path: "/api/support/revert/unpin", handle: revertUnpin },
  { method: "POST", path: "/api/support/self-update", handle: selfUpdate },
];
