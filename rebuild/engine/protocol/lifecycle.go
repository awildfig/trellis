// Package protocol: the `lifecycle.tick.decision` wire types.
//
// This file holds the op's wire types: the request, its six phase
// fact blocks, and the rung/context shapes the shared deal engine receives
// every tick.
//
// The type *names* are load-bearing: encoding/json quotes them in its decode
// errors ("... into Go struct field WireLifecycleStopTouchFacts.stopTouch.isOpen
// of type bool"), so stable refusals need stable names, kept in a package
// called `protocol`.
package protocol

// LifecycleTickEnvelope is the routing prefix the lifecycle op embeds.
type LifecycleTickEnvelope struct {
	ProtocolVersion  int    `json:"protocolVersion"`
	AlgorithmVersion int    `json:"algorithmVersion"`
	RequestID        string `json:"requestId"`
}

// WireLifecycleTrailState is the trailing-TP state the pre-TP phase sends and
// returns.
type WireLifecycleTrailState struct {
	ArmedAt WireNumber `json:"armedAt"`
	Best    WireNumber `json:"best"`
	Stop    WireNumber `json:"stop"`
}

// WireLifecyclePreTpFacts is the `preTp` block.
type WireLifecyclePreTpFacts struct {
	IsOpen             bool                     `json:"isOpen"`
	HedgeOpen          bool                     `json:"hedgeOpen"`
	Side               string                   `json:"side"`
	Price              WireNumber               `json:"price"`
	LadderMode         bool                     `json:"ladderMode"`
	Now                WireNumber               `json:"now"`
	TrailActive        bool                     `json:"trailActive"`
	TrailAvgEntry      WireNumber               `json:"trailAvgEntry"`
	TrailActivationPct WireNumber               `json:"trailActivationPct"`
	TrailPct           WireNumber               `json:"trailPct"`
	TrailCurrent       *WireLifecycleTrailState `json:"trailCurrent"`
}

// WireLifecycleStopTouchFacts is the `stopTouch` block.
type WireLifecycleStopTouchFacts struct {
	IsOpen          bool        `json:"isOpen"`
	HedgeOpen       bool        `json:"hedgeOpen"`
	Side            string      `json:"side"`
	Price           WireNumber  `json:"price"`
	StopLadderArmed bool        `json:"stopLadderArmed"`
	StopPrice       *WireNumber `json:"stopPrice"`
	StopIsTrail     bool        `json:"stopIsTrail"`
}

// WireLifecycleMonitorTouchFacts is the `monitorTouch` block.
type WireLifecycleMonitorTouchFacts struct {
	IsOpen         bool       `json:"isOpen"`
	HedgeOpen      bool       `json:"hedgeOpen"`
	Side           string     `json:"side"`
	Price          WireNumber `json:"price"`
	AvgEntry       WireNumber `json:"avgEntry"`
	EffectiveTpPct WireNumber `json:"effectiveTpPct"`
}

// WireLifecycleDcaAdmissionFacts is the `dcaAdmission` block.
type WireLifecycleDcaAdmissionFacts struct {
	DcaAllowed *bool `json:"dcaAllowed"`
}

// WireLifecycleDcaRung is one resolved ladder rung.
type WireLifecycleDcaRung struct {
	Kind                 string      `json:"kind"`
	DistancePct          *WireNumber `json:"distancePct"`
	AtrMult              *WireNumber `json:"atrMult"`
	DelayFromOpenMs      *WireNumber `json:"delayFromOpenMs"`
	MinDistancePct       *WireNumber `json:"minDistancePct"`
	SkipIfHedgePctOfMain *WireNumber `json:"skipIfHedgePctOfMain"`
	Size                 *WireNumber `json:"size"`
}

// WireLifecycleTimedRungContext is the deal context the timed-rung decision
// reads.
type WireLifecycleTimedRungContext struct {
	Now                WireNumber  `json:"now"`
	OpenedAt           WireNumber  `json:"openedAt"`
	AvgEntry           WireNumber  `json:"avgEntry"`
	Price              WireNumber  `json:"price"`
	Side               string      `json:"side"`
	HedgeNotionalState string      `json:"hedgeNotionalState"`
	HedgeNotionalValue *WireNumber `json:"hedgeNotionalValue"`
	MainNotional       WireNumber  `json:"mainNotional"`
}

// WireLifecycleTimedRungFacts is the `timedRung` block.
type WireLifecycleTimedRungFacts struct {
	ResolvedRungs       []WireLifecycleDcaRung        `json:"resolvedRungs"`
	FiredTimedRungs     []int                         `json:"firedTimedRungs"`
	FilledSos           WireNumber                    `json:"filledSos"`
	LadderFirstDcaUsd   WireNumber                    `json:"ladderFirstDcaUsd"`
	LadderDcaMultiplier WireNumber                    `json:"ladderDcaMultiplier"`
	Ctx                 WireLifecycleTimedRungContext `json:"ctx"`
}

// WireLifecycleMarketFallbackFacts is the `marketFallback` block.
type WireLifecycleMarketFallbackFacts struct {
	Side                 string      `json:"side"`
	Price                WireNumber  `json:"price"`
	NextLevelTargetPrice *WireNumber `json:"nextLevelTargetPrice"`
}

// LifecycleTickDecisionRequest is the op's body.
type LifecycleTickDecisionRequest struct {
	LifecycleTickEnvelope
	ExpiresAtMs    *float64                          `json:"expiresAtMs"`
	Op             string                            `json:"op"`
	Phase          string                            `json:"phase"`
	PreTp          *WireLifecyclePreTpFacts          `json:"preTp"`
	StopTouch      *WireLifecycleStopTouchFacts      `json:"stopTouch"`
	MonitorTouch   *WireLifecycleMonitorTouchFacts   `json:"monitorTouch"`
	DcaAdmission   *WireLifecycleDcaAdmissionFacts   `json:"dcaAdmission"`
	TimedRung      *WireLifecycleTimedRungFacts      `json:"timedRung"`
	MarketFallback *WireLifecycleMarketFallbackFacts `json:"marketFallback"`
}
