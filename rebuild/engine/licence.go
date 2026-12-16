package main

// The two licence ops: `lease.install` and `attest.install`.
//
// SPEC: spec/lease.md, spec/attest.md. Everything here was measured against the
// reference worker before it was written: every refusal sentence, field name,
// decode order and reply key order in this file comes from
// harness/probe_licence.py plus the extended probes recorded in
// spec/protocol.md ("Measured: the licence ops"). Nothing is guessed.
//
// The short version of what the original does:
//
//	lease.install   decode the body -> verify the token in four stages
//	                (format, payload, key, signature) -> reply a *result* frame
//	                with accepted:false and a one-word reason, never an error
//	                frame, because "the licence is bad" is an answer.
//	attest.install  decode the body -> parse the integrity document (schema,
//	                product, version, buildId, issuedAt, files, signatures) ->
//	                verify a signature -> reply a result frame with ok:false and
//	                a code/detail pair that names the first thing that was wrong.
//
// Neither op can accept anything in this build: the fork ships no vendor
// keyring (spec/licensing.md, "What a fork deletes"), so every token's kid and
// every document's signer is unknown and the measured `unknown_key` refusal is
// the only terminal outcome. The verification is a real port all the same — the
// keyrings are the only thing missing, not the checks.

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

const (
	// leaseTokenPrefix is the four-character format tag a token must start with.
	leaseTokenPrefix = "WHL1"
	// leaseTokenType is the only accepted payload `type` (27 characters).
	leaseTokenType = "wickhunter.license.lease.v1"
	// leaseTokenDomain is the 28-byte domain separator the token signature
	// covers, ahead of the raw payload bytes (spec/lease.md §1).
	leaseTokenDomain = "WICKHUNTER\x00LICENSE_LEASE\x00V1\x00"
	// integritySchema and integrityProduct are the only accepted values.
	integritySchema  = "wickhunter.integrity.v1"
	integrityProduct = "wickhunter"
	// docStringMax is the bound on a document string: 4096 bytes is accepted,
	// 4097 is refused as "unreasonably long" (measured, both ends).
	docStringMax = 0x1000
	// integrityUnknownKeyDetail is the measured sentence for "no signature on
	// this document came from a key this worker knows".
	integrityUnknownKeyDetail = "integrity document is not signed by a key this worker recognises"
	// maxSafeInteger is 2^53-1, the largest integer a JavaScript peer can carry
	// without losing precision; the numeric lease fields are required to be
	// within it (spec/lease.md §3).
	maxSafeInteger = 9007199254740991
)

// leaseKeyring and integrityKeyring are the vendor's public keys, by key id.
// This fork ships none (spec/licensing.md), which is why every kid is
// `unknown_key`. They are maps rather than nil so that supplying keys is a data
// change, not a code change.
var (
	leaseKeyring     = map[string]string{}
	integrityKeyring = map[string]string{}
)

/* --------------------------------------------------------------- wire types */

// LeaseInstallRequest is the lease.install body. Measured field set: `token`,
// `installId` and `installProof`; every other key is ignored, including
// `installRoot`, which this op does not carry.
type LeaseInstallRequest struct {
	Token        string        `json:"token"`
	InstallID    string        `json:"installId"`
	InstallProof *InstallProof `json:"installProof"`
}

// InstallProof is the lease package's InstallProof on the wire. The type name is
// load-bearing: encoding/json names it in the refusal sentence for a wrong
// shape, and the reference's sentence says `lease.InstallProof` (see
// leaseDecodeError).
type InstallProof struct {
	SessionNonce string `json:"sessionNonce"`
	Signature    string `json:"signature"`
}

// LeaseInstallResult is the lease.install reply, in the reference's marshalling
// order — the raw frame is
//
//	{"protocolVersion":1,"algorithmVersion":1,"requestId":"l0","op":"lease.install",
//	 "accepted":false,"reason":"lease token failed verification: format"}
//
// `reason` is present in every observed reply, accepted or not, so it is not
// omitempty: the six fields above are the whole struct the measurements allow.
type LeaseInstallResult struct {
	ProtocolVersion  int    `json:"protocolVersion"`
	AlgorithmVersion int    `json:"algorithmVersion"`
	RequestID        string `json:"requestId"`
	Op               string `json:"op"`
	Accepted         bool   `json:"accepted"`
	Reason           string `json:"reason"`
}

// AttestInstallRequest is the attest.install body: the integrity document as raw
// JSON plus an install root override. `integrity` is raw so that a document that
// is not valid JSON gets the op's own sentence rather than a decode failure of
// the request; that is what the reference does (measured).
type AttestInstallRequest struct {
	Integrity   json.RawMessage `json:"integrity"`
	InstallRoot string          `json:"installRoot"`
}

// AttestInstallResult is the attest.install reply, in the reference's order:
//
//	{"protocolVersion":1,"algorithmVersion":1,"requestId":"a0","op":"attest.install",
//	 "ok":false,"code":"malformed","detail":"integrity document is not valid JSON: unexpected end of JSON input"}
type AttestInstallResult struct {
	ProtocolVersion  int    `json:"protocolVersion"`
	AlgorithmVersion int    `json:"algorithmVersion"`
	RequestID        string `json:"requestId"`
	Op               string `json:"op"`
	OK               bool   `json:"ok"`
	Code             string `json:"code"`
	Detail           string `json:"detail"`
}

/* ------------------------------------------------------------------ lease op */

// handleLeaseInstall answers lease.install. A refusal is a result frame, not an
// error frame: the caller gets exactly one reply per request and can read the
// reason without special-casing.
func (w *worker) handleLeaseInstall(j job) {
	reqID := &j.env.RequestID

	var req LeaseInstallRequest
	if err := json.Unmarshal(j.body, &req); err != nil {
		// "lease.install request: " is the reference's prefix (measured).
		w.out.errorFrame(reqID, "malformed_request", "lease.install request: "+leaseDecodeError(err))
		return
	}

	verdict, _ := verifyLeaseToken(req.Token, leaseKeyring)
	result := LeaseInstallResult{
		ProtocolVersion:  protocolVersion,
		AlgorithmVersion: algorithmVersion,
		RequestID:        j.env.RequestID,
		Op:               "lease.install",
		Accepted:         verdict == leaseOK,
	}
	if verdict != leaseOK {
		result.Reason = "lease token failed verification: " + verdict.String()
	}
	licence.recordLease(result.Accepted, verdict.String())
	w.out.write(result)
}

// leaseVerdict is the reference's four-word rejection vocabulary. There is no
// fifth word: a token either verifies or fails one of these four stages.
type leaseVerdict int

const (
	leaseOK leaseVerdict = iota
	leaseFormat
	leasePayload
	leaseSignature
	leaseUnknownKey
)

func (v leaseVerdict) String() string {
	switch v {
	case leaseOK:
		return "ok"
	case leaseFormat:
		return "format"
	case leasePayload:
		return "payload"
	case leaseSignature:
		return "signature"
	case leaseUnknownKey:
		return "unknown_key"
	}
	return "format"
}

// leaseDecodeError renders a request decode error with the reference's package
// name. This rebuild has no `lease` package, so encoding/json would print
// `main.InstallProof` in the sentence a client reads; the wire text keeps the
// vendor's spelling, which is the measured one.
func leaseDecodeError(err error) string {
	return strings.ReplaceAll(err.Error(), "main.InstallProof", "lease.InstallProof")
}

// verifyLeaseToken is lease.VerifyToken. The stage order is the measured one and
// matters: the signature is length-checked during the *format* stage (a
// 63-byte or padded signature is `format`, not `signature`), the payload is
// validated before any key is looked up, and an unknown kid is reported
// `unknown_key` before the signature is ever verified.
func verifyLeaseToken(token string, keyring map[string]string) (leaseVerdict, map[string]any) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return leaseFormat, nil
	}
	if parts[0] != leaseTokenPrefix {
		return leaseFormat, nil
	}

	// Canonical base64url only: decode-then-re-encode has to reproduce the input,
	// so padded or non-canonical spellings are refused rather than normalised.
	payloadBytes, ok := exactB64u(parts[1], -1)
	if !ok {
		return leaseFormat, nil
	}
	if _, ok := exactB64u(parts[2], ed25519.SignatureSize); !ok {
		return leaseFormat, nil
	}

	var payload map[string]any
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return leasePayload, nil
	}
	if !validLeasePayload(payload) {
		return leasePayload, nil
	}

	kid, _ := payload["kid"].(string)
	key, ok := keyring[kid]
	if !ok {
		return leaseUnknownKey, payload
	}
	pub, ok := exactB64u(key, ed25519.PublicKeySize)
	if !ok {
		return leaseSignature, payload
	}
	sig, ok := exactB64u(parts[2], ed25519.SignatureSize)
	if !ok {
		return leaseSignature, payload
	}
	// The signed message is the domain prefix followed by the raw payload bytes,
	// not a re-serialisation of the object (spec/lease.md §1).
	signed := append([]byte(leaseTokenDomain), payloadBytes...)
	if !ed25519.Verify(ed25519.PublicKey(pub), signed, sig) {
		return leaseSignature, payload
	}
	return leaseOK, payload
}

// validLeasePayload is lease.validLeasePayload: every key below is required and a
// wrong type is as fatal as a missing one. Unknown keys are ignored, including
// unknown keys inside `policy` — measured, and a deliberate difference from
// spec/lease.md §2, which said policy accepts "exactly" those keys.
//
// Numeric rules, all measured:
//   - every numeric field must be a finite integer within ±2^53-1;
//   - issuedAtMs, expiresAtMs, entitlementExpiresAtMs and sequence must be
//     positive (0 and -1 are `payload`);
//   - notBeforeMs and serverTimeMs may be negative, and the policy numbers may
//     be negative.
func validLeasePayload(p map[string]any) bool {
	if v, ok := payloadNumber(p, "v"); !ok || v != 1 {
		return false
	}
	if s, ok := payloadString(p, "type", true); !ok || s != leaseTokenType {
		return false
	}
	if _, ok := payloadString(p, "kid", true); !ok {
		return false
	}
	if _, ok := payloadString(p, "licenseId", true); !ok {
		return false
	}
	if _, ok := payloadString(p, "activationId", true); !ok {
		return false
	}
	// installPublicKey is a canonical base64url-encoded 32-byte key. The length
	// check is on the decoded key, not on the string: 43 characters is what a
	// 32-byte key encodes to and is accepted (spec/lease.md said 64 characters;
	// measurement says otherwise).
	if s, ok := payloadString(p, "installPublicKey", true); !ok {
		return false
	} else if _, ok := exactB64u(s, ed25519.PublicKeySize); !ok {
		return false
	}

	features, ok := p["features"].([]any)
	if !ok {
		return false
	}
	for _, f := range features {
		if _, ok := f.(string); !ok {
			return false
		}
	}

	for _, key := range []string{"issuedAtMs", "expiresAtMs", "entitlementExpiresAtMs", "sequence"} {
		if v, ok := payloadNumber(p, key); !ok || !positiveSafeInteger(v) {
			return false
		}
	}
	for _, key := range []string{"notBeforeMs", "serverTimeMs"} {
		if v, ok := payloadNumber(p, key); !ok || !safeInteger(v) {
			return false
		}
	}

	policy, ok := p["policy"].(map[string]any)
	if !ok {
		return false
	}
	for _, key := range []string{"refreshAfterMs", "cachedGraceUntilMs", "maxClockSkewMs"} {
		if v, ok := payloadNumber(policy, key); !ok || !safeInteger(v) {
			return false
		}
	}
	for _, key := range []string{"offlineAfterExpiry", "revocationBehavior"} {
		if _, ok := payloadString(policy, key, false); !ok {
			return false
		}
	}
	if _, ok := policy["exitsAlwaysAllowed"].(bool); !ok {
		return false
	}
	return true
}

func payloadNumber(m map[string]any, key string) (float64, bool) {
	v, ok := m[key].(float64)
	if !ok {
		return 0, false
	}
	return v, !math.IsNaN(v) && !math.IsInf(v, 0)
}

// payloadString reads a required string; empty is refused when nonEmpty is set.
func payloadString(m map[string]any, key string, nonEmpty bool) (string, bool) {
	s, ok := m[key].(string)
	if !ok {
		return "", false
	}
	if nonEmpty && s == "" {
		return "", false
	}
	return s, true
}

// safeInteger reports "finite, integral, within the JavaScript-safe range".
func safeInteger(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v == math.Trunc(v) &&
		v >= -maxSafeInteger && v <= maxSafeInteger
}

func positiveSafeInteger(v float64) bool { return v > 0 && safeInteger(v) }

// exactB64u decodes canonical base64url. size < 0 means "any length"; anything
// with padding, or whose re-encoding differs from the input, is refused
// (spec/lease.md: exactB64u).
func exactB64u(s string, size int) ([]byte, bool) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, false
	}
	if size >= 0 && len(b) != size {
		return nil, false
	}
	if base64.RawURLEncoding.EncodeToString(b) != s {
		return nil, false
	}
	return b, true
}

/* ----------------------------------------------------------------- attest op */

// handleAttestInstall answers attest.install. `integrity` is parsed from raw
// bytes so that an absent field degrades to the document parser's own sentence
// ("unexpected end of JSON input") instead of a request decode error.
func (w *worker) handleAttestInstall(j job) {
	reqID := &j.env.RequestID

	var req AttestInstallRequest
	if err := json.Unmarshal(j.body, &req); err != nil {
		w.out.errorFrame(reqID, "malformed_request", "attest.install request: "+err.Error())
		return
	}

	code, detail := attestIntegrity(req.Integrity, integrityKeyring)
	result := AttestInstallResult{
		ProtocolVersion:  protocolVersion,
		AlgorithmVersion: algorithmVersion,
		RequestID:        j.env.RequestID,
		Op:               "attest.install",
		OK:               code == "",
		Code:             code,
		Detail:           detail,
	}
	licence.recordAttest(result.OK, code)
	w.out.write(result)
}

// attestIntegrity is the whole pipeline: JSON object, document fields, signature.
// It returns ("", "") when the document would be accepted.
//
// The reference continues past the signature to hash the file tree of
// `installRoot` (spec/attest.md §5). That stage is deliberately not ported: it
// cannot be reached by a build without a keyring, and its refusal sentences were
// never measured, so writing them would be invention. See spec/protocol.md.
func attestIntegrity(raw json.RawMessage, keyring map[string]string) (string, string) {
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return "malformed", "integrity document is not valid JSON: " + err.Error()
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return "malformed", "integrity document is not a JSON object"
	}

	doc, detail := parseIntegrityDocument(obj)
	if detail != "" {
		return "malformed", detail
	}
	if !verifyDocumentSignature(obj, doc.signatures, keyring) {
		return "unknown_key", integrityUnknownKeyDetail
	}
	return "", ""
}

// integrityDocument is the parsed field set the reference requires. `root` is
// kept as raw JSON because the reference does not validate it at parse time
// (measured: a number, an empty string and an absolute path all pass).
type integrityDocument struct {
	schema     string
	product    string
	version    string
	buildID    string
	issuedAt   string
	root       any
	files      []integrityFile
	signatures []integritySignature
}

type integrityFile struct {
	path   string
	sha256 string
}

type integritySignature struct {
	kid string
	alg string
	sig string
}

// parseIntegrityDocument is attest.parseDocumentFields. The field order is the
// measured one and decides which refusal a document with several faults gets:
// schema, product, version, buildId, issuedAt, files, signatures. Each entry is
// checked in declaration order, and the first fault wins.
func parseIntegrityDocument(obj map[string]any) (integrityDocument, string) {
	var doc integrityDocument

	schema, detail := documentString(obj, "schema", "")
	if detail != "" {
		return doc, detail
	}
	if schema != integritySchema {
		return doc, fmt.Sprintf("unsupported integrity document schema %q", schema)
	}
	doc.schema = schema

	product, detail := documentString(obj, "product", "")
	if detail != "" {
		return doc, detail
	}
	if product != integrityProduct {
		return doc, fmt.Sprintf("integrity document product %q is not %q", product, integrityProduct)
	}
	doc.product = product

	version, detail := documentString(obj, "version", "")
	if detail != "" {
		return doc, detail
	}
	if !isSemVerTriple(version) {
		return doc, fmt.Sprintf("integrity document version %q is not x.y.z", version)
	}
	doc.version = version

	buildID, detail := documentString(obj, "buildId", "")
	if detail != "" {
		return doc, detail
	}
	doc.buildID = buildID

	issuedAt, detail := documentString(obj, "issuedAt", "")
	if detail != "" {
		return doc, detail
	}
	if !isISO8601(issuedAt) {
		return doc, fmt.Sprintf("integrity document issuedAt %q is not a valid ISO-8601 timestamp", issuedAt)
	}
	doc.issuedAt = issuedAt

	files, detail := parseIntegrityFiles(obj)
	if detail != "" {
		return doc, detail
	}
	doc.files = files

	signatures, detail := parseIntegritySignatures(obj)
	if detail != "" {
		return doc, detail
	}
	doc.signatures = signatures

	doc.root = obj["root"]
	return doc, ""
}

// documentString is the shared shape of every document string field: present,
// string, non-empty, at most docStringMax bytes. `prefix` is prepended for
// entries, which is how the reference nests its sentences
// ("integrity document files[0]: integrity document field \"path\" is empty").
func documentString(obj map[string]any, key, prefix string) (string, string) {
	raw, ok := obj[key]
	if !ok {
		return "", prefix + `integrity document is missing required field "` + key + `"`
	}
	s, ok := raw.(string)
	if !ok {
		return "", prefix + `integrity document field "` + key + `" is not a string`
	}
	if s == "" {
		return "", prefix + `integrity document field "` + key + `" is empty`
	}
	if len(s) > docStringMax {
		return "", prefix + `integrity document field "` + key + `" is unreasonably long`
	}
	return s, ""
}

// parseIntegrityFiles checks each declared file's shape only: path presence and
// emptiness, digest presence and 64 hex characters (either case — measured). The
// path *shape* rules (forward slashes, no "..", inside the root) belong to
// processFiles, which runs after the signature and is therefore unreachable
// here; measured, an absolute path and a "..", segment both pass this stage.
func parseIntegrityFiles(obj map[string]any) ([]integrityFile, string) {
	raw, ok := obj["files"]
	if !ok {
		return nil, `integrity document is missing required field "files"`
	}
	entries, ok := raw.([]any)
	if !ok {
		return nil, `integrity document field "files" is not an array`
	}
	files := make([]integrityFile, 0, len(entries))
	for i, entry := range entries {
		fields, ok := entry.(map[string]any)
		if !ok {
			return nil, fmt.Sprintf("integrity document files[%d] is not an object", i)
		}
		prefix := fmt.Sprintf("integrity document files[%d]: ", i)
		path, detail := documentString(fields, "path", prefix)
		if detail != "" {
			return nil, detail
		}
		digest, detail := documentString(fields, "sha256", prefix)
		if detail != "" {
			return nil, detail
		}
		if !isHexOfLength(digest, 64) {
			return nil, fmt.Sprintf("integrity document files[%d].sha256 is not 64 hex characters", i)
		}
		files = append(files, integrityFile{path: path, sha256: digest})
	}
	return files, ""
}

// parseIntegritySignatures checks the entries' shape. `alg` is not compared to
// "Ed25519" here: measured, an entry with alg "none" proceeds to the keyring and
// fails there, so the algorithm check belongs to verification, not parsing.
func parseIntegritySignatures(obj map[string]any) ([]integritySignature, string) {
	raw, ok := obj["signatures"]
	if !ok {
		return nil, `integrity document is missing required field "signatures"`
	}
	entries, ok := raw.([]any)
	if !ok {
		return nil, `integrity document field "signatures" is not an array`
	}
	if len(entries) == 0 {
		return nil, "integrity document carries no signatures"
	}
	sigs := make([]integritySignature, 0, len(entries))
	for i, entry := range entries {
		fields, ok := entry.(map[string]any)
		if !ok {
			return nil, fmt.Sprintf("integrity document signatures[%d] is not an object", i)
		}
		prefix := fmt.Sprintf("integrity document signatures[%d]: ", i)
		kid, detail := documentString(fields, "kid", prefix)
		if detail != "" {
			return nil, detail
		}
		alg, detail := documentString(fields, "alg", prefix)
		if detail != "" {
			return nil, detail
		}
		sig, detail := documentString(fields, "sig", prefix)
		if detail != "" {
			return nil, detail
		}
		sigs = append(sigs, integritySignature{kid: kid, alg: alg, sig: sig})
	}
	return sigs, ""
}

// verifyDocumentSignature is attest.verifySignature: one valid signature from one
// trusted key is enough, and the signed bytes are the canonicalised document,
// not the bytes as received.
func verifyDocumentSignature(obj map[string]any, sigs []integritySignature, keyring map[string]string) bool {
	if len(keyring) == 0 {
		return false
	}
	canonical, err := canonicalizeDocument(obj)
	if err != nil {
		return false
	}
	for _, sig := range sigs {
		if sig.alg != "Ed25519" {
			continue
		}
		key, ok := keyring[sig.kid]
		if !ok {
			continue
		}
		pub, ok := exactB64u(key, ed25519.PublicKeySize)
		if !ok {
			continue
		}
		raw, ok := exactB64u(sig.sig, ed25519.SignatureSize)
		if !ok {
			continue
		}
		if ed25519.Verify(ed25519.PublicKey(pub), canonical, raw) {
			return true
		}
	}
	return false
}

// isSemVerTriple is the document version rule: three dot-separated groups of
// digits. Measured: "01.2.3" and "999999999999.1.1" pass, "0.92", "0.92.8.1",
// "0.92.8-beta", " 1.2.3", "1.2.x" and "1..2" fail.
func isSemVerTriple(s string) bool {
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		for i := 0; i < len(part); i++ {
			if part[i] < '0' || part[i] > '9' {
				return false
			}
		}
	}
	return true
}

// isISO8601 is attest.validISO8601. Measured against the reference on eleven
// inputs; it agrees exactly with time.RFC3339 plus Go's fractional-second
// parsing, including the comma form the reference also accepts:
//
//	accepted  2026-01-01T00:00:00Z   …:00.000Z   …:00,000Z   …:00+02:00
//	refused   2026-01-01  …:00.000 (no zone)  …:00z  …t00:00:00Z  …:00:60Z
//	          …:00:00.Z  2026-13-…  2026-02-30…  24:00:00Z
func isISO8601(s string) bool {
	_, err := time.Parse(time.RFC3339, s)
	return err == nil
}

// isHexOfLength reports 64 hex characters, either case (measured: file digests in
// upper case are accepted, unlike the bands window digest).
func isHexOfLength(s string, n int) bool {
	if len(s) != n {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

/* ------------------------------------------------------------ canonical JSON */

// canonicalizeDocument is attest.canonicalize: RFC 8785 shape with JavaScript's
// two quirks — object keys sorted by UTF-16 code units, and numbers rendered the
// way Number::toString renders them. Strings go through encoding/json, which
// escapes <, >, &, U+2028 and U+2029 exactly as the reference does.
//
// This branch cannot be exercised by this build (no keyring, so no signature is
// ever verified) and its number window is therefore the one part of the licence
// port that is written from the spec rather than confirmed against the
// reference. spec/protocol.md records that.
func canonicalizeDocument(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := writeCanonical(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeCanonical(buf *bytes.Buffer, v any) error {
	switch value := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if value {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case float64:
		buf.WriteString(jsNumber(value))
	case string:
		encoded, err := json.Marshal(value)
		if err != nil {
			return err
		}
		buf.Write(encoded)
	case []any:
		buf.WriteByte('[')
		for i, item := range value {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(value))
		for key := range value {
			keys = append(keys, key)
		}
		sort.Slice(keys, func(i, j int) bool { return lessUTF16(keys[i], keys[j]) })
		buf.WriteByte('{')
		for i, key := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			encoded, err := json.Marshal(key)
			if err != nil {
				return err
			}
			buf.Write(encoded)
			buf.WriteByte(':')
			if err := writeCanonical(buf, value[key]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return fmt.Errorf("cannot canonicalize %T", value)
	}
	return nil
}

// lessUTF16 compares two strings by UTF-16 code unit, the order JSON.stringify
// uses when it sorts keys (JavaScript compares strings as UTF-16).
func lessUTF16(a, b string) bool {
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// jsNumber is Number::toString's layout: plain decimal for the JavaScript window,
// exponential outside it, with shortest round-trip digits in both cases.
func jsNumber(f float64) string {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		// JSON cannot carry these, and Go's decoder would never hand one to
		// this function: a document is decoded from text, so every number is
		// finite. "null" is the shape RFC 8785 prescribes for a non-finite
		// value, kept here so the switch stays total.
		return "null"
	}
	if f == 0 {
		return "0" // also folds -0, as JavaScript does
	}
	if f < 0 {
		return "-" + jsNumber(-f)
	}

	// Shortest round-trip digits and decimal exponent: strconv's 'e' form is
	// "d.dddde±XX", so the mantissa digits and the exponent fall out directly.
	formatted := strconv.FormatFloat(f, 'e', -1, 64)
	mantissa, expPart, _ := strings.Cut(formatted, "e")
	digits := strings.Replace(mantissa, ".", "", 1)
	exp, _ := strconv.Atoi(expPart)
	// n is the position of the decimal point relative to the digit string.
	n := exp + 1
	k := len(digits)

	switch {
	case k <= n && n <= 21:
		return digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return "0." + strings.Repeat("0", -n) + digits
	default:
		var out string
		if k == 1 {
			out = digits
		} else {
			out = digits[:1] + "." + digits[1:]
		}
		sign := "+"
		if n-1 < 0 {
			sign = "-"
		}
		return out + "e" + sign + strconv.Itoa(abs(n-1))
	}
}

func abs(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

/* --------------------------------------------------------- session (licence) */

// licenceSession records what the two install ops decided, so the process can
// answer "is this worker licensed and attested" without asking the ops again.
//
// The transport does not gate decision ops on it. The reference does — measured
// on the gated build, a `bands` request before attest.install is refused with
//
//	code "attestation_required",
//	message "no shell-integrity attestation has passed on this worker session —
//	         computation is refused until attest.install succeeds"
//
// — but this fork ships no keyring, so no install can ever succeed and an active
// gate would refuse every decision op forever. `decisionRefusal` is the port of
// that gate, ready for a build that does have keys; wiring it needs one call in
// main.go's handle(), which is outside this file. spec/protocol.md records it as
// open rather than pretending it is done.
type licenceSession struct {
	mu             sync.Mutex
	leaseInstalled bool
	leaseReason    string
	attested       bool
	attestCode     string
}

var licence licenceSession

func (s *licenceSession) recordLease(accepted bool, reason string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.leaseInstalled = accepted
	s.leaseReason = reason
}

func (s *licenceSession) recordAttest(ok bool, code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.attested = ok
	s.attestCode = code
}

// decisionRefusal is the gate the reference applies to every decision op, ready
// to be called from main.go's handle() with the request's op and id. It returns
// nil when the op may run (including the two install ops themselves, which must
// stay reachable) or the refusal frame to send.
//
// Only the attestation half of it is written out. Measured: the gated build and
// the no-lease build both answer a `bands` request before attest.install with
//
//	code "attestation_required"
//	message "no shell-integrity attestation has passed on this worker session —
//	         computation is refused until attest.install succeeds"
//
// The lease half is not observed in any runnable build (the gated build either
// has a lease at startup or refuses to start), so no lease sentence is invented
// here — see spec/protocol.md, "Measured: the licence ops".
func (s *licenceSession) decisionRefusal(op string, requestID *string) *ErrorFrame {
	// Only lease.install is exempt. Measured on the stock binary
	// (harness/probe_gate.py): attest.install itself answers lease_required
	// before a lease exists, which reads odd and is exactly what happens.
	if op == "lease.install" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.leaseInstalled {
		return &ErrorFrame{
			Kind: "error", RequestID: requestID, Code: "lease_required",
			Message: "no licence lease installed on this worker session — new entries are refused until one is",
		}
	}
	if !s.attested {
		return &ErrorFrame{
			Kind: "error", RequestID: requestID, Code: "attestation_required",
			Message: "no shell-integrity attestation has passed on this worker session — computation is refused until attest.install succeeds",
		}
	}
	return nil
}
