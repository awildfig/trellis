package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"testing"
)

func TestHedgeMainAccountingPrefersKnownExchangeFacts(t *testing.T) {
	st := hedgeState{}
	st.Main = hedgeMain{Exists: true, Side: "long", Base: *hptr(2), Entry: *hptr(100)}
	st.Tranches = []hedgeTranche{{Base: *hptr(1), Entry: *hptr(96)}}
	cfg := hedgeConfig{PairedTP: *hptr(1)}
	tests := []struct {
		name              string
		base, entry       hedgeNum
		pnl, basis, price float64
	}{
		{"missing and null fall back to tracked terms", hedgeNum{}, hedgeNum{Seen: true, Null: true}, 0, 200, 106},
		{"known base and null entry resolve independently", *hptr(3), hedgeNum{Seen: true, Null: true}, 4, 300, 103.5},
		{"known terms override tracked values", *hptr(3), *hptr(98), 10, 294, 100.47},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			facts := hedgeFacts{MainExchangeBase: tt.base, MainExchangeEntry: tt.entry}
			c := hedgeCtx{st: &st, cfg: &cfg, facts: &facts, price: 104}
			if got := c.combinedTerms(); got != tt.pnl {
				t.Errorf("combined PnL = %v, want %v", got, tt.pnl)
			}
			if got := c.pairedTPDenominatorBasis(); got != tt.basis {
				t.Errorf("notional basis = %v, want %v", got, tt.basis)
			}
			status, price, _ := c.computePairedTP()
			if status != "solved" || math.Abs(price-tt.price) > 1e-9 {
				t.Errorf("paired target = %s %v, want solved %v", status, price, tt.price)
			}
		})
	}
}

func TestHedgeRealizedAccountingDistinguishesNullFromZero(t *testing.T) {
	st := hedgeState{}
	st.AccruedRealizedPnL, st.AccruedFees, st.AccruedFunding = *hptr(5), *hptr(1), *hptr(0.5)
	tests := []struct {
		name string
		fact hedgeNum
		want float64
	}{
		{"absent uses accruals", hedgeNum{}, 4.5},
		{"null uses accruals", hedgeNum{Seen: true, Null: true}, 4.5},
		{"known zero overrides accruals", *hptr(0), 0},
		{"known realized amount overrides accruals", *hptr(5), 5},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := hedgeCtx{st: &st, facts: &hedgeFacts{BybitCumRealisedPnL: tt.fact}}
			if got := c.cycleRealized(); got != tt.want {
				t.Fatalf("cycle realized PnL = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestHedgeCyclePeaksPreserveFiniteState(t *testing.T) {
	tests := []struct {
		name        string
		base, entry float64
		prior       [3]float64
		first       [3]float64
		next        [3]float64
	}{
		{"overflowing hedge ratio", 1e-310, 100, [3]float64{50, 3, 9}, [3]float64{50, 3, 9}, [3]float64{50, 3, 9}},
		{"infinite main base", math.Inf(1), 100, [3]float64{50, 3, 9}, [3]float64{50, 3, 9}, [3]float64{50, 3, 9}},
		{"overflowing adverse excursion", 2, 1e-310, [3]float64{50, 3, 9}, [3]float64{50, 3, 9}, [3]float64{50, 3, 9}},
		{"repair stored peaks", 2, 100, [3]float64{math.NaN(), math.Inf(1), math.Inf(-1)}, [3]float64{25, 2, 5}, [3]float64{25, 2, 5}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			st := hedgeState{}
			st.Main = hedgeMain{Exists: true, Side: "short", Base: *hptr(tt.base), Entry: *hptr(tt.entry)}
			st.Tranches = []hedgeTranche{{Base: *hptr(0.5), Entry: *hptr(105)}}
			st.CycleMaxHedgeRatioPct = hptr(tt.prior[0])
			st.CycleMainBasePeak = hptr(tt.prior[1])
			st.CycleMaxAdverseExcursionPct = hptr(tt.prior[2])
			facts := hedgeFacts{MainExchangeBase: *hptr(1), MainExchangeEntry: *hptr(100)}
			c := hedgeCtx{st: &st, facts: &facts, price: 105}
			check := func(want [3]float64) {
				t.Helper()
				got := [3]float64{
					hval(st.CycleMaxHedgeRatioPct),
					hval(st.CycleMainBasePeak),
					hval(st.CycleMaxAdverseExcursionPct),
				}
				if got != want {
					t.Errorf("cycle ratio, base and excursion peaks = %v, want %v", got, want)
				}
			}
			c.updateCycleStats()
			check(tt.first)
			st.Main.Base, st.Main.Entry = *hptr(2), *hptr(100)
			c.updateCycleStats()
			check(tt.next)
		})
	}
}

func TestHedgePairedExitUsesOneMainPosition(t *testing.T) {
	roundTrip := func(t *testing.T, body []byte) []byte {
		t.Helper()
		var in, out bytes.Buffer
		var header [4]byte
		binary.BigEndian.PutUint32(header[:], uint32(len(body)))
		in.Write(header[:])
		in.Write(body)
		w := worker{out: &writer{w: &out}, opts: options{workers: 1, deadlineMs: 5000}}
		w.serve(&in, nil)
		if out.Len() < len(header) || int(binary.BigEndian.Uint32(out.Bytes())) != out.Len()-len(header) {
			t.Fatalf("invalid reply: %q", out.Bytes())
		}
		return out.Bytes()[len(header):]
	}
	tests := []struct {
		name, side, denominator string
		mark, realized          float64
		hedgeFacts              string
		wantClose               bool
	}{
		{"long below target", "long", "main_only", 95, 1.5, "", false},
		{"short below target with combined basis", "short", "combined", 105, 2, "", false},
		{"long above target", "long", "main_only", 95, 6.5, "", true},
		{"indeterminate return", "long", "main_only", 95, 6.5,
			`,"hedgeExchangeBase":0.5,"hedgeExchangeEntry":{"$num":"NaN"}`, false},
		{"positive infinite return", "long", "main_only", 95, 6.5,
			`,"hedgeExchangeBase":0.5,"hedgeExchangeEntry":{"$num":"Infinity"}`, false},
		{"negative infinite return", "long", "main_only", 95, 6.5,
			`,"hedgeExchangeBase":0.5,"hedgeExchangeEntry":{"$num":"-Infinity"}`, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// The main is absent in tracked state and present in venue facts.
			// The hedge entry equals the mark, so the main accounts for all
			// unrealized PnL when there is no exchange hedge override.
			const request = `{"protocolVersion":1,"algorithmVersion":1,"requestId":"tick","op":"hedgeTick",
				"state":{"main":{"side":%q,"base":0,"entry":100,"exists":false},
					"tranches":[{"id":1,"entry":%g,"base":0.5,"status":"armed",
						"stopPrice":94,"originalStopPrice":94,"slotLocation":"exchange"}],
					"closed":[],"fundingInRealized":0},
				"config":{"pairedTP":1,"pairedTPDenominator":%q,"exchangeSlots":3},
				"facts":{"mainExchangeBase":1,"mainExchangeEntry":100,"bybitCumRealisedPnL":%g%s},
				"extras":{},"price":%g,"now":1700000001000}`
			body := []byte(fmt.Sprintf(request, tt.side, tt.mark, tt.denominator, tt.realized, tt.hedgeFacts, tt.mark))
			var start map[string]json.RawMessage
			if err := json.Unmarshal(body, &start); err != nil {
				t.Fatal(err)
			}
			var mid struct {
				State  json.RawMessage `json:"midState"`
				Extras json.RawMessage `json:"midExtras"`
			}
			reply := roundTrip(t, body)
			if err := json.Unmarshal(reply, &mid); err != nil || len(mid.State) == 0 || len(mid.Extras) == 0 {
				t.Fatalf("invalid phase-one reply: %s (%v)", reply, err)
			}
			start["op"] = json.RawMessage(`"hedgeTickFinish"`)
			start["requestId"] = json.RawMessage(`"finish"`)
			start["state"], start["extras"] = mid.State, mid.Extras
			body, err := json.Marshal(start)
			if err != nil {
				t.Fatal(err)
			}
			reply = roundTrip(t, body)
			var finish struct {
				NextState *hedgeState `json:"nextState"`
				Events    []struct {
					Type string `json:"type"`
				} `json:"events"`
			}
			if err := json.Unmarshal(reply, &finish); err != nil || finish.NextState == nil {
				t.Fatalf("invalid phase-two reply: %s (%v)", reply, err)
			}
			tranches, closed := 1, 0
			if tt.wantClose {
				tranches, closed = 0, 1
			}
			closeEvents := 0
			for _, event := range finish.Events {
				if event.Type == "close_tranche" {
					closeEvents++
				}
			}
			if closeEvents != closed {
				t.Fatalf("got %d close events, want %d", closeEvents, closed)
			}
			if state := finish.NextState; state.PairedClosed != tt.wantClose ||
				len(state.Tranches) != tranches || len(state.Closed) != closed {
				t.Fatalf("paired close = %t with %d active and %d closed, want %t with %d active and %d closed",
					state.PairedClosed, len(state.Tranches), len(state.Closed), tt.wantClose, tranches, closed)
			}
		})
	}
}

func TestHedgePairedUnreachableLogEncodes(t *testing.T) {
	state := &hedgeState{}
	state.Main = hedgeMain{Exists: true, Side: "long", Base: *hptr(1), Entry: *hptr(100)}
	state.Tranches = []hedgeTranche{{Base: *hptr(0.5), Entry: *hptr(95)}}
	c := hedgeCtx{
		st:     state,
		cfg:    &hedgeConfig{PairedTP: *hptr(1)},
		facts:  &hedgeFacts{HedgeExchangeBase: *hptr(0.5), HedgeExchangeEntry: *hptr(math.NaN())},
		extras: &hedgeExtras{},
	}
	if target, _ := c.computePairedTpWithEffects(); target != nil || !c.extras.PtpUnreachable {
		t.Fatalf("invalid facts published target %v, unreachable = %t", target, c.extras.PtpUnreachable)
	}
	if len(c.events) != 1 {
		t.Fatalf("got %d events, want one diagnostic", len(c.events))
	}
	body, err := json.Marshal(c.events[0])
	if err != nil {
		t.Fatalf("encode solver diagnostic: %v", err)
	}
	var event struct {
		Data map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(body, &event); err != nil {
		t.Fatal(err)
	}
	if string(event.Data["hEntry"]) != "null" || string(event.Data["result"]) != "null" ||
		string(event.Data["h"]) != "0.5" {
		t.Fatalf("unexpected diagnostic: %s", body)
	}
}
