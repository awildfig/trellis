/**
 * Sets the sign-in password of a server desk: reads one line from stdin and
 * writes its scrypt hash to `login.hash` beside the data file
 * (`CURRENTS_DATA`). The password itself is never stored or printed.
 *
 *   echo 'a long password' | node --experimental-strip-types src/set-password.ts
 *   node --experimental-strip-types src/set-password.ts --random   # prints a new random one
 *
 * `currents-desk password` wraps this and restarts the desk, which signs
 * everyone out.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { hashPassword, MIN_PASSWORD_LENGTH, writePasswordRecord } from "./http/auth.ts";

const dataFile = (process.env.CURRENTS_DATA ?? "").trim() || "./data/desk.json";
const config = { dataFile } as Parameters<typeof writePasswordRecord>[0];
mkdirSync(dirname(dataFile), { recursive: true });

let password: string;
if (process.argv.includes("--random")) {
  password = randomBytes(18).toString("base64url");
} else {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.error(`Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
    process.exit(2);
  }
}
writePasswordRecord(config, hashPassword(password));
if (process.argv.includes("--random")) process.stdout.write(password + "\n");
