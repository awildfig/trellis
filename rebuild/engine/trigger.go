package main

// The `trigger` op: the band-and-size entry gate.
//
// SPEC: spec/entry-gate.md (decision ladder, unit rules) and the "Measured"
// section appended there for everything the oracle settled by probe. Every
// sentence, every comparison direction and both unit conventions in this file
// were read off the shipped core, not inferred: the ladder, the two comments
// that look like bugs (the price-edge band test and the percentile ordinal) and
// the reply shape are all measured.
//
// The request types below keep the vendor's Go type names on purpose.
// The struct name is part of the wire contract
// ("... into Go struct field OlbTriggerBandFacts.band.ready of type bool").
// requestDecodeError keeps that wording stable across Go versions.

import (
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"

	"currentsengine/protocol"
)

// OlbTriggerBandFacts is the `band` object of a trigger request
// (spec/payloads.md §3). Widths are FRACTIONS here: 0.02 is 2%.
type OlbTriggerBandFacts struct {
	Ready   bool       `json:"ready"`
	Long    WireNumber `json:"long"`
	Short   WireNumber `json:"short"`
	Candles float64    `json:"candles"`
	Target  float64    `json:"target"`
}

// LiqSizeThreshold is the percentile lookup's floor. Both fields are plain
// numbers, not WireNumbers: a sentinel object is refused as
// "... of type float64" (probe env-liqthreshold-usd).
type LiqSizeThreshold struct {
	USD   float64 `json:"usd"`
	Count float64 `json:"count"`
}

// OlbTriggerRequest is the trigger body. The embedded Envelope is the reason a
// decode refusal on contextKey/botId/... reads
// "OlbTriggerRequest.Envelope.contextKey": the embedded field's name is part of
// the path.
//
// Note the type split: sizeUsd, minLiqUsd, vwap, mark and the band widths are
// WireNumbers (they accept null and the $num sentinels), but liqSizePercentile
// and the threshold's two fields are plain float64 — a sentinel object there is
// "cannot unmarshal object into ... of type float64" (probes pctl-str,
// type-threshold-sentinel).
type OlbTriggerRequest struct {
	protocol.Envelope
	Side              string               `json:"side"`
	SizeUsd           WireNumber           `json:"sizeUsd"`
	MinLiqUsd         WireNumber           `json:"minLiqUsd"`
	LiqSizeMode       string               `json:"liqSizeMode"`
	LiqSizePercentile float64              `json:"liqSizePercentile"`
	LiqSizeThreshold  *LiqSizeThreshold    `json:"liqSizeThreshold"`
	Band              *OlbTriggerBandFacts `json:"band"`
	StaleWired        bool                 `json:"staleWired"`
	StaleReason       *string              `json:"staleReason"`
	Vwap              WireNumber           `json:"vwap"`
	Mark              WireNumber           `json:"mark"`
}

// OlbTriggerResult echoes the envelope, then the verdict. Field order is the
// vendor's marshalling order and is compared byte for byte by the harness.
type OlbTriggerResult struct {
	ProtocolVersion  int            `json:"protocolVersion"`
	AlgorithmVersion int            `json:"algorithmVersion"`
	RequestID        string         `json:"requestId"`
	ContextKey       string         `json:"contextKey"`
	BotID            string         `json:"botId"`
	Symbol           string         `json:"symbol"`
	ConfigRevision   string         `json:"configRevision"`
	InputRevision    string         `json:"inputRevision"`
	ObservedAtMs     float64        `json:"observedAtMs"`
	Op               string         `json:"op"`
	Verdict          TriggerVerdict `json:"verdict"`
}

// TriggerVerdict is the answer. `side` exists only on an entry, `reason` only on
// a refusal, and the two numbers exist only once the band is measurable — which
// is why they are pointers: a measured zero still has to be printed (probe
// trig-zero-dist answers "distPct":0).
type TriggerVerdict struct {
	Kind      string    `json:"kind"`
	Side      string    `json:"side,omitempty"`
	Reason    string    `json:"reason,omitempty"`
	DistPct   *entryNum `json:"distPct,omitempty"`
	BandPct   *entryNum `json:"bandPct,omitempty"`
	EnteredOn string    `json:"enteredOn,omitempty"`
}

// entryNum is the reply-side nullable number: a JSON number, or the {"$num":…}
// sentinel for the three non-finite doubles, exactly like protocol.WireNumber on
// the way in.
type entryNum struct {
	Val float64
}

func (n entryNum) MarshalJSON() ([]byte, error) {
	switch {
	case math.IsNaN(n.Val):
		return []byte(`{"$num":"NaN"}`), nil
	case math.IsInf(n.Val, 1):
		return []byte(`{"$num":"Infinity"}`), nil
	case math.IsInf(n.Val, -1):
		return []byte(`{"$num":"-Infinity"}`), nil
	}
	return json.Marshal(n.Val)
}

// The refusal vocabulary. Order in the ladder is the measured one; see
// spec/entry-gate.md "Measured".
const (
	entryReasonNoBand     = "Bands not computed yet — no entry until they are"
	entryReasonBandCold   = "Bands not computed yet (warming %s/%s candles) — no entry until they are"
	entryReasonMinSize    = "Below min size"
	entryReasonNoHistory  = "No liquidation size history for this pair yet"
	entryReasonBelowPct   = "Below the pair's %s percentile ($%s over %d days)"
	entryReasonNoStale    = "Band age cannot be measured (no staleness check wired) — no entry"
	entryReasonStale      = "Stale — catching up (%s); no entry on old data"
	entryReasonNoVWAP     = "VWAP not fresh (warming or catching up) — no entry until the pair's candles are live"
	entryReasonNoPrice    = "No live price for symbol"
	entryReasonInsideBand = "Inside band (%s%s%% vs %s%%)"
	entryReasonEnteredOn  = "Optimized band: liq %s%s%% from VWAP · band %s%%"
	entryReasonFacts      = "trigger request: missing, null, or invalid required entry fact"

	// entryPercentileDays is the lookback the percentile sentence quotes. It is
	// a constant: the same 30 appears for count 10, 118 and 1000, so the number
	// is not derived from the sample count.
	entryPercentileDays = 30
)

// handleTrigger implements the `trigger` op.
func (w *worker) handleTrigger(j job) {
	reqID := &j.env.RequestID

	var req OlbTriggerRequest
	if err := json.Unmarshal(j.body, &req); err != nil {
		w.out.errorFrame(reqID, "malformed_request", "trigger request: "+requestDecodeError[OlbTriggerRequest](err))
		return
	}
	if !entryTriggerFacts(&req) {
		w.out.errorFrame(reqID, "malformed_request", entryReasonFacts)
		return
	}

	reply := OlbTriggerResult{
		ProtocolVersion:  req.ProtocolVersion,
		AlgorithmVersion: req.AlgorithmVersion,
		RequestID:        req.RequestID,
		ContextKey:       req.ContextKey,
		BotID:            req.BotID,
		Symbol:           req.Symbol,
		ConfigRevision:   req.ConfigRevision,
		InputRevision:    req.InputRevision,
		ObservedAtMs:     req.ObservedAtMs,
		Op:               "trigger",
	}
	refuse := func(reason string) {
		reply.Verdict = TriggerVerdict{Kind: "refused", Reason: reason}
		w.out.write(reply)
	}

	// 1. Size. Decided before the band is looked at: a small print with no band
	//    still answers "Below min size" (probe bandnull+sizebad).
	thresholdUSD, haveThreshold := 0.0, false
	if req.LiqSizeThreshold != nil {
		thresholdUSD, haveThreshold = req.LiqSizeThreshold.USD, true
	}
	if pass, reason := entrySizeGate(req.LiqSizeMode, req.SizeUsd.Val, req.MinLiqUsd.Val,
		req.LiqSizePercentile, thresholdUSD, haveThreshold); !pass {
		refuse(reason)
		return
	}

	// 2. Is there a band at all, and is it warm?
	if req.Band == nil {
		refuse(entryReasonNoBand)
		return
	}
	if !req.Band.Ready {
		refuse(fmt.Sprintf(entryReasonBandCold,
			entryNumberToString(req.Band.Candles), entryNumberToString(req.Band.Target)))
		return
	}

	// 3. Is the band's age knowable, and is it fresh?
	if !req.StaleWired {
		refuse(entryReasonNoStale)
		return
	}
	if req.StaleReason != nil {
		refuse(fmt.Sprintf(entryReasonStale, *req.StaleReason))
		return
	}

	// 4. Is there a VWAP, and a live price to compare against it? A null VWAP is
	//    "not fresh"; a zero or negative or NaN price is "no live price".
	if !req.Vwap.Seen || req.Vwap.Null {
		refuse(entryReasonNoVWAP)
		return
	}
	mark := req.Mark.Val
	if !(mark > 0) {
		refuse(entryReasonNoPrice)
		return
	}

	// 5. The band test. It is a *price* test against the side's own edge, not a
	//    percentage comparison: a mark exactly on the edge enters, and a mark
	//    whose distPct reads -2.000000000000004 still counts as inside because
	//    the mark never crossed the price (probe trig-disc-3-003 vs the liqEntry
	//    edge cases).
	vwap := req.Vwap.Val
	band := req.Band.Long.Val
	if req.Side == "short" {
		band = req.Band.Short.Val
	}
	bandPct := band * 100
	distPct := (mark - vwap) / vwap * 100

	enters := mark <= vwap*(1-band)
	if req.Side == "short" {
		enters = mark >= vwap*(1+band)
	}
	if !enters {
		sign, magnitude := entrySignMagnitude(distPct)
		reply.Verdict = TriggerVerdict{
			Kind:    "refused",
			Reason:  fmt.Sprintf(entryReasonInsideBand, sign, magnitude, entrySigned2(bandPct)),
			DistPct: &entryNum{Val: distPct},
			BandPct: &entryNum{Val: bandPct},
		}
		w.out.write(reply)
		return
	}

	sign, magnitude := entrySignMagnitude(distPct)
	reply.Verdict = TriggerVerdict{
		Kind:      "enter",
		Side:      req.Side,
		DistPct:   &entryNum{Val: distPct},
		BandPct:   &entryNum{Val: bandPct},
		EnteredOn: fmt.Sprintf(entryReasonEnteredOn, sign, magnitude, entrySigned2(bandPct)),
	}
	w.out.write(reply)
}

// entryTriggerFacts is the "missing, null, or invalid required entry fact"
// gate. It runs before everything else, including the size check (probe
// bandwidths-bad+sizebad answers the fact sentence, not "Below min size").
//
// Required: a usable side, a usable size mode, a size, a dollar floor and a
// mark. A band, if one is present and warm, must carry both widths. vwap,
// liqSizePercentile, the percentile threshold, staleWired and staleReason are
// all optional here — their absence is a *decision*, not a malformed request.
func entryTriggerFacts(req *OlbTriggerRequest) bool {
	if req.Side != "long" && req.Side != "short" {
		return false
	}
	if req.LiqSizeMode != "usd" && req.LiqSizeMode != "percentile" {
		return false
	}
	if !entrySeen(req.SizeUsd) || !entrySeen(req.MinLiqUsd) || !entrySeen(req.Mark) {
		return false
	}
	if req.Band != nil && req.Band.Ready {
		if !entrySeen(req.Band.Long) || !entrySeen(req.Band.Short) {
			return false
		}
	}
	return true
}

// entrySeen reports a WireNumber that was present and was not null.
func entrySeen(n WireNumber) bool { return n.Seen && !n.Null }

// entrySizeGate is the size ladder both ops share. `percentile` is only used for
// the sentence; the comparison is always against the threshold's dollar value,
// and minLiqUsd is ignored in percentile mode (measured).
func entrySizeGate(mode string, sizeUsd, minLiqUsd, percentile, thresholdUSD float64, haveThreshold bool) (bool, string) {
	if mode == "percentile" {
		if !haveThreshold {
			return false, entryReasonNoHistory
		}
		if sizeUsd < thresholdUSD {
			return false, fmt.Sprintf(entryReasonBelowPct,
				entryOrdinalPercentile(percentile), entryMoney(thresholdUSD), entryPercentileDays)
		}
		return true, ""
	}
	if sizeUsd < minLiqUsd {
		return false, entryReasonMinSize
	}
	return true, ""
}

// ---- number formatting --------------------------------------------------
//
// The reasons are rendered by the core's own JavaScript-number helpers, not by
// Go's fmt verbs: NaN and the infinities come out as words, a percentage rounds
// halves away from zero on the exact binary value (so a real tie goes up, while
// 2.005 stays at 2.00 because the double is just below it), and a percentile is
// rounded to one decimal through Math.round — which is not Go's math.Round:
// Math.round(-1.25) is -1.2, math.Round is -1.3.

// entryRoundJS is ECMAScript Math.round: nearest integer, halves toward +Inf,
// and -0 for inputs in [-0.5, 0).
func entryRoundJS(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return v
	}
	r := math.Floor(v + 0.5)
	if r == 0 && math.Signbit(v) {
		return math.Copysign(0, -1)
	}
	return r
}

// entryRoundTenth is Math.round(v * 10) / 10.
func entryRoundTenth(v float64) float64 {
	return entryRoundJS(v*10) / 10
}

// entryNumberToString is ECMAScript Number::toString (ECMA-262 §7.1.12.1): the
// shortest round-tripping digits, laid out with the exponent rules the shipped
// core uses (1000000, not 1e+06; 1e+21 for the first value that goes exponential).
func entryNumberToString(v float64) string {
	switch {
	case math.IsNaN(v):
		return "NaN"
	case v == 0:
		return "0"
	case v < 0:
		return "-" + entryNumberToString(-v)
	case math.IsInf(v, 1):
		return "Infinity"
	}

	s := strconv.FormatFloat(v, 'e', -1, 64)
	mantissa, exponent, _ := strings.Cut(s, "e")
	digits := strings.Replace(mantissa, ".", "", 1)
	exp, _ := strconv.Atoi(exponent)
	n := exp + 1
	k := len(digits)

	switch {
	case k <= n && n <= 21:
		return digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return "0." + strings.Repeat("0", -n) + digits
	}

	sign := "+"
	if n-1 < 0 {
		sign = "-"
	}
	tail := strconv.Itoa(n - 1)
	if sign == "-" {
		tail = strconv.Itoa(-(n - 1))
	}
	if k == 1 {
		return digits + "e" + sign + tail
	}
	return digits[:1] + "." + digits[1:] + "e" + sign + tail
}

// entryOrdinalPercentile is the "90th"/"1st"/"90.5th" spelling: the number to
// one decimal, then a suffix that is only ever an ordinal for whole
// percentiles (90.5 uses "th", and so does -1).
func entryOrdinalPercentile(v float64) string {
	return entryNumberToString(entryRoundTenth(v)) + entryOrdinalSuffix(v)
}

func entryOrdinalSuffix(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) || v != math.Trunc(v) {
		return "th"
	}
	// 11, 12 and 13 take "th" even though they end in 1, 2 and 3 — the classic
	// exception, and the shipped core has it too (probe ord=111 → "111th").
	hundred := math.Mod(v, 100)
	switch hundred {
	case 11, 12, 13:
		return "th"
	}
	switch math.Mod(hundred, 10) {
	case 1:
		return "st"
	case 2:
		return "nd"
	case 3:
		return "rd"
	}
	return "th"
}

// entryMoney is the "$42,000" spelling: Math.round to a whole dollar, then
// thousands separators. A half rounds toward +Infinity (42,000.5 is "42,001",
// -1234.5 is "-1,234") and a negative zero keeps its sign ("$-0").
func entryMoney(v float64) string {
	r := entryRoundJS(v)
	if math.IsNaN(r) {
		return "NaN"
	}
	if math.IsInf(r, 1) {
		return "Infinity"
	}
	if math.IsInf(r, -1) {
		return "-Infinity"
	}
	return entryGroupThousands(strconv.FormatFloat(r, 'f', 0, 64))
}

func entryGroupThousands(s string) string {
	sign := ""
	if s != "" && (s[0] == '-' || s[0] == '+') {
		sign, s = s[:1], s[1:]
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteByte(s[i])
	}
	return sign + b.String()
}

// entrySignMagnitude splits a percentage into the printed sign and the printed
// magnitude, two decimals, rounding halves away from zero (0.125 prints as
// 0.13, which is not Go's ties-to-even FormatFloat). Non-finite values print as
// words: "+Infinity", "-Infinity", and an empty sign for NaN.
func entrySignMagnitude(v float64) (string, string) {
	switch {
	case math.IsNaN(v):
		return "", "NaN"
	case math.IsInf(v, 1):
		return "+", "Infinity"
	case math.IsInf(v, -1):
		return "-", "Infinity"
	}
	sign := "+"
	if v < 0 || (v == 0 && math.Signbit(v)) {
		sign = "-"
	}
	return sign, entryFixed2(math.Abs(v))
}

// entrySigned2 is the magnitude-only spelling used for the band width: the sign
// appears only when negative ("2.00", "-2.00", "Infinity", "NaN").
func entrySigned2(v float64) string {
	switch {
	case math.IsNaN(v):
		return "NaN"
	case math.IsInf(v, 1):
		return "Infinity"
	case math.IsInf(v, -1):
		return "-Infinity"
	}
	magnitude := entryFixed2(math.Abs(v))
	if v < 0 || (v == 0 && math.Signbit(v)) {
		return "-" + magnitude
	}
	return magnitude
}

// entryFixed2 renders a value with exactly two decimals, rounding halves away
// from zero on the *exact* binary value.
//
// This is deliberately not strconv.FormatFloat(…, 'f', 2, …), which breaks a
// tie to even (0.125 prints as 0.12), and deliberately not
// math.Round(v*100)/100, whose scaling error moves values off a tie the other
// way (2.675). The core rounds 0.125 to 0.13, 2.675 to 2.67 and 2.625 to 2.63 —
// every probe in harness/fixtures-entry's trigger-reason-ties and
// trigger-bandpct-two-decimals families — and only exact arithmetic reproduces
// all three at once.
func entryFixed2(v float64) string {
	if math.IsNaN(v) {
		return "NaN"
	}
	if math.IsInf(v, 0) {
		return "Infinity"
	}
	scaled := new(big.Rat).SetFloat64(math.Abs(v))
	scaled.Mul(scaled, big.NewRat(100, 1))

	num, den := scaled.Num(), scaled.Denom()
	hundredths := new(big.Int)
	rest := new(big.Int)
	hundredths.QuoRem(num, den, rest)
	// remainder >= 1/2 ulp of a hundredth → round away from zero
	if new(big.Int).Lsh(rest, 1).Cmp(den) >= 0 {
		hundredths.Add(hundredths, big.NewInt(1))
	}

	digits := hundredths.String()
	if len(digits) <= 2 {
		return "0." + strings.Repeat("0", 2-len(digits)) + digits
	}
	return digits[:len(digits)-2] + "." + digits[len(digits)-2:]
}
