// Package protocol holds the wire types of the decision core's stdio protocol.
//
// The package is named `protocol` on purpose: encoding/json quotes the Go type
// name in its errors ("... into Go value of type protocol.MessageEnvelope"), and
// the refusal sentences the original emits carry that exact text, so a rebuild
// that wants byte-identical refusals has to use the same package name.
package protocol

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
)

// MessageEnvelope is the routing prefix every request carries
// (ghidra-out/protocol.txt:317-322).
type MessageEnvelope struct {
	Op               string   `json:"op"`
	RequestID        string   `json:"requestId"`
	ProtocolVersion  int      `json:"protocolVersion"`
	AlgorithmVersion int      `json:"algorithmVersion"`
	ExpiresAtMs      *float64 `json:"expiresAtMs"`
}

// Envelope is the wider prefix the result structs echo
// (protocol.Envelope, ghidra-out/protocol.txt:101-110).
type Envelope struct {
	ProtocolVersion  int     `json:"protocolVersion"`
	AlgorithmVersion int     `json:"algorithmVersion"`
	RequestID        string  `json:"requestId"`
	ContextKey       string  `json:"contextKey"`
	BotID            string  `json:"botId"`
	Symbol           string  `json:"symbol"`
	ConfigRevision   string  `json:"configRevision"`
	InputRevision    string  `json:"inputRevision"`
	ObservedAtMs     float64 `json:"observedAtMs"`
}

// WireNumber is the core's nullable number: a JSON number, null, or a
// {"$num": "NaN"|"Infinity"|"-Infinity"} sentinel.
type WireNumber struct {
	Val  float64
	Seen bool
	Null bool
}

func (w *WireNumber) UnmarshalJSON(raw []byte) error {
	if string(raw) == "null" {
		w.Val, w.Seen, w.Null = 0, true, true
		return nil
	}
	if len(raw) > 0 && raw[0] == '{' {
		var obj struct {
			Num string `json:"$num"`
		}
		if err := json.Unmarshal(raw, &obj); err != nil {
			return fmt.Errorf("protocol: WireNumber: %w", err)
		}
		switch obj.Num {
		case "NaN":
			w.Val = math.NaN()
		case "Infinity":
			w.Val = math.Inf(1)
		case "-Infinity":
			w.Val = math.Inf(-1)
		default:
			return fmt.Errorf("protocol: WireNumber: unrecognised $num value %q", obj.Num)
		}
		w.Seen = true
		return nil
	}
	v, err := strconv.ParseFloat(string(raw), 64)
	if err != nil {
		return fmt.Errorf("protocol: WireNumber: %w", err)
	}
	w.Val, w.Seen = v, true
	return nil
}

// WireCandle is the request's candle. There is no open price: the core reads
// high/low/close/volume only (spec/bands.md §2.1).
type WireCandle struct {
	OpenTime float64    `json:"openTime"`
	High     WireNumber `json:"high"`
	Low      WireNumber `json:"low"`
	Close    WireNumber `json:"close"`
	Volume   WireNumber `json:"volume"`
}

// BandsWindowSync is the version-2 delta descriptor.
type BandsWindowSync struct {
	Key    string `json:"key"`
	Base   string `json:"base"`
	Count  int    `json:"count"`
	Digest string `json:"digest"`
}

// OlbBandsRequest is the `bands` body (ghidra-out/protocol.txt:324-334).
type OlbBandsRequest struct {
	MessageEnvelope
	ContextKey     string           `json:"contextKey"`
	BotID          string           `json:"botId"`
	Symbol         string           `json:"symbol"`
	ConfigRevision string           `json:"configRevision"`
	InputRevision  string           `json:"inputRevision"`
	ObservedAtMs   float64          `json:"observedAtMs"`
	Window         *BandsWindowSync `json:"window"`
	Candles        []WireCandle     `json:"candles"`
	Period         float64          `json:"period"`
	LongRisk       float64          `json:"longRisk"`
	ShortRisk      float64          `json:"shortRisk"`
	MinLong        float64          `json:"minLong"`
	MinShort       float64          `json:"minShort"`
}

// Floors is the echoed floor pair.
type Floors struct {
	Long  float64 `json:"long"`
	Short float64 `json:"short"`
}

// OlbBandsResult is the reply, in the original's marshalling order
// (ghidra-out/protocol.txt:336-346).
type OlbBandsResult struct {
	ProtocolVersion              int     `json:"protocolVersion"`
	AlgorithmVersion             int     `json:"algorithmVersion"`
	RequestID                    string  `json:"requestId"`
	ContextKey                   string  `json:"contextKey"`
	BotID                        string  `json:"botId"`
	Symbol                       string  `json:"symbol"`
	ConfigRevision               string  `json:"configRevision"`
	InputRevision                string  `json:"inputRevision"`
	ObservedAtMs                 float64 `json:"observedAtMs"`
	Op                           string  `json:"op"`
	RawLongVWAP                  float64 `json:"rawLongVWAP"`
	RawShortVWAP                 float64 `json:"rawShortVWAP"`
	LongVWAP                     float64 `json:"longVWAP"`
	ShortVWAP                    float64 `json:"shortVWAP"`
	LastLongVWAPUpdateTimestamp  float64 `json:"lastLongVWAPUpdateTimestamp"`
	LastShortVWAPUpdateTimestamp float64 `json:"lastShortVWAPUpdateTimestamp"`
	Floors                       Floors  `json:"floors"`
	WindowCached                 *bool   `json:"windowCached,omitempty"`
}
