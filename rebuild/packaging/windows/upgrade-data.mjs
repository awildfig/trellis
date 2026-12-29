/**
 * Puts an account and a bot into an installed desk's data folder, and checks later
 * that they are still there and that the saved key still opens. The Windows
 * packaging check runs it around an update.
 *   node --experimental-strip-types upgrade-data.mjs seed  <data folder> [checkout that wrote the old version]
 *   node --experimental-strip-types upgrade-data.mjs check <data folder> <desk address>
 * The desk must be stopped while seeding. Nothing here talks to a real exchange.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [, , action, data, third] = process.argv;
const here = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const checkout = action === "seed" && third ? resolve(third) : here;
const load = (path) => import(pathToFileURL(join(checkout, "rebuild", "server", path)).href);

const { AccountStore } = await load("src/state/account-store.ts");
const dataFile = join(data, "trellis.json");
const secret = readFileSync(join(data, "install.secret"), "utf8").trim();
const accounts = new AccountStore({ path: join(data, "accounts.json"), secret });

if (action === "seed") {
  const { loadSettings, saveSettings } = await load("src/state/store.ts");
  const { TradingDesk } = await load("src/trading/desk.ts");
  const { AVERAGING_DEFAULT } = await load("src/domain/averaging-bot.ts");
  const { startFakeBybit } = await load("test/fake-bybit/server.mjs");
  const exchange = await startFakeBybit();
  const { settings } = loadSettings(dataFile);
  const desk = new TradingDesk({ accounts, settings, dataFile, bybitBaseUrl: exchange.url });
  const { account } = await desk.connect({ exchange: "bybit", kind: "demo", apiKey: exchange.key, apiSecret: exchange.secret });
  settings.contexts[account.ctx].averagingBots = {
    "avg-kept": { name: "Kept", enabled: false, state: "off", settings: { ...AVERAGING_DEFAULT, symbol: "SOLUSDT" } },
  };
  saveSettings(dataFile, settings);
  console.log(`seeded account ${account.id} with one bot`);
} else {
  const [account] = accounts.list();
  assert.ok(account, "the account is still saved");
  assert.ok(accounts.credentialsFor(account.id).apiSecret, "its key still opens");
  const bots = Object.values(JSON.parse(readFileSync(dataFile, "utf8")).contexts).flatMap((c) => Object.values(c.averagingBots ?? {}));
  assert.ok(bots.some((bot) => bot.name === "Kept" && bot.settings.symbol === "SOLUSDT"), "the bot is still saved");
  const answer = await fetch(`${third}/api/accounts`);
  assert.equal(answer.status, 200);
  assert.ok(JSON.stringify(await answer.json()).includes(account.id), "the running desk lists the account");
  console.log("account, key and bot kept");
}
process.exit(0);
