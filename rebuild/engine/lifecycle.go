package main

// handleLifecycleTick implements `lifecycle.tick.decision`, the shared deal
// engine's per-tick decision: the six phases node hands to the compiled core
// (preTp, stopTouch, monitorTouch, dcaAdmission, timedRung, marketFallback).
//
// SPEC: spec/bot-engine.md §3 (the tick), spec/strategy.md (rungs, trail),
// spec/deals.md (what node does with each effect). Everything here was measured
// against the shipped binary; the "Measured" section of spec/bot-engine.md
// records the answers. Decompiled sources: internal/lifecycle/tick.go (the four
// phase functions), internal/strategy/dca_rungs.go (SplitRungs,
// TimedRungPending, OffsidePct), internal/strategy/trailing_tp.go (StepTrail,
// trailStopOf), internal/protocol/lifecycle_tick_ops.go (the op handler).
//
// The op is a pure function of the body: no state survives between frames, so
// every reply below is decided inside one call.
//
// Naming: helpers in this file carry the `life` prefix because package main is
// shared with the other ops' ports.

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"currentsengine/protocol"
)

type (
	LifecycleTickDecisionRequest     = protocol.LifecycleTickDecisionRequest
	WireLifecyclePreTpFacts          = protocol.WireLifecyclePreTpFacts
	WireLifecycleStopTouchFacts      = protocol.WireLifecycleStopTouchFacts
	WireLifecycleMonitorTouchFacts   = protocol.WireLifecycleMonitorTouchFacts
	WireLifecycleDcaAdmissionFacts   = protocol.WireLifecycleDcaAdmissionFacts
	WireLifecycleTimedRungFacts      = protocol.WireLifecycleTimedRungFacts
	WireLifecycleDcaRung             = protocol.WireLifecycleDcaRung
	WireLifecycleTimedRungContext    = protocol.WireLifecycleTimedRungContext
	WireLifecycleMarketFallbackFacts = protocol.WireLifecycleMarketFallbackFacts
	WireLifecycleTrailState          = protocol.WireLifecycleTrailState
)

const (
	// lifeOp is the op string this file answers, echoed in every reply.
	lifeOp = "lifecycle.tick.decision"

	// lifeStopEpsilon is the stop-touch slack (0x617f18: 1e-9): a stop at
	// price p triggers within |p| * 1e-9 of it.
	lifeStopEpsilon = 1e-9

	// lifePercent is the percent divisor the trail and monitor arithmetic uses
	// (0x617e28: 100.0).
	lifePercent = 100.0

	// lifeMaxFloat is the finite bound the original tests against (0x617e08 /
	// 0x617e10: ±math.MaxFloat64) on every value it is about to trust.
	lifeMaxFloat = math.MaxFloat64

	// lifePhaseHelp is the exact tail of the unknown-phase refusal
	// (0x5e124c, 153 bytes).
	lifePhaseHelp = ` — this op answers "preTp", "stopTouch", "monitorTouch", "dcaAdmission", "timedRung" and "marketFallback" only`
)

// handleLifecycleTick runs the op: decode, validate the phase and its facts,
// decide, reply.
func (w *worker) handleLifecycleTick(j job) {
	reqID := &j.env.RequestID
	var req LifecycleTickDecisionRequest
	if err := json.Unmarshal(j.body, &req); err != nil {
		message := err.Error()
		var typeErr *json.UnmarshalTypeError
		if errors.As(err, &typeErr) {
			prefix := strings.TrimSuffix(message, typeErr.Error())
			message = prefix + requestDecodeError[LifecycleTickDecisionRequest](typeErr)
		}
		w.out.errorFrame(reqID, "malformed_request", lifeOp+" request: "+message)
		return
	}

	switch req.Phase {
	case "preTp":
		if req.PreTp == nil {
			w.lifeMissingFacts(reqID, req.Phase)
			return
		}
		w.lifeWritePhase(req, lifePreTp(req.PreTp))
	case "stopTouch":
		if req.StopTouch == nil {
			w.lifeMissingFacts(reqID, req.Phase)
			return
		}
		w.lifeWritePhase(req, lifeStopTouch(req.StopTouch))
	case "monitorTouch":
		if req.MonitorTouch == nil {
			w.lifeMissingFacts(reqID, req.Phase)
			return
		}
		w.lifeWritePhase(req, lifeMonitorTouch(req.MonitorTouch))
	case "dcaAdmission":
		if req.DcaAdmission == nil {
			w.lifeMissingFacts(reqID, req.Phase)
			return
		}
		w.lifeWritePhase(req, lifeDcaAdmission(req.DcaAdmission))
	case "timedRung":
		if req.TimedRung == nil {
			w.lifeMissingFacts(reqID, req.Phase)
			return
		}
		decisions, refusal := lifeTimedRung(req.TimedRung)
		if refusal != "" {
			w.out.errorFrame(reqID, "malformed_request", refusal)
			return
		}
		w.lifeWriteTimedRung(req, decisions)
	case "marketFallback":
		if req.MarketFallback == nil {
			w.lifeMissingFacts(reqID, req.Phase)
			return
		}
		w.lifeWritePhase(req, lifeMarketFallback(req.MarketFallback))
	default:
		w.out.errorFrame(reqID, "malformed_request",
			fmt.Sprintf("%s: unknown phase %q%s", lifeOp, req.Phase, lifePhaseHelp))
	}
}

// lifeMissingFacts refuses a phase whose fact block is absent (or null).
func (w *worker) lifeMissingFacts(reqID *string, phase string) {
	w.out.errorFrame(reqID, "malformed_request",
		fmt.Sprintf(`%s: phase %q requires the %q facts`, lifeOp, phase, phase))
}

// lifeWritePhase writes the four phases that answer with a phaseResult.
func (w *worker) lifeWritePhase(req LifecycleTickDecisionRequest, res lifePhaseResult) {
	w.out.write(lifePhaseReply{
		ProtocolVersion:  req.ProtocolVersion,
		AlgorithmVersion: req.AlgorithmVersion,
		RequestID:        req.RequestID,
		Op:               lifeOp,
		Phase:            req.Phase,
		PhaseResult:      &res,
	})
}

// lifeWriteTimedRung writes the timedRung answer: the same envelope, but the
// payload is the decision list and there is no phaseResult at all
// (LifecycleTickDecisionResult.MarshalJSON swaps in the anonymous shape).
func (w *worker) lifeWriteTimedRung(req LifecycleTickDecisionRequest, decisions []lifeDecision) {
	if decisions == nil {
		decisions = []lifeDecision{}
	}
	w.out.write(lifeTimedRungReply{
		ProtocolVersion:  req.ProtocolVersion,
		AlgorithmVersion: req.AlgorithmVersion,
		RequestID:        req.RequestID,
		Op:               lifeOp,
		Phase:            req.Phase,
		Decisions:        decisions,
	})
}

// ---------------------------------------------------------------------------
// reply shapes

// lifePhaseReply is LifecycleTickDecisionResult for the four phases that carry
// a phaseResult, in the original's marshalling order (ghidra-out/protocol.txt:228).
type lifePhaseReply struct {
	ProtocolVersion  int              `json:"protocolVersion"`
	AlgorithmVersion int              `json:"algorithmVersion"`
	RequestID        string           `json:"requestId"`
	Op               string           `json:"op"`
	Phase            string           `json:"phase"`
	PhaseResult      *lifePhaseResult `json:"phaseResult"`
}

// lifeTimedRungReply is the anonymous shape LifecycleTickDecisionResult
// MarshalJSON substitutes when Phase == "timedRung" (structs-mid.txt:1771).
type lifeTimedRungReply struct {
	ProtocolVersion  int            `json:"protocolVersion"`
	AlgorithmVersion int            `json:"algorithmVersion"`
	RequestID        string         `json:"requestId"`
	Op               string         `json:"op"`
	Phase            string         `json:"phase"`
	Decisions        []lifeDecision `json:"timedRungDecisions"`
}

// lifePhaseResult is WireLifecycleTickPhaseResult (ghidra-out/protocol.txt:726).
type lifePhaseResult struct {
	Effects  []lifeEffect `json:"effects"`
	Terminal bool         `json:"terminal"`
}

// lifeDecision is WireLifecycleTimedRungDecision (ghidra-out/protocol.txt:740).
// `reason` only rides on an error, `quote` only on a fire.
type lifeDecision struct {
	Outcome string   `json:"outcome"`
	Index   int      `json:"index"`
	Reason  string   `json:"reason,omitempty"`
	Quote   *lifeNum `json:"quote,omitempty"`
}

// lifeEffect is WireLifecycleEffect. It marshals two different shapes: a
// set_trail effect carries its trail (null when the trail was not armed), every
// other effect carries a closeKind when it has one and never a trail
// (MarshalJSON at 0x550120, wire shape struct {kind, trail, closeKind}).
type lifeEffect struct {
	Kind      string
	Trail     *lifeTrail
	CloseKind string
}

func (e lifeEffect) MarshalJSON() ([]byte, error) {
	if e.Kind == "set_trail" {
		return json.Marshal(struct {
			Kind  string     `json:"kind"`
			Trail *lifeTrail `json:"trail"`
		}{Kind: e.Kind, Trail: e.Trail})
	}
	return json.Marshal(struct {
		Kind      string     `json:"kind"`
		Trail     *lifeTrail `json:"trail,omitempty"`
		CloseKind string     `json:"closeKind,omitempty"`
	}{Kind: e.Kind, Trail: e.Trail, CloseKind: e.CloseKind})
}

// lifeTrail is WireLifecycleTrailState as the core emits it: three always-present
// numbers (never null, never omitted).
type lifeTrail struct {
	ArmedAt lifeNum `json:"armedAt"`
	Best    lifeNum `json:"best"`
	Stop    lifeNum `json:"stop"`
}

// lifeNum is the reply-side wire number: a plain JSON number, ±0 collapsed to 0,
// and the {"$num": ...} sentinel for the three non-finite values
// (WireNumber.MarshalJSON at 0x5584a0).
type lifeNum struct {
	Val float64
}

func (n lifeNum) MarshalJSON() ([]byte, error) {
	switch {
	case math.IsNaN(n.Val):
		return []byte(`{"$num":"NaN"}`), nil
	case n.Val > lifeMaxFloat:
		return []byte(`{"$num":"Infinity"}`), nil
	case n.Val < -lifeMaxFloat:
		return []byte(`{"$num":"-Infinity"}`), nil
	case n.Val == 0:
		return []byte("0"), nil
	}
	return json.Marshal(n.Val)
}

// ---------------------------------------------------------------------------
// the six phases

// lifePreTp is internal/lifecycle.LifecyclePreTpPhase (tick.go:163).
//
//	hedge owns the exit -> pull the main's resting exit, and nothing else
//	no hedge, open, trail active -> step the trail and hand back its state
//
// The trail step runs even when it changes nothing: the effect then carries the
// previous state (or null when the trail has not armed yet).
func lifePreTp(f *WireLifecyclePreTpFacts) lifePhaseResult {
	effects := []lifeEffect{}
	if f.HedgeOpen {
		if f.LadderMode {
			effects = append(effects, lifeEffect{Kind: "pull_exit_ladder"})
		} else {
			effects = append(effects, lifeEffect{Kind: "pull_exit_limit"})
		}
	}
	if !f.HedgeOpen && f.IsOpen && f.TrailActive {
		var prev *lifeTrail
		if f.TrailCurrent != nil {
			prev = &lifeTrail{
				ArmedAt: lifeNum{f.TrailCurrent.ArmedAt.Val},
				Best:    lifeNum{f.TrailCurrent.Best.Val},
				Stop:    lifeNum{f.TrailCurrent.Stop.Val},
			}
		}
		effects = append(effects, lifeEffect{
			Kind: "set_trail",
			Trail: lifeStepTrail(f.TrailAvgEntry.Val, f.Price.Val,
				f.TrailActivationPct.Val, f.TrailPct.Val, f.Now.Val, f.Side, prev),
		})
	}
	return lifePhaseResult{Effects: effects}
}

// lifeStopTouch is internal/lifecycle.LifecycleStopTouchPhase (tick.go:219).
// A recorded stop level triggers within |stop| * 1e-9 of itself; the close kind
// says who owns the exit: an armed trail, a ladder stop, or the plain stop.
func lifeStopTouch(f *WireLifecycleStopTouchFacts) lifePhaseResult {
	effects := []lifeEffect{}
	if !f.HedgeOpen && f.IsOpen && f.StopPrice != nil {
		stop := f.StopPrice.Val
		slack := math.Abs(stop) * lifeStopEpsilon
		hit := false
		if f.Side == "short" {
			hit = stop-slack <= f.Price.Val
		} else {
			hit = f.Price.Val <= stop+slack
		}
		if hit {
			kind := "sl"
			switch {
			case f.StopIsTrail:
				kind = "trail_tp"
			case f.StopLadderArmed:
				kind = "sl_ladder"
			}
			effects = append(effects, lifeEffect{Kind: "close_deal", CloseKind: kind})
			return lifePhaseResult{Effects: effects, Terminal: true}
		}
	}
	return lifePhaseResult{Effects: effects}
}

// lifeMonitorTouch is internal/lifecycle.LifecycleMonitorTouchPhase (tick.go:274).
// The fixed take-profit price is tpPriceFor(side, avgEntry, pct) with no epsilon:
// the comparison is exact.
func lifeMonitorTouch(f *WireLifecycleMonitorTouchFacts) lifePhaseResult {
	effects := []lifeEffect{}
	if f.HedgeOpen || !f.IsOpen || !(f.EffectiveTpPct.Val > 0) {
		return lifePhaseResult{Effects: effects}
	}
	var target float64
	if f.Side == "short" {
		target = (1 - f.EffectiveTpPct.Val/lifePercent) * f.AvgEntry.Val
		if f.Price.Val <= target {
			effects = append(effects, lifeEffect{Kind: "close_deal", CloseKind: "tp_monitor"})
			return lifePhaseResult{Effects: effects, Terminal: true}
		}
		return lifePhaseResult{Effects: effects}
	}
	target = (1 + f.EffectiveTpPct.Val/lifePercent) * f.AvgEntry.Val
	if target <= f.Price.Val {
		effects = append(effects, lifeEffect{Kind: "close_deal", CloseKind: "tp_monitor"})
		return lifePhaseResult{Effects: effects, Terminal: true}
	}
	return lifePhaseResult{Effects: effects}
}

// lifeDcaAdmission is the dcaAdmission phase (lifecycle_tick_ops.go, the
// dcaAdmission arm): only an explicit false clears the ladder. An absent or null
// flag is "no opinion" and answers with no effects.
func lifeDcaAdmission(f *WireLifecycleDcaAdmissionFacts) lifePhaseResult {
	effects := []lifeEffect{}
	if f.DcaAllowed != nil && !*f.DcaAllowed {
		effects = append(effects, lifeEffect{Kind: "clear_dca_ladder"})
		return lifePhaseResult{Effects: effects, Terminal: true}
	}
	return lifePhaseResult{Effects: effects}
}

// lifeMarketFallback is the marketFallback phase (lifecycle_tick_ops.go): fire
// the market fallback when price has reached the next level's target.
func lifeMarketFallback(f *WireLifecycleMarketFallbackFacts) lifePhaseResult {
	effects := []lifeEffect{}
	if f.NextLevelTargetPrice == nil {
		return lifePhaseResult{Effects: effects}
	}
	target := f.NextLevelTargetPrice.Val
	hit := false
	if f.Side == "short" {
		hit = target <= f.Price.Val
	} else {
		hit = f.Price.Val <= target
	}
	if hit {
		effects = append(effects, lifeEffect{Kind: "arm_market_fallback_fill"})
		return lifePhaseResult{Effects: effects, Terminal: true}
	}
	return lifePhaseResult{Effects: effects}
}

// ---------------------------------------------------------------------------
// timed rungs

// lifeTimedRungStates are the three hedge-notional states the core accepts; any
// other string is refused before anything else is looked at.
const (
	lifeHedgeAbsent = iota
	lifeHedgeNull
	lifeHedgeKnown
)

// lifeTimedRung is the timedRung phase: internal/lifecycle.DecideTimedRungFire
// (tick.go:390) over strategy.SplitRungs/TimedRungPending. It answers at most
// one decision — the first due rung that is not already fired — and stops.
func lifeTimedRung(f *WireLifecycleTimedRungFacts) ([]lifeDecision, string) {
	state := 0
	switch f.Ctx.HedgeNotionalState {
	case "absent":
		state = lifeHedgeAbsent
	case "null":
		state = lifeHedgeNull
	case "known":
		state = lifeHedgeKnown
	default:
		return nil, fmt.Sprintf("timed rung hedge notional state %q is invalid", f.Ctx.HedgeNotionalState)
	}
	if state == lifeHedgeKnown && f.Ctx.HedgeNotionalValue == nil {
		return nil, "timed rung known hedge notional requires a value"
	}

	decisions := []lifeDecision{}
	fired := make(map[int]bool, len(f.FiredTimedRungs))
	for _, index := range f.FiredTimedRungs {
		fired[index] = true
	}

	// SplitRungs keeps the rungs whose kind is "time", each with its index in
	// the resolved ladder; every other kind is distance/ATR territory.
	for index, rung := range f.ResolvedRungs {
		if rung.Kind != "time" {
			continue
		}
		if fired[index] {
			continue
		}
		if lifeTimedRungPending(&rung, f, state) {
			continue
		}

		// The rung is due: a stated size wins (0 means "skip this rung"), and
		// otherwise the geometric ladder rule resolves it. A skip is recorded
		// and the loop carries on to the next rung; a fire or an error ends it.
		stated := rung.Size != nil && rung.Size.Val >= 0 && rung.Size.Val <= lifeMaxFloat
		if stated && rung.Size.Val == 0 {
			decisions = append(decisions, lifeDecision{Outcome: "skip", Index: index})
			continue
		}
		quote := lifeLadderRuleQuote(f, rung.Size, stated)
		if quote <= lifeMaxFloat && -lifeMaxFloat <= quote && 0 < quote {
			decisions = append(decisions, lifeDecision{
				Outcome: "fire",
				Index:   index,
				Quote:   &lifeNum{quote},
			})
			return decisions, ""
		}
		decisions = append(decisions, lifeDecision{
			Outcome: "error",
			Index:   index,
			Reason: fmt.Sprintf(
				"this DCA states no size of its own and the ladder rule resolves to %s × %s^%s, "+
					"which is not an amount — so nothing could be ordered.",
				lifeJSONNumber(f.LadderFirstDcaUsd.Val),
				lifeJSONNumber(f.LadderDcaMultiplier.Val),
				lifeNumberToString(f.FilledSos.Val)),
		})
		return decisions, ""
	}
	return decisions, ""
}

// lifeLadderRuleQuote is dcaLevelQuoteFor over the wire: the stated size when
// there is one, else firstDcaUsd * multiplier^filledSos (the exponent is the
// number of DCA order sizes already filled, not the rung index — measured).
func lifeLadderRuleQuote(f *WireLifecycleTimedRungFacts, size *protocol.WireNumber, stated bool) float64 {
	if stated {
		return size.Val
	}
	return lifeJSPow(f.LadderDcaMultiplier.Val, f.FilledSos.Val) * f.LadderFirstDcaUsd.Val
}

// lifeTimedRungPending is strategy.TimedRungPending (dca_rungs.go:306): the
// reasons a due rung is not ready. Delay first, then how far price is offside of
// the average entry, then whether the hedge is already carrying the position.
func lifeTimedRungPending(rung *WireLifecycleDcaRung, f *WireLifecycleTimedRungFacts, hedgeState int) bool {
	delay := math.Max(lifeOptFloat(rung.DelayFromOpenMs), 0)
	minDistance := math.Max(lifeOptFloat(rung.MinDistancePct), 0)
	skipIfHedge := math.Max(lifeOptFloat(rung.SkipIfHedgePctOfMain), 0)

	if f.Ctx.Now.Val-f.Ctx.OpenedAt.Val < delay {
		return true
	}
	if minDistance > 0 && lifeOffsidePct(f.Ctx.Price.Val, f.Ctx.AvgEntry.Val, f.Ctx.Side) < minDistance {
		return true
	}
	if skipIfHedge > 0 {
		switch hedgeState {
		case lifeHedgeNull:
			// The pair is hedged but the hedge cannot be sized right now.
			return true
		case lifeHedgeKnown:
			main := f.Ctx.MainNotional.Val
			if !lifeFinite(main) {
				main = 0
			}
			if !(main > 0) {
				return false
			}
			hedge := f.Ctx.HedgeNotionalValue.Val
			if !lifeFinite(hedge) {
				hedge = 0
			}
			return (hedge/main)*lifePercent >= skipIfHedge
		}
	}
	return false
}

// lifeOffsidePct is strategy.OffsidePct (dca_rungs.go:373): how far price sits
// against the position, in percent of the average entry, never negative. Note
// the side test: everything that is not exactly "short" is measured as a long
// (the other direction decisions test for "long" instead — both are measured).
func lifeOffsidePct(price, avgEntry float64, side string) float64 {
	if !lifeFinite(price) {
		price = 0
	}
	if !lifeFinite(avgEntry) {
		avgEntry = 0
	}
	if !(price > 0) || !(avgEntry > 0) {
		return 0
	}
	var pct float64
	if side == "short" {
		pct = (price - avgEntry) / avgEntry
	} else {
		pct = (avgEntry - price) / avgEntry
	}
	return math.Max(pct, 0) * lifePercent
}

// lifeStepTrail is strategy.StepTrail (trailing_tp.go:39).
//
//	not armed yet -> arm only once price is activationPct in profit, anchored at
//	                 the price that armed it
//	armed         -> ratchet the best price one way only (max for a long, min for
//	                 a short) and re-derive the stop from it; a tick that does
//	                 not improve the best returns the previous state untouched
func lifeStepTrail(avgEntry, price, activationPct, trailPct, now float64, side string, prev *lifeTrail) *lifeTrail {
	if !(avgEntry > 0) || !(price > 0) {
		return prev
	}
	if !lifeFinite(trailPct) || !(trailPct > 0) {
		return prev
	}
	if prev != nil {
		var best float64
		if side == "long" {
			best = math.Max(prev.Best.Val, price)
		} else {
			best = math.Min(prev.Best.Val, price)
		}
		if best == prev.Best.Val {
			return prev
		}
		return &lifeTrail{
			ArmedAt: prev.ArmedAt,
			Best:    lifeNum{best},
			Stop:    lifeNum{lifeTrailStopOf(best, trailPct, side)},
		}
	}
	if !lifeFinite(activationPct) || !(activationPct > 0) {
		return nil
	}
	var progress float64
	if side == "long" {
		progress = price - avgEntry
	} else {
		progress = avgEntry - price
	}
	if lifePercent*(progress/avgEntry) < activationPct {
		return nil
	}
	return &lifeTrail{
		ArmedAt: lifeNum{now},
		Best:    lifeNum{price},
		Stop:    lifeNum{lifeTrailStopOf(price, trailPct, side)},
	}
}

// lifeTrailStopOf is strategy.trailStopOf (trailing_tp.go:81): the stop a trail
// percentage implies at a given best price.
func lifeTrailStopOf(best, trailPct float64, side string) float64 {
	pct := math.Max(trailPct, 0)
	if side == "long" {
		return best * (1 - pct/lifePercent)
	}
	return (pct/lifePercent + 1) * best
}

// ---------------------------------------------------------------------------
// number helpers
//
// The core formats numbers the way JavaScript does, not the way Go does: the
// error text in a timed-rung decision is built with NumberToString and the
// JSON-number sentinel.

// lifeFinite reports whether v is a finite float64 (the original's
// ±MaxFloat64 bound, written once).
func lifeFinite(v float64) bool {
	return !math.IsNaN(v) && v <= lifeMaxFloat && -lifeMaxFloat <= v
}

// lifeOptFloat reads an optional wire number: absent (nil) reads as 0.
func lifeOptFloat(v *protocol.WireNumber) float64 {
	if v == nil {
		return 0
	}
	return v.Val
}

// lifeJSONNumber is internal/lifecycle.jsonNumberString (tick.go:446): a number
// the reader can parse, or "null" when it is not finite.
func lifeJSONNumber(v float64) string {
	if lifeFinite(v) {
		return lifeNumberToString(v)
	}
	return "null"
}

// lifeNumberToString is strategy.NumberToString (jsnum.go:37): the ECMAScript
// Number::toString algorithm, so 1e+308 and 0.001 and 33.75 come out the way
// the original writes them.
func lifeNumberToString(v float64) string {
	switch {
	case math.IsNaN(v):
		return "NaN"
	case v == 0:
		return "0"
	case v < 0:
		return "-" + lifeNumberToString(-v)
	case v > lifeMaxFloat:
		return "Infinity"
	}

	// Shortest round-tripping digits, then place the decimal point the way
	// ECMA-262 §7.1.12.1 asks.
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

// lifeJSPow is strategy.JSPow (jspow.go:62): JavaScript's Number::exponentiate
// — the ECMAScript special cases wrapped around a straight port of the fdlibm
// `pow` kernel. It is *not* math.Pow: Go's math.Pow (as of Go 1.22) is a
// different algorithm (exp/log plus successive squarings) and lands one or two
// ulp away, which the ladder rule quote exposes. The body below follows the
// shipped instruction stream operation for operation, including where the
// original deviates from e_pow.c (the log2 accumulation order, and
// (z*t1)/((t1-2)-(w+z*w)) instead of (z*t1)/(t1-2)-(w+z*w)).
func lifeJSPow(x, y float64) float64 {
	const (
		one    = 1.0
		ln2Hi  = 6.93147182464599609375e-01  // lg2_h
		ln2Lo  = -1.90465429995776804525e-09 // lg2_l
		ln2    = 6.93147180559945286227e-01  // lg2
		cp     = 9.61796693925975554329e-01
		cpHi   = 9.61796700954437255859e-01
		cpLo   = -7.02846165095275826516e-09
		ivln2  = 1.44269504088896338700e+00
		ivln2H = 1.44269502162933349609e+00
		ivln2L = 1.92596299112661746887e-08
		ovt    = 8.0085662595372944372e-0017
		two53  = 9007199254740992.0
		l1     = 5.99999999999994648725e-01
		l2     = 4.28571428578550184252e-01
		l3     = 3.33333329818377432918e-01
		l4     = 2.72728123808534006489e-01
		l5     = 2.30660745775561754067e-01
		l6     = 2.06975017800338417784e-01
		p1     = 1.66666666666666019037e-01
		p2     = -2.77777777770155933842e-03
		p3     = 6.61375632143793436117e-05
		p4     = -1.65339022054652515390e-06
		p5     = 4.13813679705723846039e-08
	)

	bp := [2]float64{1.0, 1.5}
	dpH := [2]float64{0.0, 5.84962487220764160156e-01}
	dpL := [2]float64{0.0, 1.35003920212974897128e-08}

	bx := math.Float64bits(x)
	by := math.Float64bits(y)
	hx := int32(bx >> 32)
	lx := uint32(bx)
	hy := int32(by >> 32)
	ly := uint32(by)
	ix := hx & 0x7fffffff
	iy := hy & 0x7fffffff

	// y is NaN, or infinite with |x| == 1: JavaScript answers NaN.
	if math.IsNaN(y) {
		return lifeNaN()
	}
	if y > lifeMaxFloat || y < -lifeMaxFloat {
		if x == 1 || x == -1 {
			return lifeNaN()
		}
	}

	// y == 0 (either sign) and x == 1 answer 1 whatever the other operand is.
	if iy == 0 && ly == 0 {
		return one
	}
	if hx == 0x3ff00000 && lx == 0 {
		return one
	}
	// NaN in either operand propagates as x+y.
	if ix > 0x7ff00000 || (ix == 0x7ff00000 && lx != 0) ||
		iy > 0x7ff00000 || (iy == 0x7ff00000 && ly != 0) {
		return x + y
	}

	// yisint: 0 not an integer, 1 an odd integer, 2 an even integer (x < 0 only).
	yisint := 0
	if hx < 0 {
		if iy >= 0x43400000 {
			yisint = 2
		} else if iy >= 0x3ff00000 {
			k := (iy >> 20) - 0x3ff
			if k > 20 {
				j := int32(ly >> uint(52-k))
				if uint32(j<<uint(52-k)) == ly {
					yisint = 2 - int(j&1)
				}
			} else if ly == 0 {
				j := int32(iy >> uint(20-k))
				if uint32(j<<uint(20-k)) == uint32(iy) {
					yisint = 2 - int(j&1)
				}
			}
		}
	}

	// Special values of y, when y is a whole number.
	if ly == 0 {
		if iy == 0x7ff00000 { // y is ±Inf
			if ix == 0x3ff00000 && lx == 0 {
				return one
			}
			if ix < 0x3ff00000 { // |x| < 1
				if hy < 0 {
					return -y
				}
				return 0
			}
			if hy < 0 {
				return 0
			}
			return y
		}
		if iy == 0x3ff00000 { // y is ±1
			if hy < 0 {
				return one / x
			}
			return x
		}
		if hy == 0x40000000 { // y is +2 (note: hy, so -2 takes the general path)
			return x * x
		}
		if hy == 0x3fe00000 && hx >= 0 { // y is +0.5
			return math.Sqrt(x)
		}
	}

	ax := math.Float64frombits(bx &^ (1 << 63))

	// Special values of x, when x is a whole number.
	if lx == 0 {
		if ix == 0x7ff00000 || ix == 0 || ix == 0x3ff00000 {
			z := ax
			if hy < 0 {
				z = one / z
			}
			if hx < 0 {
				if ix == 0x3ff00000 && yisint == 0 {
					return lifeNaN()
				}
				if yisint == 1 {
					z = math.Float64frombits(math.Float64bits(z) ^ (1 << 63))
				}
			}
			return z
		}
	}

	// A negative base with a non-integer exponent has no real value.
	if yisint == 0 && hx < 0 {
		return lifeNaN()
	}
	sign := one
	if yisint == 1 && hx < 0 {
		sign = -one
	}

	var t1, t2 float64
	if iy > 0x41e00000 {
		// |y| > 2^31: x must be within 2^-20 of 1 for log(x) to be usable.
		if iy > 0x43f00000 { // |y| > 2^64: certain overflow or underflow
			if ix <= 0x3fefffff {
				if hy < 0 {
					return lifeInf(1)
				}
				return 0
			}
			if ix >= 0x3ff00000 {
				if hy > 0 {
					return lifeInf(1)
				}
				return 0
			}
		}
		if ix < 0x3fefffff {
			if hy < 0 {
				return sign * lifeInf(1)
			}
			return sign * 0
		}
		if ix > 0x3ff00000 {
			if hy > 0 {
				return sign * lifeInf(1)
			}
			return sign * 0
		}
		// log(x) by x-1 - (x-1)²/2 + (x-1)³/3 - (x-1)⁴/4
		t := ax - one
		w := (t * t) * (0.5 - t*(0.3333333333333333333333-t*0.25))
		u := t * ivln2H
		v := t*ivln2L - w*ivln2
		t1 = lifeSetLow(v+u, 0)
		t2 = v - (t1 - u)
	} else {
		n := 0
		if ix < 0x00100000 { // subnormal: scale up and remember the shift
			ax *= two53
			n -= 53
			ix = int32(math.Float64bits(ax) >> 32)
		}
		n += int((ix >> 20) - 0x3ff)
		j := ix & 0x000fffff
		ix = j | 0x3ff00000
		k := 0
		if j <= 0x3988e { // |x| < sqrt(3/2)
			k = 0
		} else if j < 0xbb67a { // |x| < sqrt(3)
			k = 1
		} else {
			k = 0
			n++
			ix -= 0x00100000
		}
		ax = lifeSetHigh(ax, uint32(ix))

		u := ax - bp[k]
		v := one / (ax + bp[k])
		s := u * v
		sH := lifeSetLow(s, 0)
		tH := lifeSetHigh(0, uint32((ix>>1)|0x20000000)+uint32(k<<18)+0x80000)
		tL := ax - (tH - bp[k])
		sL := v * ((u - sH*tH) - sH*tL)

		s2 := s * s
		r := s2 * s2 * (l1 + s2*(l2+s2*(l3+s2*(l4+s2*(l5+s2*l6)))))
		r += sL * (sH + s)

		s2 = sH * sH
		tH = 3.0 + s2 + r
		tH = lifeSetLow(tH, 0)
		tL = r - ((tH - 3.0) - s2)

		u = sH * tH
		v = sL*tH + tL*s

		pH := lifeSetLow(u+v, 0)
		pL := v - (pH - u)
		zH := cpHi * pH
		zL := dpL[k] + (cpLo*pH + cp*pL)

		t := float64(n)
		t1 = lifeSetLow(dpH[k]+(zL+zH)+t, 0)
		t2 = zL - (((t1 - t) - dpH[k]) - zH)
	}

	// (y1+y2)*(t1+t2), where y1 is y with its low word cleared.
	y1 := lifeSetLow(y, 0)
	pL := t2*y + (y-y1)*t1
	pH := y1 * t1
	z := pH + pL
	j := int32(math.Float64bits(z) >> 32)
	i := uint32(math.Float64bits(z))

	if j >= 0x40900000 { // z >= 1024
		if j != 0x40900000 || i != 0 { // z > 1024
			return sign * lifeInf(1)
		}
		if pL+ovt > z-pH {
			return sign * lifeInf(1)
		}
	} else if j&0x7fffffff >= 0x4090cc00 { // z <= -1075
		if j != -0x3f6f3400 || i != 0 { // z < -1075  (0xc090cc00 as int32)
			return sign * 0
		}
		if pL <= z-pH {
			return sign * 0
		}
	}

	// 2**(pH+pL)
	i = uint32(j & 0x7fffffff)
	k := int(i>>20) - 0x3ff
	n := 0
	if i > 0x3fe00000 { // |z| > 0.5, so n = [z+0.5]
		n = int(j) + (0x00100000 >> uint(k+1))
		k = int((n&0x7fffffff)>>20) - 0x3ff
		t := lifeSetHigh(0, uint32(n)&^(0x000fffff>>uint(k)))
		n = ((n & 0x000fffff) | 0x00100000) >> uint(20-k)
		if j < 0 {
			n = -n
		}
		pH -= t
	}
	t := lifeSetLow(pL+pH, 0)
	u := t * ln2Hi
	v := (pL-(t-pH))*ln2 + t*ln2Lo
	z = u + v
	w := v - (z - u)
	t = z * z
	t1 = z - t*(p1+t*(p2+t*(p3+t*(p4+t*p5))))
	r := (z * t1) / ((t1 - 2) - (w + z*w))
	z = one - (r - z)
	j = int32(math.Float64bits(z) >> 32)
	jj := int(uint32(j) + uint32(n<<20))
	if int32(jj)>>20 <= 0 {
		z = math.Ldexp(z, n)
	} else {
		z = lifeSetHigh(z, uint32(jj))
	}
	return sign * z
}

// lifeNaN is the quiet NaN JavaScript produces (0x7ff8000000000001, which the
// original nudges off math.NaN()'s payload).
func lifeNaN() float64 { return math.Float64frombits(0x7ff8000000000001) }

// lifeInf is +Inf, spelled out so the sign multiplications read like the original.
func lifeInf(sign int) float64 { return math.Inf(sign) }

// lifeSetLow replaces the low 32 bits of v.
func lifeSetLow(v float64, lo uint32) float64 {
	return math.Float64frombits((math.Float64bits(v) &^ 0xffffffff) | uint64(lo))
}

// lifeSetHigh replaces the high 32 bits of v.
func lifeSetHigh(v float64, hi uint32) float64 {
	return math.Float64frombits((math.Float64bits(v) & 0xffffffff) | uint64(hi)<<32)
}
