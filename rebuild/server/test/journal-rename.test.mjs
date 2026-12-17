import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const serverRoot = fileURLToPath(new URL("../", import.meta.url));
const childScript = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { join, resolve } from "node:path";
  import { pathToFileURL } from "node:url";

  Object.defineProperty(process, "platform", { value: process.env.CURRENTS_PLATFORM });
  const root = process.env.CURRENTS_ROOT;
  let mode = process.env.CURRENTS_MODE;
  const dataFile = join(root, "config.json");
  const journal = join(root, "pending-submits.json");
  const peer = { slot: "peer", clientId: "peer-client", symbol: "PAPERUSDT", kind: "en", at: 1 };
  fs.writeFileSync(journal, JSON.stringify({ submits: { peer } }));
  const trace = [];
  let attempts = 0;
  const { renameSync: rename } = fs;
  fs.renameSync = (from, to) => {
    if (to !== journal) return rename(from, to);
    const staged = fs.readFileSync(from, "utf8");
    const disk = fs.readFileSync(to, "utf8");
    let status = "ok";
    if (mode === "transient" && attempts++ === 0) status = "EPERM";
    else if (mode === "exhausted") status = "EPERM";
    else if (mode === "ebusy") status = "EBUSY";
    else if (mode === "eio") status = "EIO";
    trace.push({ from, to, staged, disk, status });
    if (status !== "ok") throw Object.assign(new Error("injected " + status), { code: status, syscall: "rename" });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  const { holdSubmit, releaseSubmit, heldSubmit } = await import(pathToFileURL(resolve("src/execution/holds.ts")));
  const entry = { slot: "target", clientId: "target-client", symbol: "PAPERUSDT", kind: "en", at: 2 };
  const leftovers = () => fs.readdirSync(root).filter((name) => name.endsWith(".tmp"));
  const bytes = () => fs.readFileSync(journal, "utf8");
  const initial = bytes();
  let owner = null, error = null;
  const run = (phase) => {
    error = null;
    try {
      if (phase === "hold") owner = holdSubmit(dataFile, entry);
      else if (phase === "release") releaseSubmit(dataFile, owner);
      else if (phase === "held") return heldSubmit(dataFile, entry.slot) ? "held" : "absent";
    } catch (caught) {
      error = caught.message;
    }
    return { error, trace: trace.splice(0), bytes: bytes(), leftovers: leftovers() };
  };
  const first = run("hold");
  const retainedPeer = JSON.parse(first.bytes).submits.peer;
  let recovered = null, blockedAtRelease = null, afterRelease = null;
  if (process.env.CURRENTS_MODE === "transient") {
    const state = run("held");
    const released = run("release");
    recovered = { held: state, released, final: bytes(), owner, peer: JSON.parse(bytes()).submits.peer };
  } else if (process.env.CURRENTS_MODE === "exhausted") {
    mode = "clean";
    const retried = run("hold");
    const state = run("held");
    mode = "exhausted";
    const failedRelease = run("release");
    const stillHeld = run("held");
    mode = "clean";
    const cleanRelease = run("release");
    blockedAtRelease = { failedRelease, stillHeld };
    recovered = { retried, state, cleanRelease, final: bytes(), initial, owner, peer: retainedPeer };
  }
  process.stdout.write(JSON.stringify({ initial, first, retainedPeer, recovered, blockedAtRelease, leftovers: leftovers(), owner, held: run("held") }));
`;

function runCase(t, platform, mode) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-journal-rename-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", childScript], {
    cwd: serverRoot,
    env: { ...process.env, CURRENTS_PLATFORM: platform, CURRENTS_MODE: mode, CURRENTS_ROOT: root },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

function assertAttempts(trace, statuses, initial) {
  assert.deepEqual(trace.map(({ status }) => status), statuses);
  const first = trace[0];
  for (const attempt of trace) {
    assert.equal(attempt.from, first.from);
    assert.equal(attempt.to, first.to);
    assert.match(attempt.from, /pending-submits\.json\.[0-9a-f-]+\.tmp$/);
  }
  if (initial !== undefined) for (const attempt of trace.slice(0, -1)) assert.equal(attempt.disk, initial);
}

test("Windows transient journal rename EPERM retries the same staged file and preserves the peer", (t) => {
  const result = runCase(t, "win32", "transient");
  assertAttempts(result.first.trace, ["EPERM", "ok"]);
  const [failed, saved] = result.first.trace;
  assert.equal(failed.disk, result.initial);
  assert.equal(saved.disk, result.initial);
  assert.equal(saved.staged, failed.staged);
  assert.equal(result.first.error, null);
  assert.deepEqual(result.first.leftovers, []);
  assert.deepEqual(result.retainedPeer.clientId, "peer-client");
  const stored = JSON.parse(result.first.bytes).submits;
  assert.equal(stored.target.token, JSON.parse(saved.staged).submits.target.token);
  assert.equal(stored.target.clientId, "target-client");
  assert.equal(result.recovered.held, "held");
  assertAttempts(result.recovered.released.trace, ["ok"]);
  assert.deepEqual(result.recovered.released.leftovers, []);
  assert.equal(result.recovered.released.error, null);
  assert.deepEqual(JSON.parse(result.recovered.final).submits, { peer: result.retainedPeer });
  assert.deepEqual(result.recovered.released.trace[0].disk, result.first.bytes);
  assert.deepEqual(result.leftovers, []);
});

test("Windows exhausted journal rename EPERM keeps the old bytes, cleans staging and recovers on a clean call", (t) => {
  const result = runCase(t, "win32", "exhausted");
  assertAttempts(result.first.trace, ["EPERM", "EPERM", "EPERM", "EPERM"], result.initial);
  assert.match(result.first.error, /could not be saved and verified: injected EPERM/);
  assert.equal(result.first.bytes, result.initial);
  assert.equal(result.first.trace[0].staged, result.first.trace[3].staged);
  assert.deepEqual(result.first.leftovers, []);
  assertAttempts(result.recovered.retried.trace, ["ok"]);
  assert.equal(result.recovered.retried.error, null);
  assert.equal(result.recovered.retried.trace[0].disk, result.initial);
  assert.equal(result.recovered.state, "held");
  assertAttempts(result.blockedAtRelease.failedRelease.trace, ["EPERM", "EPERM", "EPERM", "EPERM"], result.recovered.retried.bytes);
  assert.match(result.blockedAtRelease.failedRelease.error, /could not be saved and verified: injected EPERM/);
  assert.equal(result.blockedAtRelease.failedRelease.bytes, result.recovered.retried.bytes);
  assert.deepEqual(result.blockedAtRelease.failedRelease.leftovers, []);
  assert.equal(result.blockedAtRelease.stillHeld, "held");
  assertAttempts(result.recovered.cleanRelease.trace, ["ok"]);
  assert.equal(result.recovered.cleanRelease.error, null);
  assert.deepEqual(JSON.parse(result.recovered.final).submits, { peer: result.recovered.peer });
  assert.deepEqual(result.leftovers, []);
});

for (const mode of ["ebusy", "eio"]) {
  test(`Windows journal rename ${mode.toUpperCase()} is not retried`, (t) => {
    const result = runCase(t, "win32", mode);
    assertAttempts(result.first.trace, [mode === "ebusy" ? "EBUSY" : "EIO"], result.initial);
    assert.equal(result.first.bytes, result.initial);
    assert.match(result.first.error, new RegExp("could not be saved and verified: injected " + (mode === "ebusy" ? "EBUSY" : "EIO")));
    assert.deepEqual(result.first.leftovers, []);
    assert.equal(result.held, "absent");
  });
}

test("non-Windows journal rename EPERM keeps the original single attempt", (t) => {
  const result = runCase(t, "linux", "transient");
  assertAttempts(result.first.trace, ["EPERM"], result.initial);
  assert.equal(result.first.bytes, result.initial);
  assert.match(result.first.error, /could not be saved and verified: injected EPERM/);
  assert.deepEqual(result.first.leftovers, []);
  assert.equal(result.held, "absent");
});
