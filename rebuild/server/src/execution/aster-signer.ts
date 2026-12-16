/**
 * Aster's EIP-712 API-wallet signer, in pure TypeScript.
 *
 * Every fact in this file came out of the reference bundle. The signing path is
 * `zh0` (183699-183704), `Lh0` (183706-183716) and `Kwt` (183718-183731), with
 * the typed-data constants in `_le` (183594-183599). Line numbers are of the
 * deobfuscated, pretty-printed bundle the rest of `spec/` cites.
 *
 * What the bundle says, in its own order:
 *
 *  1. The domain is `_le` (183594-183599): `name: "AsterSignTransaction"`,
 *     `version: "1"`, `chainId: 1666`,
 *     `verifyingContract: "0x0000000000000000000000000000000000000000"`.
 *  2. The only struct is `Message(string msg)` (string table index 231), so the
 *     type hash is `keccak256("Message(string msg)")` and the message value is
 *     the parameter string itself, not a field of an object.
 *  3. `zh0` (183699-183704) is:
 *
 *     ```js
 *     function zh0(r) {
 *         let e = vh0(_le.name, _le.version, _le.chainId, _le.verifyingContract),
 *             x = XB(T6(XB(E6("Message(string msg)")), XB(E6(r))));
 *         return XB(T6(new Uint8Array([25, 1]), e, x))
 *     }
 *     ```
 *
 *     `E6` is UTF-8 bytes (181522), `XB` is keccak256 (181720, rate 136 with
 *     suffix 1, i.e. Keccak-256 and **not** SHA3-256), `T6` is concatenation
 *     (181527). So the struct hash is `keccak256(typeHash || keccak256(msg))`,
 *     with the dynamic string collapsed to its hash rather than ABI-encoded with
 *     offset and length words (the shape viem's `encodeField` produces for a
 *     dynamic field, which is the likely provenance of this code). The digest is
 *     the standard `0x1901 || domain || struct`.
 *  4. `vh0` (183672-183676) builds the domain separator from the four-field
 *     type string, `uint256` for the chain id and a left-padded address word.
 *  5. `Lh0` (183706-183716) builds the parameter string: `Object.entries` order,
 *     skipping `undefined`, then `nonce`, then `signer`, through
 *     `URLSearchParams`. Both keys and values must match
 *     `/^[A-Za-z0-9._:\/-]*$/` (`oGe`, 183602), otherwise it refuses, because
 *     "Aster's two published signing examples encode [non-ASCII] differently".
 *  6. `Kwt` (183718-183731) signs the digest with `prehash: false` (the digest
 *     is already 32 bytes) and `format: "recovered"`, then emits
 *
 *     ```js
 *     i.set(n.subarray(1), 0), i[64] = 27 + n[0], { signature: "0x" + lP(i) }
 *     ```
 *
 *     i.e. 65 bytes as `r || s || v` with `v = 27 | 28`, hex, `0x` prefix. The
 *     underlying curve library normalises `s` to the lower half of the order on
 *     every signature, which is why `r || s || v` here is always low-s.
 *
 * Two things this file deliberately does **not** claim:
 *
 *  - the master wallet (`passphrase` slot) is not in the signature. The reference
 *    passes only `signer` and `privateKey` to `Kwt` (199139-199144); the master
 *    wallet is used for the account order lane (`UF`, 56434) and is required by
 *    the credential validator (`GIe`, 209371), not by the digest. It is accepted
 *    and validated here because the operator has to supply it and a wrong one
 *    means the wrong account, but it does not change a byte of the signature;
 *  - the reference's `LIQHUNTER_ASTER_NON_ASCII_SIGNING=encoded` escape hatch is
 *    not rebuilt. Its default is `"off"` (183610-183616), which is the branch
 *    implemented here: a parameter key or value outside `oGe` is refused. The
 *    escape hatch depends on `ja(r, { maxCodePoints: 64 })`, a canonicaliser
 *    this tree has not recovered, so it is refused rather than guessed at.
 *
 * `node:crypto` is used for exactly one primitive, HMAC-SHA256, in the RFC 6979
 * nonce derivation. That algorithm is stable in every Node build, which is the
 * property that matters. Keccak-256 and secp256k1 are implemented here instead:
 * `node:crypto` has secp256k1 ECDSA but its digest list is whatever the
 * platform's OpenSSL build happens to provide, so a rebuild that read keccak256
 * out of it would sign on one machine and throw on the next.
 */

import { createHmac } from "node:crypto";

import { type AsterSigner } from "./aster.ts";
import { VenueRefusal } from "./types.ts";

/* ========================================================================== */
/* Bytes and hex                                                              */
/* ========================================================================== */

const HEX_DIGITS = "0123456789abcdef";

/** Lower-case hex, no `0x`, exactly what `lP` (181488-181493) produces. */
export function bytesToHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += HEX_DIGITS[byte >> 4] + HEX_DIGITS[byte & 15];
  return text;
}

/** Hex to bytes, tolerant of a `0x` prefix and of either case (`dP`, 181499). */
export function hexToBytes(text: string): Uint8Array {
  const body = text.startsWith("0x") || text.startsWith("0X") ? text.slice(2) : text;
  if (body.length % 2 !== 0) throw new RangeError("hex string expected, got an odd number of characters");
  const bytes = new Uint8Array(body.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    const pair = body.slice(index * 2, index * 2 + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(pair)) throw new RangeError(`hex string expected, got "${pair}"`);
    bytes[index] = Number.parseInt(pair, 16);
  }
  return bytes;
}

/** UTF-8 bytes, the `E6` primitive (181522-181525). */
export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function bigIntToBytes(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let rest = value;
  for (let index = length - 1; index >= 0; index -= 1) {
    out[index] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/* ========================================================================== */
/* Keccak-256                                                                 */
/* ========================================================================== */

/*
 * Keccak-f[1600], the original Keccak permutation with the `0x01` padding that
 * Ethereum uses (`XB`, 181720: rate 136, suffix 1, output 32). SHA3-256 is the
 * same permutation with `0x06` padding and is a different function; a signer
 * built on SHA3 produces a digest no venue will ever agree with.
 *
 * Lanes are `bigint` rather than split 32-bit halves. One hash per order is
 * nothing next to a round trip, so clarity is worth more than the constant
 * factor a 32-bit port would buy.
 */

const MASK64 = 0xffffffffffffffffn;
const KECCAK_ROUNDS = 24;

const ROUND_CONSTANTS: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

/** rho offsets, indexed `x + 5y` as the state is. */
const ROTATIONS: readonly bigint[] = [
  0n, 1n, 62n, 28n, 27n,
  36n, 44n, 6n, 55n, 20n,
  3n, 10n, 43n, 25n, 39n,
  41n, 45n, 15n, 21n, 8n,
  18n, 2n, 61n, 56n, 14n,
];

function rotateLeft(value: bigint, distance: bigint): bigint {
  if (distance === 0n) return value & MASK64;
  return ((value << distance) | (value >> (64n - distance))) & MASK64;
}

function keccakF1600(state: BigUint64Array): void {
  const columns = new BigUint64Array(5);
  const scratch = new BigUint64Array(25);
  for (let round = 0; round < KECCAK_ROUNDS; round += 1) {
    // theta
    for (let x = 0; x < 5; x += 1) {
      columns[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x += 1) {
      const delta = columns[(x + 4) % 5] ^ rotateLeft(columns[(x + 1) % 5], 1n);
      for (let y = 0; y < 5; y += 1) state[x + 5 * y] ^= delta;
    }
    // rho and pi
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        scratch[y + 5 * ((2 * x + 3 * y) % 5)] = rotateLeft(state[x + 5 * y], ROTATIONS[x + 5 * y]);
      }
    }
    // chi
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 5; x += 1) {
        const notNext = ~scratch[((x + 1) % 5) + 5 * y] & MASK64;
        state[x + 5 * y] = scratch[x + 5 * y] ^ (notNext & scratch[((x + 2) % 5) + 5 * y]);
      }
    }
    // iota
    state[0] ^= ROUND_CONSTANTS[round];
  }
}

const KECCAK_RATE = 136;
const KECCAK_OUTPUT = 32;

/** Keccak-256 over bytes. Not SHA3-256: the pad byte is `0x01`, not `0x06`. */
export function keccak256(input: Uint8Array): Uint8Array {
  const state = new BigUint64Array(25);
  const padded = new Uint8Array((Math.floor(input.length / KECCAK_RATE) + 1) * KECCAK_RATE);
  padded.set(input);
  padded[input.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;

  for (let offset = 0; offset < padded.length; offset += KECCAK_RATE) {
    for (let lane = 0; lane < KECCAK_RATE / 8; lane += 1) {
      let value = 0n;
      for (let byte = 7; byte >= 0; byte -= 1) {
        value = (value << 8n) | BigInt(padded[offset + lane * 8 + byte]);
      }
      state[lane] ^= value;
    }
    keccakF1600(state);
  }

  const out = new Uint8Array(KECCAK_OUTPUT);
  for (let lane = 0; lane < KECCAK_OUTPUT / 8; lane += 1) {
    let value = state[lane];
    for (let byte = 0; byte < 8; byte += 1) {
      out[lane * 8 + byte] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return out;
}

/** The common case: keccak256 of a UTF-8 string, hex without `0x`. */
export function keccak256Hex(value: Uint8Array | string): string {
  return bytesToHex(keccak256(typeof value === "string" ? utf8(value) : value));
}

/* ========================================================================== */
/* secp256k1                                                                  */
/* ========================================================================== */

/*
 * Field and curve constants. `p`, `n`, `Gx`, `Gy` are the literals the bundle's
 * curve library carries (`sGe`, 183531-183539), written out here so the two can
 * be diffed by eye rather than taken on trust.
 */

const FIELD = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_ORDER = ORDER >> 1n;
const GENERATOR_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GENERATOR_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

interface Point {
  readonly x: bigint;
  readonly y: bigint;
}

const GENERATOR: Point = { x: GENERATOR_X, y: GENERATOR_Y };

function mod(value: bigint, base: bigint = FIELD): bigint {
  const remainder = value % base;
  return remainder < 0n ? remainder + base : remainder;
}

/** Modular inverse by the extended Euclidean algorithm. */
function modInverse(value: bigint, base: bigint): bigint {
  let low = mod(value, base);
  if (low === 0n) throw new RangeError("no modular inverse for zero");
  // `low` and `carry` are remainders; `a` and `b` are their coefficients, so the
  // invariant `a * value === low (mod base)` holds on every pass. When `low`
  // reaches 1, `a` is the inverse.
  let carry = base;
  let a = 1n;
  let b = 0n;
  while (low > 1n) {
    const quotient = carry / low;
    [carry, low] = [low, carry - quotient * low];
    [a, b] = [b - quotient * a, a];
  }
  return mod(a, base);
}

function powMod(base: bigint, exponent: bigint, modulo: bigint): bigint {
  let result = 1n;
  let factor = mod(base, modulo);
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = (result * factor) % modulo;
    factor = (factor * factor) % modulo;
    power >>= 1n;
  }
  return result;
}

/** Point addition on y^2 = x^3 + 7; `null` is the point at infinity. */
function addPoints(left: Point | null, right: Point | null): Point | null {
  if (!left) return right;
  if (!right) return left;
  if (left.x === right.x) {
    if (mod(left.y + right.y) === 0n) return null;
    const slope = mod(3n * left.x * left.x * modInverse(2n * left.y, FIELD));
    const x = mod(slope * slope - 2n * left.x);
    return { x, y: mod(slope * (left.x - x) - left.y) };
  }
  const slope = mod((right.y - left.y) * modInverse(right.x - left.x, FIELD));
  const x = mod(slope * slope - left.x - right.x);
  return { x, y: mod(slope * (left.x - x) - left.y) };
}

/** Scalar multiplication, double and add. Small scalars and one call per order. */
function multiplyPoint(scalar: bigint, point: Point): Point | null {
  let result: Point | null = null;
  let addend: Point | null = point;
  let remaining = scalar;
  while (remaining > 0n) {
    if (remaining & 1n) result = addPoints(result, addend);
    addend = addPoints(addend, addend);
    remaining >>= 1n;
  }
  return result;
}

/**
 * The address a private key controls: the last 20 bytes of `keccak256(x || y)`
 * over the uncompressed public key without its `0x04` prefix (`wh0`,
 * 183654-183659, which is `getPublicKey(key, false).subarray(1)`, hashed, tail).
 */
export function privateKeyToAddress(privateKey: Uint8Array | string): string {
  const scalar = bytesToBigInt(typeof privateKey === "string" ? hexToBytes(privateKey) : privateKey);
  if (scalar <= 0n || scalar >= ORDER) {
    throw new VenueRefusal("aster: the signer private key is not a valid secp256k1 key");
  }
  const point = multiplyPoint(scalar, GENERATOR);
  if (!point) throw new VenueRefusal("aster: the signer private key is not a valid secp256k1 key");
  const uncompressed = concatBytes([bigIntToBytes(point.x, 32), bigIntToBytes(point.y, 32)]);
  return `0x${bytesToHex(keccak256(uncompressed).subarray(12))}`;
}

/* ========================================================================== */
/* Deterministic nonce, RFC 6979                                              */
/* ========================================================================== */

/*
 * RFC 6979 section 3.2 with HMAC-SHA256. The reference bundle's curve library
 * uses the same derivation, which is why the signatures below are reproducible:
 * a signing scheme that picked `k` at random would produce a different valid
 * signature every time and could not be compared byte for byte with the venue's
 * own example.
 *
 * HMAC-SHA256 comes from `node:crypto`. It is the one primitive here that is
 * genuinely stable across every platform build, unlike keccak256.
 */

function hmacSha256(key: Uint8Array, ...parts: readonly Uint8Array[]): Uint8Array {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part);
  return new Uint8Array(mac.digest());
}

function* candidateNonces(privateKey: bigint, digest: Uint8Array): Generator<bigint> {
  const scalar = bigIntToBytes(privateKey, 32);
  // bits2octets(h1): the digest reduced modulo the order, as 32 bytes.
  const reduced = bigIntToBytes(mod(bytesToBigInt(digest), ORDER), 32);
  let v = new Uint8Array(32).fill(1);
  let k = new Uint8Array(32).fill(0);
  k = hmacSha256(k, v, Uint8Array.of(0), scalar, reduced);
  v = hmacSha256(k, v);
  k = hmacSha256(k, v, Uint8Array.of(1), scalar, reduced);
  v = hmacSha256(k, v);
  for (;;) {
    v = hmacSha256(k, v);
    const candidate = bytesToBigInt(v);
    if (candidate >= 1n && candidate < ORDER) yield candidate;
    k = hmacSha256(k, v, Uint8Array.of(0));
    v = hmacSha256(k, v);
  }
}

/* ========================================================================== */
/* ECDSA                                                                      */
/* ========================================================================== */

/**
 * Sign a 32-byte digest, producing `r || s || v` with `v = 27 | 28`.
 *
 * `v` is the recovery id plus 27, which is the byte `Kwt` writes last
 * (183727): `i[64] = 27 + n[0]`. `s` is always normalised to the lower half of
 * the order, and when that flip happens the recovery parity flips with it, which
 * is what keeps `recoverAddress` honest for the low-s form.
 */
export function signDigest(digest: Uint8Array, privateKey: Uint8Array | string): Uint8Array {
  if (digest.length !== 32) {
    throw new VenueRefusal(`aster: secp256k1 signs a 32-byte digest, and this one is ${digest.length} bytes`);
  }
  const scalar = bytesToBigInt(typeof privateKey === "string" ? hexToBytes(privateKey) : privateKey);
  if (scalar <= 0n || scalar >= ORDER) {
    throw new VenueRefusal("aster: the signer private key is not a valid secp256k1 key");
  }
  const z = bytesToBigInt(digest);
  for (const nonce of candidateNonces(scalar, digest)) {
    const point = multiplyPoint(nonce, GENERATOR);
    if (!point) continue;
    // `r` is the x coordinate reduced modulo the order. When the coordinate
    // itself is at least the order, the recovery id would need the "x - n" form
    // and `v` would be 29 or 30 rather than 27 or 28. The reference would emit
    // that (its library allows ids 0..3), but no signature in the venue's own
    // examples does, and this build cannot express the form in 65 bytes without
    // inventing a convention, so the candidate is skipped. Probability ~2^-128.
    if (point.x >= ORDER) continue;
    const r = point.x;
    if (r === 0n) continue;
    let s = mod(modInverse(nonce, ORDER) * (z + r * scalar), ORDER);
    if (s === 0n) continue;
    let recovery = Number(point.y & 1n);
    if (s > HALF_ORDER) {
      s = ORDER - s;
      recovery ^= 1;
    }
    return concatBytes([bigIntToBytes(r, 32), bigIntToBytes(s, 32), Uint8Array.of(27 + recovery)]);
  }
  /* istanbul ignore next: candidateNonces is an infinite generator. */
  throw new Error("aster: no usable secp256k1 nonce was found");
}

/**
 * The address that produced a signature, or a refusal.
 *
 * This exists so the test can prove a round trip without a second library: the
 * signature is only meaningful if it recovers to the wallet whose key signed it.
 */
export function recoverAddress(digest: Uint8Array, signature: Uint8Array): string {
  if (digest.length !== 32) {
    throw new VenueRefusal(`aster: secp256k1 recovers from a 32-byte digest, and this one is ${digest.length} bytes`);
  }
  if (signature.length !== 65) {
    throw new VenueRefusal(`aster: a signature is 65 bytes (r, s, v), and this one is ${signature.length}`);
  }
  const r = bytesToBigInt(signature.subarray(0, 32));
  const s = bytesToBigInt(signature.subarray(32, 64));
  const v = signature[64];
  if (r <= 0n || r >= ORDER || s <= 0n || s >= ORDER) {
    throw new VenueRefusal("aster: the signature is not a valid secp256k1 signature");
  }
  const recovery = v >= 27 ? v - 27 : v;
  if (recovery !== 0 && recovery !== 1) {
    throw new VenueRefusal("aster: the signature's v byte is neither 27 nor 28");
  }
  // x = r for recovery ids 0 and 1; the 2 and 3 forms need r + n, which this
  // build refuses rather than half-implementing.
  const x = r;
  const alpha = mod(x * x * x + 7n);
  const beta = powMod(alpha, (FIELD + 1n) / 4n, FIELD);
  if (mod(beta * beta) !== alpha) {
    throw new VenueRefusal("aster: the signature does not name a point on secp256k1");
  }
  // Two candidate roots, and the recovery id's low bit says which one the
  // signature used: parity 0 for an even y, 1 for an odd y.
  const point: Point = { x, y: (beta & 1n) === BigInt(recovery) ? beta : FIELD - beta };
  const inverse = modInverse(r, ORDER);
  const z = mod(bytesToBigInt(digest), ORDER);
  // Q = r^-1 * (s * R - z * G), SEC 1 4.1.6, rewritten with `inverse = 1/r`.
  const left = multiplyPoint(mod(-z * inverse, ORDER), GENERATOR);
  const right = multiplyPoint(mod(s * inverse, ORDER), point);
  const sum = addPoints(left, right);
  if (!sum) throw new VenueRefusal("aster: the signature recovers the point at infinity");
  const uncompressed = concatBytes([bigIntToBytes(sum.x, 32), bigIntToBytes(sum.y, 32)]);
  return `0x${bytesToHex(keccak256(uncompressed).subarray(12))}`;
}

/* ========================================================================== */
/* EIP-712                                                                    */
/* ========================================================================== */

/** `_le` (183594-183599), verbatim. */
export const ASTER_EIP712_DOMAIN = {
  name: "AsterSignTransaction",
  version: "1",
  chainId: 1666,
  verifyingContract: "0x0000000000000000000000000000000000000000",
} as const;

/**
 * The domain type string viem derives from a domain of those four fields, and
 * the struct type string from string table index 231. Both are hashed as UTF-8.
 */
const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const MESSAGE_TYPE = "Message(string msg)";

/** `keccak256` of the two type strings, computed once at module load. */
export const ASTER_DOMAIN_TYPE_HASH = keccak256(utf8(DOMAIN_TYPE));
export const ASTER_MESSAGE_TYPE_HASH = keccak256(utf8(MESSAGE_TYPE));

/** `vh0` (183672-183676): the domain separator for the constant above. */
export function asterDomainSeparator(): Uint8Array {
  return keccak256(
    concatBytes([
      ASTER_DOMAIN_TYPE_HASH,
      keccak256(utf8(ASTER_EIP712_DOMAIN.name)),
      keccak256(utf8(ASTER_EIP712_DOMAIN.version)),
      bigIntToBytes(BigInt(ASTER_EIP712_DOMAIN.chainId), 32),
      bigIntToBytes(BigInt(ASTER_EIP712_DOMAIN.verifyingContract), 32),
    ]),
  );
}

/**
 * `zh0` (183699-183704): the digest Aster verifies.
 *
 * The whole parameter string is the `msg` field, hashed as one dynamic string
 * (`keccak256(typeHash || keccak256(msg))`, no ABI offset or length words).
 */
export function asterTypedDataDigest(paramString: string): Uint8Array {
  const structHash = keccak256(concatBytes([ASTER_MESSAGE_TYPE_HASH, keccak256(utf8(paramString))]));
  return keccak256(concatBytes([Uint8Array.of(0x19, 0x01), asterDomainSeparator(), structHash]));
}

/* ========================================================================== */
/* The parameter string                                                       */
/* ========================================================================== */

/**
 * `oGe` (183602): what a key and a value are allowed to contain.
 *
 * A `symbol` of `BTCUSDT`, a side, a decimal price and an address all pass. A
 * pair name with a non-ASCII character does not, and the reference refuses it by
 * default too: see the note at the top of this file.
 */
const SIGNING_SAFE = /^[A-Za-z0-9._:/-]*$/;

/** `HK` (183636-183642): trim, lower-case, require 40 hex, return `0x` + it. */
function normaliseAddress(value: string, label: string): string {
  const trimmed = String(value ?? "").trim().toLowerCase();
  const body = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-f]{40}$/.test(body)) {
    throw new VenueRefusal(
      `aster: ${label} must be a 40-character hex wallet address (0x…), got ` +
        (trimmed ? `${trimmed.length} character(s)` : "nothing"),
    );
  }
  return `0x${body}`;
}

/** `aGe` (183644-183652): 64 hex, in `[1, n)`, returned as `0x` + it. */
function normalisePrivateKey(value: string): string {
  const trimmed = String(value ?? "").trim().toLowerCase();
  const body = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-f]{64}$/.test(body)) {
    throw new VenueRefusal(
      `aster: the signer private key must be 64 hex characters (0x…), got ${body.length} character(s)`,
    );
  }
  const scalar = BigInt(`0x${body}`);
  if (scalar === 0n || scalar >= ORDER) {
    throw new VenueRefusal("aster: the signer private key is not a valid secp256k1 key");
  }
  return `0x${body}`;
}

/**
 * `Lh0` (183706-183716): the exact string Aster signs and receives.
 *
 * Order is `Object.entries(params)` insertion order, then `nonce`, then
 * `signer`; `URLSearchParams` does the encoding, so the string that is signed is
 * the string that goes on the wire, character for character.
 */
export function asterParamString(
  params: Record<string, unknown>,
  nonce: string,
  signer: string,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const text = String(value);
    if (!SIGNING_SAFE.test(text) || !SIGNING_SAFE.test(key)) {
      throw new VenueRefusal(
        `aster: parameter "${key}" carries a character that Aster's two published signing examples ` +
          "encode differently, so a signature over it could not be reproduced by the venue; refusing to sign it",
      );
    }
    search.append(key, text);
  }
  search.append("nonce", String(nonce));
  search.append("signer", signer);
  return search.toString();
}

/* ========================================================================== */
/* The factory                                                                */
/* ========================================================================== */

/** The three Aster credential slots, in the order `spec/execution.md` lists them. */
export interface AsterCredentials {
  /** `apiKey` slot: the API wallet address, 40 hex characters. */
  readonly apiKey?: string;
  /** `apiSecret` slot: the API wallet private key, 64 hex characters. */
  readonly apiSecret?: string;
  /** `passphrase` slot: the master account wallet, 40 hex characters. */
  readonly passphrase?: string;
}

export interface AsterWalletSigner extends AsterSigner {
  /** The API wallet address, lower-case with `0x`. */
  readonly signer: string;
  /** The master account wallet, lower-case with `0x`, or empty when none was given. */
  readonly user: string;
}

/**
 * Build a signer from the three slots, or refuse with the sentence that says
 * which one is wrong.
 *
 * `Yle` (183745-183756) is the same function: validate the address, validate the
 * key, derive the address the key controls, and refuse a mismatch here rather
 * than let the venue answer an undifferentiated "Signature check failed".
 */
export function createAsterSigner(credentials: AsterCredentials = {}): AsterWalletSigner {
  const rawSigner = String(credentials.apiKey ?? "").trim();
  const rawKey = String(credentials.apiSecret ?? "").trim();
  const rawUser = String(credentials.passphrase ?? "").trim();
  if (!rawSigner || !rawKey) {
    throw new VenueRefusal(
      "aster: the API wallet address and its private key are both required to sign; " +
        `got ${rawSigner ? "an address" : "no address"} and ${rawKey ? "a key" : "no key"}`,
    );
  }
  const signer = normaliseAddress(rawSigner, "signer (API wallet) address");
  const privateKey = normalisePrivateKey(rawKey);
  const user = rawUser ? normaliseAddress(rawUser, "master wallet (user) address") : "";

  const controlled = privateKeyToAddress(privateKey);
  if (controlled !== signer) {
    throw new VenueRefusal(
      `aster: this private key controls ${controlled}, not the signer address you entered (${signer}). ` +
        "Aster answers a mismatch with an undifferentiated \"Signature check failed\", so it is refused here " +
        "instead. Check you copied the API wallet's address and ITS private key from the same row.",
    );
  }

  return {
    signer,
    user,
    params(params: Record<string, unknown>, nonce: string): string {
      return asterParamString(params, nonce, signer);
    },
    sign(input: { paramString: string; nonce: string; timestamp: number }): string {
      // The venue requires the signer and the nonce to be inside the string that
      // is signed; signing one without them would produce a signature over a
      // request Aster never receives.
      if (!input.paramString.includes(`signer=${signer}`)) {
        throw new VenueRefusal(
          `aster: refusing to sign a parameter string that does not carry signer=${signer}; ` +
            "the signature covers the exact string on the wire, so a missing field means a signature " +
            "the venue will reject",
        );
      }
      // `input.timestamp` is deliberately unused: Aster signs the parameter
      // string, and the nonce is already inside it. A clock that drifts between
      // building the string and signing it therefore cannot change the signature.
      const digest = asterTypedDataDigest(input.paramString);
      return `0x${bytesToHex(signDigest(digest, privateKey))}`;
    },
  };
}

