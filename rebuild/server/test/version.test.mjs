// One number names one build: the package, the changelog, the project record and
// what a desk run from source reports must all agree (docs/operations/VERSIONING.md).
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cutChangelog, nextVersion, setVersion } from "../../../scripts/new-version.mjs";
import { loadConfig } from "../src/env.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (base, file) => readFileSync(join(base, file), "utf8");
const version = JSON.parse(read(root, "rebuild/server/package.json")).version;
const newest = (log) => /^## (\d+\.\d+\.\d+) - /m.exec(log)?.[1];

test("the version, the changelog, the project record and the build list agree", () => {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(newest(read(root, "CHANGELOG.md")), version);
  assert.equal(JSON.parse(read(root, "PROJECT-STATE.json")).version.current, version);
  assert.ok(read(root, "docs/operations/VERSIONING.md").includes(`| ${version} |`), "VERSIONING.md has no row for this version");
});

test("a desk run from source reports the package's version", () => {
  const saved = process.env.TRELLIS_VERSION;
  delete process.env.TRELLIS_VERSION;
  try { assert.equal(loadConfig().version, version); }
  finally { if (saved !== undefined) process.env.TRELLIS_VERSION = saved; }
});

test("the next number is always higher", () => {
  assert.equal(nextVersion("1.9.3", "minor"), "1.10.0");
  assert.equal(nextVersion("1.9.3", "patch"), "1.9.4");
  assert.equal(nextVersion("1.9.3", "2.0.0"), "2.0.0");
  for (const bad of ["1.9.3", "1.8.9", "0.10.10", "v2", "", undefined, "1.10.0-beta"]) assert.throws(() => nextVersion("1.9.3", bad));
});

test("a new version moves the notes, and a refusal changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "trellis-version-"));
  try {
    mkdirSync(join(dir, "rebuild/server"), { recursive: true });
    const files = ["CHANGELOG.md", "PROJECT-STATE.json", "rebuild/server/package.json"];
    for (const file of files) cpSync(join(root, file), join(dir, file));
    const all = () => files.map((file) => read(dir, file)).join("\0");
    const before = all();
    assert.throws(() => setVersion(dir, "0.0.1"), /not higher/);
    assert.equal(all(), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const log = "# Changelog\n\n## Unreleased\n\n- A new thing.\n\n## 1.0.0 - 1 May 2026\n\n- Old.\n";
  const cut = cutChangelog(log, "1.1.0", "2 May 2026");
  assert.equal(newest(cut), "1.1.0");
  assert.ok(cut.indexOf("A new thing") > cut.indexOf("## 1.1.0") && cut.indexOf("A new thing") < cut.indexOf("## 1.0.0"));
  assert.throws(() => cutChangelog(cut, "1.2.0", "3 May 2026"), /Nothing is listed/);
});
