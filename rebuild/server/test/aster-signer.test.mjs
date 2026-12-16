/**
 * Aster's EIP-712 API-wallet signer, offline.
 *
 * Three different kinds of claim are being separated here, because they fail in
 * different ways and a single green run should not blur them:
 *
 *   1. **Published constants.** keccak256(""), keccak256("abc") and keccak256 of
 *      the pangram are the canonical Keccak-256 vectors used by every Ethereum
 *      library. If these are wrong nothing else in the file means anything. The
 *      empty-string case also pins the padding: Keccak-256 of "" is
 *      c5d2460186f7233c..., while SHA3-256 of "" is a7ffc6f8bf1ed766..., and a
 *      signer built on the wrong pad byte produces digests no venue agrees with.
 *
 *   2. **Vectors derived from the reference bundle itself.** The reference's own
 *      signing path is `zh0` (183699-183704), `Lh0` (183706-183716) and `Kwt`
 *      (183718-183731), and it was extracted from the deobfuscated bundle and run
 *      once, offline, to produce every vector marked "reference" below. That is
 *      stronger than a published example for this venue, because it is the exact
 *      code the shipped product signed with: the domain separator, the type
 *      hashes, the parameter-string order, the digest, the 65-byte `r || s || v`
 *      layout and the `v = 27 | 28` byte all come from one source.
 *
 *      As an independent cross-check that the extraction did not quietly
 *      fabricate something, the address of private key 0x...01 is
 *      0x7e5f4552091a69125d5dfcb7b8c2659029395bdf, the value every secp256k1
 *      example in circulation gives, and the `EIP712Domain(...)` type hash is
 *      8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f, the
 *      constant EIP-712 itself documents.
 *
 *   3. **Round trips.** Every signature recovers to the address whose key signed
 *      it. This is the one property that cannot be faked by copying a constant:
 *      it exercises the curve arithmetic, the low-s normalisation and the
 *      recovery bit together.
 *
 * Nothing here touches the network and nothing here needs a dependency.
 *
 *   node --experimental-strip-types rebuild/server/test/aster-signer.test.mjs
 */

import assert from "node:assert/strict";

import {
  ASTER_DOMAIN_TYPE_HASH,
  ASTER_EIP712_DOMAIN,
  ASTER_MESSAGE_TYPE_HASH,
  asterDomainSeparator,
  asterParamString,
  asterTypedDataDigest,
  bytesToHex,
  createAsterSigner,
  hexToBytes,
  keccak256,
  keccak256Hex,
  privateKeyToAddress,
  recoverAddress,
  signDigest,
  utf8,
} from "../src/execution/aster-signer.ts";
import { VenueRefusal } from "../src/execution/types.ts";

let checks = 0;
function ok(what, fn) {
  fn();
  checks += 1;
  console.log(`  ok ${what}`);
}

/** A refusal, never a raw Error, with the sentence an operator will read. */
function refuses(what, fn, pattern) {
  ok(what, () => {
    let thrown = null;
    try {
      fn();
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, "expected a refusal and nothing was thrown");
    assert.ok(thrown instanceof VenueRefusal, `expected a VenueRefusal, got ${thrown?.name}`);
    assert.match(thrown.message, pattern);
  });
}

/* ========================================================================== */
/* 1. keccak256: published vectors                                            */
/* ========================================================================== */

console.log("\nkeccak256");

ok('keccak256("") is c5d24601...a470', () => {
  assert.equal(
    keccak256Hex(new Uint8Array()),
    "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
  );
});

ok('keccak256("abc") is 4e03657a...6c45', () => {
  assert.equal(keccak256Hex("abc"), "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
});

ok("keccak256 of the pangram is 4d741b6f...aa15", () => {
  assert.equal(
    keccak256Hex("The quick brown fox jumps over the lazy dog"),
    "4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15",
  );
});

ok("the pad byte is 0x01, not SHA3-256's 0x06", () => {
  // SHA3-256("") is a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a.
  // The same permutation with the wrong suffix lands there, so this is the one
  // assertion that separates the two functions.
  assert.notEqual(
    keccak256Hex(new Uint8Array()),
    "a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a",
  );
});

/* ========================================================================== */
/* 2. keccak256: multi-block absorption (reference)                           */
/* ========================================================================== */

console.log("\nkeccak256 across the 136-byte rate boundary (reference)");

/*
 * Vectors produced by the bundle's own keccak256 (`XB`, 181720) over UTF-8
 * bytes. Three lengths around the rate and two longer ones, so the padding of a
 * block that is exactly full (136) and the multi-block absorb loop are both
 * covered. The single-block published vectors above cannot see either bug.
 */
const RATE_VECTORS = [
  [135, "34367dc248bbd832f4e3e69dfaac2f92638bd0bbd18f2912ba4ef454919cf446"],
  [136, "a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e"],
  [137, "d869f639c7046b4929fc92a4d988a8b22c55fbadb802c0c66ebcd484f1915f39"],
  [200, "96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d"],
  [1000, "b6a4ac1f51884d71f30fa397a5e155de3099e11fc0edef5d08b646e621e19de9"],
];

for (const [length, digest] of RATE_VECTORS) {
  ok(`keccak256 of ${length} bytes of "a" matches the reference`, () => {
    assert.equal(keccak256Hex("a".repeat(length)), digest);
  });
}

/* ========================================================================== */
/* 3. The typed-data skeleton                                                 */
/* ========================================================================== */

console.log("\nEIP-712 domain and type hashes (reference)");

ok("the domain is the one in the bundle (_le, 183594-183599)", () => {
  assert.deepEqual(ASTER_EIP712_DOMAIN, {
    name: "AsterSignTransaction",
    version: "1",
    chainId: 1666,
    verifyingContract: "0x0000000000000000000000000000000000000000",
  });
});

ok("the domain type hash is EIP-712's own constant", () => {
  assert.equal(
    bytesToHex(ASTER_DOMAIN_TYPE_HASH),
    "8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f",
  );
});

ok("the struct type is Message(string msg) and its hash matches", () => {
  assert.equal(
    bytesToHex(ASTER_MESSAGE_TYPE_HASH),
    "c4cfb57eea370ef2a92403a7e865b2de262d7ca272333665b54ad7e6a602ef68",
  );
});

ok("the domain separator matches vh0 (183672-183676)", () => {
  assert.equal(
    bytesToHex(asterDomainSeparator()),
    "a95d0a7a6f3f17fcebb0c2336645385ce79cde7523f71ab147fdb7f15e9f37f9",
  );
});

/* ========================================================================== */
/* 4. End to end: the parameter string, the digest, the signature             */
/* ========================================================================== */

console.log("\nparameter string, digest and signature (reference)");

/*
 * Each vector is a matched pair: `apiKey` is the address `apiSecret` controls,
 * which is what `Yle` (183745-183756) enforces before the key is ever used, so
 * the same inputs can be handed to the factory here.
 *
 * The `nonce` values are the microseconds the reference sends (`Zwt`,
 * 183735-183743: `Math.trunc(seconds) * 1000`, monotonic per signer). Nothing in
 * the signature depends on that being a clock rather than an opaque string,
 * which is why a literal here is enough.
 */
const VECTORS = [
  {
    note: "one order-shaped parameter set",
    apiKey: "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
    apiSecret: "0x" + "11".repeat(32),
    passphrase: "0x" + "33".repeat(20),
    params: { symbol: "BTCUSDT", side: "BUY" },
    nonce: "1700000000000000",
    paramString:
      "symbol=BTCUSDT&side=BUY&nonce=1700000000000000&signer=0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
    digest: "c4f385b4047729eb8322722ec2c1aa9e321616fe3eabce343a310a1f16d92f5b",
    signature:
      "0x6d0491fa3fa39852ec53e81aae5835c8932df1b3548bb1ea9cc7d13d4e6309ea1cb270e9ee071a477689bafeeddcb4a035e8d501d7f0455c8affca314f8b8dce1b",
    v: 27,
  },
  {
    note: "a LIMIT order, where a decimal price goes through the string",
    apiKey: "0x8fd379246834eac74b8419ffda202cf8051f7a03",
    apiSecret: "0x" + "aa".repeat(32),
    passphrase: "0x" + "44".repeat(20),
    params: { symbol: "ETHUSDT", side: "SELL", quantity: "0.5", type: "LIMIT", price: "3000.5" },
    nonce: "1712345678901234",
    paramString:
      "symbol=ETHUSDT&side=SELL&quantity=0.5&type=LIMIT&price=3000.5&nonce=1712345678901234" +
      "&signer=0x8fd379246834eac74b8419ffda202cf8051f7a03",
    digest: "00b6ecc1919733909bd7e3b596c5100d608109ad19376c66d16fdb44ea086121",
    signature:
      "0xa495c97729f2b491712739280b9808fbc92d638c44579eddbd7cdeb409d8a3917cce22e59d45cc5ab0980f73cbc5eb6be2e59d9b9273638a1b58d8c16797450d1c",
    v: 28,
  },
  {
    note: "private key 1, the address every secp256k1 example gives",
    apiKey: "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    apiSecret: "0x" + "00".repeat(31) + "01",
    passphrase: "",
    params: { symbol: "BTCUSDT" },
    nonce: "1",
    paramString: "symbol=BTCUSDT&nonce=1&signer=0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    digest: "3c871d28b29f1509aed4f10e3317a16fec664583db2859305af1e991531d95a7",
    signature:
      "0x5787f436325394e37fdacb34d9ae3aeaf4879685dbdb7bac10fd8245a296bd4e0fa402873a6c8476e768e75d7a78dd9b5b48e3987692b880129dce0e11c0ffe91c",
    v: 28,
  },
  {
    note: "no parameters at all, so the string is nonce and signer only",
    apiKey: "0x5cbdd86a2fa8dc4bddd8a8f69dba48572eec07fb",
    apiSecret: "0x" + "33".repeat(32),
    passphrase: "0x" + "55".repeat(20),
    params: {},
    nonce: "1699999999999999",
    paramString: "nonce=1699999999999999&signer=0x5cbdd86a2fa8dc4bddd8a8f69dba48572eec07fb",
    digest: "1daa3fe387c24747c4d48fbdcfc446dd25a07937dba713ba3d3c3774b582e4e0",
    signature:
      "0x768cf75b7c098dc79fad6d5f17445d0052e55c1281885aca54590cda979750737b1e08909b435502b2208295e7a196eb69798de823b15b736bf550923d30acec1c",
    v: 28,
  },
];

for (const vector of VECTORS) {
  ok(`a signature over ${vector.note} matches the reference byte for byte`, () => {
    const signer = createAsterSigner({
      apiKey: vector.apiKey,
      apiSecret: vector.apiSecret,
      passphrase: vector.passphrase,
    });
    assert.equal(signer.signer, vector.apiKey);
    assert.equal(signer.user, vector.passphrase);

    const paramString = signer.params(vector.params, vector.nonce);
    assert.equal(paramString, vector.paramString, "the string signed is the string sent");

    const digest = asterTypedDataDigest(paramString);
    assert.equal(bytesToHex(digest), vector.digest);

    const signature = signer.sign({ paramString, nonce: vector.nonce, timestamp: 0 });
    assert.equal(signature, vector.signature);

    const bytes = hexToBytes(signature);
    assert.equal(bytes.length, 65, "r || s || v is 65 bytes");
    assert.equal(bytes[64], vector.v, "v is 27 or 28, appended last");
    assert.equal(recoverAddress(digest, bytes), vector.apiKey, "recovery gives the signer");
  });
}

/* ========================================================================== */
/* 5. Determinism and the low-s rule                                          */
/* ========================================================================== */

console.log("\ndeterminism and normalisation");

ok("signing the same input twice gives the identical signature", () => {
  const signer = createAsterSigner({
    apiKey: "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
    apiSecret: "0x" + "11".repeat(32),
    passphrase: "0x" + "33".repeat(20),
  });
  const paramString = signer.params({ symbol: "BTCUSDT", side: "BUY" }, "1700000000000000");
  const first = signer.sign({ paramString, nonce: "1700000000000000", timestamp: 1 });
  const second = signer.sign({ paramString, nonce: "1700000000000000", timestamp: 2 });
  assert.equal(first, second, "the timestamp is not part of the digest, so it cannot change the signature");
});

ok("every signature is low-s, and v is 27 or 28", () => {
  // The order of secp256k1, and half of it: anything above half is high-s, which
  // the reference's curve library never emits (Kwt, 183718-183731).
  const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const half = order >> 1n;
  for (const vector of VECTORS) {
    const signature = hexToBytes(vector.signature);
    const s = BigInt(`0x${bytesToHex(signature.subarray(32, 64))}`);
    assert.ok(s > 0n && s <= half, `s must be in the lower half, got ${s.toString(16)}`);
    assert.ok(signature[64] === 27 || signature[64] === 28);
  }
});

ok("a different digest gives a different signature, so nothing is cached", () => {
  const key = "0x" + "11".repeat(32);
  const one = bytesToHex(signDigest(keccak256(utf8("one")), key));
  const two = bytesToHex(signDigest(keccak256(utf8("two")), key));
  assert.notEqual(one, two);
});

/* ========================================================================== */
/* 6. Refusals                                                                */
/* ========================================================================== */

console.log("\nrefusals");

const GOOD_KEY = "0x" + "11".repeat(32);
const GOOD_ADDRESS = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";

refuses(
  "a signer address that is not 40 hex characters is refused",
  () => createAsterSigner({ apiKey: "0x1234", apiSecret: GOOD_KEY }),
  /must be a 40-character hex wallet address/,
);

refuses(
  "a private key that is not 64 hex characters is refused",
  () => createAsterSigner({ apiKey: GOOD_ADDRESS, apiSecret: "0xdead" }),
  /must be 64 hex characters/,
);

refuses(
  "a private key of zero is refused as not a secp256k1 key",
  () => createAsterSigner({ apiKey: GOOD_ADDRESS, apiSecret: "0x" + "00".repeat(32) }),
  /not a valid secp256k1 key/,
);

refuses(
  "a private key that does not control the address is refused before anything is sent",
  () => createAsterSigner({ apiKey: "0x" + "22".repeat(20), apiSecret: GOOD_KEY }),
  /this private key controls 0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a/,
);

refuses(
  "a master wallet that is not an address is refused",
  () => createAsterSigner({ apiKey: GOOD_ADDRESS, apiSecret: GOOD_KEY, passphrase: "0xnope" }),
  /master wallet \(user\) address must be a 40-character hex wallet address/,
);

refuses(
  "no address and no key is refused in one sentence",
  () => createAsterSigner({}),
  /both required to sign/,
);

refuses(
  "a parameter value outside the ASCII signing set is refused",
  () => asterParamString({ symbol: "BTCUSDT", note: "caf\u00e9" }, "1", GOOD_ADDRESS),
  /carries a character that Aster's two published signing examples encode differently/,
);

refuses(
  "a parameter key outside the ASCII signing set is refused",
  () => asterParamString({ "sym\u00e9ol": "BTCUSDT" }, "1", GOOD_ADDRESS),
  /carries a character/,
);

refuses(
  "a parameter string without the signer field is not signed",
  () => {
    const signer = createAsterSigner({ apiKey: GOOD_ADDRESS, apiSecret: GOOD_KEY });
    signer.sign({ paramString: "symbol=BTCUSDT&nonce=1", nonce: "1", timestamp: 0 });
  },
  /refusing to sign a parameter string that does not carry signer=/,
);

refuses(
  "a 64-byte signature is not treated as a signed one",
  () => recoverAddress(new Uint8Array(32), new Uint8Array(64)),
  /a signature is 65 bytes/,
);

/* ========================================================================== */
/* 7. Odds and ends                                                           */
/* ========================================================================== */

console.log("\nparameter-string shape");

ok("an undefined parameter is skipped rather than sent as the text undefined", () => {
  assert.equal(
    asterParamString({ symbol: "BTCUSDT", price: undefined }, "1", GOOD_ADDRESS),
    `symbol=BTCUSDT&nonce=1&signer=${GOOD_ADDRESS}`,
  );
});

ok("parameters keep insertion order, then nonce, then signer (Lh0, 183706-183716)", () => {
  assert.equal(
    asterParamString({ side: "BUY", symbol: "BTCUSDT" }, "9", GOOD_ADDRESS),
    `side=BUY&symbol=BTCUSDT&nonce=9&signer=${GOOD_ADDRESS}`,
  );
});

ok("an address in the wrong case or with whitespace is normalised, not rejected", () => {
  const signer = createAsterSigner({
    apiKey: `  ${GOOD_ADDRESS.toUpperCase().replace("0X", "0x")}  `,
    apiSecret: GOOD_KEY,
  });
  assert.equal(signer.signer, GOOD_ADDRESS);
});

ok("the address a key controls is the last 20 bytes of keccak256(x || y)", () => {
  assert.equal(privateKeyToAddress("0x" + "00".repeat(31) + "01"), "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  assert.equal(privateKeyToAddress(GOOD_KEY), GOOD_ADDRESS);
  assert.equal(keccak256(utf8("")).length, 32);
});

console.log(`\nPASS aster-signer ${checks} checks`);
