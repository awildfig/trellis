/**
 * All six venues with an order path, through a booted server.
 *
 * The unit tests prove each adapter against the fake venue in-process. This file
 * proves the same six venues through the real HTTP surface an operator uses:
 * binance, bitget, bitunix, weex, blofin and aster. Each gets a sealed account
 * store, a spawned server, `/api/terminal/order/plan`, then
 * `/api/terminal/order`, then the lost-acknowledgement path in both of its
 * outcomes. Nothing is mocked that the product itself would not have.
 *
 * The fake venue speaks each venue's wire shapes; `harness/fake-venue/server.mjs`
 * records what each adapter actually sent, which is how a lost acknowledgement is
 * resolved from the venue's own book rather than from a stored guess.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_CREDENTIALS, startFakeVenue } from "../../../harness/fake-venue/server.mjs";
import { AccountStore, sealCredential } from "../src/state/account-store.ts";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "src", "server.ts");
const SECRET = "venues-test-secret";

/**
 * Aster's three credential slots are not names for the same thing: the apiKey
 * slot is the API wallet ADDRESS, the apiSecret slot is its private key, and the
 * passphrase slot is the master wallet that owns it (spec/execution.md 4.5). The
 * pair below is the first vector in `aster-signer.test.mjs`, so a signature made
 * here is recoverable to the address the account names.
 */
const ASTER_CREDENTIALS = {
  apiKey: "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
  apiSecret: "0x" + "11".repeat(32),
  passphrase: "0x" + "33".repeat(20),
};

const VENUES = [
  { id: "binance", wireQty: "0.3", policy: "grid-assert" },
  { id: "bitget", wireQty: "0.3", policy: "plain-decimal" },
  { id: "bitunix", wireQty: "0.3", policy: "plain-decimal" },
  { id: "weex", wireQty: "0.3", policy: "plain-decimal" },
  { id: "blofin", wireQty: "1", policy: "nearest-lot", lostQty: 1 },
  { id: "aster", wireQty: "0.300", policy: "precision-render", credentials: ASTER_CREDENTIALS },
];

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

function writeStore(path, venue) {
  const credentials = { ...DEFAULT_CREDENTIALS, ...(venue.credentials ?? {}) };
  const salt = randomBytes(16).toString("hex");
  new AccountStore({ path, secret: SECRET }).write({
    salt,
    activeId: "env",
    accounts: [
      {
        id: "env",
        exchange: venue.id,
        label: `Fake ${venue.id}`,
        markets: ["futures"],
        apiKeyEnc: sealCredential(SECRET, salt, credentials.apiKey),
        apiSecretEnc: sealCredential(SECRET, salt, credentials.apiSecret),
        apiPassphraseEnc: sealCredential(SECRET, salt, credentials.passphrase),
      },
    ],
  });
}

async function boot(venue, venueUrl) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `cd-venue-${venue.id}-`)));
  const accountsFile = join(root, "accounts.json");
  writeStore(accountsFile, venue);
  const port = await freePort();
  const logs = [];
  const child = spawn(process.execPath, ["--experimental-strip-types", SERVER], {
    cwd: join(here, ".."),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CURRENTS_DATA: join(root, "desk.json"),
      CURRENTS_ACCOUNTS: accountsFile,
      CURRENTS_SECRET: SECRET,
      CURRENTS_BINANCE_REST: venueUrl,
      CURRENTS_BITGET_REST: venueUrl,
      CURRENTS_BITUNIX_REST: venueUrl,
      CURRENTS_WEEX_REST: venueUrl,
      CURRENTS_BLOFIN_REST: venueUrl,
      CURRENTS_ASTER_REST: venueUrl,
      CURRENTS_ORDER_TIMEOUT_MS: "1000",
      CURRENTS_ENGINE_BIN: join(root, "no-such-core"),
      CURRENTS_ENGINE_MAX_RESTARTS: "0",
      CURRENTS_LIQ_FEED: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let up = false;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) {
        up = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!up) throw new Error(`server for ${venue.id} never answered health: ${logs.join("")}`);
  return {
    base,
    logs,
    close: () =>
      new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill();
      }),
  };
}

async function post(base, path, body) {
  const answer = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await answer.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // a refusal with no body
  }
  return { status: answer.status, json, text };
}

const TICKET = {
  ctx: "env:futures",
  symbol: "BTCUSDT",
  side: "buy",
  positionSide: "long",
  type: "market",
  qty: 0.3,
};

let venue;
before(async () => {
  venue = await startFakeVenue();
});
after(async () => {
  await venue?.close();
});

for (const venueSpec of VENUES) {
  describe(`${venueSpec.id} through a booted server`, () => {
    let server;
    before(async () => {
      server = await boot(venueSpec, venue.url);
    });
    after(async () => {
      await server?.close();
    });

    test("the plan names the venue, its client id and how the number is rendered", async () => {
      const plan = await post(server.base, "/api/terminal/order/plan", TICKET);
      assert.equal(plan.status, 200, plan.text);
      assert.equal(plan.json.plan.venue, venueSpec.id);
      assert.equal(plan.json.plan.wireQty, venueSpec.wireQty);
      assert.equal(plan.json.plan.numberPolicy, venueSpec.policy);
      assert.match(plan.json.plan.clientId, /^[\w.:/-]{1,36}$/);
      assert.deepEqual(plan.json.refusals, []);
    });

    test("the order is placed, acknowledged and filled at the venue", async () => {
      const plan = await post(server.base, "/api/terminal/order/plan", TICKET);
      const sent = await post(server.base, "/api/terminal/order", {
        ...TICKET,
        confirmQty: plan.json.plan.qty,
        clientId: plan.json.plan.clientId,
      });
      assert.equal(sent.status, 200, sent.text);
      assert.ok(sent.json.orderId, "the venue's order id came back");
      assert.equal(sent.json.clientId, plan.json.plan.clientId);
      const recorded = venue.state.orders.get(sent.json.orderId);
      assert.equal(recorded.venue, venueSpec.id === "bitget" ? "bitget-classic" : venueSpec.id);
      const sentWireId =
        venueSpec.id === "blofin" ? plan.json.plan.clientId.replace(/[^a-zA-Z0-9]/g, "") : plan.json.plan.clientId;
      assert.equal(recorded.clientId, sentWireId);
      assert.equal(recorded.state, "filled");
    });

    test("a lost acknowledgement that the venue booked is adopted, not duplicated", async () => {
      await fetch(`${venue.url}/__hold-next`, {
        method: "POST",
        body: JSON.stringify({
          venue: venueSpec.id === "bitget" ? "bitget-classic" : venueSpec.id,
          delayMs: 7_000,
          record: true,
        }),
      });
      const lost = await post(server.base, "/api/terminal/order", {
        ...TICKET,
        qty: venueSpec.lostQty ?? 0.1,
        confirmQty: venueSpec.lostQty ?? 0.1,
      });
      assert.equal(lost.status, 200, lost.text);
      assert.ok(lost.json.orderId);
      const recorded = venue.state.orders.get(lost.json.orderId);
      const wireId =
        venueSpec.id === "blofin" ? lost.json.clientId.replace(/[^a-zA-Z0-9]/g, "") : lost.json.clientId;
      assert.equal(recorded.clientId, wireId);
    });

    test("a lost acknowledgement with nothing at the venue is held, not retried blind", async () => {
      await fetch(`${venue.url}/__hold-next`, {
        method: "POST",
        body: JSON.stringify({
          venue: venueSpec.id === "bitget" ? "bitget-classic" : venueSpec.id,
          delayMs: 7_000,
          record: false,
        }),
      });
      const never = await post(server.base, "/api/terminal/order", {
        ...TICKET,
        side: "sell",
        positionSide: "short",
        qty: venueSpec.lostQty ?? 0.1,
        confirmQty: venueSpec.lostQty ?? 0.1,
      });
      assert.equal(never.status, 502, never.text);
      assert.equal(never.json.held, true);
      assert.match(never.json.error, /still awaiting exchange truth/);
    });
  });
}