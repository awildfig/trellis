#!/usr/bin/env node
// Rewrites a `git fast-export` stream (stdin) into one with old names
// replaced (stdout): file contents, file paths, commit and tag messages, and
// author/committer/tagger lines. Binary files (any NUL byte) are left alone.
//
//   node scripts/scrub-history.mjs <rules-file> < export > rewritten
//
// The rules file is private and never committed: one rule per line,
// `old==>new` for exact text or `regex:pattern==>new`; `#` starts a comment.
// Counts of every replacement go to stderr.
import { readFileSync } from "node:fs";

const rulesFile = process.argv[2];
if (!rulesFile) {
  console.error("usage: node scripts/scrub-history.mjs <rules-file> < export > rewritten");
  process.exit(2);
}
const rules = readFileSync(rulesFile, "utf8").split(/\r?\n/)
  .map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
  .map((line) => {
    const at = line.indexOf("==>");
    if (at < 0) throw new Error(`Rule without "==>": ${line}`);
    const from = line.slice(0, at), to = line.slice(at + 3);
    const pattern = from.startsWith("regex:")
      ? new RegExp(from.slice(6), "g")
      : new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    return { label: from, pattern, to, count: 0 };
  });

function scrub(text) {
  let out = text;
  for (const rule of rules) {
    out = out.replace(rule.pattern, () => { rule.count += 1; return rule.to; });
  }
  return out;
}

const input = readFileSync(0);
const chunks = [];
let pos = 0;
let binary = 0, text = 0;

function readLine() {
  const end = input.indexOf(0x0a, pos);
  const stop = end < 0 ? input.length : end;
  const line = input.subarray(pos, stop).toString("utf8");
  pos = stop + 1;
  return line;
}

// What the next `data` block belongs to: a blob, or a commit/tag message.
let context = "";
while (pos < input.length) {
  const line = readLine();
  if (line.startsWith("data ")) {
    const size = Number(line.slice(5));
    const body = input.subarray(pos, pos + size);
    pos += size;
    let next = body;
    if (context === "blob") {
      if (body.includes(0)) binary += 1;
      else { next = Buffer.from(scrub(body.toString("utf8")), "utf8"); text += 1; }
    } else {
      next = Buffer.from(scrub(body.toString("utf8")), "utf8");
    }
    chunks.push(Buffer.from(`data ${next.length}\n`), next);
    // An optional newline after the data is kept as it was.
    if (input[pos] === 0x0a) { chunks.push(Buffer.from("\n")); pos += 1; }
    continue;
  }
  if (line === "blob") context = "blob";
  else if (line.startsWith("commit ") || line.startsWith("tag ")) context = "message";
  let out = line;
  // File paths in file changes, and people's names and addresses.
  if (/^(M \S+ \S+ |D |C |R )/.test(line) || /^(author|committer|tagger) /.test(line)) out = scrub(line);
  chunks.push(Buffer.from(out + "\n"));
}
process.stdout.write(Buffer.concat(chunks));
for (const rule of rules) console.error(`${String(rule.count).padStart(7)}  ${rule.label}`);
console.error(`text files rewritten: ${text}, binary files left alone: ${binary}`);
