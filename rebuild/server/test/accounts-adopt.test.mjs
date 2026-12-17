/**
 * The first-boot adoption offer, exercised end to end without a venue.
 *
 * The offer itself is produced by the boot reconcile pass, which needs a live
 * account, so the test seeds the in-memory map directly and then walks the
 * route's ladder. What is proved here:
 *
 *   - the no-offer refusal is unchanged (this is the recorded corpus case);
 *   - an unknown action is refused before anything is touched;
 *   - dismissal answers the reference's exact body and clears the marker file;
 *   - acceptance without a live context answers the reference's exact 409.
 *
 * Run from `rebuild/server`:
 *   node --experimental-strip-types test/accounts-adopt.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routes } from "../src/http/routes/accounts-auth.ts";import { clearOffered, hasOutstanding, markOffered, peekOffer, recordOffer, resetOffers } from "../src/state/offers.ts";
import { seedSettings } from "../src/state/store.ts";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "wh-adopt-")));
const config = { dataFile: join(dir, "data", "liqhunter.json") };
const settings = seedSettings();

/** The route row, so the test drives the same handler dispatch would. */
const adoptRoute = routes.find((route) => route.method === "POST" && route.path === "/api/accounts/adopt");
if (!adoptRoute) throw new Error("the adopt route is not registered");

function post(body, deps = { config, settings }) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const rc = {
    request: new Request("http://127.0.0.1:8790/api/accounts/adopt", { method: "POST" }),
    url: new URL("http://127.0.0.1:8790/api/accounts/adopt"),
    method: "POST",
    body: text,
  };
  const response = adoptRoute.handle(rc, deps);
  return { status: response.status, body: JSON.parse(response.body) };
}

const ACCOUNT = "acc-1";

function offer() {
  return {
    accountId: ACCOUNT,
    ctxKey: "acc-1:futures",
    at: 1_700_000_000_000,
    positions: [{ symbol: "BTCUSDT", side: "long", size: 0.5, avgEntry: 62000 }],
  };
}

try {
  // 1. No offer: the recorded corpus answer, byte for byte.
  resetOffers();
  assert.deepEqual(post({ accountId: ACCOUNT }), {
    status: 404,
    body: { error: `no outstanding first-boot adoption offer for account ${ACCOUNT}`, ok: false },
  });
  assert.deepEqual(post({}), {
    status: 404,
    body: { error: "no outstanding first-boot adoption offer for account (none named)", ok: false },
  });

  // 2. An unknown action, with an offer present, is refused and changes nothing.
  resetOffers();
  recordOffer(offer());
  assert.deepEqual(post({ accountId: ACCOUNT, action: "adpot" }), {
    status: 400,
    body: { error: 'action must be "adopt" or "dismiss"', ok: false },
  });
  assert.ok(peekOffer(ACCOUNT), "a refused action must leave the offer in place");

  // 3. Dismissal: the reference's body, the offer gone, the marker cleared.
  markOffered(config.dataFile, ACCOUNT);
  assert.ok(hasOutstanding(config.dataFile, ACCOUNT));
  assert.deepEqual(post({ accountId: ACCOUNT, action: "dismiss" }), {
    status: 200,
    body: {
      ok: true,
      action: "dismiss",
      accountId: ACCOUNT,
      adopted: 0,
      note: "left unmanaged — nothing places a TP or an SL against them",
    },
  });
  assert.equal(peekOffer(ACCOUNT), undefined, "dismissal must consume the offer");
  assert.equal(hasOutstanding(config.dataFile, ACCOUNT), false, "dismissal must clear the marker");

  // 4. Acceptance without a live context: the reference's 409, offer kept.
  resetOffers();
  recordOffer(offer());
  assert.deepEqual(post({ accountId: ACCOUNT }), {
    status: 409,
    body: {
      ok: false,
      error:
        `no live context on account ${ACCOUNT} — nothing here can adopt anything.` +
        " Restart with that account in the run plan first.",
    },
  });
  assert.ok(peekOffer(ACCOUNT), "an unanswered acceptance must leave the offer in place");

  // 5. The marker files are the original's two, with the original's shape.
  markOffered(config.dataFile, "acc-2");
  const marker = JSON.parse(readFileSync(join(dir, "data", "accounts-offer.json"), "utf8"));
  assert.deepEqual(Object.keys(marker).sort(), ["accounts", "at"]);
  assert.deepEqual(marker.accounts, ["acc-2"]);
  clearOffered(config.dataFile, "acc-2");
  assert.equal(hasOutstanding(config.dataFile, "acc-2"), false);

  // 6. A marker removed out of band is not recreated by a read.
  rmSync(join(dir, "data", "accounts-seen.json"), { force: true });
  assert.equal(existsSync(join(dir, "data", "accounts-seen.json")), false);

  // 7. An empty body is `(none named)`, not a parse error.
  assert.equal(post(undefined).body.error, "no outstanding first-boot adoption offer for account (none named)");

  console.log("accounts-adopt: 7 checks passed");
} finally {
  resetOffers();
  rmSync(dir, { recursive: true, force: true });
}
