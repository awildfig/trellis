package main

// The two-phase hedge tick: phase 1 decides what should happen and reports the
// legs still waiting for a chunk count; phase 2 ranks the stops and checks the
// paired take-profit once the venue has answered.
//
// SPEC: spec/hedge-tick.md, spec/hedge-tranches.md, spec/hedge-stops.md,
// spec/hedge-paired-tp.md, spec/hedge-model.md, spec/protocol-hedge.md.
//
// Everything here is written against the shipped binary (ghidra-out/hedge-split)
// and confirmed frame by frame against it (harness/engine_diff_hedge.py).

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
)

const (
	// hedgePrefix is the version-2 closed-history digest domain separator.
	hedgeClosedPrefix = "wh-hedge-closed/1\n"

	// hedgeMemoryGapPct is how far a stop has to sit beyond the mark before a
	// trail will move it (0.5%): a memory stop needs room to breathe.
	hedgeMemoryGapPct = 0.5

	// hedgeTrailMinChange is the smallest relative step a trail may take (0.1%).
	hedgeTrailMinChange = 0.001

	// hedgeTrailLogCap is the rolling per-leg trail history limit.
	hedgeTrailLogCap = 24

	// hedgePTPHeartbeatMs is the paired-target republish interval (30 s).
	hedgePTPHeartbeatMs = 30000.0
	// hedgePTPMoveFrac is the relative move that republishes a target (0.1%).
	hedgePTPMoveFrac = 0.001
	// hedgePairedTPSettleMs is the post-flip window after a paired close (12 s).
	hedgePairedTPSettleMs = 12000.0
	// hedgeInvalidPTPLogMs rate-limits the "invalid" diagnostics (30 s).
	hedgeInvalidPTPLogMs = 30000.0
	// hedgeDiagDumpMs rate-limits the unreachable diagnostics (5 s).
	hedgeDiagDumpMs = 5000.0
	// hedgeMainTPEpsilon is the relative move that re-places the main TP (1e-4).
	hedgeMainTPEpsilon = 0.0001
	// hedgeEpsilon is the shared "is this a number" epsilon (1e-9).
	hedgeEpsilon = 1e-9
	// hedgeMinTrancheNotional guards the venue minimum leg.
	hedgeMinTrancheNotional = 1e-9
)

// ---------------------------------------------------------------------------
// wire numbers

// hedgeNum is protocol.WireNumber: a number that survives a JSON round trip
// without precision loss, plus the absent/null distinction.
type hedgeNum struct {
	Val  float64
	Seen bool
	Null bool
}

func (n *hedgeNum) UnmarshalJSON(raw []byte) error {
	n.Seen, n.Null = true, false
	if len(raw) > 0 && raw[0] == '{' {
		var obj struct {
			Num string `json:"$num"`
		}
		if err := json.Unmarshal(raw, &obj); err != nil {
			return fmt.Errorf("protocol: WireNumber: %w", err)
		}
		switch obj.Num {
		case "NaN":
			n.Val = math.NaN()
		case "Infinity":
			n.Val = math.Inf(1)
		case "-Infinity":
			n.Val = math.Inf(-1)
		default:
			return fmt.Errorf("protocol: WireNumber: unrecognised $num value %q", obj.Num)
		}
		return nil
	}
	if len(raw) == 4 && string(raw) == "null" {
		n.Val, n.Null = 0, true
		return nil
	}
	v, err := strconv.ParseFloat(string(raw), 64)
	if err != nil {
		return fmt.Errorf("protocol: WireNumber: %w", err)
	}
	n.Val = v
	return nil
}

func (n hedgeNum) MarshalJSON() ([]byte, error) {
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

// ---------------------------------------------------------------------------
// wire structs

type hedgeMain struct {
	Side           string    `json:"side"`
	Base           hedgeNum  `json:"base"`
	Entry          hedgeNum  `json:"entry"`
	DistanceAnchor *hedgeNum `json:"distanceAnchor,omitempty"`
	Exists         bool      `json:"exists"`
}

type hedgeTrailAdvance struct {
	At      float64 `json:"at"`
	From    float64 `json:"from"`
	To      float64 `json:"to"`
	GapPct  float64 `json:"gapPct"`
	Kind    string  `json:"kind"`
	Outcome *string `json:"outcome,omitempty"`
}

type hedgeTrailSuppression struct {
	At        float64 `json:"at"`
	GapPct    float64 `json:"gapPct"`
	StopPrice float64 `json:"stopPrice"`
	WouldBe   float64 `json:"wouldBe"`
	Reason    string  `json:"reason"`
}

type hedgeTranche struct {
	ID                   int64                  `json:"id"`
	Entry                hedgeNum               `json:"entry"`
	Base                 hedgeNum               `json:"base"`
	Status               string                 `json:"status"`
	StopPrice            *hedgeNum              `json:"stopPrice,omitempty"`
	ExitPrice            *hedgeNum              `json:"exitPrice,omitempty"`
	RealizedPnL          *hedgeNum              `json:"realizedPnL,omitempty"`
	FundingPnL           *hedgeNum              `json:"fundingPnL,omitempty"`
	TradingFees          *hedgeNum              `json:"tradingFees,omitempty"`
	Slippage             *hedgeNum              `json:"slippage,omitempty"`
	SlotLocation         string                 `json:"slotLocation,omitempty"`
	ExchangeStopBlocked  *bool                  `json:"exchangeStopBlocked,omitempty"`
	OpenedAt             float64                `json:"openedAt"`
	ClosedAt             *hedgeNum              `json:"closedAt,omitempty"`
	MaxFavorablePrice    *hedgeNum              `json:"maxFavorablePrice,omitempty"`
	DistAtClose          *hedgeNum              `json:"distAtClose,omitempty"`
	EffActivationAtClose *hedgeNum              `json:"effActivationAtClose,omitempty"`
	EffOffsetAtClose     *hedgeNum              `json:"effOffsetAtClose,omitempty"`
	WasSplit             *bool                  `json:"wasSplit,omitempty"`
	FillCumQty           *hedgeNum              `json:"fillCumQty,omitempty"`
	FillCumNotional      *hedgeNum              `json:"fillCumNotional,omitempty"`
	SplitChunks          *hedgeNum              `json:"splitChunks,omitempty"`
	LastTrailedAt        *hedgeNum              `json:"lastTrailedAt,omitempty"`
	TrailCount           *hedgeNum              `json:"trailCount,omitempty"`
	OriginalStopPrice    *hedgeNum              `json:"originalStopPrice,omitempty"`
	ArmedAt              *hedgeNum              `json:"armedAt,omitempty"`
	TrailLog             []hedgeTrailAdvance    `json:"trailLog,omitempty"`
	TrailSuppressed      *hedgeTrailSuppression `json:"trailSuppressed,omitempty"`
	LevelIndexAtOpen     *hedgeNum              `json:"levelIndexAtOpen,omitempty"`
	LevelDistanceAtOpen  *hedgeNum              `json:"levelDistanceAtOpen,omitempty"`
	LevelSizeAtOpen      *hedgeNum              `json:"levelSizeAtOpen,omitempty"`
	MainBaseAtOpen       *hedgeNum              `json:"mainBaseAtOpen,omitempty"`
	MainEntryAtOpen      *hedgeNum              `json:"mainEntryAtOpen,omitempty"`
	OwnExtreme           *hedgeNum              `json:"ownExtreme,omitempty"`
	TrailHighWater       *hedgeNum              `json:"trailHighWater,omitempty"`
	PriceDistPctAtOpen   *hedgeNum              `json:"priceDistPctAtOpen,omitempty"`
	OpenReasons          []string               `json:"openReasons,omitempty"`

	// trailSuppressedNull records an explicit JSON null for trailSuppressed: the
	// encoder then appends it last as a null rather than in its usual slot.
	trailSuppressedNull bool
}

// UnmarshalJSON records an explicit JSON null for trailSuppressed so a row that
// arrived that way leaves that way. Every other field decodes as usual.
func (t *hedgeTranche) UnmarshalJSON(data []byte) error {
	type plain hedgeTranche
	var p plain
	if err := json.Unmarshal(data, &p); err != nil {
		return err
	}
	*t = hedgeTranche(p)
	t.trailSuppressedNull = false
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if v, ok := raw["trailSuppressed"]; ok && string(v) == "null" {
		t.trailSuppressedNull = true
	}
	return nil
}

// MarshalJSON keeps the explicit-null case byte-identical to the original: there
// the field is appended after every other field instead of at its normal place.
func (t hedgeTranche) MarshalJSON() ([]byte, error) {
	if !t.trailSuppressedNull {
		type plain hedgeTranche
		return json.Marshal(plain(t))
	}
	type noSup struct {
		ID                   int64               `json:"id"`
		Entry                hedgeNum            `json:"entry"`
		Base                 hedgeNum            `json:"base"`
		Status               string              `json:"status"`
		StopPrice            *hedgeNum           `json:"stopPrice,omitempty"`
		ExitPrice            *hedgeNum           `json:"exitPrice,omitempty"`
		RealizedPnL          *hedgeNum           `json:"realizedPnL,omitempty"`
		FundingPnL           *hedgeNum           `json:"fundingPnL,omitempty"`
		TradingFees          *hedgeNum           `json:"tradingFees,omitempty"`
		Slippage             *hedgeNum           `json:"slippage,omitempty"`
		SlotLocation         string              `json:"slotLocation,omitempty"`
		ExchangeStopBlocked  *bool               `json:"exchangeStopBlocked,omitempty"`
		OpenedAt             float64             `json:"openedAt"`
		ClosedAt             *hedgeNum           `json:"closedAt,omitempty"`
		MaxFavorablePrice    *hedgeNum           `json:"maxFavorablePrice,omitempty"`
		DistAtClose          *hedgeNum           `json:"distAtClose,omitempty"`
		EffActivationAtClose *hedgeNum           `json:"effActivationAtClose,omitempty"`
		EffOffsetAtClose     *hedgeNum           `json:"effOffsetAtClose,omitempty"`
		WasSplit             *bool               `json:"wasSplit,omitempty"`
		FillCumQty           *hedgeNum           `json:"fillCumQty,omitempty"`
		FillCumNotional      *hedgeNum           `json:"fillCumNotional,omitempty"`
		SplitChunks          *hedgeNum           `json:"splitChunks,omitempty"`
		LastTrailedAt        *hedgeNum           `json:"lastTrailedAt,omitempty"`
		TrailCount           *hedgeNum           `json:"trailCount,omitempty"`
		OriginalStopPrice    *hedgeNum           `json:"originalStopPrice,omitempty"`
		ArmedAt              *hedgeNum           `json:"armedAt,omitempty"`
		TrailLog             []hedgeTrailAdvance `json:"trailLog,omitempty"`
		LevelIndexAtOpen     *hedgeNum           `json:"levelIndexAtOpen,omitempty"`
		LevelDistanceAtOpen  *hedgeNum           `json:"levelDistanceAtOpen,omitempty"`
		LevelSizeAtOpen      *hedgeNum           `json:"levelSizeAtOpen,omitempty"`
		MainBaseAtOpen       *hedgeNum           `json:"mainBaseAtOpen,omitempty"`
		MainEntryAtOpen      *hedgeNum           `json:"mainEntryAtOpen,omitempty"`
		OwnExtreme           *hedgeNum           `json:"ownExtreme,omitempty"`
		TrailHighWater       *hedgeNum           `json:"trailHighWater,omitempty"`
		PriceDistPctAtOpen   *hedgeNum           `json:"priceDistPctAtOpen,omitempty"`
		OpenReasons          []string            `json:"openReasons,omitempty"`
		TrailSuppressed      json.RawMessage     `json:"trailSuppressed"`
	}
	body, err := json.Marshal(noSup{
		ID: t.ID, Entry: t.Entry, Base: t.Base, Status: t.Status,
		StopPrice: t.StopPrice, ExitPrice: t.ExitPrice, RealizedPnL: t.RealizedPnL,
		FundingPnL: t.FundingPnL, TradingFees: t.TradingFees, Slippage: t.Slippage,
		SlotLocation: t.SlotLocation, ExchangeStopBlocked: t.ExchangeStopBlocked,
		OpenedAt: t.OpenedAt, ClosedAt: t.ClosedAt,
		MaxFavorablePrice: t.MaxFavorablePrice, DistAtClose: t.DistAtClose,
		EffActivationAtClose: t.EffActivationAtClose, EffOffsetAtClose: t.EffOffsetAtClose,
		WasSplit: t.WasSplit, FillCumQty: t.FillCumQty,
		FillCumNotional: t.FillCumNotional, SplitChunks: t.SplitChunks,
		LastTrailedAt: t.LastTrailedAt, TrailCount: t.TrailCount,
		OriginalStopPrice: t.OriginalStopPrice, ArmedAt: t.ArmedAt,
		TrailLog: t.TrailLog, LevelIndexAtOpen: t.LevelIndexAtOpen,
		LevelDistanceAtOpen: t.LevelDistanceAtOpen, LevelSizeAtOpen: t.LevelSizeAtOpen,
		MainBaseAtOpen: t.MainBaseAtOpen, MainEntryAtOpen: t.MainEntryAtOpen,
		OwnExtreme: t.OwnExtreme, TrailHighWater: t.TrailHighWater,
		PriceDistPctAtOpen: t.PriceDistPctAtOpen, OpenReasons: t.OpenReasons,
		TrailSuppressed: json.RawMessage("null"),
	})
	return body, err
}

// hedgeStateWire is the embedded state body. It is named `wire` on purpose: the
// original's decode errors name it as a field of the request
// ("state.wire.tranches"), and a rebuild that wants identical refusals has to
// keep that path.
type wire struct {
	Main                            hedgeMain      `json:"main"`
	Price                           hedgeNum       `json:"price"`
	Tranches                        []hedgeTranche `json:"tranches"`
	Closed                          []hedgeTranche `json:"closed"`
	SafeZoneThreshold               hedgeNum       `json:"safeZoneThreshold"`
	PairedClosed                    bool           `json:"pairedClosed"`
	Paused                          bool           `json:"paused"`
	NextID                          int64          `json:"nextId"`
	AccruedFunding                  hedgeNum       `json:"accruedFunding"`
	AccruedFees                     hedgeNum       `json:"accruedFees"`
	AccruedSlippage                 hedgeNum       `json:"accruedSlippage"`
	AccruedRealizedPnL              hedgeNum       `json:"accruedRealizedPnL"`
	CycleStartTime                  float64        `json:"cycleStartTime"`
	CycleStartCumRealisedPnl        *hedgeNum      `json:"cycleStartCumRealisedPnl,omitempty"`
	MigrationVersion                int64          `json:"migrationVersion"`
	LiquidationDistance             *hedgeNum      `json:"liquidationDistance"`
	CycleMaxHedgeRatioPct           *hedgeNum      `json:"cycleMaxHedgeRatioPct,omitempty"`
	CycleMaxDrawdownUsd             *hedgeNum      `json:"cycleMaxDrawdownUsd,omitempty"`
	CycleMainBasePeak               *hedgeNum      `json:"cycleMainBasePeak,omitempty"`
	CycleAdverseExtreme             *hedgeNum      `json:"cycleAdverseExtreme,omitempty"`
	CycleClosesCount                *hedgeNum      `json:"cycleClosesCount,omitempty"`
	CycleHedgeTranchesOpened        *hedgeNum      `json:"cycleHedgeTranchesOpened,omitempty"`
	CycleHedgeStopsPlaced           *hedgeNum      `json:"cycleHedgeStopsPlaced,omitempty"`
	CycleHedgeStopsFired            *hedgeNum      `json:"cycleHedgeStopsFired,omitempty"`
	CycleHedgeTrailAdvances         *hedgeNum      `json:"cycleHedgeTrailAdvances,omitempty"`
	CycleMaxSimultaneousTranches    *hedgeNum      `json:"cycleMaxSimultaneousTranches,omitempty"`
	CycleDeepestLevelReached        *hedgeNum      `json:"cycleDeepestLevelReached,omitempty"`
	CycleMaxAdverseExcursionPct     *hedgeNum      `json:"cycleMaxAdverseExcursionPct,omitempty"`
}

type hedgeState struct {
	wire
	FundingInRealized json.RawMessage `json:"fundingInRealized"`

	// fundingInRealizedNull records that the frame sent fundingInRealized as an
	// explicit null. The original then omits it from its usual slot and echoes
	// it, last, as a null; a rebuild that simply drops it differs by one key.
	fundingInRealizedNull bool
}

// MarshalJSON writes the state in the wire's own field order, with
// fundingInRealized between accruedFunding and accruedFees and the optional
// cycle maxima dropped when the engine never set them.
func (s hedgeState) MarshalJSON() ([]byte, error) {
	var buf []byte
	buf = append(buf, '{')
	emit := func(key string, v any) error {
		if buf[len(buf)-1] != '{' {
			buf = append(buf, ',')
		}
		k, err := json.Marshal(key)
		if err != nil {
			return err
		}
		buf = append(buf, k...)
		buf = append(buf, ':')
		b, err := json.Marshal(v)
		if err != nil {
			return err
		}
		buf = append(buf, b...)
		return nil
	}
	emitPtr := func(key string, p *hedgeNum) error {
		if p == nil {
			return nil
		}
		return emit(key, p)
	}
	for _, f := range []struct {
		key string
		val any
	}{
		{"main", s.Main},
		{"price", s.Price},
		{"tranches", hedgeTranchesOrEmpty(s.Tranches)},
		{"closed", hedgeTranchesOrEmpty(s.Closed)},
		{"safeZoneThreshold", s.SafeZoneThreshold},
		{"pairedClosed", s.PairedClosed},
		{"paused", s.Paused},
		{"nextId", s.NextID},
		{"accruedFunding", s.AccruedFunding},
	} {
		if err := emit(f.key, f.val); err != nil {
			return nil, err
		}
	}
	if len(s.FundingInRealized) > 0 {
		if err := emit("fundingInRealized", s.FundingInRealized); err != nil {
			return nil, err
		}
	}
	for _, f := range []struct {
		key string
		val any
	}{
		{"accruedFees", s.AccruedFees},
		{"accruedSlippage", s.AccruedSlippage},
		{"accruedRealizedPnL", s.AccruedRealizedPnL},
		{"cycleStartTime", s.CycleStartTime},
	} {
		if err := emit(f.key, f.val); err != nil {
			return nil, err
		}
	}
	if err := emitPtr("cycleStartCumRealisedPnl", s.CycleStartCumRealisedPnl); err != nil {
		return nil, err
	}
	if err := emit("migrationVersion", s.MigrationVersion); err != nil {
		return nil, err
	}
	if err := emit("liquidationDistance", s.LiquidationDistance); err != nil {
		return nil, err
	}
	for _, f := range []struct {
		key string
		p   *hedgeNum
	}{
		{"cycleMaxHedgeRatioPct", s.CycleMaxHedgeRatioPct},
		{"cycleMaxDrawdownUsd", s.CycleMaxDrawdownUsd},
		{"cycleMainBasePeak", s.CycleMainBasePeak},
		{"cycleAdverseExtreme", s.CycleAdverseExtreme},
		{"cycleClosesCount", s.CycleClosesCount},
		{"cycleHedgeTranchesOpened", s.CycleHedgeTranchesOpened},
		{"cycleHedgeStopsPlaced", s.CycleHedgeStopsPlaced},
		{"cycleHedgeStopsFired", s.CycleHedgeStopsFired},
		{"cycleHedgeTrailAdvances", s.CycleHedgeTrailAdvances},
		{"cycleMaxSimultaneousTranches", s.CycleMaxSimultaneousTranches},
		{"cycleDeepestLevelReached", s.CycleDeepestLevelReached},
		{"cycleMaxAdverseExcursionPct", s.CycleMaxAdverseExcursionPct},
	} {
		if err := emitPtr(f.key, f.p); err != nil {
			return nil, err
		}
	}
	if s.fundingInRealizedNull {
		if err := emit("fundingInRealized", json.RawMessage("null")); err != nil {
			return nil, err
		}
	}
	buf = append(buf, '}')
	return buf, nil
}

func hedgeTranchesOrEmpty(in []hedgeTranche) []hedgeTranche {
	if in == nil {
		return []hedgeTranche{}
	}
	return in
}

type hedgePairedTPEmit struct {
	Price     *float64 `json:"price"`
	HedgeOpen bool     `json:"hedgeOpen"`
	EmittedAt float64  `json:"emittedAt"`
}

type hedgeMainTPEmit struct {
	Type  string  `json:"type"`
	Price float64 `json:"price"`
}

type hedgeExtras struct {
	LastCapBlockedState string             `json:"lastCapBlockedState"`
	LastBackgroundSyncAt float64          `json:"lastBackgroundSyncAt"`
	LastPairedTPEmit    *hedgePairedTPEmit `json:"lastPairedTPEmit"`
	PairedTPSettleUntil float64           `json:"pairedTPSettleUntil"`
	LastMainTPEmit      *hedgeMainTPEmit  `json:"lastMainTPEmit"`
	LastInvalidPTPLogAt float64           `json:"lastInvalidPTPLogAt"`
	PtpUnreachable      bool              `json:"ptpUnreachable"`
	LastTrancheOpenAt   float64           `json:"lastTrancheOpenAt"`
}

type hedgeActivationLevel struct {
	Distance       hedgeNum  `json:"distance"`
	Size           hedgeNum  `json:"size"`
	MaxWithoutStop *hedgeNum `json:"maxWithoutStop,omitempty"`
}

type hedgeLiqTier struct {
	LiqDistanceThreshold hedgeNum `json:"liqDistanceThreshold"`
	MaxWithoutStop       hedgeNum `json:"maxWithoutStop"`
	Name                 *string  `json:"name,omitempty"`
}

type hedgeConfig struct {
	Levels                  []hedgeActivationLevel `json:"levels"`
	TPActivation            hedgeNum               `json:"tpActivation"`
	TPActivationScale       hedgeNum               `json:"tpActivationScale"`
	TPOffsetScale           hedgeNum               `json:"tpOffsetScale"`
	TPActivationCap         hedgeNum               `json:"tpActivationCap"`
	TPOffsetCap             hedgeNum               `json:"tpOffsetCap"`
	TPOffset                hedgeNum               `json:"tpOffset"`
	MaxWithoutStop          hedgeNum               `json:"maxWithoutStop"`
	SafeZone                hedgeNum               `json:"safeZone"`
	PairedTP                hedgeNum               `json:"pairedTP"`
	PairedTPDenominator     string                 `json:"pairedTPDenominator"`
	ExchangeSlots           int64                  `json:"exchangeSlots"`
	PairedTPReserved        int64                  `json:"pairedTPReserved"`
	MainTP                  hedgeNum               `json:"mainTP"`
	MinTranchePct           hedgeNum               `json:"minTranchePct"`
	HedgeTrailEnabled       bool                   `json:"hedgeTrailEnabled"`
	HedgeTrailTriggerProfit hedgeNum               `json:"hedgeTrailTriggerProfit"`
	HedgeTrailAdvancePct    hedgeNum               `json:"hedgeTrailAdvancePct"`
	HedgeTrailCooldownMs    hedgeNum               `json:"hedgeTrailCooldownMs"`
	LiqTiers                []hedgeLiqTier         `json:"liqTiers,omitempty"`
}

type hedgeFacts struct {
	MainExchangeBase          hedgeNum `json:"mainExchangeBase"`
	MainExchangeEntry         hedgeNum `json:"mainExchangeEntry"`
	HedgeExchangeBase         hedgeNum `json:"hedgeExchangeBase"`
	HedgeExchangeEntry        hedgeNum `json:"hedgeExchangeEntry"`
	BybitCumRealisedPnL       hedgeNum `json:"bybitCumRealisedPnL"`
	ForeignHedgeBase          hedgeNum `json:"foreignHedgeBase"`
	MainLiqPrice              hedgeNum `json:"mainLiqPrice"`
	MinTrancheBase            hedgeNum `json:"minTrancheBase"`
	MinNotionalValue          hedgeNum `json:"minNotionalValue"`
	OpenCircuitBreakerUntil   hedgeNum `json:"openCircuitBreakerUntil"`
	FlipSettleUntil           hedgeNum `json:"flipSettleUntil"`
	HasRealizedPnLSyncRequester bool   `json:"hasRealizedPnLSyncRequester"`
}

type hedgeChunkCount struct {
	TrancheID int64   `json:"trancheId"`
	Chunks    float64 `json:"chunks"`
}

type hedgeClosedSync struct {
	Key    string `json:"key"`
	Base   int64  `json:"base"`
	Count  int64  `json:"count"`
	Digest string `json:"digest"`
}

type hedgeClosedSyncReply struct {
	Base   int64  `json:"base"`
	Digest string `json:"digest"`
}

// ---------------------------------------------------------------------------
// requests and replies

// HedgeTickRequest is the phase-1 body. The type name is load-bearing: the
// original's decode errors say "Go struct field HedgeTickRequest.…".
type HedgeTickRequest struct {
	Op               string             `json:"op"`
	ProtocolVersion  int                `json:"protocolVersion"`
	AlgorithmVersion int                `json:"algorithmVersion"`
	RequestID        string             `json:"requestId"`
	ExpiresAtMs      *float64           `json:"expiresAtMs"`
	State            hedgeState         `json:"state"`
	Config           hedgeConfig        `json:"config"`
	Facts            hedgeFacts         `json:"facts"`
	Extras           hedgeExtras        `json:"extras"`
	Price            hedgeNum           `json:"price"`
	Now              float64            `json:"now"`
	ChunkCounts      []hedgeChunkCount  `json:"chunkCounts"`
	ClosedSync       *hedgeClosedSync   `json:"closedSync"`
	// HasStopChunkCountProvider says the venue can answer with per-leg chunk
	// counts, which is what turns slot charging on.
	HasStopChunkCountProvider bool `json:"hasStopChunkCountProvider"`
}

// HedgeTickFinishRequest is the phase-2 body.
type HedgeTickFinishRequest struct {
	Op               string            `json:"op"`
	ProtocolVersion  int               `json:"protocolVersion"`
	AlgorithmVersion int               `json:"algorithmVersion"`
	RequestID        string            `json:"requestId"`
	ExpiresAtMs      *float64          `json:"expiresAtMs"`
	State            hedgeState        `json:"state"`
	Config           hedgeConfig       `json:"config"`
	Facts            hedgeFacts        `json:"facts"`
	Extras           hedgeExtras       `json:"extras"`
	Price            hedgeNum          `json:"price"`
	Now              float64           `json:"now"`
	ChunkCounts      []hedgeChunkCount `json:"chunkCounts"`
	ClosedSync       *hedgeClosedSync  `json:"closedSync"`
	HasStopChunkCountProvider bool     `json:"hasStopChunkCountProvider"`
}

// hedgeEvent is one event frame. The wire shape is per kind (the original has a
// union of shapes), so a field is present exactly when its kind carries it and
// in that kind's order.
type hedgeEvent struct {
	fields []hedgeField
}

type hedgeField struct {
	name  string
	value any
}

func ev(kind string, kv ...any) hedgeEvent {
	e := hedgeEvent{fields: []hedgeField{{"type", kind}}}
	for i := 0; i+1 < len(kv); i += 2 {
		e.fields = append(e.fields, hedgeField{kv[i].(string), kv[i+1]})
	}
	return e
}

func (e hedgeEvent) MarshalJSON() ([]byte, error) {
	return hedgeObject(e.fields)
}

// hedgeAlert is the alert frame, also per kind.
type hedgeAlert struct {
	fields []hedgeField
}

func al(kind string, kv ...any) hedgeAlert {
	a := hedgeAlert{fields: []hedgeField{{"type", kind}, {"symbol", ""}}}
	for i := 0; i+1 < len(kv); i += 2 {
		a.fields = append(a.fields, hedgeField{kv[i].(string), kv[i+1]})
	}
	return a
}

func (a hedgeAlert) MarshalJSON() ([]byte, error) {
	return hedgeObject(a.fields)
}

func hedgeObject(fields []hedgeField) ([]byte, error) {
	buf := make([]byte, 0, 128)
	buf = append(buf, '{')
	for i, f := range fields {
		if i > 0 {
			buf = append(buf, ',')
		}
		k, err := json.Marshal(f.name)
		if err != nil {
			return nil, err
		}
		buf = append(buf, k...)
		buf = append(buf, ':')
		v, err := json.Marshal(f.value)
		if err != nil {
			return nil, err
		}
		buf = append(buf, v...)
	}
	buf = append(buf, '}')
	return buf, nil
}

// hedgeEventPrice renders a nullable price the way the paired-target events do.
func hedgeEventPrice(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}

type hedgeArmedTranche struct {
	TrancheID        int64   `json:"trancheId"`
	Base             float64 `json:"base"`
	StopPrice        float64 `json:"stopPrice"`
	StopPriceMissing bool    `json:"stopPriceMissing,omitempty"`
}

type hedgeTickResult struct {
	ProtocolVersion     int              `json:"protocolVersion"`
	AlgorithmVersion    int              `json:"algorithmVersion"`
	RequestID           string           `json:"requestId"`
	Op                  string           `json:"op"`
	MidState            *hedgeState      `json:"midState"`
	MidExtras           *hedgeExtras     `json:"midExtras"`
	Events              []hedgeEvent     `json:"events"`
	Alerts              []hedgeAlert     `json:"alerts"`
	WantsRealizedResync bool             `json:"wantsRealizedResync"`
	Armed               []hedgeArmedTranche `json:"armed"`
	EarlyReturn         bool             `json:"earlyReturn"`
	ClosedSync          *hedgeClosedSyncReply `json:"closedSync,omitempty"`
}

type hedgeTickFinishResult struct {
	ProtocolVersion     int                   `json:"protocolVersion"`
	AlgorithmVersion    int                   `json:"algorithmVersion"`
	RequestID           string                `json:"requestId"`
	Op                  string                `json:"op"`
	NextState           *hedgeState           `json:"nextState"`
	NextExtras          *hedgeExtras          `json:"nextExtras"`
	Events              []hedgeEvent          `json:"events"`
	Alerts              []hedgeAlert          `json:"alerts"`
	WantsRealizedResync bool                  `json:"wantsRealizedResync"`
	ClosedSync          *hedgeClosedSyncReply `json:"closedSync,omitempty"`
}

// ---------------------------------------------------------------------------
// small numeric helpers

func hptr(v float64) *hedgeNum { return &hedgeNum{Val: v, Seen: true} }

func ptrFloat(v float64) *float64 { return &v }

func ptrBool(b bool) *bool { return &b }

func hval(p *hedgeNum) float64 {
	if p == nil {
		return 0
	}
	return p.Val
}

// jsMax / jsMin keep Math.max's NaN behaviour: NaN in either argument is NaN.
func hedgeMax(a, b float64) float64 {
	if math.IsNaN(a) || math.IsNaN(b) {
		return math.NaN()
	}
	return math.Max(a, b)
}

func hedgeMin(a, b float64) float64 {
	if math.IsNaN(a) || math.IsNaN(b) {
		return math.NaN()
	}
	return math.Min(a, b)
}

// hedgeUsable is the longhand "is this a usable positive number" test the
// original repeats everywhere: NaN, ±Inf and non-positives are all unusable.
func hedgeUsable(v float64) bool {
	return !(v > math.MaxFloat64 || v < -math.MaxFloat64) && v > 0
}

func hedgeFinite(v float64) bool {
	return !(v > math.MaxFloat64 || v < -math.MaxFloat64) && !math.IsNaN(v)
}

// toFixed renders v with n decimals, the way the original's ToFixed does for
// values that sit in log payloads (they travel as strings, not numbers).
func toFixed(v float64, n int) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return strconv.FormatFloat(v, 'f', n, 64)
	}
	return strconv.FormatFloat(v, 'f', n, 64)
}

// ---------------------------------------------------------------------------
// the tick itself

// hedgeCtx carries the per-tick inputs and outputs so the phase functions read
// like the original's argument lists.
type hedgeCtx struct {
	st      *hedgeState
	cfg     *hedgeConfig
	facts   *hedgeFacts
	extras  *hedgeExtras
	price   float64
	now     float64
	events  []hedgeEvent
	alerts  []hedgeAlert
	closedThisTick bool
	wantsResync    bool
}

func (c *hedgeCtx) emit(e hedgeEvent) { c.events = append(c.events, e) }

func (c *hedgeCtx) alert(a hedgeAlert) { c.alerts = append(c.alerts, a) }

func (c *hedgeCtx) logEvent(level, msg string, data map[string]any) {
	c.emit(ev("log", "level", level, "message", msg, "data", hedgeLogValue(data)))
}

// Log data uses JSON null for non-finite floats, including inside nested data.
func hedgeLogValue(value any) any {
	switch v := value.(type) {
	case float64:
		if !hedgeFinite(v) {
			return nil
		}
	case map[string]any:
		for key, item := range v {
			v[key] = hedgeLogValue(item)
		}
	case []any:
		for i, item := range v {
			v[i] = hedgeLogValue(item)
		}
	}
	return value
}

func (c *hedgeCtx) isLong() bool  { return c.st.Main.Side == "long" }
func (c *hedgeCtx) isShort() bool { return c.st.Main.Side == "short" }

func (c *hedgeCtx) mainEntry() float64 { return c.st.Main.Entry.Val }
func (c *hedgeCtx) mainBase() float64  { return c.st.Main.Base.Val }

func (c *hedgeCtx) hedgeBase() float64 {
	var sum float64
	for i := range c.st.Tranches {
		sum += c.st.Tranches[i].Base.Val
	}
	return sum
}

// activeHedgeBase sums the legs that have not armed yet: the "unarmed hedge" the
// cap is compared against.
func (c *hedgeCtx) activeHedgeBase() float64 {
	var sum float64
	for i := range c.st.Tranches {
		if c.st.Tranches[i].Status == "active" {
			sum += c.st.Tranches[i].Base.Val
		}
	}
	return sum
}

// untrackedHedge is venue hedge minus what this cycle knows about.
func (c *hedgeCtx) untrackedHedge() float64 {
	return hedgeMax(0, c.facts.HedgeExchangeBase.Val-c.hedgeBase())
}

// mainDistance is adverse distance as a percentage of entry, floored at zero.
func (c *hedgeCtx) mainDistance() float64 {
	return hedgeMainDistance(c.isLong(), c.mainEntry(), c.price, c.st.Main.Exists)
}

func hedgeMainDistance(isLong bool, entry, price float64, guard bool) float64 {
	if !guard {
		return 0
	}
	var d float64
	if isLong {
		d = entry - price
	} else {
		d = price - entry
	}
	return hedgeMax(0, 100*(d/entry))
}

// scaledTpValue is a percent-of-distance with a cap and a floor.
func hedgeScaledTpValue(a, b, capValue, dist float64) float64 {
	if math.IsNaN(a) || math.IsInf(a, 0) || a <= 0 {
		return 0
	}
	if math.IsNaN(b) || math.IsInf(b, 0) || b <= 0 {
		return 0
	}
	if math.IsNaN(dist) || math.IsInf(dist, 0) || dist <= 0 {
		return 0
	}
	v := (b / 100) * dist
	if !math.IsNaN(capValue) && !math.IsInf(capValue, 0) && capValue > 0 {
		v = hedgeMin(v, capValue)
	}
	return hedgeMax(a, v)
}

func (c *hedgeCtx) effectiveTpActivation() float64 {
	return hedgeScaledTpValue(c.cfg.TPActivation.Val, c.cfg.TPActivationScale.Val,
		c.cfg.TPActivationCap.Val, c.mainDistance())
}

func (c *hedgeCtx) effectiveTpOffset() float64 {
	base := hedgeScaledTpValue(c.cfg.TPOffset.Val, c.cfg.TPOffsetScale.Val,
		c.cfg.TPOffsetCap.Val, c.mainDistance())
	act := c.effectiveTpActivation()
	if c.cfg.TPActivation.Val == 0 {
		return base
	}
	ceiling := (c.cfg.TPOffset.Val / c.cfg.TPActivation.Val) * act
	return hedgeMin(base, ceiling)
}

func (c *hedgeCtx) hedgeStopPrice() float64 { return c.hedgeStopPriceForEntry(c.price) }

// hedgeStopPriceForEntry places a leg's stop relative to its own fill, using the
// main position's distance to scale the offset.
func (c *hedgeCtx) hedgeStopPriceForEntry(base float64) float64 {
	off := c.effectiveTpOffset()
	if c.isLong() {
		return base * (1 - off/100)
	}
	return (off/100 + 1) * base
}

// hedgeLegProfitPct is the leg's own profit, measured from its entry.
func (c *hedgeCtx) hedgeLegProfitPct(entry float64) float64 {
	if c.isLong() {
		return (entry - c.price) / entry * 100
	}
	return (c.price - entry) / entry * 100
}

// ---------------------------------------------------------------------------
// phase 1

func (c *hedgeCtx) runPhase1() (armed []hedgeArmedTranche, earlyReturn bool) {
	// 2.1 best price ever seen, per leg, in the leg's own direction.
	for i := range c.st.Tranches {
		t := &c.st.Tranches[i]
		if t.MaxFavorablePrice == nil {
			t.MaxFavorablePrice = hptr(c.price)
		} else if c.isLong() {
			if c.price < t.MaxFavorablePrice.Val {
				t.MaxFavorablePrice = hptr(c.price)
			}
		} else {
			if t.MaxFavorablePrice.Val < c.price {
				t.MaxFavorablePrice = hptr(c.price)
			}
		}
	}

	// 2.2 stale cycle flag: main still open with no hedge legs left.
	if c.st.PairedClosed && c.st.Main.Exists && len(c.st.Tranches) == 0 &&
		c.st.CycleStartTime <= c.now {
		c.st.PairedClosed = false
		c.logEvent("info",
			"pairedClosed auto-reset — main still open with no hedge; resuming normal management",
			map[string]any{"mainBase": c.mainBase(), "mainSide": c.st.Main.Side})
	}

	// 2.3 paused or cycle complete: record the mark and stop.
	if c.st.Paused || c.st.PairedClosed {
		c.st.Price = hedgeNum{Val: c.price, Seen: true}
		return []hedgeArmedTranche{}, true
	}
	c.st.Price = hedgeNum{Val: c.price, Seen: true}

	// 2.4 manage, in order.
	c.armRipeTranches()
	c.trailRipeStops()
	c.fireMemoryStops()

	// 2.5 safe-zone latch clear.
	if threshold := c.st.SafeZoneThreshold.Val; threshold != 0 || math.IsNaN(threshold) {
		var clear bool
		if c.isLong() {
			clear = c.price <= threshold
		} else {
			clear = threshold <= c.price
		}
		if clear {
			c.st.SafeZoneThreshold = hedgeNum{Val: 0, Seen: true}
			c.emit(ev("safe_zone_clear"))
		}
	}

	// 2.6 maybe open a leg.
	if !c.st.Paused {
		c.maybeOpenTranche()
	}

	// 2.7 cycle statistics.
	c.updateCycleStats()

	// 2.8 paired-target publish, suppressed when the target is already reached.
	suppress := false
	if len(c.st.Tranches) > 0 && !c.st.PairedClosed && !c.st.Paused &&
		c.extras.PairedTPSettleUntil <= c.now {
		if basis := c.pairedTPDenominatorBasis(); basis > 0 {
			_, suppress = c.pairedTPReached(basis)
		}
	}
	if !suppress {
		c.emitPairedTPUpdate()
		c.emitMainTPUpdate()
	}

	// 2.9 the question back to the server.
	armed = []hedgeArmedTranche{}
	for i := range c.st.Tranches {
		t := &c.st.Tranches[i]
		if t.Status != "armed" {
			continue
		}
		entry := hedgeArmedTranche{TrancheID: t.ID, Base: t.Base.Val}
		if t.StopPrice != nil {
			entry.StopPrice = t.StopPrice.Val
		} else {
			entry.StopPriceMissing = true
		}
		armed = append(armed, entry)
	}
	return armed, false
}

// updateAdverseExtreme keeps the cycle's worst main price and each leg's own
// extreme.
func (c *hedgeCtx) updateAdverseExtreme() {
	if !c.st.Main.Exists {
		return
	}
	for i := range c.st.Tranches {
		t := &c.st.Tranches[i]
		if t.Status != "active" {
			continue
		}
		prev := c.price
		if t.OwnExtreme != nil {
			prev = t.OwnExtreme.Val
		}
		if c.isShort() {
			t.OwnExtreme = hptr(hedgeMax(prev, c.price))
		} else {
			t.OwnExtreme = hptr(hedgeMin(prev, c.price))
		}
	}
	if c.isShort() {
		if c.st.CycleAdverseExtreme == nil || c.st.CycleAdverseExtreme.Val < c.price {
			c.st.CycleAdverseExtreme = hptr(c.price)
		}
	} else {
		if c.st.CycleAdverseExtreme == nil || c.price < c.st.CycleAdverseExtreme.Val {
			c.st.CycleAdverseExtreme = hptr(c.price)
		}
	}
}

// hedgeStopPriceFor is hedgeStopPrice with the context's config.
func (c *hedgeCtx) hedgeStopPriceFor() float64 { return c.hedgeStopPrice() }

func (c *hedgeCtx) armRipeTranches() {
	c.updateAdverseExtreme()
	activation := c.effectiveTpActivation()
	for i := range c.st.Tranches {
		t := &c.st.Tranches[i]
		if t.Status != "active" {
			continue
		}
		// A leg ripens on its own adverse distance, not the main's: the stop is
		// only worth placing once this leg itself is far enough offside.
		legOffside := hedgeMainDistance(c.isLong(), t.Entry.Val, c.price, c.st.Main.Exists)
		if !(activation <= legOffside) {
			continue
		}
		t.Status = "armed"
		stop := c.hedgeStopPriceForEntry(t.Entry.Val)
		if t.TrailHighWater != nil && t.TrailHighWater.Val > 0 {
			thw := t.TrailHighWater.Val
			if c.isShort() {
				if thw < c.price {
					stop = hedgeMax(stop, thw)
				}
			} else {
				if c.price < thw {
					stop = hedgeMin(stop, thw)
				}
			}
		}
		t.StopPrice = hptr(stop)
		if t.OriginalStopPrice == nil {
			t.OriginalStopPrice = hptr(stop)
			t.TrailCount = hptr(0)
			t.ArmedAt = hptr(c.now)
			c.st.CycleHedgeStopsPlaced = hptr(hval(c.st.CycleHedgeStopsPlaced) + 1)
		}
		c.emit(ev("arm_stop", "trancheId", t.ID, "stopPrice", stop, "location", "memory"))
		c.alert(al("hedge_tp_armed", "trancheId", t.ID, "stopPrice", stop,
			"profitPct", c.hedgeLegProfitPct(t.Entry.Val)))
	}
}

func (c *hedgeCtx) trailRipeStops() {
	if !c.cfg.HedgeTrailEnabled {
		return
	}
	if !(c.cfg.HedgeTrailTriggerProfit.Val > 0) {
		return
	}
	if !(c.cfg.HedgeTrailAdvancePct.Val > 0) {
		return
	}
	if !hedgeUsable(c.price) {
		return
	}
	if !c.st.Main.Exists {
		return
	}
	trigger := c.cfg.HedgeTrailTriggerProfit.Val
	advance := c.cfg.HedgeTrailAdvancePct.Val
	cooldown := c.cfg.HedgeTrailCooldownMs.Val
	for i := range c.st.Tranches {
		t := &c.st.Tranches[i]
		if t.Status != "armed" || t.StopPrice == nil {
			continue
		}
		stop := t.StopPrice.Val
		if !hedgeUsable(stop) {
			continue
		}
		if t.LastTrailedAt != nil && c.now-t.LastTrailedAt.Val < cooldown {
			continue
		}
		var gap float64
		if c.isShort() {
			gap = (c.price - stop) / stop * 100
		} else {
			gap = (stop - c.price) / stop * 100
		}
		if gap < trigger {
			continue
		}
		var candidate, clamped float64
		if c.isShort() {
			candidate = stop * (1 + advance/100)
			clamped = hedgeMin(c.price*(1-hedgeMemoryGapPct/100), candidate)
		} else {
			candidate = stop * (1 - advance/100)
			clamped = hedgeMax(c.price*(1+hedgeMemoryGapPct/100), candidate)
		}
		var improved bool
		if c.isShort() {
			improved = stop < clamped
		} else {
			improved = clamped < stop
		}
		if improved && math.Abs(stop-clamped)/stop >= hedgeTrailMinChange {
			profit := c.hedgeLegProfitPct(t.Entry.Val)
			t.StopPrice = hptr(clamped)
			t.LastTrailedAt = hptr(c.now)
			t.TrailSuppressed = nil
			t.trailSuppressedNull = true
			t.TrailLog = append(t.TrailLog, hedgeTrailAdvance{At: c.now, From: stop,
				To: clamped, GapPct: gap, Kind: "advance"})
			if len(t.TrailLog) > hedgeTrailLogCap {
				t.TrailLog = t.TrailLog[len(t.TrailLog)-hedgeTrailLogCap:]
			}
			t.TrailCount = hptr(hval(t.TrailCount) + 1)
			c.st.CycleHedgeTrailAdvances = hptr(hval(c.st.CycleHedgeTrailAdvances) + 1)
			c.emit(ev("trail_stop", "trancheId", t.ID, "oldStopPrice", stop,
				"newStopPrice", clamped, "profitPct", profit))
			c.logEvent("info", "hedge trail advanced", map[string]any{
				"trancheId":    t.ID,
				"entry":        t.Entry.Val,
				"oldStop":      stop,
				"newStop":      clamped,
				"gapPct":       toFixed(gap, 2),
				"profitPct":    toFixed(profit, 2),
				"slotLocation": hedgeSlotLocation(t),
			})
			continue
		}
		reason := "price_buffer"
		if improved {
			reason = "min_change"
		}
		t.TrailSuppressed = &hedgeTrailSuppression{At: c.now, GapPct: gap, StopPrice: stop,
			WouldBe: candidate, Reason: reason}
		t.trailSuppressedNull = false
	}
}

func hedgeSlotLocation(t *hedgeTranche) string {
	if t.SlotLocation == "" {
		return "unset"
	}
	return t.SlotLocation
}

func (c *hedgeCtx) fireMemoryStops() {
	var due []int64
	for i := range c.st.Tranches {
		t := &c.st.Tranches[i]
		if t.Status != "armed" || t.SlotLocation != "memory" || t.StopPrice == nil {
			continue
		}
		stop := t.StopPrice.Val
		var touched bool
		if c.isLong() {
			touched = stop <= c.price
		} else {
			touched = c.price <= stop
		}
		if touched {
			due = append(due, t.ID)
		}
	}
	for _, id := range due {
		c.closeTranche(id, "memory_stop")
	}
}

// closeTranche records a leg's close, its realised PnL and the events.
func (c *hedgeCtx) closeTranche(id int64, reason string) {
	idx := -1
	for i := range c.st.Tranches {
		if c.st.Tranches[i].ID == id {
			idx = i
			break
		}
	}
	var t hedgeTranche
	if idx >= 0 {
		t = c.st.Tranches[idx]
	}
	t.Status = "closed"
	t.ClosedAt = hptr(c.now)
	t.ExitPrice = hptr(c.price)
	var realized float64
	if c.isLong() {
		realized = (t.Entry.Val - c.price) * t.Base.Val
	} else {
		realized = (c.price - t.Entry.Val) * t.Base.Val
	}
	t.RealizedPnL = hptr(realized)
	t.DistAtClose = hptr(c.mainDistance())
	t.EffActivationAtClose = hptr(c.effectiveTpActivation())
	t.EffOffsetAtClose = hptr(c.effectiveTpOffset())

	if t.MaxFavorablePrice == nil {
		t.MaxFavorablePrice = hptr(c.price)
	} else if c.isLong() {
		t.MaxFavorablePrice = hptr(hedgeMin(t.MaxFavorablePrice.Val, c.price))
	} else {
		t.MaxFavorablePrice = hptr(hedgeMax(t.MaxFavorablePrice.Val, c.price))
	}

	c.st.Closed = append(c.st.Closed, t)
	if idx >= 0 {
		c.st.Tranches = append(c.st.Tranches[:idx], c.st.Tranches[idx+1:]...)
	}
	c.st.CycleClosesCount = hptr(hval(c.st.CycleClosesCount) + 1)
	if reason == "memory_stop" || reason == "exchange_stop" {
		c.st.CycleHedgeStopsFired = hptr(hval(c.st.CycleHedgeStopsFired) + 1)
		c.closedThisTick = true
	}

	// The safe zone is re-based on the close: the band the bot refuses to add in
	// is re-anchored to the mark.
	if c.cfg.SafeZone.Val != 0 {
		threshold := c.price * (1 - c.cfg.SafeZone.Val/100)
		if c.isShort() {
			threshold = c.price * (1 + c.cfg.SafeZone.Val/100)
		}
		c.st.SafeZoneThreshold = hedgeNum{Val: threshold, Seen: true}
		c.emit(ev("safe_zone_set", "threshold", threshold))
	}
	c.emit(ev("close_tranche", "trancheId", t.ID, "exitPrice", c.price,
		"realizedPnL", realized, "origin", reason))

	if len(c.st.Tranches) == 0 {
		side := "short"
		if !c.isLong() {
			side = "long"
		}
		openedAt := c.hedgePositionOpenedAt()
		kv := []any{"hedgeSide", side}
		if openedAt != nil {
			kv = append(kv, "openedAt", *openedAt)
		}
		kv = append(kv, "closedAt", c.now, "origin", reason)
		c.emit(ev("hedge_position_closed", kv...))
	}
	if reason == "memory_stop" || reason == "exchange_stop" {
		c.alert(al("hedge_tp_filled", "trancheId", t.ID, "entry", t.Entry.Val,
			"exit", c.price, "base", t.Base.Val, "realizedPnL", realized))
	}
	for i := range c.st.Tranches {
		if c.st.Tranches[i].ExchangeStopBlocked != nil && *c.st.Tranches[i].ExchangeStopBlocked {
			f := false
			c.st.Tranches[i].ExchangeStopBlocked = &f
		}
	}
}

func (c *hedgeCtx) hedgePositionOpenedAt() *float64 {
	type iv struct{ opened, closed float64 }
	var ivs []iv
	for i := range c.st.Closed {
		t := &c.st.Closed[i]
		if t.OpenedAt > 0 && t.ClosedAt != nil && t.ClosedAt.Val > 0 && t.OpenedAt < c.now {
			ivs = append(ivs, iv{t.OpenedAt, t.ClosedAt.Val})
		}
	}
	if len(ivs) == 0 {
		return nil
	}
	sort.SliceStable(ivs, func(i, j int) bool {
		if ivs[i].opened == ivs[j].opened {
			return ivs[i].closed < ivs[j].closed
		}
		return ivs[i].opened < ivs[j].opened
	})
	start, end := ivs[0].opened, ivs[0].closed
	for _, v := range ivs[1:] {
		if v.opened <= end {
			if v.closed > end {
				end = v.closed
			}
			continue
		}
		if start <= c.now && c.now <= end {
			return &start
		}
		start, end = v.opened, v.closed
	}
	if start <= c.now && c.now <= end {
		return &start
	}
	return nil
}

// maybeOpenTranche decides whether the ladder adds a leg this tick.
func (c *hedgeCtx) maybeOpenTranche() {
	if c.now < c.extras.PairedTPSettleUntil {
		left := c.extras.PairedTPSettleUntil - c.now
		c.logEvent("debug", "paired-TP settling — holding new tranche opens until close confirmed flat",
			map[string]any{"settleMsLeft": left})
		return
	}
	if c.closedThisTick {
		return
	}
	if !c.st.Main.Exists || !hedgeUsable(c.price) || c.mainEntry() == 0 {
		return
	}
	offside := c.mainDistance()
	var adverse bool
	if c.isLong() {
		adverse = c.price < c.mainEntry()
	} else {
		adverse = c.mainEntry() < c.price
	}
	if !adverse {
		return
	}

	matched := -1
	for i := range c.cfg.Levels {
		if offside >= c.cfg.Levels[i].Distance.Val {
			matched = i
		}
	}
	if matched < 0 {
		return
	}
	level := c.cfg.Levels[matched]

	openBase := c.activeHedgeBase()
	mainBase := c.mainBase()
	wanted := mainBase*level.Size.Val/100 - c.hedgeBase()
	if wanted < hedgeEpsilon {
		return
	}

	tier := c.matchedLiqTier()
	maxPct := hedgeMax(tierMaxWithoutStop(tier), c.cfg.MaxWithoutStop.Val)
	maxPct = hedgeMin(100, maxPct)
	capBase := mainBase * maxPct / 100
	headroom := hedgeMax(0, capBase-openBase)
	size := hedgeMin(wanted, headroom)
	if size < hedgeEpsilon {
		c.logCapBlocked(openBase, capBase, wanted, size, maxPct, level)
		if c.facts.ForeignHedgeBase.Val > 0 || c.untrackedHedge() > 0 {
			c.logForeignHedge(capBase, wanted)
		}
		return
	}

	minObj := hedgeMax(mainBase*c.cfg.MinTranchePct.Val/100, c.minTrancheFromExchange())
	if minObj > 0 && size < minObj-hedgeEpsilon {
		return
	}

	if c.extras.LastTrancheOpenAt != 0 && c.now < c.extras.LastTrancheOpenAt {
		return
	}

	newID := c.st.NextID
	c.st.NextID++
	reasons := c.openReasons(matched)
	t := hedgeTranche{
		ID:                  newID,
		Entry:               hedgeNum{Val: c.price, Seen: true},
		Base:                hedgeNum{Val: size, Seen: true},
		Status:              "active",
		OpenedAt:            c.now,
		LevelIndexAtOpen:    hptr(float64(matched + 1)),
		LevelDistanceAtOpen: hptr(level.Distance.Val),
		LevelSizeAtOpen:     hptr(level.Size.Val),
		MainBaseAtOpen:      hptr(mainBase),
		MainEntryAtOpen:     hptr(c.mainEntry()),
		PriceDistPctAtOpen:  hptr(offside),
		OwnExtreme:          hptr(c.price),
		OpenReasons:         reasons,
	}
	c.st.Tranches = append(c.st.Tranches, t)
	c.extras.LastTrancheOpenAt = c.now
	c.st.CycleHedgeTranchesOpened = hptr(hval(c.st.CycleHedgeTranchesOpened) + 1)
	if hval(c.st.CycleDeepestLevelReached) < float64(matched+1) {
		c.st.CycleDeepestLevelReached = hptr(float64(matched + 1))
	}
	hedgeSide := "short"
	if !c.isLong() {
		hedgeSide = "long"
	}
	c.emit(ev("open_tranche", "trancheId", t.ID, "hedgeSide", hedgeSide, "base", size,
		"price", c.price))
	var pct float64
	if mainBase != 0 {
		pct = size / mainBase * 100
	}
	if len(c.st.Tranches) > 1 {
		total := c.hedgeBase()
		var totalPct float64
		if mainBase != 0 {
			totalPct = total / mainBase * 100
		}
		c.alert(al("hedge_increased", "trancheId", t.ID, "base", size, "price", c.price,
			"totalHedge", total, "mainBase", mainBase, "hedgePctOfMain", totalPct,
			"reason", hedgePrimaryReason(reasons)))
	} else {
		c.alert(al("hedge_opened", "trancheId", t.ID, "side", hedgeSide, "base", size,
			"price", c.price, "mainBase", mainBase, "mainEntry", c.mainEntry(),
			"hedgePctOfMain", pct, "level", level.Size.Val))
	}
	var liqTier any
	if tier != nil {
		liqTier = map[string]any{"name": tier.Name, "maxWithoutStop": tier.MaxWithoutStop.Val,
			"threshold": tier.LiqDistanceThreshold.Val}
	}
	c.logEvent("info", fmt.Sprintf("hedge tranche #%d opened — reason(s): %s", t.ID,
		strings.Join(reasons, ", ")),
		map[string]any{
			"trancheId":         t.ID,
			"base":              size,
			"levelDistance":     level.Distance.Val,
			"matchedLevelIndex": matched + 1,
			"reasons":           reasons,
			"targetPct":         level.Size.Val,
			"liqTier":           liqTier,
		})
}

func (c *hedgeCtx) minTrancheFromExchange() float64 {
	base := c.facts.MinTrancheBase.Val
	if hedgeUsable(base) && hedgeUsable(c.price) {
		return base / c.price
	}
	return 0
}

// matchedLiqTier keeps the tier with the smallest threshold that still covers
// the current liquidation distance (a percentage of the mark).
func (c *hedgeCtx) matchedLiqTier() *hedgeLiqTier {
	liq := c.facts.MainLiqPrice.Val
	if !hedgeUsable(liq) || !hedgeUsable(c.price) {
		return nil
	}
	distance := math.Abs(liq-c.price) / c.price * 100
	best := math.Inf(1)
	var out *hedgeLiqTier
	for i := range c.cfg.LiqTiers {
		tier := &c.cfg.LiqTiers[i]
		threshold := tier.LiqDistanceThreshold.Val
		if distance <= threshold && threshold < best {
			best = threshold
			out = tier
		}
	}
	return out
}

func tierMaxWithoutStop(t *hedgeLiqTier) float64 {
	if t == nil {
		return 0
	}
	return t.MaxWithoutStop.Val
}

func (c *hedgeCtx) logCapBlocked(openBase, capBase, wanted, size, maxPct float64,
	level hedgeActivationLevel) {
	_ = size
	_ = level

	key := fmt.Sprintf("%s|%s|%s|%s", toFixed(0, 4), toFixed(openBase, 4),
		toFixed(capBase, 4), toFixed(wanted, 4))
	if key == c.extras.LastCapBlockedState {
		return
	}
	c.extras.LastCapBlockedState = key
	c.logEvent("info", fmt.Sprintf(
		"max without stop reached — %s unarmed hedge of a %s cap (%s%% of main %s); "+
			"the next tranche waits until a tranche arms",
		toFixed(openBase, 4), toFixed(capBase, 4), toFixed(maxPct, 0),
		toFixed(c.mainBase(), 4)),
		map[string]any{
			"ourActiveTranches": openBase,
			"cap":               capBase,
			"mainBase":          c.mainBase(),
			"wantedDelta":       wanted,
			"maxWithoutStopPct": c.cfg.MaxWithoutStop.Val,
		})
}

// logForeignHedge is the "cap it computed is smaller than what is on the venue"
// warning.
func (c *hedgeCtx) logForeignHedge(capBase, wanted float64) {
	c.logEvent("warn", "cap reached — would open tranche but foreign or untracked "+
		"hedge fills budget. If you have no other bot on this symbol, this is "+
		"leftover from a previous bug — close manually or use the adopt-orphans tool.",
		map[string]any{
			"foreignHedge":      c.facts.ForeignHedgeBase.Val,
			"ourActiveTranches": c.activeHedgeBase(),
			"cap":               capBase,
			"mainBase":          c.mainBase(),
			"wantedDelta":       wanted,
		})
}

// hedgePrimaryReason is the single reason the hedge_increased alert carries.
// The tranche row keeps the full list in openReasons; the alert names only the
// first match, in the ladder's own order. Measured against the reference: a
// frame that satisfies both level_advance and coverage_increase reports just
// level_advance, never "level_advance, coverage_increase".
func hedgePrimaryReason(reasons []string) string {
	if len(reasons) == 0 {
		return ""
	}
	return reasons[0]
}

func (c *hedgeCtx) openReasons(matched int) []string {
	var reasons []string
	if float64(matched+1) > hval(c.st.CycleDeepestLevelReached) {
		reasons = append(reasons, "level_advance")
	}
	if tier := c.matchedLiqTier(); tier != nil {
		if tier.MaxWithoutStop.Val > c.cfg.MaxWithoutStop.Val {
			reasons = append(reasons, "liq_tier")
		}
	}
	if c.hedgeBase() < c.mainBase() {
		reasons = append(reasons, "coverage_increase")
	}
	if len(reasons) == 0 {
		reasons = append(reasons, "top-up")
	}
	return reasons
}

func (c *hedgeCtx) updateCycleStats() {
	mainBase := c.mainBase()
	if mainBase > 0 {
		ratio := (c.hedgeBase() / mainBase) * 100
		cur := c.st.CycleMaxHedgeRatioPct
		if hedgeFinite(mainBase) && hedgeFinite(ratio) &&
			(cur == nil || !hedgeFinite(cur.Val) || cur.Val < ratio) {
			c.st.CycleMaxHedgeRatioPct = hptr(ratio)
		}
		if n := float64(len(c.st.Tranches)); n > 0 {
			cur = c.st.CycleMaxSimultaneousTranches
			if cur == nil || !hedgeFinite(cur.Val) || cur.Val < n {
				c.st.CycleMaxSimultaneousTranches = hptr(n)
			}
		}
	}
	combined := c.combinedTerms()
	if cur := c.st.CycleMaxDrawdownUsd; hedgeFinite(combined) && combined < hedgeClean(hval(cur)) {
		c.st.CycleMaxDrawdownUsd = hptr(combined)
	}
	if cur := c.st.CycleMainBasePeak; hedgeFinite(mainBase) &&
		(cur == nil || !hedgeFinite(cur.Val) || cur.Val < mainBase) {
		c.st.CycleMainBasePeak = hptr(mainBase)
	}
	if entry := c.mainEntry(); entry > 0 {
		var adverse float64
		if c.isShort() {
			adverse = (c.price - entry) / entry * 100
		} else {
			adverse = (entry - c.price) / entry * 100
		}
		if hedgeFinite(adverse) {
			cur := c.st.CycleMaxAdverseExcursionPct
			if cur != nil && !hedgeFinite(cur.Val) {
				c.st.CycleMaxAdverseExcursionPct = hptr(math.Max(0, adverse))
			} else if adverse > hval(cur) {
				c.st.CycleMaxAdverseExcursionPct = hptr(adverse)
			}
		}
	}
}

// ---------------------------------------------------------------------------
// combined PnL and the paired take-profit

func hedgeClean(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

// cycleRealized is cycleRealizedForMathPure: trust the exchange when it has
// spoken, otherwise derive the figure from the cycle's own accruals.
func (c *hedgeCtx) cycleRealized() float64 {
	observed := c.facts.BybitCumRealisedPnL
	if observed.Seen && !observed.Null && hedgeFinite(observed.Val) {
		return observed.Val
	}
	return hedgeClean(c.st.AccruedRealizedPnL.Val) - hedgeClean(c.st.AccruedFees.Val) +
		hedgeClean(c.st.AccruedFunding.Val)
}

// The wire facts override the tracked main position independently when present.
func (c *hedgeCtx) mainPnLTerms() (base, entry float64) {
	base, entry = c.mainBase(), c.mainEntry()
	if fact := c.facts.MainExchangeBase; fact.Seen && !fact.Null {
		base = fact.Val
	}
	if fact := c.facts.MainExchangeEntry; fact.Seen && !fact.Null {
		entry = fact.Val
	}
	return base, entry
}

// combinedTerms is realised plus unrealised, in quote terms.
func (c *hedgeCtx) combinedTerms() float64 {
	base, entry := c.mainPnLTerms()
	main := (entry - c.price) * base
	if c.isLong() {
		main = (c.price - entry) * base
	}
	var hedge float64
	if hedgeUsable(c.facts.HedgeExchangeBase.Val) {
		if c.isLong() {
			hedge = (c.facts.HedgeExchangeEntry.Val - c.price) * c.facts.HedgeExchangeBase.Val
		} else {
			hedge = (c.price - c.facts.HedgeExchangeEntry.Val) * c.facts.HedgeExchangeBase.Val
		}
	} else {
		for i := range c.st.Tranches {
			t := &c.st.Tranches[i]
			if c.isLong() {
				hedge += (t.Entry.Val - c.price) * t.Base.Val
			} else {
				hedge += (c.price - t.Entry.Val) * t.Base.Val
			}
		}
	}
	return c.cycleRealized() + main + hedge
}

func (c *hedgeCtx) hedgeAggregates() (base, entry float64) {
	if hedgeUsable(c.facts.HedgeExchangeBase.Val) {
		return c.facts.HedgeExchangeBase.Val, c.facts.HedgeExchangeEntry.Val
	}
	var sumBase, sumNotional float64
	for i := range c.st.Tranches {
		t := &c.st.Tranches[i]
		sumBase += t.Base.Val
		sumNotional += t.Base.Val * t.Entry.Val
	}
	if sumBase == 0 {
		return 0, 0
	}
	return sumBase, sumNotional / sumBase
}

func (c *hedgeCtx) pairedTPDenominatorBasis() float64 {
	base, entry := c.mainPnLTerms()
	basis := base * entry
	if c.cfg.PairedTPDenominator == "combined" {
		h, eh := c.hedgeAggregates()
		basis += eh * h
	}
	return basis
}

type hedgePTPDiag struct {
	Result     float64
	Bm         float64
	Em         float64
	H          float64
	HEntry     float64
	RTotal     float64
	Side       string
	DenomMode  string
	T          float64
}

// computePairedTP solves the pair's combined target in closed form.
func (c *hedgeCtx) computePairedTP() (string, float64, *hedgePTPDiag) {
	if !c.st.Main.Exists || c.mainBase() <= 0 {
		return "no_main", 0, nil
	}
	bm, em := c.mainPnLTerms()
	h, eh := c.hedgeAggregates()
	if len(c.st.Tranches) == 0 || h <= 0 {
		return "no_hedge", 0, nil
	}
	if math.Abs(bm-h) < hedgeEpsilon {
		return "degenerate_denominator", 0, nil
	}
	R := c.cycleRealized()
	T := c.cfg.PairedTP.Val / 100
	combined := c.cfg.PairedTPDenominator == "combined"
	var num, den float64
	if c.isLong() {
		// total = P*(bm-h) + (h*eh - bm*em) + R
		dH := -1.0
		if combined {
			dH = T - 1
		}
		num = dH*h*eh + (1+T)*bm*em - R
		den = bm - h
	} else {
		// total = P*(h-bm) + (bm*em - h*eh) + R
		dH := 1.0
		if combined {
			dH = 1 + T
		}
		num = dH*h*eh + (T-1)*bm*em - R
		den = h - bm
	}
	p := num / den
	diag := &hedgePTPDiag{Result: p, Bm: bm, Em: em, H: h, HEntry: eh, RTotal: R,
		Side: c.st.Main.Side, DenomMode: c.cfg.PairedTPDenominator, T: T}
	if math.IsNaN(p) || math.IsInf(p, 0) || p <= 0 {
		return "unreachable", 0, diag
	}
	return "solved", p, diag
}

func (c *hedgeCtx) ptpDiagData(d *hedgePTPDiag) map[string]any {
	if d == nil {
		return nil
	}
	return map[string]any{
		"result":    d.Result,
		"bm":        d.Bm,
		"em":        d.Em,
		"h":         d.H,
		"hEntry":    d.HEntry,
		"rTotal":    d.RTotal,
		"side":      d.Side,
		"denomMode": d.DenomMode,
		"T":         d.T,
	}
}

// computePairedTpWithEffects turns a solver status into the target price (nil
// when there is nothing worth publishing).
func (c *hedgeCtx) computePairedTpWithEffects() (*float64, bool) {
	hedgeOpen := len(c.st.Tranches) > 0
	status, price, diag := c.computePairedTP()
	switch status {
	case "invalid":
		if c.now-c.extras.LastBackgroundSyncAt > hedgeDiagDumpMs {
			c.extras.LastBackgroundSyncAt = c.now
			c.logEvent("error",
				"computePairedTP produced non-finite price - refusing to emit. Possibly stale "+
					"accruals; background closed-PnL sync triggered.", nil)
		}
		c.extras.PtpUnreachable = false
		return nil, hedgeOpen
	case "no_main", "no_hedge", "degenerate_denominator":
		return nil, hedgeOpen
	case "unreachable":
		if !c.extras.PtpUnreachable {
			c.extras.PtpUnreachable = true
			c.logEvent("warn",
				"paired TP is currently unreachable: the hedged spread locks combined PnL below "+
					"the threshold at every price. No target will be shown/placed until scalps, "+
					"re-entries, or a flip change the structure. (This is a market-state "+
					"condition, not an accounting error.)", c.ptpDiagData(diag))
		}
		return nil, hedgeOpen
	default:
		if c.extras.PtpUnreachable {
			c.extras.PtpUnreachable = false
			c.logEvent("info", "paired TP is reachable again — target restored.",
				map[string]any{"result": price})
		}
		return &price, hedgeOpen
	}
}

func (c *hedgeCtx) emitPairedTPUpdate() {
	price, hedgeOpen := c.computePairedTpWithEffects()
	last := c.extras.LastPairedTPEmit
	moved := false
	if price != nil && last != nil && last.Price != nil && *last.Price != 0 {
		moved = math.Abs(*price-*last.Price)/math.Abs(*last.Price) >= hedgePTPMoveFrac
	}
	publish := last == nil ||
		hedgeOpen != last.HedgeOpen ||
		(price == nil) != (last.Price == nil) ||
		c.now-last.EmittedAt >= hedgePTPHeartbeatMs ||
		moved
	if !publish {
		return
	}
	c.extras.LastPairedTPEmit = &hedgePairedTPEmit{Price: price, HedgeOpen: hedgeOpen,
		EmittedAt: c.now}
	c.emit(ev("paired_tp_update", "price", hedgeEventPrice(price), "hedgeOpen", hedgeOpen))
	c.emitMainTPUpdate()
}

func (c *hedgeCtx) emitMainTPUpdateCore() {}

func (c *hedgeCtx) emitMainTPUpdate() {
	cancel := func() {
		if last := c.extras.LastMainTPEmit; last != nil && last.Type == "cancel" {
			return
		}
		c.extras.LastMainTPEmit = &hedgeMainTPEmit{Type: "cancel"}
		c.emit(ev("main_tp_cancel"))
	}
	if !c.st.Main.Exists || !(c.cfg.MainTP.Val > 0) {
		cancel()
		return
	}
	if len(c.st.Tranches) != 0 {
		cancel()
		return
	}
	anchor := c.st.Main.Entry.Val
	var tp float64
	if c.isLong() {
		tp = anchor * (1 + c.cfg.MainTP.Val/100)
	} else {
		tp = anchor * (1 - c.cfg.MainTP.Val/100)
	}
	if !hedgeUsable(tp) {
		cancel()
		return
	}
	if last := c.extras.LastMainTPEmit; last != nil && last.Type == "set" && last.Price != 0 {
		if math.Abs(tp-last.Price)/last.Price < hedgeMainTPEpsilon {
			return
		}
	}
	c.extras.LastMainTPEmit = &hedgeMainTPEmit{Type: "set", Price: tp}
	c.emit(ev("main_tp_set", "price", tp))
}

// Both phases require a finite return before treating a paired target as reached.
func (c *hedgeCtx) pairedTPReached(basis float64) (float64, bool) {
	combined := c.combinedTerms()
	threshold := c.cfg.PairedTP.Val
	if !hedgeFinite(combined) || !hedgeFinite(basis) || !hedgeFinite(threshold) {
		return 0, false
	}
	var combinedPct float64
	if basis > 0 {
		combinedPct = (combined / basis) * 100
	}
	return combinedPct, hedgeFinite(combinedPct) && combinedPct >= threshold
}

// checkPairedTp is phase 2's exit decision.
func (c *hedgeCtx) checkPairedTp() {
	c.emitPairedTPUpdate()
	if len(c.st.Tranches) == 0 {
		return
	}
	combinedPct, reached := c.pairedTPReached(c.pairedTPDenominatorBasis())
	if !reached {
		return
	}
	if c.facts.FlipSettleUntil.Val > c.now {
		c.logEvent("warn",
			"paired TP threshold crossed during post-flip settle — fire suppressed until "+
				"live WS data confirms (re-checked every tick)",
			map[string]any{"combinedPct": combinedPct, "threshold": c.cfg.PairedTP.Val})
		return
	}
	c.firePairedTp(combinedPct)
}

func (c *hedgeCtx) firePairedTp(combinedPct float64) {
	ids := make([]int64, 0, len(c.st.Tranches))
	for i := range c.st.Tranches {
		ids = append(ids, c.st.Tranches[i].ID)
	}
	for _, id := range ids {
		c.closeTranche(id, "paired_tp")
	}
	expected := c.mainBase() * c.mainEntry() * (c.cfg.PairedTP.Val / 100)
	c.st.PairedClosed = true
	c.extras.LastPairedTPEmit = &hedgePairedTPEmit{Price: nil, HedgeOpen: false,
		EmittedAt: c.now}
	c.emit(ev("paired_tp_update", "price", nil, "hedgeOpen", false))
	c.extras.PairedTPSettleUntil = c.now + hedgePairedTPSettleMs
	c.alert(al("paired_tp_fired", "price", c.price, "expectedPnL", hedgeNum{Val: expected},
		"combinedPct", combinedPct))
}

// ---------------------------------------------------------------------------
// phase 2

func (c *hedgeCtx) rankStops(chunking bool, chunkCounts map[int64]float64) {
	var cands []*hedgeTranche
	for i := range c.st.Tranches {
		if c.st.Tranches[i].Status == "armed" {
			cands = append(cands, &c.st.Tranches[i])
		}
	}
	if len(cands) == 0 {
		return
	}
	stopFor := func(t *hedgeTranche) float64 {
		if t.StopPrice != nil {
			return t.StopPrice.Val
		}
		return c.hedgeStopPrice()
	}
	// Rank by how close each stop is to firing: for a long main the legs are
	// shorts whose stops sit above the mark, so the highest stop fires first.
	sort.SliceStable(cands, func(i, j int) bool {
		if c.isLong() {
			return stopFor(cands[j]) < stopFor(cands[i])
		}
		return stopFor(cands[i]) < stopFor(cands[j])
	})
	availableSlots := hedgeMax(0, float64(c.cfg.ExchangeSlots)-float64(c.cfg.PairedTPReserved))
	claimed := 0.0
	for _, t := range cands {
		stop := stopFor(t)
		count := 1.0
		if hedgeUsable(stop) && chunking {
			if n, ok := chunkCounts[t.ID]; ok && hedgeUsable(n) && n > 0 {
				count = math.Ceil(n)
			}
		}
		var want string
		if t.ExchangeStopBlocked != nil && *t.ExchangeStopBlocked {
			want = "memory"
		} else if claimed+count <= availableSlots {
			want = "exchange"
			claimed += count
		} else {
			want = "memory"
		}
		if t.SlotLocation != want {
			from := t.SlotLocation
			if from == "" {
				from = "unset"
			}
			c.emit(ev("slot_move", "trancheId", t.ID, "from", from, "to", want))
			t.SlotLocation = want
		}
	}
}

func (c *hedgeCtx) runPhase2(chunkCounts map[int64]float64, chunking bool) {
	c.rankStops(chunking, chunkCounts)
	c.checkPairedTp()
}

// ---------------------------------------------------------------------------
// the closed-history delta store (protocolVersion 2)

type hedgeClosedStoreEntry struct {
	raw    [][]byte
	rows   []hedgeTranche
	digest string
	seq    uint64
}

var (
	hedgeStoreMu  sync.Mutex
	hedgeStore    = map[string]*hedgeClosedStoreEntry{}
	hedgeStoreSeq uint64
	hedgeStoreMax = 64
)

func hedgeStoreGet(key string) *hedgeClosedStoreEntry {
	hedgeStoreMu.Lock()
	defer hedgeStoreMu.Unlock()
	return hedgeStore[key]
}

func hedgeStorePut(key string, raw [][]byte, rows []hedgeTranche, digest string) {
	hedgeStoreMu.Lock()
	defer hedgeStoreMu.Unlock()
	if hedgeStore[key] == nil && len(hedgeStore) >= hedgeStoreMax {
		var oldest string
		oldestSeq := ^uint64(0)
		for k, v := range hedgeStore {
			if v.seq < oldestSeq {
				oldestSeq, oldest = v.seq, k
			}
		}
		delete(hedgeStore, oldest)
	}
	hedgeStoreSeq++
	hedgeStore[key] = &hedgeClosedStoreEntry{raw: raw, rows: rows, digest: digest,
		seq: hedgeStoreSeq}
}

// hedgeClosedDigest hashes each closed row's raw text, one line per row.
func hedgeClosedDigest(raw [][]byte) string {
	h := sha256.New()
	h.Write([]byte(hedgeClosedPrefix))
	for _, row := range raw {
		h.Write(row)
		h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil))
}

// hedgeRawRows re-reads the closed array as raw JSON so the digest is over the
// bytes the client actually sent.
func hedgeRawRows(body []byte) []json.RawMessage {
	var shape struct {
		State struct {
			Closed []json.RawMessage `json:"closed"`
		} `json:"state"`
	}
	if err := json.Unmarshal(body, &shape); err != nil {
		return nil
	}
	return shape.State.Closed
}

func hedgeValidClosedSync(s *hedgeClosedSync) bool {
	if s == nil {
		return false
	}
	if len(s.Key) < 1 || len(s.Key) > 256 {
		return false
	}
	if s.Base < 0 || s.Count < s.Base {
		return false
	}
	if !isLowerHex(s.Digest, 64) {
		return false
	}
	return true
}

// composeHedgeClosed applies the version-2 delta rules and returns the composed
// history plus the reply stub, or the refusal.
func composeHedgeClosed(body []byte, protocolVersion int, st *hedgeState,
	sync *hedgeClosedSync) ([]hedgeTranche, [][]byte, *ErrorFrame) {

	requestID := ""
	if protocolVersion != 2 {
		if sync != nil {
			return nil, nil, &ErrorFrame{Code: "malformed_request",
				Message: "closedSync is valid only on a version-2 frame"}
		}
		return st.Closed, nil, nil
	}
	if !hedgeValidClosedSync(sync) {
		return nil, nil, &ErrorFrame{Code: "malformed_request",
			Message: "a version-2 hedge frame needs a valid closedSync {key, base, count, digest}"}
	}
	rawRows := hedgeRawRows(body)
	if len(rawRows) != len(st.Closed) {
		return nil, nil, &ErrorFrame{Code: "malformed_request",
			Message: "hedge closed rows could not be read for the closedSync digest"}
	}
	_ = requestID

	sentRaw := make([][]byte, 0, len(rawRows))
	for i := range rawRows {
		sentRaw = append(sentRaw, []byte(rawRows[i]))
	}
	if int64(len(st.Closed))+sync.Base != sync.Count {
		return nil, nil, &ErrorFrame{Code: "malformed_request",
			Message: "closedSync base + sent rows does not equal its count"}
	}
	composed := st.Closed
	composedRaw := sentRaw
	if sync.Base > 0 {
		held := hedgeStoreGet(sync.Key)
		if held == nil || int64(len(held.rows)) < sync.Base {
			return nil, nil, &ErrorFrame{Code: "resync_required",
				Message: "the closed-history prefix this frame names is not held by this worker"}
		}
		composed = append(append([]hedgeTranche{}, held.rows[:sync.Base]...), st.Closed...)
		composedRaw = append([][]byte{}, held.raw[:sync.Base]...)
		composedRaw = append(composedRaw, sentRaw...)
	}
	if sync.Base == 0 {
		if hedgeClosedDigest(sentRaw) != sync.Digest {
			return nil, nil, &ErrorFrame{Code: "malformed_request",
				Message: "closedSync digest does not match the frame's own closed rows"}
		}
	}
	digest := hedgeClosedDigest(composedRaw)
	if digest != sync.Digest {
		return nil, nil, &ErrorFrame{Code: "malformed_request",
			Message: "the composed closed history does not match the frame's digest"}
	}
	hedgeStorePut(sync.Key, composedRaw, composed, digest)
	return composed, composedRaw, nil
}

func hedgeSyncReply(sync *hedgeClosedSync) *hedgeClosedSyncReply {
	if sync == nil {
		return nil
	}
	return &hedgeClosedSyncReply{Digest: sync.Digest}
}

// elideHedgeClosed drops the rows the client already had from the reply.
func hedgeElideClosed(state *hedgeState, composed []hedgeTranche,
	reply *hedgeClosedSyncReply) {

	if reply == nil {
		return
	}
	ok := len(composed) <= len(state.Closed)
	if ok {
		for i := range composed {
			if !reflect.DeepEqual(composed[i], state.Closed[i]) {
				ok = false
				break
			}
		}
	}
	if ok {
		state.Closed = state.Closed[len(composed):]
		reply.Base = int64(len(composed))
		return
	}
	reply.Base = 0
}

// ---------------------------------------------------------------------------
// request decode helpers

// hedgeTypeString renders a Go type the way the original's anonymous shapes are
// named in encoding/json errors.
func hedgeTypeString(t reflect.Type) string {
	switch t.String() {
	case "main.hedgeState":
		return `struct { protocol.wire; FundingInRealized json.RawMessage "json:\"fundingInRealized\"" }`
	case "main.hedgeConfig":
		return "protocol.wire"
	case "main.hedgeFacts":
		return "protocol.WireHedgeTickFacts"
	case "main.hedgeExtras":
		return "protocol.WireHedgeTickExtras"
	case "main.hedgeNum":
		return "protocol.WireNumber"
	case "main.hedgeTranche":
		return "protocol.WireHedgeTranche"
	case "main.hedgeActivationLevel":
		return "protocol.WireHedgeActivationLevel"
	case "main.hedgeLiqTier":
		return "protocol.WireHedgeLiqTier"
	case "main.hedgeChunkCount":
		return "protocol.WireHedgeChunkCount"
	case "main.hedgeClosedSync":
		return "protocol.HedgeClosedSync"
	case "main.hedgePairedTPEmit":
		return "protocol.WireHedgePairedTPEmit"
	}
	if t.Kind() == reflect.Slice {
		return "[]" + hedgeTypeString(t.Elem())
	}
	if t.Kind() == reflect.Ptr {
		return "*" + hedgeTypeString(t.Elem())
	}
	return t.String()
}

// hedgeStructName applies the wire aliases after resolving the declaring type.
func hedgeStructName(structName, request string) string {
	switch structName {
	case "hedgeChunkCount":
		return "WireHedgeChunkCount"
	case "hedgeExtras":
		return "WireHedgeTickExtras"
	}
	return request
}

// hedgeFirstDecodeError finds the first failing member of a rejected request.
// Read members in input order, retaining duplicate keys and the enclosing list.
func hedgeFirstDecodeError(body []byte, schema reflect.Type, fallback error) (error, string) {
	for schema.Kind() == reflect.Pointer {
		schema = schema.Elem()
	}
	isTranche := schema == reflect.TypeFor[hedgeTranche]()
	// WireNumber and other custom scalar decoders own their diagnostics. A
	// tranche is a struct whose decoder only adds explicit-null tracking.
	if !isTranche && reflect.PointerTo(schema).Implements(reflect.TypeFor[json.Unmarshaler]()) {
		return fallback, ""
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	open, err := dec.Token()
	if err != nil {
		return fallback, ""
	}
	object := open == json.Delim('{') && schema.Kind() == reflect.Struct
	array := open == json.Delim('[') && (schema.Kind() == reflect.Array || schema.Kind() == reflect.Slice)
	if !object && !array {
		return fallback, ""
	}
	for dec.More() {
		var name string
		var fieldType reflect.Type
		if object {
			key, err := dec.Token()
			if err != nil {
				break
			}
			field, canonical := requestJSONField(schema, key.(string))
			name, fieldType = canonical, field.Type
		} else {
			fieldType = schema.Elem()
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			break
		}
		if fieldType == nil {
			continue
		}
		err := json.Unmarshal(value, reflect.New(fieldType).Interface())
		if err == nil {
			continue
		}
		err, child := hedgeFirstDecodeError(value, fieldType, err)
		if isTranche {
			// The older decoder reports the list of a malformed row, with
			// the expected type of the value that failed within that row.
			return err, ""
		}
		if name != "" && child != "" {
			return err, name + "." + child
		}
		return err, name + child
	}
	return fallback, ""
}

// hedgeDecodeError rewrites an encoding/json error into the original's wording.
func hedgeDecodeError[T any](body []byte, err error) string {
	request := reflect.TypeFor[T]()
	err, path := hedgeFirstDecodeError(body, request, err)
	var typeErr *json.UnmarshalTypeError
	if !errors.As(err, &typeErr) {
		return err.Error()
	}
	if err != typeErr {
		// WireNumber owns sentinel decoding and supplies its own error prefix.
		prefix := strings.TrimSuffix(err.Error(), typeErr.Error())
		return prefix + requestDecodeError[T](typeErr)
	}
	if path == "" {
		path = typeErr.Field
	}
	owner, field := requestFieldPath(request, typeErr.Struct, path)
	field = strings.Replace(field, ".tranches.", ".tranches.wire.", 1)
	return "json: cannot unmarshal " + typeErr.Value + " into Go struct field " +
		hedgeStructName(owner, request.Name()) + "." + field +
		" of type " + hedgeTypeString(typeErr.Type)
}

// hedgeLoadRequest decodes a tick body and captures fundingInRealized raw.
func hedgeLoadRequest(body []byte, out any) error {
	return json.Unmarshal(body, out)
}

// hedgeCaptureFunding keeps the fundingInRealized bytes as they arrived so the
// reply can distinguish absent from null.
func hedgeCaptureFunding(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return nil
	}
	return raw
}

// ---------------------------------------------------------------------------
// the two ops

func (w *worker) handleHedgeTick(j job) {
	reqID := &j.env.RequestID
	var req HedgeTickRequest
	if err := hedgeLoadRequest(j.body, &req); err != nil {
		w.out.errorFrame(reqID, "malformed_request", "hedgeTick request: "+hedgeDecodeError[HedgeTickRequest](j.body, err))
		return
	}
	if refusal := hedgeFundingRule(j.body, &req.State); refusal != nil {
		w.out.errorFrame(reqID, refusal.Code, "hedgeTick request: "+refusal.Message)
		return
	}
	composed, _, refusal := composeHedgeClosed(j.body, req.ProtocolVersion, &req.State,
		req.ClosedSync)
	if refusal != nil {
		w.out.errorFrame(reqID, refusal.Code, refusal.Message)
		return
	}
	req.State.Closed = composed

	c := &hedgeCtx{st: &req.State, cfg: &req.Config, facts: &req.Facts, extras: &req.Extras,
		price: req.Price.Val, now: req.Now,
		events: []hedgeEvent{}, alerts: []hedgeAlert{}}
	armed, early := c.runPhase1()

	reply := hedgeTickResult{
		ProtocolVersion:     req.ProtocolVersion,
		AlgorithmVersion:    req.AlgorithmVersion,
		RequestID:           req.RequestID,
		Op:                  "hedgeTick",
		MidState:            &req.State,
		MidExtras:           &req.Extras,
		Events:              c.events,
		Alerts:              c.alerts,
		WantsRealizedResync: c.wantsResync,
		Armed:               armed,
		EarlyReturn:         early,
		ClosedSync:          hedgeSyncReply(req.ClosedSync),
	}
	hedgeElideClosed(&req.State, composed, reply.ClosedSync)
	w.out.writeWithFallbackID(reqID, reply)
}

func (w *worker) handleHedgeTickFinish(j job) {
	reqID := &j.env.RequestID
	var req HedgeTickFinishRequest
	if err := hedgeLoadRequest(j.body, &req); err != nil {
		w.out.errorFrame(reqID, "malformed_request",
			"hedgeTickFinish request: "+hedgeDecodeError[HedgeTickFinishRequest](j.body, err))
		return
	}
	if refusal := hedgeFundingRule(j.body, &req.State); refusal != nil {
		w.out.errorFrame(reqID, refusal.Code, "hedgeTickFinish request: "+refusal.Message)
		return
	}
	composed, _, refusal := composeHedgeClosed(j.body, req.ProtocolVersion, &req.State,
		req.ClosedSync)
	if refusal != nil {
		w.out.errorFrame(reqID, refusal.Code, refusal.Message)
		return
	}
	req.State.Closed = composed

	counts := make(map[int64]float64, len(req.ChunkCounts))
	for _, cc := range req.ChunkCounts {
		counts[cc.TrancheID] = cc.Chunks
	}

	c := &hedgeCtx{st: &req.State, cfg: &req.Config, facts: &req.Facts, extras: &req.Extras,
		price: req.Price.Val, now: req.Now,
		events: []hedgeEvent{}, alerts: []hedgeAlert{}}
	c.runPhase2(counts, req.HasStopChunkCountProvider)

	reply := hedgeTickFinishResult{
		ProtocolVersion:     req.ProtocolVersion,
		AlgorithmVersion:    req.AlgorithmVersion,
		RequestID:           req.RequestID,
		Op:                  "hedgeTickFinish",
		NextState:           &req.State,
		NextExtras:          &req.Extras,
		Events:              c.events,
		Alerts:              c.alerts,
		WantsRealizedResync: c.wantsResync,
		ClosedSync:          hedgeSyncReply(req.ClosedSync),
	}
	hedgeElideClosed(&req.State, composed, reply.ClosedSync)
	w.out.writeWithFallbackID(reqID, reply)
}

// hedgeFundingRule reproduces how the state's fundingInRealized is carried: it
// is a number that remembers whether the frame mentioned it at all.
func hedgeFundingRule(body []byte, st *hedgeState) *ErrorFrame {
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(body, &probe); err != nil {
		return nil
	}
	rawState, hasState := probe["state"]
	if !hasState {
		st.FundingInRealized = json.RawMessage("0")
		return nil
	}
	if len(rawState) == 0 || string(rawState) == "null" {
		st.FundingInRealized = nil
		return nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(rawState, &fields); err != nil {
		return nil
	}
	funding, ok := fields["fundingInRealized"]
	if !ok {
		st.FundingInRealized = nil
		st.fundingInRealizedNull = false
		return nil
	}
	if string(funding) == "null" {
		st.FundingInRealized = nil
		st.fundingInRealizedNull = true
		return nil
	}
	st.fundingInRealizedNull = false
	var n hedgeNum
	if err := json.Unmarshal(funding, &n); err != nil {
		return &ErrorFrame{Code: "malformed_request", Message: err.Error()}
	}
	st.FundingInRealized = hedgeCaptureFunding(funding)
	return nil
}
