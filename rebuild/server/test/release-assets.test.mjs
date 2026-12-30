import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(root, "scripts/release-assets.mjs");
const version = "1.2.1";
const commit = "a".repeat(40);
const base = ["install.sh", "install.ps1", "trellis-windows-x64.zip", "trellis-linux-x64.tar.gz", "trellis-linux-arm64.tar.gz",
  "trellis-macos-x64.tar.gz", "trellis-macos-arm64.tar.gz", "Trellis-macos-x64.dmg", "Trellis-macos-arm64.dmg",
  `trellis_${version}_amd64.deb`, `trellis_${version}_arm64.deb`];
const setup = "Trellis-Setup-windows-x64.exe";
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("sealing requires the complete version-matched assets from one build commit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-release-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = join(dir, "TRELLIS-BUILD.json");
  const windows = join(dir, "TRELLIS-WINDOWS-BUILD.json");
  const baseFiles = base.map((name) => join(dir, name));
  const exe = join(dir, setup);
  const files = [...baseFiles, exe, main, windows];
  for (const file of [...baseFiles, exe]) writeFileSync(file, `fixture ${file}`);
  const run = (mode, args, from = commit) => spawnSync(process.execPath, [script, mode, version, from, ...args], { encoding: "utf8" });
  const refuses = (result, message) => { assert.equal(result.status, 1); assert.match(result.stderr, message); };

  const recorded = run("record", [main, ...baseFiles]);
  assert.equal(recorded.status, 0, recorded.stderr);
  const baseReceipt = JSON.parse(readFileSync(main));
  const byWindows = { version, commit, assets: { [setup]: hash(exe) }, input: baseReceipt.assets["trellis-windows-x64.zip"] };
  writeFileSync(windows, JSON.stringify(byWindows));

  refuses(run("seal", files, "b".repeat(40)), /does not match/);
  refuses(run("seal", files.filter((file) => file !== exe)), /missing/);
  writeFileSync(windows, JSON.stringify({ ...byWindows, input: "0".repeat(64) }));
  refuses(run("seal", files), /different Windows archive/);
  writeFileSync(windows, JSON.stringify(byWindows));
  const sealed = run("seal", files);
  assert.equal(sealed.status, 0, sealed.stderr);
  assert.match(sealed.stdout, / [ ]TRELLIS-WINDOWS-BUILD\.json\n/);
  assert.equal(sealed.stdout.trim().split("\n").length, files.length);
  const sums = join(dir, "SHA256SUMS.txt");
  writeFileSync(sums, sealed.stdout);
  assert.equal(run("seal", [...files, sums]).status, 0);
  writeFileSync(sums, "wrong\n");
  refuses(run("seal", [...files, sums]), /existing draft checksum/);
  writeFileSync(exe, "replaced after packaging");
  refuses(run("verify", [exe, windows]), /differs from the build receipt/);
});

test("archive and draft build refuse a mismatched version before clearing build output", { skip: process.platform === "win32" }, () => {
  for (const [script, args] of [["rebuild/release.sh", ["--version", "0.0.0"]], ["scripts/release-draft.sh", ["build", "0.0.0"]]]) {
    const result = spawnSync("bash", [script, ...args], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /does not match the source version/);
    assert.doesNotMatch(result.stdout, /Clearing|building the engine/);
  }
});
