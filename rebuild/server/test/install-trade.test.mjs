/**
 * G6: the artifact, not the source tree.
 *
 * Every other test in this directory runs the code where it is written. This one
 * runs what an operator actually gets: the archive from `dist/`, expanded,
 * installed by the platform's own installer, started by its own launcher, and
 * traded through the fake venue. If the archive is missing a file the source
 * tree has, this test is the one that notices.
 *
 * Both platforms are covered, because "one installer" is a claim about two
 * installers: `install.ps1` on Windows and `install.sh` on Linux. A platform with
 * no archive in `dist/` says so and skips rather than passing quietly.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { DEFAULT_CREDENTIALS, startFakeVenue } from "../../../harness/fake-venue/server.mjs";
import { AccountStore, sealCredential } from "../src/state/account-store.ts";
import { loadSettings, saveSettings, seedSettings } from "../src/state/store.ts";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const DIST = join(REPO, "dist");
const SECRET = "g6-install-secret";
const IS_WIN = process.platform === "win32";
const ARCHIVE_SUFFIX = IS_WIN ? "win-x64.zip" : "linux-x64.tar.gz";

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function powershell(args, cwd = REPO) {
  return spawnSync("powershell", ["-ExecutionPolicy", "Bypass", "-NoProfile", ...args], {
    cwd,
    encoding: "utf8",
  });
}

/** Run the platform's installer, so the test drives the same file an operator does. */
function installer(extracted, args) {
  if (IS_WIN) return powershell(["-File", join(extracted, "install.ps1"), ...args], extracted);
  return spawnSync("bash", [join(extracted, "install.sh"), ...args], { cwd: extracted, encoding: "utf8" });
}

/** Expand the archive with the platform's own tool, not a dependency. */
function expand(archive, dest) {
  if (IS_WIN) {
    return powershell(["-Command", `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${dest}' -Force`]);
  }
  return spawnSync("tar", ["-xzf", archive, "-C", dest], { encoding: "utf8" });
}

function archivePath() {
  if (!existsSync(DIST)) return null;
  const name = readdirSync(DIST).find((file) => file.endsWith(ARCHIVE_SUFFIX));
  return name ? join(DIST, name) : null;
}

async function waitForHealth(base, child, logs) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`installed server exited (${child.exitCode})\n${logs.join("")}`);
    try {
      const answer = await fetch(`${base}/api/health`);
      if (answer.status === 200) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(`installed server did not answer /api/health\n${logs.join("")}`);
}

test("the release archive installs, talks to a venue, and uninstalls", async (t) => {
  let archive = archivePath();
  if (!archive && IS_WIN) {
    const built = powershell(["-File", join(REPO, "rebuild", "release.ps1")]);
    assert.equal(built.status, 0, `release.ps1 failed\n${built.stdout}\n${built.stderr}`);
    archive = archivePath();
  }
  if (!archive) {
    // Staging the archive needs PowerShell (`rebuild/release.ps1`), so a Linux
    // runner with no artifact has nothing to install. Say that rather than
    // passing: the installer is proven on the platform that can build the file.
    t.skip(`no ${ARCHIVE_SUFFIX} in dist; staging it needs PowerShell (rebuild/release.ps1)`);
    return;
  }
  assert.ok(archive, "the release archive must exist after staging it");
  console.log(`  archive: ${archive}`);

  const venue = await startFakeVenue();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cd-g6-")));
  const extracted = join(root, "archive");
  const prefix = join(root, "prefix");
  mkdirSync(extracted, { recursive: true });

  t.after(() => {
    try {
      installer(extracted, IS_WIN ? ["-Uninstall", "-Prefix", prefix] : ["--uninstall", "--prefix", prefix]);
    } catch {
      // Best effort: the assertion below says whether the files went.
    }
    try {
      venue.close();
    } catch {
      // Already closed.
    }
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Expand what an operator downloads.
  const expanded = expand(archive, extracted);
  assert.equal(expanded.status, 0, `expanding the archive failed\n${expanded.stdout}\n${expanded.stderr}`);
  const installerFile = IS_WIN ? "install.ps1" : "install.sh";
  assert.ok(existsSync(join(extracted, installerFile)), `the archive carries ${installerFile}`);
  assert.ok(existsSync(join(extracted, "server", "src", "server.ts")), "the archive carries the server");

  // 2. Install it, without a service: a test must not leave one behind.
  const port = await freePort();
  const installed = installer(
    extracted,
    IS_WIN ? ["-Prefix", prefix, "-Port", String(port), "-NoTask"] : ["--prefix", prefix, "--port", String(port), "--no-service"],
  );
  assert.equal(installed.status, 0, `${installerFile} failed\n${installed.stdout}\n${installed.stderr}`);
  const launcher = join(prefix, "app", IS_WIN ? "run.cmd" : "src");
  assert.ok(existsSync(launcher), "the installer writes the app tree where it says it does");
  console.log(`  installed to ${prefix} on port ${port}`);

  // 3. One sealed account, so the ticket routes have somewhere to send an order.
  const dataDir = join(prefix, "data");
  mkdirSync(dataDir, { recursive: true });
  const accountsFile = join(dataDir, "accounts.json");
  const dataFile = join(dataDir, "state.json");
  const settings = seedSettings();
  settings.botOrder = { "env:futures": ["bot6", "bot1"] };
  saveSettings(dataFile, settings);
  const salt = "g6saltg6saltg6saltg6saltg6saltg6sa";
  new AccountStore({ path: accountsFile, secret: SECRET }).write({
    salt,
    activeId: "env",
    accounts: [
      {
        id: "env",
        exchange: "binance",
        label: "Fake binance",
        markets: ["futures"],
        apiKeyEnc: sealCredential(SECRET, salt, DEFAULT_CREDENTIALS.apiKey),
        apiSecretEnc: sealCredential(SECRET, salt, DEFAULT_CREDENTIALS.apiSecret),
        apiPassphraseEnc: sealCredential(SECRET, salt, DEFAULT_CREDENTIALS.passphrase),
      },
    ],
  });

  // 4. Start the installed build the way its own installer starts it.
  const logs = [];
  const appDir = join(prefix, "app");
  const startCommand = IS_WIN
    ? ["cmd.exe", ["/c", join(appDir, "run.cmd")]]
    : [process.execPath, ["--experimental-strip-types", join(appDir, "src", "server.ts")]];
  const child = spawn(startCommand[0], startCommand[1], {
    cwd: appDir,
    env: {
      ...process.env,
      CURRENTS_DATA: dataFile,
      CURRENTS_ACCOUNTS: accountsFile,
      CURRENTS_SECRET: SECRET,
      CURRENTS_BINANCE_REST: venue.url,
      CURRENTS_BITGET_REST: venue.url,
      CURRENTS_BITUNIX_REST: venue.url,
      CURRENTS_WEEX_REST: venue.url,
      CURRENTS_BLOFIN_REST: venue.url,
      CURRENTS_ASTER_REST: venue.url,
      CURRENTS_ORDER_TIMEOUT_MS: "2000",
      ...(IS_WIN
        ? {}
        : {
            PORT: String(port),
            HOST: "127.0.0.1",
            // install.sh puts the core inside the app tree and points the unit
            // at it; started by hand, the same path has to be named.
            CURRENTS_ENGINE_BIN: join(appDir, "engine"),
            CURRENTS_ENGINE_MAX_RESTARTS: "0",
          }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  const base = `http://127.0.0.1:${port}`;
  t.after(() => child.kill());

  await waitForHealth(base, child, logs);
  console.log("  installed server answered /api/health");

  const post = async (path, body) => {
    const answer = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await answer.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: answer.status, json, text };
  };

  const savedOrder = await fetch(`${base}/api/bots/order?ctx=env:futures`);
  assert.equal(savedOrder.status, 200);
  assert.deepEqual(await savedOrder.json(), { ok: true, ctx: "env:futures", order: ["bot6", "bot1"] });
  const reordered = await post("/api/bots/order", { ctx: "env:futures", order: ["bot1", "unknown", "bot6"] });
  assert.equal(reordered.status, 200, reordered.text);
  assert.deepEqual(reordered.json.order, ["bot1", "bot6"]);
  assert.deepEqual(loadSettings(dataFile).settings.botOrder, { "env:futures": ["bot1", "bot6"] });

  // 5. Trade through it: plan, place, reconcile against the venue's ledger.
  const order = { ctx: "env:futures", symbol: "BTCUSDT", side: "buy", positionSide: "long", type: "market", qty: 0.2 };
  const plan = await post("/api/terminal/order/plan", order);
  assert.equal(plan.status, 200, plan.text);
  assert.equal(plan.json.ok, true, plan.text);
  assert.equal(plan.json.plan.venue, "binance");
  assert.equal(plan.json.plan.qty, 0.2);

  const before = venue.state.orders.size;
  const sent = await post("/api/terminal/order", {
    ...order,
    confirmQty: plan.json.plan.qty,
    clientId: plan.json.plan.clientId,
  });
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.json.ok, true, sent.text);
  assert.ok(sent.json.orderId, "the installed build must return the venue's order id");
  assert.equal(venue.state.orders.size, before + 1, "exactly one order reached the venue");
  const placed = venue.state.orders.get(sent.json.orderId);
  assert.ok(placed, "the acknowledged id is in the venue's ledger");
  assert.equal(placed.received.query.quantity, plan.json.plan.wireQty);
  assert.equal(sent.json.order.status, "filled");
  assert.equal(sent.json.position.side, "long");
  console.log(`  order ${sent.json.orderId} filled ${sent.json.order.filledBase} @ ${sent.json.order.avgPrice}`);

  // 6. Uninstall: the app goes, the data stays.
  child.kill();
  const removed = installer(
    extracted,
    IS_WIN ? ["-Uninstall", "-Prefix", prefix] : ["--uninstall", "--prefix", prefix],
  );
  assert.equal(removed.status, 0, `${installerFile} --uninstall failed\n${removed.stdout}\n${removed.stderr}`);
  assert.equal(existsSync(join(prefix, "app")), false, "uninstall removes the app tree");
  assert.equal(existsSync(dataDir), true, "uninstall keeps the data directory, by contract");
  console.log("  uninstalled; data kept");
});
