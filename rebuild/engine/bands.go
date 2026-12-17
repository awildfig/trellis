package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"

	"currentsengine/protocol"
)

// Circle-free aliases keep the math readable while the wire types live in the
// protocol package (the package name is load-bearing for json's error text).
type (
	WireCandle      = protocol.WireCandle
	WireNumber      = protocol.WireNumber
	BandsWindowSync = protocol.BandsWindowSync
	OlbBandsRequest = protocol.OlbBandsRequest
	OlbBandsResult  = protocol.OlbBandsResult
	MessageEnvelope = protocol.MessageEnvelope
	Floors          = protocol.Floors
)

const (
	// bandEpsilon is the additive epsilon on every band (0x617fe8).
	bandEpsilon = 1e-4
	// vwapSumVolumeFloor is the "sumVolume < 0.01/close ⇒ 0" constant (0x617e58).
	vwapSumVolumeFloor = 0.01
	// typicalDivisor is the (h+l+c)/3 divisor (0x617f90).
	typicalDivisor = 3.0
	// sentinel is the "no band computed" value (0x617db8).
	sentinel = 1.0
	// windowPrefix is the version-2 digest domain separator.
	windowPrefix = "cd-bands-window/1\n"
	// maxCachedWindows / maxCachedCandles bound the delta cache. The original
	// uses a byte-budgeted LRU whose exact limits were not probed (spec §10).
	maxCachedWindows = 64
	maxCachedCandles = 4096
)

// optCandle is optimizer.Candle: the series the math actually consumes.
type optCandle struct {
	OpenTime float64
	High     float64
	Low      float64
	Close    float64
	Volume   float64
}

type cachedWindow struct {
	candles []optCandle
	digest  string
	seq     uint64
}

// handleBands runs the op: resolve the candle window, compute, reply.
func (w *worker) handleBands(j job) {
	reqID := &j.env.RequestID
	var req OlbBandsRequest
	if err := json.Unmarshal(j.body, &req); err != nil {
		message := err.Error()
		// The decoder may include a slice index in the candle timestamp path.
		// Only adapt that direct error so WireNumber's wrapped errors stay intact.
		if typeErr, ok := err.(*json.UnmarshalTypeError); ok {
			path := strings.Split(typeErr.Field, ".")
			if len(path) >= 2 && strings.EqualFold(path[0], "candles") && strings.EqualFold(path[len(path)-1], "openTime") {
				message = requestDecodeError[OlbBandsRequest](typeErr)
			}
		}
		w.out.errorFrame(reqID, "malformed_request", "bands request: "+message)
		return
	}

	candles, cached, refusal := w.composeWindow(&req)
	if refusal != nil {
		w.out.errorFrame(reqID, refusal.Code, refusal.Message)
		return
	}

	series := make([]optCandle, len(candles))
	for i, c := range candles {
		series[i] = optCandle{
			OpenTime: c.OpenTime,
			High:     c.High.Val,
			Low:      c.Low.Val,
			Close:    c.Close.Val,
			Volume:   c.Volume.Val,
		}
	}

	rawLong, rawShort, tsLong, tsShort, msg := optimize(series, req.Period, req.LongRisk, req.ShortRisk)
	if msg != "" {
		w.out.errorFrame(reqID, "computation_failed", msg)
		return
	}

	w.out.write(OlbBandsResult{
		ProtocolVersion:              req.ProtocolVersion,
		AlgorithmVersion:             req.AlgorithmVersion,
		RequestID:                    req.RequestID,
		ContextKey:                   req.ContextKey,
		BotID:                        req.BotID,
		Symbol:                       req.Symbol,
		ConfigRevision:               req.ConfigRevision,
		InputRevision:                req.InputRevision,
		ObservedAtMs:                 req.ObservedAtMs,
		Op:                           "bands",
		RawLongVWAP:                  rawLong,
		RawShortVWAP:                 rawShort,
		LongVWAP:                     math.Max(rawLong, req.MinLong),
		ShortVWAP:                    math.Max(rawShort, req.MinShort),
		LastLongVWAPUpdateTimestamp:  tsLong,
		LastShortVWAPUpdateTimestamp: tsShort,
		Floors:                       Floors{Long: req.MinLong, Short: req.MinShort},
		WindowCached:                 cached,
	})
}

// composeWindow applies the version-2 delta rules and returns the series to
// compute over, or the refusal (spec/bands.md §6).
func (w *worker) composeWindow(req *OlbBandsRequest) ([]WireCandle, *bool, *ErrorFrame) {
	if req.ProtocolVersion != 2 {
		if req.Window != nil {
			return nil, nil, &ErrorFrame{Code: "malformed_request",
				Message: "window is valid only on a version-2 frame"}
		}
		return req.Candles, nil, nil
	}

	win := req.Window
	if win == nil || !validWindow(win) {
		return nil, nil, &ErrorFrame{Code: "malformed_request",
			Message: "a version-2 bands frame needs a valid window {key, base, count, digest}"}
	}

	if win.Base == "" {
		if win.Count != len(req.Candles) {
			return nil, nil, &ErrorFrame{Code: "malformed_request",
				Message: "a full version-2 bands frame must carry exactly count candles"}
		}
		if digestCandles(req.Candles) != win.Digest {
			return nil, nil, &ErrorFrame{Code: "malformed_request",
				Message: "window digest does not match the frame's own candles"}
		}
		cached := w.putWindow(win.Key, req.Candles, win.Digest)
		return req.Candles, &cached, nil
	}

	held := w.getWindow(win.Key)
	if held == nil || held.digest != win.Base {
		return nil, nil, &ErrorFrame{Code: "resync_required",
			Message: "the candle window this frame extends is not held by this worker"}
	}
	merged := make([]WireCandle, 0, len(held.candles)+len(req.Candles))
	for _, c := range held.candles {
		merged = append(merged, wireFromOpt(c))
	}
	merged = append(merged, req.Candles...)
	if len(merged) < win.Count || digestCandles(merged) != win.Digest {
		w.dropWindow(win.Key)
		return nil, nil, &ErrorFrame{Code: "resync_required",
			Message: "the composed candle window does not match the frame's digest"}
	}
	cached := w.putWindow(win.Key, merged, win.Digest)
	return merged, &cached, nil
}

// validWindow mirrors composeBandsWindow's validation: key 1..256 bytes with no
// character rule, count >= 1, digest 64 lowercase hex, base empty or 64
// lowercase hex (ghidra-out/protocol.txt:1403-1472, probes in spec §6).
func validWindow(w *BandsWindowSync) bool {
	if len(w.Key) < 1 || len(w.Key) > 256 {
		return false
	}
	if w.Count < 1 {
		return false
	}
	if !isLowerHex(w.Digest, 64) {
		return false
	}
	if w.Base != "" && !isLowerHex(w.Base, 64) {
		return false
	}
	return true
}

func isLowerHex(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// digestCandles is protocol.bandsWindowDigest: sha256 over the domain prefix and
// the five columns as little-endian float64s (generated/server.deob.js:8583).
func digestCandles(cs []WireCandle) string {
	h := sha256.New()
	h.Write([]byte(windowPrefix))
	var buf [8]byte
	cols := [5]func(WireCandle) float64{
		func(c WireCandle) float64 { return c.OpenTime },
		func(c WireCandle) float64 { return c.High.Val },
		func(c WireCandle) float64 { return c.Low.Val },
		func(c WireCandle) float64 { return c.Close.Val },
		func(c WireCandle) float64 { return c.Volume.Val },
	}
	for _, col := range cols {
		for _, c := range cs {
			binary.LittleEndian.PutUint64(buf[:], math.Float64bits(col(c)))
			h.Write(buf[:])
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func wireFromOpt(c optCandle) WireCandle {
	return WireCandle{
		OpenTime: c.OpenTime,
		High:     WireNumber{Val: c.High, Seen: true},
		Low:      WireNumber{Val: c.Low, Seen: true},
		Close:    WireNumber{Val: c.Close, Seen: true},
		Volume:   WireNumber{Val: c.Volume, Seen: true},
	}
}

func (w *worker) getWindow(key string) *cachedWindow {
	w.winMu.Lock()
	defer w.winMu.Unlock()
	return w.windows[key]
}

func (w *worker) dropWindow(key string) {
	w.winMu.Lock()
	defer w.winMu.Unlock()
	delete(w.windows, key)
}

func (w *worker) putWindow(key string, cs []WireCandle, digest string) bool {
	series := make([]optCandle, len(cs))
	for i, c := range cs {
		series[i] = optCandle{
			OpenTime: c.OpenTime, High: c.High.Val, Low: c.Low.Val,
			Close: c.Close.Val, Volume: c.Volume.Val,
		}
	}
	w.winMu.Lock()
	defer w.winMu.Unlock()
	if len(series) > maxCachedCandles {
		delete(w.windows, key)
		return false
	}
	if w.windows[key] == nil && len(w.windows) >= maxCachedWindows {
		var oldestKey string
		oldestSeq := ^uint64(0)
		for k, v := range w.windows {
			if v.seq < oldestSeq {
				oldestSeq, oldestKey = v.seq, k
			}
		}
		delete(w.windows, oldestKey)
	}
	w.seq++
	w.windows[key] = &cachedWindow{candles: series, digest: digest, seq: w.seq}
	return true
}

// max1 is max(1, trunc(v)) — the shape every period/risk argument is normalised
// with, including its NaN and ±Inf behaviour.
func max1(v float64) float64 {
	return math.Max(1, math.Trunc(v))
}

// rollingVWAP is optimizer.CalculateRollingVWAP (ghidra-out/optimizer.txt:27-111).
// x must already be max1(period).
func rollingVWAP(candles []optCandle, x float64) []float64 {
	n := len(candles)
	out := make([]float64, n)
	xi := int(x)
	var sumVolume, sumPV float64
	for i := 0; i < n; i++ {
		c := candles[i]
		sumVolume += c.Volume
		sumPV += (c.Low + c.High + c.Close) * c.Volume / typicalDivisor
		if x <= float64(i) {
			j := i - xi
			p := candles[j]
			sumVolume -= p.Volume
			sumPV -= (p.Low + p.High + p.Close) * p.Volume / typicalDivisor
		}
		if sumVolume < vwapSumVolumeFloor/c.Close {
			sumVolume = 0
		}
		if sumPV < bandEpsilon {
			sumPV = 0
		}
		if sumPV == 0 || sumVolume == 0 {
			out[i] = c.Close
		} else {
			out[i] = sumPV / sumVolume
		}
	}
	return out
}

// optimize is optimizer.OptimizeVWAP (ghidra-out/optimizer.txt:115-333; the
// instruction audit that settled the loop shapes is
// ghidra-out/asm-optimizervwap.txt:116-305).
//
// It returns the two band fractions, the two timestamps, and — when the series is
// too short for the period — the refusal sentence.
func optimize(candles []optCandle, period, longRisk, shortRisk float64) (float64, float64, float64, float64, string) {
	n := len(candles)
	x := max1(period)
	if x > float64(n) {
		return 0, 0, 0, 0, fmt.Sprintf(
			"Not enough candles to optimize. Period is %s while size is %d",
			formatJSNumber(x), n)
	}
	vw := rollingVWAP(candles, x)
	threshShort := max1(shortRisk)
	threshLong := max1(longRisk)

	// ---- short pass: highs, running minimum of high/vwap, starts at i >= x.
	bias := 0.0
	count := 0
	bestTime := 0.0
	for i := 0; i < n; i++ {
		if x > float64(i) {
			continue
		}
		if !(candles[i].High > (1+bias)*vw[i]) {
			count = 0
			continue
		}
		count++
		if float64(count) <= threshShort {
			continue
		}
		best := math.MaxFloat64
		bidx := 0
		var t float64
		for j := i - count + 1; j <= i; j++ {
			r := candles[j].High / vw[j]
			if r < best {
				best, bidx, t = r, j, candles[j].OpenTime
			}
		}
		bias = (best - 1) + bandEpsilon
		count = i - bidx
		bestTime = t
	}
	if !(bias > 0) {
		bias = sentinel
	}
	rawShort, tsShort := bias, bestTime

	// ---- long pass: lows, running maximum of low/vwap, no start guard.
	bias = 0
	count = 0
	bestTime = 0
	for i := 0; i < n; i++ {
		if !((1-bias)*vw[i] > candles[i].Low) {
			count = 0
			continue
		}
		count++
		if float64(count) <= threshLong {
			continue
		}
		best := 0.0
		bidx := 0
		var t float64
		for j := i - count + 1; j <= i; j++ {
			r := candles[j].Low / vw[j]
			if r > best {
				best, bidx, t = r, j, candles[j].OpenTime
			}
		}
		bias = (1 - best) + bandEpsilon
		count = i - bidx
		bestTime = t
	}
	if !(bias > 0) {
		bias = sentinel
	}
	rawLong, tsLong := bias, bestTime

	return rawLong, rawShort, tsLong, tsShort, ""
}

// formatJSNumber is optimizer.formatJSNumber: the JS-ish rendering used in the
// one error sentence the optimizer can raise (ghidra-out/optimizer.txt:337-383).
func formatJSNumber(v float64) string {
	switch {
	case math.IsNaN(v):
		return "NaN"
	case math.IsInf(v, 1):
		return "Infinity"
	case math.IsInf(v, -1):
		return "-Infinity"
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}
