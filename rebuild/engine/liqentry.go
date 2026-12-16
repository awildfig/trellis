package main

// The `liqEntry` op: the liquidation-print variant of the entry gate.
//
// SPEC: spec/entry-gate.md. It answers a different shape from `trigger`
// (enter/side/reason/band/sizeVerdict rather than a verdict object), and it
// disagrees with `trigger` on the units and on the boundary: `entry.*BandPct` is
// a PERCENT where `trigger.band.long` is a fraction, and the band test refuses
// *at* the line here (inclusive) while `trigger` enters at it.
//
// The request types keep the vendor's names for the same reason trigger.go
// explains: the decoder's refusals quote them.

import (
	"encoding/json"
)

// LiqEntryWireLiqPrintFacts is the liquidation print. `src` was sent as null
// when blank; nothing here consults it, the percentile lookup happens upstream.
type LiqEntryWireLiqPrintFacts struct {
	Ts      float64    `json:"ts"`
	Symbol  string     `json:"symbol"`
	Side    string     `json:"side"`
	SizeUsd WireNumber `json:"sizeUsd"`
	Price   WireNumber `json:"price"`
	Src     *string    `json:"src"`
}

// LiqEntryWireMarketFacts is the market snapshot the band is measured on.
type LiqEntryWireMarketFacts struct {
	Mark WireNumber `json:"mark"`
	Vwma WireNumber `json:"vwma"`
}

// LiqEntryWireBandFacts is the bot's band settings, verbatim. Percents, not
// fractions.
type LiqEntryWireBandFacts struct {
	ShortBandPct WireNumber `json:"shortBandPct"`
	LongBandPct  WireNumber `json:"longBandPct"`
	SidePref     string     `json:"sidePref"`
}

// LiqEntryWireSizeThreshold is the percentile floor; `count` is a plain integer
// here (trigger's LiqSizeThreshold.count is a float64 — the two ops really do
// disagree, and a fractional count is refused by name).
type LiqEntryWireSizeThreshold struct {
	Usd   WireNumber `json:"usd"`
	Count int        `json:"count"`
}

// LiqEntryWireSizeFacts is the size triple.
type LiqEntryWireSizeFacts struct {
	Mode       string                     `json:"mode"`
	MinLiqUsd  WireNumber                 `json:"minLiqUsd"`
	Percentile WireNumber                 `json:"percentile"`
	Threshold  *LiqEntryWireSizeThreshold `json:"threshold"`
}

// LiqEntryWireRequest is the liqEntry body. botId and both revisions are
// integers; the control plane's encoder sends "bot1", which this decoder
// refuses (spec/entry-gate.md).
type LiqEntryWireRequest struct {
	ProtocolVersion  int                        `json:"protocolVersion"`
	AlgorithmVersion int                        `json:"algorithmVersion"`
	RequestID        string                     `json:"requestId"`
	ContextKey       string                     `json:"contextKey"`
	BotID            int                        `json:"botId"`
	Symbol           string                     `json:"symbol"`
	ConfigRevision   int                        `json:"configRevision"`
	InputRevision    int                        `json:"inputRevision"`
	ObservedAtMs     float64                    `json:"observedAtMs"`
	Op               string                     `json:"op"`
	Liq              *LiqEntryWireLiqPrintFacts `json:"liq"`
	Market           *LiqEntryWireMarketFacts   `json:"market"`
	Entry            *LiqEntryWireBandFacts     `json:"entry"`
	LiqSize          *LiqEntryWireSizeFacts     `json:"liqSize"`
	DataReady        *bool                      `json:"dataReady"`
}

// LiqEntryWireBand is the band as the reply reports it: the two edges, the
// distance, which side the *price* points at (null while inside), the width that
// was used, and which side/width were judged.
type LiqEntryWireBand struct {
	Upper      entryNum `json:"upper"`
	Lower      entryNum `json:"lower"`
	DistPct    entryNum `json:"distPct"`
	BandSide   *string  `json:"bandSide"`
	BandUsed   entryNum `json:"bandUsed"`
	JudgedSide string   `json:"judgedSide"`
	JudgedBand entryNum `json:"judgedBand"`
}

// LiqEntryWireSizeVerdict is the size result, present from the moment the size
// gate runs — including when the decision is then refused for another reason.
type LiqEntryWireSizeVerdict struct {
	Pass   bool    `json:"pass"`
	Reason *string `json:"reason"`
}

// LiqEntryWireVerdict is the reply. Note what is missing: no contextKey and no
// observedAtMs, and `op` sits before `requestId`. The order is measured.
type LiqEntryWireVerdict struct {
	ProtocolVersion  int                      `json:"protocolVersion"`
	AlgorithmVersion int                      `json:"algorithmVersion"`
	Op               string                   `json:"op"`
	RequestID        string                   `json:"requestId"`
	BotID            int                      `json:"botId"`
	Symbol           string                   `json:"symbol"`
	ConfigRevision   int                      `json:"configRevision"`
	InputRevision    int                      `json:"inputRevision"`
	Enter            bool                     `json:"enter"`
	Side             *string                  `json:"side"`
	Reason           *string                  `json:"reason"`
	Band             LiqEntryWireBand         `json:"band"`
	SizeVerdict      *LiqEntryWireSizeVerdict `json:"sizeVerdict"`
}

const (
	liqReasonInside       = "Inside band"
	liqReasonLongsOnly    = "Longs only (side filter)"
	liqReasonShortsOnly   = "Shorts only (side filter)"
	liqReasonSideMismatch = "Liq side ≠ band side"
	liqReasonDataWarming  = "Venue data warming — no entry until the traded venue's own price & VWMA are live"
)

// handleLiqEntry implements the `liqEntry` op.
func (w *worker) handleLiqEntry(j job) {
	reqID := &j.env.RequestID

	var req LiqEntryWireRequest
	if err := json.Unmarshal(j.body, &req); err != nil {
		w.out.errorFrame(reqID, "malformed_request", "liqEntry request: "+requestDecodeError[LiqEntryWireRequest](err))
		return
	}

	// Every fact is optional to this op; a missing sub-object decodes to zeroes
	// and the gate then decides on those zeroes (spec/entry-gate.md, "Measured").
	mark, vwma := 0.0, 0.0
	if req.Market != nil {
		mark, vwma = req.Market.Mark.Val, req.Market.Vwma.Val
	}
	longBand, shortBand, sidePref := 0.0, 0.0, ""
	if req.Entry != nil {
		longBand, shortBand, sidePref = req.Entry.LongBandPct.Val, req.Entry.ShortBandPct.Val, req.Entry.SidePref
	}
	liqSide := ""
	if req.Liq != nil {
		liqSide = req.Liq.Side
	}

	// The edges use each side's own width: the upper edge is the short side's
	// band, the lower edge the long side's (probe asym L3 S7).
	upper := vwma * (1 + shortBand/100)
	lower := vwma * (1 - longBand/100)
	distPct := (mark - vwma) / vwma * 100

	// judgedSide follows the sign of the distance (a zero distance is "short");
	// bandSide follows the price against the edges and is null while inside.
	// The upper test runs FIRST: with a negative vwma the edges invert, and a
	// mark between them is then classified "short" rather than "inside" — which
	// is what the shipped core does (probe le-vwmaneg4, mark -95 between
	// upper -103 and lower -91, answers side "short", not "Inside band").
	judgedSide, judgedBand := "long", longBand
	if distPct >= 0 {
		judgedSide, judgedBand = "short", shortBand
	}
	var bandSide *string
	bandUsed := shortBand
	if mark > upper {
		side := "short"
		bandSide = &side
	} else if mark < lower {
		side := "long"
		bandSide, bandUsed = &side, longBand
	}

	verdict := LiqEntryWireVerdict{
		ProtocolVersion:  req.ProtocolVersion,
		AlgorithmVersion: req.AlgorithmVersion,
		Op:               "liqEntry",
		RequestID:        req.RequestID,
		BotID:            req.BotID,
		Symbol:           req.Symbol,
		ConfigRevision:   req.ConfigRevision,
		InputRevision:    req.InputRevision,
		Side:             bandSide,
		Band: LiqEntryWireBand{
			Upper:      entryNum{Val: upper},
			Lower:      entryNum{Val: lower},
			DistPct:    entryNum{Val: distPct},
			BandSide:   bandSide,
			BandUsed:   entryNum{Val: bandUsed},
			JudgedSide: judgedSide,
			JudgedBand: entryNum{Val: judgedBand},
		},
	}
	refuse := func(reason string) {
		verdict.Reason = &reason
		w.out.write(verdict)
	}

	// 1. Inside the band — inclusive: a mark landing exactly on an edge is
	//    inside, which is the opposite of trigger's rule.
	if bandSide == nil {
		refuse(liqReasonInside)
		return
	}

	// 2. The caller's side preference, exact strings only ("LONG" filters
	//    nothing).
	if sidePref == "long" && *bandSide == "short" {
		refuse(liqReasonLongsOnly)
		return
	}
	if sidePref == "short" && *bandSide == "long" {
		refuse(liqReasonShortsOnly)
		return
	}

	// 3. The print must be on the side the price points at.
	if liqSide != *bandSide {
		refuse(liqReasonSideMismatch)
		return
	}

	// 4. Size. This runs before the venue-readiness probe: a refusal on
	//    dataReady still carries a computed sizeVerdict (probe badsize+dataready).
	sizeUSD, minLiqUSD, percentile := 0.0, 0.0, 0.0
	mode := ""
	thresholdUSD, haveThreshold := 0.0, false
	if req.Liq != nil {
		sizeUSD = req.Liq.SizeUsd.Val
	}
	if req.LiqSize != nil {
		mode, minLiqUSD, percentile = req.LiqSize.Mode, req.LiqSize.MinLiqUsd.Val, req.LiqSize.Percentile.Val
		if req.LiqSize.Threshold != nil {
			thresholdUSD, haveThreshold = req.LiqSize.Threshold.Usd.Val, true
		}
	}
	pass, why := entrySizeGate(mode, sizeUSD, minLiqUSD, percentile, thresholdUSD, haveThreshold)
	sizeVerdict := &LiqEntryWireSizeVerdict{Pass: pass}
	if !pass {
		sizeVerdict.Reason = &why
	}
	verdict.SizeVerdict = sizeVerdict
	if !pass {
		refuse(why)
		return
	}

	// 5. The venue's own data. Tri-state: false refuses, null (probe not wired)
	//    counts as ready.
	if req.DataReady != nil && !*req.DataReady {
		refuse(liqReasonDataWarming)
		return
	}

	verdict.Enter = true
	verdict.Reason = nil
	w.out.write(verdict)
}
