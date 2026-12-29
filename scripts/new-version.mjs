#!/usr/bin/env node
// Gives Trellis its next version number. Run it before building anything that a
// person will install, then merge the change and build from that commit.
//
//   node scripts/new-version.mjs minor    new features: 1.1.0 -> 1.2.0
//   node scripts/new-version.mjs patch    fixes only:   1.1.0 -> 1.1.1
//   node scripts/new-version.mjs 2.0.0    this exact number (must be higher)
//
// It writes the number in rebuild/server/package.json and PROJECT-STATE.json,
// and moves what is under "Unreleased" in CHANGELOG.md under the new number.
// It makes no commit, tag or release. See docs/operations/VERSIONING.md.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NOTHING = "Nothing yet.";

export function nextVersion(current, ask) {
  const now = current.split(".").map(Number);
  if (ask === "minor") return `${now[0]}.${now[1] + 1}.0`;
  if (ask === "patch") return `${now[0]}.${now[1]}.${now[2] + 1}`;
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(ask ?? "")) throw new Error("Say minor, patch, or a number like 1.2.0.");
  const want = ask.split(".").map(Number);
  const at = want.findIndex((n, i) => n !== now[i]);
  if (at < 0 || want[at] < now[at]) throw new Error(`${ask} is not higher than the current ${current}.`);
  return ask;
}

export function cutChangelog(text, version, date) {
  const head = /^## Unreleased[ \t]*\r?\n/m.exec(text);
  if (!head) throw new Error('CHANGELOG.md has no "## Unreleased" heading.');
  const start = head.index + head[0].length;
  const next = text.slice(start).search(/^## /m);
  const end = next < 0 ? text.length : start + next;
  const notes = text.slice(start, end).trim();
  if (!notes || notes === NOTHING) throw new Error('Nothing is listed under "Unreleased" in CHANGELOG.md. Write what changed first.');
  return `${text.slice(0, start)}\n${NOTHING}\n\n## ${version} - ${date}\n\n${notes}\n\n${text.slice(end)}`.trimEnd() + "\n";
}

export function setVersion(root, ask, day = new Date()) {
  const pkgFile = join(root, "rebuild/server/package.json");
  const logFile = join(root, "CHANGELOG.md");
  const stateFile = join(root, "PROJECT-STATE.json");
  const [pkg, log, state] = [pkgFile, logFile, stateFile].map((f) => readFileSync(f, "utf8"));
  const current = JSON.parse(pkg).version;
  const version = nextVersion(current, ask);
  const date = day.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  // Everything is worked out before anything is written, so a refusal changes no file.
  const newLog = cutChangelog(log, version, date);
  const newPkg = pkg.replace(`"version": "${current}"`, `"version": "${version}"`);
  const newState = state.replace(`"current": "${current}"`, `"current": "${version}"`);
  if (newPkg === pkg || newState === state) throw new Error(`Could not find version ${current} in package.json and PROJECT-STATE.json.`);
  writeFileSync(logFile, newLog);
  writeFileSync(pkgFile, newPkg);
  writeFileSync(stateFile, newState);
  return { current, version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { current, version } = setVersion(fileURLToPath(new URL("..", import.meta.url)), process.argv[2]);
    console.log(`Trellis ${current} -> ${version}. Add a row to docs/operations/VERSIONING.md, merge, then build from that commit.`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
