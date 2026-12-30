import { copyFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const baseReceipt = "TRELLIS-BUILD.json";
const windowsReceipt = "TRELLIS-WINDOWS-BUILD.json";
const windowsArchive = "trellis-windows-x64.zip";
const windowsInstaller = "Trellis-Setup-windows-x64.exe";
const checksumFile = "SHA256SUMS.txt";
const [mode, version, commit, ...paths] = process.argv.slice(2);

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const read = (path) => readFileSync(path, "utf8");
const writeNew = (path, content) => writeFileSync(path, content, { flag: "wx" });
const checksum = /^[a-f0-9]{64}$/;
const baseAssets = ["install.sh", "install.ps1", windowsArchive,
  ...["linux", "macos"].flatMap((os) => ["x64", "arm64"].map((arch) => `trellis-${os}-${arch}.tar.gz`)),
  "Trellis-macos-arm64.dmg", "Trellis-macos-x64.dmg", `trellis_${version}_amd64.deb`, `trellis_${version}_arm64.deb`];

function record(path, files, input = undefined) {
  const assets = Object.fromEntries(files.map((file) => [basename(file), sha256(file)]));
  writeNew(path, JSON.stringify({ version, commit, assets, input }, null, 2) + "\n");
}

function receipt(file, allowed) {
  const data = JSON.parse(read(file));
  if (data.version !== version || data.commit !== commit) throw new Error(`${basename(file)} does not match ${version} at ${commit}.`);
  const items = Object.entries(data.assets);
  if (!items.length || items.some(([name, hash]) => !allowed.includes(name) || !checksum.test(hash))) {
    throw new Error(`${basename(file)} names an unexpected asset or a malformed checksum.`);
  }
  return data;
}

function verifiedAssets(files, requireAll) {
  const byName = new Map(files.map((file) => [basename(file), file]));
  if (byName.size !== files.length) throw new Error("Two paths use the same asset name.");
  const base = byName.has(baseReceipt) ? receipt(byName.get(baseReceipt), baseAssets) : null;
  const windows = byName.has(windowsReceipt) ? receipt(byName.get(windowsReceipt), [windowsInstaller]) : null;
  if (!base && !windows) throw new Error("Supply the build receipt with its assets.");
  if (windows && (!checksum.test(windows.input) || (base && base.assets[windowsArchive] !== windows.input))) {
    throw new Error("The Windows setup was built from a different Windows archive.");
  }
  const claimed = { ...base?.assets, ...windows?.assets };
  if (requireAll) {
    for (const name of [...baseAssets, windowsInstaller, baseReceipt, windowsReceipt]) {
      if (!byName.has(name)) throw new Error(`The draft is missing ${name}.`);
    }
  }
  for (const [name, hash] of Object.entries(claimed)) {
    if (!byName.has(name) || sha256(byName.get(name)) !== hash) throw new Error(`${name} is missing or differs from the build receipt.`);
  }
  for (const name of byName.keys()) {
    if (name !== baseReceipt && name !== windowsReceipt && !Object.hasOwn(claimed, name)) throw new Error(`No build receipt covers ${name}.`);
  }
  return [...byName].sort(([a], [b]) => a < b ? -1 : Number(a > b));
}

function buildWindows(archive, buildReceipt, toolPath) {
  if (process.platform !== "win32") throw new Error("Build the setup executable on Windows with Inno Setup 6.");
  const iscc = resolve(toolPath);
  const gitRead = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  if (gitRead("rev-parse", "HEAD") !== commit || gitRead("status", "--porcelain", "--untracked-files=normal") ||
      JSON.parse(read("rebuild/server/package.json")).version !== version) throw new Error("Use a clean checkout of the stated commit and version.");
  const base = receipt(buildReceipt, baseAssets);
  const input = sha256(archive);
  if (basename(archive) !== windowsArchive || base.assets[windowsArchive] !== input) throw new Error("The Windows archive differs from its build receipt.");

  const output = resolve("packages", windowsInstaller);
  const sidecar = resolve("packages", windowsReceipt);
  if (existsSync(output) || existsSync(sidecar)) throw new Error("Use a fresh checkout without existing Windows package output.");
  const work = mkdtempSync(join(tmpdir(), "trellis-inno-"));
  try {
    const desk = join(work, "desk");
    mkdirSync(desk);
    execFileSync("tar.exe", ["-xf", resolve(archive), "-C", desk], { stdio: "inherit" });
    if (read(join(desk, "BUILD-COMMIT")).trim() !== commit || read(join(desk, "VERSION")).trim() !== version) {
      throw new Error("The Windows archive version or commit differs from the build receipt.");
    }
    execFileSync(iscc, ["/Q", `/DVersion=${version}`, `/DSource=${desk}`, `/DOutDir=${work}`, resolve("rebuild/packaging/windows/trellis.iss")], { stdio: "inherit" });
    mkdirSync("packages", { recursive: true });
    copyFileSync(join(work, windowsInstaller), output, constants.COPYFILE_EXCL);
    record(sidecar, [output], input);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Supply a release version and the full source commit.");
  if (mode === "record") {
    const [output, ...assets] = paths;
    if (basename(output) !== baseReceipt || !assets.length || assets.some((file) => !baseAssets.includes(basename(file)))) {
      throw new Error("Use the base release receipt and release asset names.");
    }
    record(output, assets);
  } else if (mode === "verify") {
    verifiedAssets(paths, false);
  } else if (mode === "seal") {
    const existing = paths.find((path) => basename(path) === checksumFile);
    const assets = verifiedAssets(paths.filter((path) => path !== existing), true);
    const sums = assets.map(([name, file]) => `${sha256(file)}  ${name}\n`).join("");
    if (existing && read(existing) !== sums) throw new Error("The existing draft checksum file differs. Review the draft before replacing it.");
    process.stdout.write(sums);
  } else if (mode === "windows" && paths.length === 3) {
    buildWindows(...paths);
  } else {
    throw new Error("Use record, verify, seal, or windows.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
