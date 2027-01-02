/**
 * Local paper replay. Load a research manifest and its hashed Bybit histories.
 * Usage: node --experimental-strip-types top-ten-backtest.mjs study.json
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { backtestTopTen } from "./domain/top-ten-replay.ts";
import { replayTopTenTape } from "./domain/top-ten-tape.ts";

try {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw new Error("Pass one study manifest or a paper quote tape.");
  const manifestPath = resolve(file);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.kind === "top-ten-quote-tape") {
    process.stdout.write(JSON.stringify(replayTopTenTape(manifest), null, 2) + "\n");
  } else {
    const marketFiles = manifest.markets;
    if (!Array.isArray(marketFiles) || marketFiles.some(({ file, sha256 }) =>
      typeof file !== "string" || !/^[a-f0-9]{64}$/.test(sha256))) {
      throw new Error("Give each market a JSON file and its SHA-256 digest.");
    }
    const markets = marketFiles.map(({ file, sha256 }) => {
      const bytes = readFileSync(resolve(dirname(manifestPath), file));
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`Market file hash differs: ${file}.`);
      return JSON.parse(bytes.toString("utf8"));
    });
    const report = backtestTopTen({ ...manifest, markets }, manifest.entryCaps);
    process.stdout.write(JSON.stringify({ ...report, inputs: marketFiles.map(({ sha256 }, index) => ({
      symbol: markets[index].symbol, sha256,
    })) }, null, 2) + "\n");
  }
} catch (error) {
  process.stderr.write(`Top Ten: ${error.message}\n`);
  process.exitCode = 1;
}
