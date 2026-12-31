/**
 * Server mode: a desk reachable from the network needs its password for every
 * page and call, keeps sessions in HttpOnly cookies, limits wrong guesses, and
 * refuses writes that do not come from its own page.
 *
 * Boots the real server, so the whole path (gates, sign-in, dispatch) is tested.
 *   node --experimental-strip-types --test test/server-mode.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://desk.test";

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

/** node:http, because fetch will not let a test set the Host header. */
function call(port, method, path, { host = "desk.test", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({
      host: "127.0.0.1", port, method, path,
      headers: { host, ...(data ? { "content-type": "application/json" } : {}), ...headers },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function boot(env, seed) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "trellis-server-mode-")));
  if (seed) writeFileSync(join(dir, "trellis.json"), JSON.stringify(seed));
  const port = await freePort();
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
    cwd: serverDir,
    env: {
      ...process.env, PORT: String(port), HOST: "127.0.0.1", TRELLIS_DATA: join(dir, "trellis.json"),
      TRELLIS_LOGIN_PASSWORD: "", TRELLIS_LOGIN_PASSWORD_HASH: "", TRELLIS_TICK_MS: "", ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited\n${log}`);
    try {
      if ((await call(port, "GET", "/api/health", { host: `127.0.0.1:${port}` })).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return { port, dir, child, log: () => log, stop: () => { child.kill(); rmSync(dir, { recursive: true, force: true }); } };
}

test("server mode needs the address people will open", () => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
    cwd: serverDir, encoding: "utf8", timeout: 20000,
    env: { ...process.env, PORT: "0", TRELLIS_LOGIN_PASSWORD: "a-long-enough-password", TRELLIS_PUBLIC_ORIGIN: "" },
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr + run.stdout, /TRELLIS_PUBLIC_ORIGIN/);
});

test("a server desk asks for its password and keeps strangers out", async (t) => {
  const desk = await boot({ TRELLIS_PUBLIC_ORIGIN: ORIGIN, TRELLIS_ALLOW_INSECURE_HTTP: "1", HOST: "127.0.0.1" });
  t.after(desk.stop);
  const { port } = desk;

  // The first start made a password, showed it once, and stored only its hash.
  const shown = /First sign-in password: (\S+)/.exec(desk.log());
  assert.ok(shown, `the boot log shows the first password\n${desk.log()}`);
  const password = shown[1];
  const hashFile = join(desk.dir, "login.hash");
  assert.match(readFileSync(hashFile, "utf8"), /^scrypt\$/);
  assert.ok(!readFileSync(hashFile, "utf8").includes(password), "the password itself is never stored");
  if (process.platform !== "win32") assert.equal(statSync(hashFile).mode & 0o077, 0, "only the owner can read the hash");

  // Health answers on 127.0.0.1 for the installer and container checks.
  assert.equal((await call(port, "GET", "/api/health", { host: `127.0.0.1:${port}` })).status, 200);
  // Any other name for the machine gets nothing.
  assert.equal((await call(port, "GET", "/", { host: `127.0.0.1:${port}` })).status, 421);
  assert.equal((await call(port, "GET", "/api/accounts", { host: "evil.example" })).status, 421);

  // Signed out: the page sends you to sign in, the API refuses, the sign-in page and fonts load.
  const page = await call(port, "GET", "/");
  assert.equal(page.status, 302);
  assert.equal(page.headers.location, "/login");
  const refused = await call(port, "GET", "/api/accounts");
  assert.equal(refused.status, 401);
  assert.equal(refused.json.signIn, "/login");
  assert.equal((await call(port, "GET", "/login")).status, 200);
  assert.equal((await call(port, "GET", "/assets/fonts/fonts.css")).status, 200);
  assert.deepEqual((await call(port, "GET", "/api/auth/session")).json, { authed: false, enabled: true, localOnly: false, ok: true });

  // A write with no Origin (a cookie replayed by another tool, or an old browser) is refused.
  const noOrigin = await call(port, "POST", "/api/auth/login", { body: { password } });
  assert.equal(noOrigin.status, 403);
  // A write from another site is refused before sign-in is even considered.
  const foreign = await call(port, "POST", "/api/auth/login", { headers: { origin: "https://evil.example" }, body: { password } });
  assert.equal(foreign.status, 403);

  const own = { origin: ORIGIN };
  // A wrong password is refused; five in a row lock that address out for a while.
  for (let i = 0; i < 5; i++) {
    const wrong = await call(port, "POST", "/api/auth/login", { headers: { ...own, "x-forwarded-for": "203.0.113.9" }, body: { password: "nope" } });
    assert.equal(wrong.status, 401);
  }
  const locked = await call(port, "POST", "/api/auth/login", { headers: { ...own, "x-forwarded-for": "203.0.113.9" }, body: { password } });
  assert.equal(locked.status, 429, "the right password does not help once that address is locked out");

  // From another address, the right password signs in with a safe cookie.
  const ok = await call(port, "POST", "/api/auth/login", { headers: { ...own, "x-forwarded-for": "198.51.100.7" }, body: { password } });
  assert.equal(ok.status, 200);
  const setCookie = String(ok.headers["set-cookie"]);
  assert.match(setCookie, /^trellis_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";")[0];

  assert.equal((await call(port, "GET", "/", { headers: { cookie } })).status, 200);
  assert.equal((await call(port, "GET", "/api/accounts", { headers: { cookie } })).status, 200);
  assert.equal((await call(port, "GET", "/api/auth/session", { headers: { cookie } })).json.authed, true);
  // Signed in, a write still needs the desk's own Origin.
  assert.equal((await call(port, "POST", "/api/bots/create", { headers: { cookie }, body: {} })).status, 403);
  assert.notEqual((await call(port, "POST", "/api/bots/create", { headers: { cookie, ...own }, body: {} })).status, 401);

  // Changing the password ends every other session and keeps this one.
  const other = String((await call(port, "POST", "/api/auth/login", { headers: own, body: { password } })).headers["set-cookie"]).split(";")[0];
  const tooShort = await call(port, "POST", "/api/auth/password", { headers: { cookie, ...own }, body: { current: password, next: "short" } });
  assert.equal(tooShort.status, 400);
  const changed = await call(port, "POST", "/api/auth/password", { headers: { cookie, ...own }, body: { current: password, next: "a much longer new password" } });
  assert.equal(changed.status, 200);
  const mine = String(changed.headers["set-cookie"]).split(";")[0];
  assert.equal((await call(port, "GET", "/api/accounts", { headers: { cookie: other } })).status, 401, "other devices are signed out");
  assert.equal((await call(port, "GET", "/api/accounts", { headers: { cookie: mine } })).status, 200);
  assert.equal((await call(port, "POST", "/api/auth/login", { headers: own, body: { password } })).status, 401, "the old password no longer works");

  // Signing out ends the session.
  await call(port, "POST", "/api/auth/logout", { headers: { cookie: mine, ...own }, body: {} });
  assert.equal((await call(port, "GET", "/api/accounts", { headers: { cookie: mine } })).status, 401);
});

test("an https server desk uses a __Host- Secure cookie and HSTS", async (t) => {
  const desk = await boot({ TRELLIS_PUBLIC_ORIGIN: "https://desk.test", TRELLIS_LOGIN_PASSWORD: "correct horse battery staple" });
  t.after(desk.stop);
  assert.doesNotMatch(desk.log(), /First sign-in password/, "a configured password is not replaced");
  const ok = await call(desk.port, "POST", "/api/auth/login", {
    headers: { origin: "https://desk.test" }, body: { password: "correct horse battery staple" },
  });
  assert.equal(ok.status, 200);
  const setCookie = String(ok.headers["set-cookie"]);
  assert.match(setCookie, /^__Host-trellis_session=/);
  assert.match(setCookie, /Secure/);
  assert.match(String(ok.headers["strict-transport-security"]), /max-age=/);
});

test("a desk on this computer still needs no password", async (t) => {
  const desk = await boot({ TRELLIS_PUBLIC_ORIGIN: "" });
  t.after(desk.stop);
  const host = `127.0.0.1:${desk.port}`;
  assert.equal((await call(desk.port, "GET", "/", { host })).status, 200);
  assert.equal((await call(desk.port, "GET", "/api/accounts", { host })).status, 200);
  assert.deepEqual((await call(desk.port, "GET", "/api/auth/session", { host })).json, { authed: true, enabled: false, localOnly: true, ok: true });
});

test("the session state machine", async () => {
  const { nextSession } = await import("../src/http/auth.ts");
  const H = 60 * 60 * 1000;
  const start = { kind: "active", created: 0, seen: 0 };
  assert.deepEqual(nextSession(start, { type: "use", now: H }), { kind: "active", created: 0, seen: H });
  assert.deepEqual(nextSession(start, { type: "use", now: 13 * H }), { kind: "ended", reason: "idle" });
  let s = start;
  for (let t = 10 * H; t <= 7 * 24 * H; t += 10 * H) s = nextSession(s, { type: "use", now: t });
  assert.equal(nextSession(s, { type: "use", now: 7 * 24 * H + 1 }).reason, "expired", "used every 10 hours, it still ends after 7 days");
  assert.deepEqual(nextSession(start, { type: "sign-out" }), { kind: "ended", reason: "signed-out" });
  assert.deepEqual(nextSession(start, { type: "password-changed" }), { kind: "ended", reason: "password-changed" });
  const ended = { kind: "ended", reason: "signed-out" };
  assert.equal(nextSession(ended, { type: "use", now: 1 }), ended, "ended is final");
});

test("the sign-in attempt state machine", async () => {
  const { nextAttempt } = await import("../src/http/auth.ts");
  const M = 60 * 1000;
  let s = { kind: "open", failures: [] };
  for (let i = 0; i < 4; i++) s = nextAttempt(s, { type: "fail", now: i * M });
  assert.equal(s.kind, "open");
  assert.equal(s.failures.length, 4);
  // Failures older than 15 minutes do not count.
  assert.equal(nextAttempt(s, { type: "fail", now: 16 * M }).kind, "open");
  s = nextAttempt(s, { type: "fail", now: 4 * M });
  assert.deepEqual(s, { kind: "locked", until: 19 * M });
  assert.equal(nextAttempt(s, { type: "check", now: 18 * M }), s, "still locked before the time is up");
  assert.equal(nextAttempt(s, { type: "succeed" }), s, "a success cannot unlock it early");
  assert.deepEqual(nextAttempt(s, { type: "check", now: 19 * M }), { kind: "open", failures: [] });
  assert.deepEqual(nextAttempt({ kind: "open", failures: [1, 2] }, { type: "succeed" }), { kind: "open", failures: [] });
});

test("TradingView reaches the password-protected desk through the bot's secret", async (t) => {
  const password = "test-desk-password-only";
  const origin = "https://desk.test";
  const ctx = "env:futures";
  const id = "avg-webhook-test";
  const seed = JSON.parse(readFileSync(join(serverDir, "src/state/seed-state.json"), "utf8"));
  seed.contexts = { [ctx]: {} };
  const market = seed.contexts[ctx];
  market.averagingBots = {
    [id]: { name: "Webhook test", state: "off", enabled: false, settings: {
      symbol: "BTCUSDT", category: "linear", side: "short", startWhen: "alert",
    } },
  };
  const desk = await boot({ TRELLIS_PUBLIC_ORIGIN: origin, TRELLIS_ALLOW_INSECURE_HTTP: "",
    TRELLIS_LOGIN_PASSWORD: password, TRELLIS_OFFLINE: "1", TRELLIS_BOTS: "0" }, seed);
  t.after(desk.stop);
  const { port } = desk;
  const addresses = `/api/bots/averaging/alerts?ctx=${encodeURIComponent(ctx)}&id=${id}`;
  const hook = `/api/tv/${id}`;
  assert.equal((await call(port, "GET", addresses)).status, 401);
  assert.equal((await call(port, "POST", hook, { body: { secret: "incorrect", action: "open" } })).status, 401);

  const login = await call(port, "POST", "/api/auth/login", { headers: { origin }, body: { password } });
  assert.equal(login.status, 200);
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  const info = await call(port, "GET", addresses, { headers: { cookie } });
  assert.equal(info.status, 200);
  assert.equal(info.json.url, origin + hook);
  const alert = await call(port, "POST", hook, { body: JSON.parse(info.json.messages.open) });
  assert.equal(alert.status, 200);
  assert.equal(alert.json.state, "ignored", "An external alert reached the desk without starting an off bot");
  const received = await call(port, "GET", addresses, { headers: { cookie } });
  assert.match(received.json.alerts[0].note, /switched off or paused/);
  assert.equal("secret" in received.json.alerts[0], false);
});
