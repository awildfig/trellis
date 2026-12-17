// Runs every server test file, one process each, and exits non-zero if any fails.
//
// Some files need fixture directories (an HTTP baseline, a fake exchange) that
// are not published yet; the paths are listed below. Those files run when the
// files they need exist and are reported as "needs ..." otherwise, so a fresh
// clone gets a clear picture instead of a wall of ENOENT. They are being
// replaced with public fixtures.
//
//   node rebuild/server/test/run.mjs            # from the repository root
//   node rebuild/server/test/run.mjs execution  # only files whose name matches
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(here, "..");
const repoRoot = resolve(serverDir, "..", "..");
const filter = process.argv[2] ?? "";

const needs = (file) => {
  const source = readFileSync(join(here, file), "utf8");
  const missing = [];
  for (const [pattern, path] of [
    [/harness\/fake-venue\//, "harness/fake-venue"],
    [/corpus\//, "corpus"],
  ]) {
    if (pattern.test(source) && !existsSync(join(repoRoot, path))) missing.push(path);
  }
  return missing;
};

const files = readdirSync(here).filter((f) => f.endsWith(".test.mjs") && f.includes(filter)).sort();
const failed = [];
const unavailable = [];
for (const file of files) {
  const missing = needs(file);
  if (missing.length) {
    unavailable.push(`${file} (needs ${missing.join(", ")})`);
    continue;
  }
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(here, file)], {
    cwd: serverDir,
    // Tests never reach out to an exchange: the live market-data workers stay off.
    env: { ...process.env, TRELLIS_OFFLINE: process.env.TRELLIS_OFFLINE ?? "1" },
    encoding: "utf8",
    timeout: 180_000,
  });
  const ok = run.status === 0;
  console.log(`${ok ? "ok  " : "FAIL"}  ${file}`);
  if (!ok) {
    failed.push(file);
    // Each failing case with the lines that explain it, so a CI log is enough.
    const lines = `${run.stdout}\n${run.stderr}`.split("\n");
    const shown = [];
    lines.forEach((line, i) => {
      if (/^\s*not ok|^\S*Error|^FAIL /.test(line)) shown.push(...lines.slice(i, i + 14), "");
    });
    process.stdout.write(shown.slice(0, 120).join("\n") + "\n");
  }
}
for (const line of unavailable) console.log(`need  ${line}`);
console.log(`\n${files.length - failed.length - unavailable.length} passed, ${failed.length} failed, ${unavailable.length} need unpublished files`);
process.exit(failed.length ? 1 : 0);
