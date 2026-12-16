package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"testing"
)

func TestBandsDecodeRefusals(t *testing.T) {
	const openTimeError = "json: cannot unmarshal object into Go struct field WireCandle.candles.openTime of type float64"
	const periodError = "json: cannot unmarshal string into Go struct field OlbBandsRequest.period of type float64"
	const requestStart = `{"algorithmVersion":1,"requestId":"test","op":"bands",`
	const v1 = requestStart + `"protocolVersion":1,`
	const v2 = requestStart + `"protocolVersion":2,`
	const malformedJSON = `{"op":"bands"`
	cases := []struct {
		name, request, message string
	}{
		{"invalid candle time", v1 + `"candles":[{"openTime":{"$num":"NaN"}}]}`, openTimeError},
		{"later invalid candle time", v1 + `"candles":[{"openTime":1},{"openTime":{"$num":"NaN"}}]}`, openTimeError},
		{"v2 folded string timestamp", v2 + `"CANDLES":[{"OPENTIME":"x"}]}`,
			"json: cannot unmarshal string into Go struct field WireCandle.candles.openTime of type float64"},
		{"invalid period", v1 + `"period":"3"}`, periodError},
		{"period error before timestamp", v1 + `"period":"3","candles":[{"openTime":{}}]}`, periodError},
		{"timestamp error before period", v1 + `"candles":[{"openTime":{}}],"period":"3"}`, openTimeError},
		{"invalid candles", v1 + `"candles":{}}`,
			"json: cannot unmarshal object into Go struct field OlbBandsRequest.candles of type []protocol.WireCandle"},
		{"wire number string", v1 + `"candles":[{"high":"x"}]}`,
			`protocol: WireNumber: strconv.ParseFloat: parsing "\"x\"": invalid syntax`},
		{"wire number numeric sentinel", v1 + `"candles":[{"high":{"$num":5}}]}`,
			"protocol: WireNumber: json: cannot unmarshal number into Go struct field .$num of type string"},
		{"wire number boolean sentinel", v1 + `"candles":[{"high":{"$num":false}}]}`,
			"protocol: WireNumber: json: cannot unmarshal bool into Go struct field .$num of type string"},
		{"wire number sentinel value", v1 + `"candles":[{"high":{"$num":"unknown"}}]}`,
			`protocol: WireNumber: unrecognised $num value "unknown"`},
		{"invalid envelope JSON", malformedJSON, "request is not valid JSON: unexpected end of JSON input"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			requestID := "test"
			want := ErrorFrame{Kind: "error", RequestID: &requestID, Code: "malformed_request", Message: "bands request: " + tc.message}
			if tc.request == malformedJSON {
				want.RequestID = nil
				want.Message = tc.message
			}
			var in, out bytes.Buffer
			if err := binary.Write(&in, binary.BigEndian, uint32(len(tc.request))); err != nil {
				t.Fatal(err)
			}
			in.WriteString(tc.request)
			w := worker{out: &writer{w: &out}, opts: options{workers: 1, deadlineMs: 5000}}
			w.serve(&in, nil)

			var length uint32
			if err := binary.Read(&out, binary.BigEndian, &length); err != nil || int(length) != out.Len() {
				t.Fatalf("invalid reply frame length %d for %d bytes (%v)", length, out.Len(), err)
			}
			wantBody, err := json.Marshal(want)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(out.Bytes(), wantBody) {
				t.Fatalf("got %s, want %s", out.Bytes(), wantBody)
			}
		})
	}
}
