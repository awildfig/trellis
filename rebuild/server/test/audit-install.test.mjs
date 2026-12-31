/**
 * Getting Trellis onto a computer, and keeping strangers out of a server desk.
 *
 * The first half runs the real `install.sh` in throwaway home folders, from a
 * release archive built here and served by this file. Nothing is downloaded from
 * outside, and the computer's own login services are never touched: every run
 * has its own HOME, and `systemctl` is replaced by one that answers "not here".
 * The second half boots a server desk and asks it for everything, signed out.
 *   node --experimental-strip-types --test test/audit-install.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { attemptKey } from "../src/http/auth.ts";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const rebuildDir = join(serverDir, "..");
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "trellis-audit-")));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const noBash = process.platform === "win32" ? "install.sh is for Linux and macOS" : false;
// On a Mac the desk is started by launchd, which knows the person, not the test's HOME.
const noBackground = process.platform === "linux" ? false : "the background start is what Linux without systemd uses";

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

/* ---------------------------------------------------------------- installer */

const shim = join(scratch, "shim");
mkdirSync(shim);
for (const name of ["systemctl", "loginctl", "launchctl"]) {
  writeFileSync(join(shim, name), "#!/bin/sh\nexit 1\n");
  chmodSync(join(shim, name), 0o755);
}

/** An unpacked release, the way release.sh lays it out. */
function release(name, version = "1.0.0") {
  const dir = join(scratch, name);
  mkdirSync(dir);
  for (const part of ["src", "vendor", "package.json"]) cpSync(join(serverDir, part), join(dir, "server", part), { recursive: true });
  mkdirSync(join(dir, "ui"));
  cpSync(join(rebuildDir, "ui", "index.html"), join(dir, "ui", "index.html"));
  for (const file of ["install.sh", "trellis"]) { cpSync(join(rebuildDir, file), join(dir, file)); chmodSync(join(dir, file), 0o755); }
  writeFileSync(join(dir, "engine"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(dir, "engine"), 0o755);
  writeFileSync(join(dir, "VERSION"), version + "\n");
  return dir;
}

let homes = 0;
function person() {
  const home = join(scratch, `home ${++homes}`);   // a space, as many names have
  mkdirSync(home);
  return home;
}

/** Runs a command as that person; resolves with its exit code and everything it said. */
function run(home, command, args, { cwd = home, input, env = {}, waitForOutput = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: {
        PATH: `${shim}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TRELLIS_NODE: process.execPath,
        TRELLIS_OFFLINE: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
    child.on("close", (code) => resolve({ code, out }));
    // A desk left running in the background keeps the pipe open; the exit is what matters.
    if (!waitForOutput) child.on("exit", (code) => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); resolve({ code, out }); }, 200));
  });
}
const envOf = (prefix) => readFileSync(join(prefix, "trellis.env"), "utf8");

test("a download cut off part way runs nothing", { skip: noBash }, async () => {
  const script = readFileSync(join(rebuildDir, "install.sh"), "utf8");
  // Cut inside the body, at places where running the first part would already do something.
  for (const mark of ["TMP=\"$(mktemp -d)\"", "say \"checksum verified\"", "rm -rf \"$STAGE\"", "stop_running\nif [", "rm -rf \"$APP.prev\""]) {
    assert.ok(script.includes(mark), mark);
    const home = person();
    const cut = await run(home, "bash", ["-s", "--", "--no-service", "--no-open"], { input: script.slice(0, script.indexOf(mark) + mark.length), env: { TRELLIS_RELEASE_BASE: "http://127.0.0.1:1" } });
    assert.notEqual(cut.code, 0, "a half script reports failure");
    assert.match(cut.out, /unexpected end of file|syntax error/);
    assert.doesNotMatch(cut.out, /Downloading/);
    assert.deepEqual(readdirSync(home), [], "nothing was made");
  }
});

test("the one-line install checks its download before anything runs", { skip: noBash }, async (t) => {
  const dir = release("one-line");
  const asset = `trellis-${process.platform === "darwin" ? "macos" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}.tar.gz`;
  const files = join(scratch, "files");
  mkdirSync(files);
  assert.equal(spawnSync("tar", ["-czf", join(files, asset), "-C", dir, "."]).status, 0);
  const good = createHash("sha256").update(readFileSync(join(files, asset))).digest("hex");
  let sums = `${good}  ${asset}\n`;
  const server = createHttpServer((req, res) => {
    const name = req.url.slice(1);
    if (name === "SHA256SUMS.txt") res.end(sums);
    else if (name === asset) res.end(readFileSync(join(files, asset)));
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const env = { TRELLIS_RELEASE_BASE: `http://127.0.0.1:${server.address().port}` };
  const input = readFileSync(join(rebuildDir, "install.sh"), "utf8");
  const install = (home) => run(home, "bash", ["-s", "--", "--no-service", "--no-open"], { input, env });

  for (const [bad, words] of [[`${"0".repeat(64)}  ${asset}\n`, /did not match its published checksum/], [`${good}  something-else\n`, /not in the published checksum list/]]) {
    sums = bad;
    const home = person();
    const refused = await install(home);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, words);
    assert.deepEqual(readdirSync(home), [], "nothing was installed");
  }
  sums = `${good}  ${asset}\n`;
  const home = person();
  const ok = await install(home);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /checksum verified/);
  assert.equal(readFileSync(join(home, ".local/share/trellis/app/VERSION"), "utf8"), "1.0.0\n");
  const installedTaLib = join(home, ".local/share/trellis/app/server/vendor/ta-lib/ta-lib.wasm");
  assert.deepEqual(readFileSync(installedTaLib), readFileSync(join(serverDir, "vendor/ta-lib/ta-lib.wasm")));
});

test("installing again keeps the data, and uninstalling keeps it too", { skip: noBash }, async () => {
  const dir = release("again");
  const home = person();
  // A folder given relative to here still works when the desk is started from elsewhere.
  const install = (...args) => run(home, "bash", [join(dir, "install.sh"), "--prefix", "my desk", "--no-service", "--no-open", ...args]);
  const first = await install("--server", "http://10.0.0.5:8790", "--insecure-http");
  assert.equal(first.code, 0, first.out);
  const prefix = join(home, "my desk");
  assert.match(envOf(prefix), new RegExp(`^APP=${prefix}/app$`, "m"));
  assert.match(first.out, /Sign-in password: \S{20,}/, "the first password is shown");
  const data = join(prefix, "data");
  assert.equal(statSync(data).mode & 0o077, 0, "only its owner can open the data folder");
  assert.equal(statSync(join(prefix, "logs")).mode & 0o077, 0, "or the log folder");
  assert.equal(statSync(join(data, "install.secret")).mode & 0o077, 0);
  writeFileSync(join(data, "accounts.json"), "{\"mine\":1}");
  const kept = () => ["install.secret", "login.hash", "accounts.json"].map((f) => readFileSync(join(data, f), "utf8"));
  const before = kept();

  // Moving to https:// must drop the plain-http exception: the server refuses to start with both.
  const second = await install("--server", "https://desk.example.com");
  assert.equal(second.code, 0, second.out);
  assert.doesNotMatch(second.out, /Sign-in password/, "it is shown only once");
  assert.deepEqual(kept(), before);
  assert.match(envOf(prefix), /^TRELLIS_PUBLIC_ORIGIN=https:\/\/desk\.example\.com$/m);
  assert.doesNotMatch(envOf(prefix), /INSECURE/);

  writeFileSync(join(prefix, "bin", "mine"), "x");
  const gone = await run(home, join(prefix, "bin", "trellis"), ["uninstall"]);
  assert.equal(gone.code, 0, gone.out);
  assert.deepEqual(readdirSync(prefix).sort(), ["bin", "data", "logs"]);
  assert.deepEqual(readdirSync(join(prefix, "bin")), ["mine"], "only the installer's own files are removed");
  assert.deepEqual(kept(), before);
  assert.ok(!existsSync(join(home, ".local/bin/trellis")));
  // And it can come back over the kept data.
  rmSync(join(prefix, "bin"), { recursive: true });
  assert.equal((await install()).code, 0);
  assert.deepEqual(kept(), before);
});

test("a folder that holds something else is left alone", { skip: noBash }, async () => {
  const dir = release("foreign");
  const home = person();
  const shared = join(home, "usr-local");
  mkdirSync(join(shared, "bin"), { recursive: true });
  mkdirSync(join(shared, "app"));
  writeFileSync(join(shared, "bin", "precious"), "x");
  for (const extra of [["--no-service"], ["--uninstall"]]) {
    const refused = await run(home, "bash", [join(dir, "install.sh"), "--prefix", shared, ...extra]);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, extra[0] === "--uninstall" ? /not installed in/ : /needs a folder of its own/);
  }
  assert.deepEqual(readdirSync(shared).sort(), ["app", "bin"]);
  assert.deepEqual(readdirSync(join(shared, "bin")), ["precious"]);
});

test("an install cut short can be run again", { skip: noBash }, async () => {
  const dir = release("cut-short");
  const home = person();
  const prefix = join(home, ".local/share/trellis");
  // What a run stopped during the Node download leaves behind.
  for (const folder of ["bin", "data", "logs", "node/bin"]) mkdirSync(join(prefix, folder), { recursive: true });
  writeFileSync(join(prefix, "install.state"), "staging\n");
  const again = await run(home, "bash", [join(dir, "install.sh"), "--no-service"]);
  assert.equal(again.code, 0, again.out);
  assert.equal(readFileSync(join(prefix, "install.state"), "utf8"), "installed\n");
});

test("a second copy leaves the first one's login service and command alone", { skip: noBash }, async () => {
  const dir = release("second");
  const home = person();
  const first = join(home, "first");
  mkdirSync(join(first, "bin"), { recursive: true });
  writeFileSync(join(first, "bin", "trellis"), "#!/bin/sh\necho stopped > \"$HOME/first-was-stopped\"\n");
  chmodSync(join(first, "bin", "trellis"), 0o755);
  const unit = join(home, ".config/systemd/user/trellis.service");
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, `[Service]\nExecStart="${first}/bin/trellis" run\n`);
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  const link = join(home, ".local/bin/trellis");
  symlinkSync(join(first, "bin", "trellis"), link);

  const second = join(home, "second");
  const taken = await run(home, "bash", [join(dir, "install.sh"), "--prefix", second, "--no-open"]);
  assert.equal(taken.code, 1, taken.out);
  assert.match(taken.out, /Another Trellis, in .*first, already starts when you log in/);
  const files = await run(home, "bash", [join(dir, "install.sh"), "--prefix", second, "--no-service"]);
  assert.equal(files.code, 0, files.out);
  const removed = await run(home, join(second, "bin", "trellis"), ["uninstall"]);
  assert.equal(removed.code, 0, removed.out);
  assert.ok(existsSync(unit), "the first copy still starts at login");
  assert.equal(realpathSync(link), join(first, "bin", "trellis"));
  assert.ok(!existsSync(join(home, "first-was-stopped")));
});

test("a folder given with .. in it is still the same copy at the next update", { skip: noBash }, async () => {
  const dir = release("dotted");
  const home = person();
  mkdirSync(join(home, "work"));
  const prefix = join(home, "desk");
  const first = await run(home, "bash", [join(dir, "install.sh"), "--prefix", prefix, "--no-service"]);
  assert.equal(first.code, 0, first.out);
  // The login service as an install with --prefix work/../desk wrote it down.
  const unit = join(home, ".config/systemd/user/trellis.service");
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, `[Service]\nExecStart="${home}/work/../desk/bin/trellis" run\n`);
  const removed = await run(home, join(prefix, "bin", "trellis"), ["uninstall"]);
  assert.equal(removed.code, 0, removed.out);
  assert.ok(!existsSync(unit), "its own login service was recognised and removed");
});

test("on a Mac, a start straight after a stop waits for the old login agent to be gone", { skip: noBash }, async (t) => {
  const dir = release("agent");
  const home = person();
  const prefix = join(home, "desk");
  const port = await freePort();
  const installed = await run(home, "bash", [join(dir, "install.sh"), "--prefix", prefix, "--port", String(port), "--no-service"]);
  assert.equal(installed.code, 0, installed.out);
  writeFileSync(join(prefix, "trellis.env"), envOf(prefix).replace(/^SERVICE=.*$/m, "SERVICE=launchd"));
  // launchctl as macOS behaves: "bootout" returns at once, and for two seconds more the
  // agent is still listed, cannot be started again, and "kickstart" says yes to nothing.
  const tools = join(home, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, "launchctl"), `#!/bin/bash
S="$HOME/agent"; now=$(date +%s)
if [ -f "$S.gone-at" ] && [ "$now" -ge "$(cat "$S.gone-at")" ]; then rm -f "$S.gone-at" "$S.pid"; fi
case "$1" in
  bootstrap) [ ! -f "$S.pid" ] || exit 5
    "$HOME/desk/bin/trellis" run >/dev/null 2>&1 </dev/null & echo $! > "$S.pid" ;;
  bootout) [ -f "$S.pid" ] || exit 3
    kill "$(cat "$S.pid")" 2>/dev/null; echo $((now + 2)) > "$S.gone-at" ;;
  print|kickstart) [ -f "$S.pid" ] || exit 113 ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(tools, "launchctl"), 0o755);
  const env = { PATH: `${tools}:${shim}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin` };
  const trellis = (...args) => run(home, join(prefix, "bin", "trellis"), args, { env });
  t.after(() => trellis("stop"));
  const first = await trellis("start");
  assert.equal(first.code, 0, first.out);
  const again = await trellis("restart");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Running at/);
});

test("options that cannot work are refused in words", { skip: noBash }, async () => {
  const dir = release("options");
  const home = person();
  for (const [args, words] of [
    [["--port"], /--port needs a value/], [["--port", "abc"], /number from 1 to 65535/], [["--port", "70000"], /number from 1 to 65535/],
    [["--host", "0.0.0.0"], /needs a password: add --server/], [["--tls-cert", "x", "--tls-key", "y"], /add --server/],
    [["--server", "http://10.0.0.5"], /password would cross the network readable/],
  ]) {
    const refused = await run(home, "bash", [join(dir, "install.sh"), ...args]);
    assert.notEqual(refused.code, 0, args.join(" "));
    assert.match(refused.out, words);
  }
  assert.deepEqual(readdirSync(home), []);
});

test("the Unix launcher bounds both log files, including a log from an older install", { skip: noBash }, async () => {
  const dir = release("log-rotation");
  const home = person();
  const prefix = join(home, "desk");
  const desk = join(prefix, "bin", "trellis");
  const installed = await run(home, "bash", [join(dir, "install.sh"), "--prefix", prefix, "--no-service"]);
  assert.equal(installed.code, 0, installed.out);
  const server = join(prefix, "app", "server", "src", "server.ts");
  const log = join(prefix, "logs", "trellis.log");
  const limit = 5 * 1024 * 1024;
  writeFileSync(log, Buffer.concat([Buffer.alloc(limit, "a"), Buffer.from("\nlegacy tail\n")]));

  const stopWriting = "console.error('last line from stderr');\n";
  const foreground = async (script) => {
    writeFileSync(server, script + stopWriting);
    const result = await run(home, desk, ["run"], { waitForOutput: true });
    assert.equal(result.code, 0, result.out);
    assert.match(readFileSync(log, "utf8").slice(-80), /last line from stderr\n$/);
  };
  await foreground("");
  assert.equal(statSync(`${log}.1`).size, limit);
  assert.match(readFileSync(`${log}.1`, "utf8"), /legacy tail\n$/);

  await foreground(`import { once } from "node:events";
const chunk = Buffer.alloc(1024 * 1024, "b");
for (let i = 0; i < 12; i += 1) {
  if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
}
await new Promise((resolve) => process.stdout.write("\\nlast line from stdout\\n", resolve));
`);
  assert.ok(statSync(log).size <= limit);
  assert.equal(statSync(`${log}.1`).size, limit);
  assert.equal(readFileSync(`${log}.1`, "utf8").startsWith("b"), true);
  assert.match(readFileSync(log, "utf8").slice(-80), /last line from stdout\nlast line from stderr\n$/);
  assert.match((await run(home, desk, ["logs"])).out, /last line from stderr/);
});

test("running in the background: a reused process number, a taken port, and going back", { skip: noBash || noBackground }, async (t) => {
  const dir = release("background");
  const home = person();
  const port = await freePort();
  const prefix = join(home, ".local/share/trellis");
  const desk = join(prefix, "bin", "trellis");
  t.after(() => spawnSync(desk, ["stop"], { env: { ...process.env, HOME: home } }));
  const first = await run(home, "bash", [join(dir, "install.sh"), "--port", String(port), "--no-open"]);
  assert.equal(first.code, 0, first.out);
  assert.match((await run(home, desk, ["status"])).out, /1\.0\.0 is running/);

  // After the computer restarts, the saved process number can belong to anything.
  await run(home, desk, ["stop"]);
  const stranger = spawn("sleep", ["120"]);
  t.after(() => stranger.kill());
  writeFileSync(join(prefix, "trellis.pid"), `${stranger.pid}\n`);
  const started = await run(home, "bash", ["-ec", 'result=$("$1" start 2>&1); printf "%s\\n" "$result"', "bash", desk], { waitForOutput: true });
  assert.match(started.out, /Running at/, "it starts instead of saying it already runs");
  writeFileSync(join(prefix, "keep.pid"), readFileSync(join(prefix, "trellis.pid")));
  writeFileSync(join(prefix, "trellis.pid"), `${stranger.pid}\n`);
  await run(home, desk, ["stop"]);
  assert.equal(stranger.exitCode ?? stranger.signalCode, null, "stop does not end another program");
  writeFileSync(join(prefix, "trellis.pid"), readFileSync(join(prefix, "keep.pid")));
  rmSync(join(prefix, "keep.pid"));

  // A new version that does not start: the old one comes back with its own settings.
  const broken = release("broken", "9.9.9");
  writeFileSync(join(broken, "server/src/server.ts"), "throw new Error('boom');\n");
  const back = await run(home, "bash", [join(broken, "install.sh"), "--port", String(await freePort()), "--no-open"]);
  assert.equal(back.code, 1);
  assert.match(back.out, /previous one is back in place/);
  assert.match(envOf(prefix), new RegExp(`^PORT=${port}$`, "m"));
  assert.match(envOf(prefix), /^TRELLIS_VERSION=1\.0\.0$/m);
  assert.match((await run(home, desk, ["status"])).out, /1\.0\.0 is running/);

  // A port another program holds: said in words, and the running desk carries on.
  const other = createServer();
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  t.after(() => other.close());
  const busy = await run(home, "bash", [join(dir, "install.sh"), "--port", String(other.address().port), "--no-open"]);
  assert.equal(busy.code, 1);
  assert.match(busy.out, /already using port/);
  assert.match((await run(home, desk, ["status"])).out, new RegExp(`is running at http://127\\.0\\.0\\.1:${port}`));
});

/* -------------------------------------------------------------- server desk */

test("sign-in attempts count an IPv6 network as one address", () => {
  assert.equal(attemptKey("203.0.113.9"), "203.0.113.9");
  assert.equal(attemptKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(attemptKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(attemptKey("2001:0db8:0001:0002:bbbb:cccc:dddd:eeee"), "2001:db8:1:2::/64");
  assert.equal(attemptKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.notEqual(attemptKey("2001:db8:1:3::1"), attemptKey("2001:db8:1:2::1"));
  assert.equal(attemptKey("::1"), "0:0:0:0::/64");
  assert.equal(attemptKey("not an address"), "not an address");
});

test("a server desk gives a stranger nothing", async (t) => {
  const port = await freePort();
  const data = join(scratch, "server-desk");
  mkdirSync(data);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
    cwd: serverDir,
    env: {
      ...process.env, PORT: String(port), HOST: "127.0.0.1", TRELLIS_DATA: join(data, "trellis.json"), TRELLIS_OFFLINE: "1",
      TRELLIS_PUBLIC_ORIGIN: "http://desk.test", TRELLIS_ALLOW_INSECURE_HTTP: "1", TRELLIS_LOGIN_PASSWORD: "correct horse battery", TRELLIS_LOGIN_PASSWORD_HASH: "",
    },
    stdio: "ignore",
  });
  t.after(() => child.kill());
  /** Raw sockets, so paths and headers arrive exactly as written here. */
  const ask = (method, path, { host = "desk.test", headers = [], body = "" } = {}) => new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.on("data", (d) => (text += d));
    socket.on("error", (error) => (text ? resolve(answer()) : reject(error)));
    socket.on("close", () => resolve(answer()));
    const answer = () => ({ status: Number(text.split(" ")[1]), text });
    socket.write([`${method} ${path} HTTP/1.1`, `Host: ${host}`, "Connection: close", ...headers, ...(body ? [`Content-Length: ${Buffer.byteLength(body)}`] : []), "", body].join("\r\n"));
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await ask("GET", "/api/health")).status === 200) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const own = "Origin: http://desk.test";

  // Every route the desk has, signed out.
  const routes = Object.keys(JSON.parse(readFileSync(join(serverDir, "test/golden/surface.json"), "utf8")));
  assert.ok(routes.length > 100);
  const open = new Set(["GET /api/health", "GET /api/auth/session", "POST /api/auth/login", "POST /api/auth/logout", "GET /login"]);
  for (const route of routes) {
    if (open.has(route)) continue;
    const [method, path] = route.split(" ");
    if (method === "GET") {
      assert.equal((await ask("GET", path)).status, path === "/" ? 302 : 401, route);
    } else {
      assert.equal((await ask(method, path, { headers: [own], body: "{}" })).status, 401, route);
      assert.equal((await ask(method, path, { body: "{}" })).status, 403, `${route} without an Origin`);
    }
    assert.equal((await ask(method, path, { host: "evil.example" })).status, 421, `${route} under another name`);
  }

  // Ways round the paths that answer without signing in.
  for (const path of ["/assets/..%2findex.html", "/assets/%2e%2e%2f%2e%2e%2fserver%2fpackage.json", "/assets/..%5c..%5cx.css", "/assets/%00.css"]) {
    assert.equal((await ask("GET", path)).status, 404, path);
  }
  for (const path of ["/assets/../api/accounts", "/api/health/../accounts", "/api/tv/../accounts", "//api/accounts", "http://desk.test/api/accounts"]) {
    assert.equal((await ask("GET", path)).status, 401, path);
  }
  assert.equal((await ask("POST", "/api/tv/../bots/stop-all", { headers: [own], body: "{}" })).status, 401);
  for (const bot of ["avg-1", "__proto__", "constructor"]) {
    for (const body of ["{\"secret\":\"wrong\",\"action\":\"open\"}", "{}", "not json"]) {
      const refused = await ask("POST", `/api/tv/${bot}`, { body });
      assert.ok(refused.status === 401 || refused.status === 400, `${bot} ${body}: ${refused.status}`);
    }
  }
  const big = await ask("POST", "/api/auth/login", { headers: [own], body: "x".repeat(1024 * 1024 + 1) }).catch(() => ({ status: 400 }));
  assert.equal(big.status, 400, "more than a megabyte is refused");
  assert.equal((await ask("GET", "/api/health")).status, 200, "and the desk is still there");

  // One attacker with a whole IPv6 network gets five guesses, not five per address.
  const guess = (from, password) => ask("POST", "/api/auth/login", { headers: [own, `X-Forwarded-For: ${from}`], body: JSON.stringify({ password }) });
  for (let i = 1; i <= 5; i++) assert.equal((await guess(`2001:db8:1:2::${i}`, "wrong")).status, 401);
  assert.equal((await guess("2001:db8:1:2:ffff::9", "correct horse battery")).status, 429);
  assert.equal((await guess("2001:db8:1:3::1", "correct horse battery")).status, 200, "a neighbour is not locked out");
});
