package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"testing"
)

func TestEntryDecodeRefusals(t *testing.T) {
	tests := []struct {
		name, op, fields, message string
	}{
		{"trigger nested band", "trigger", `"band":{"ready":"true"}`,
			"json: cannot unmarshal string into Go struct field OlbTriggerBandFacts.band.ready of type bool"},
		{"trigger nested threshold", "trigger", `"liqSizeThreshold":{"usd":{}}`,
			"json: cannot unmarshal object into Go struct field LiqSizeThreshold.liqSizeThreshold.usd of type float64"},
		{"trigger whole band", "trigger", `"band":[]`,
			"json: cannot unmarshal array into Go struct field OlbTriggerRequest.band of type protocol.OlbTriggerBandFacts"},
		{"trigger direct field", "trigger", `"side":1`,
			"json: cannot unmarshal number into Go struct field OlbTriggerRequest.side of type string"},
		{"trigger embedded envelope", "trigger", `"contextKey":1`,
			"json: cannot unmarshal number into Go struct field OlbTriggerRequest.Envelope.contextKey of type string"},
		{"liqEntry print", "liqEntry", `"liq":{"src":1}`,
			"json: cannot unmarshal number into Go struct field LiqEntryWireLiqPrintFacts.liq.src of type string"},
		{"liqEntry entry", "liqEntry", `"entry":{"sidePref":1}`,
			"json: cannot unmarshal number into Go struct field LiqEntryWireBandFacts.entry.sidePref of type string"},
		{"liqEntry whole market", "liqEntry", `"market":[]`,
			"json: cannot unmarshal array into Go struct field LiqEntryWireRequest.market of type protocol.LiqEntryWireMarketFacts"},
		{"liqEntry whole nested threshold", "liqEntry", `"liqSize":{"threshold":1}`,
			"json: cannot unmarshal number into Go struct field LiqEntryWireSizeFacts.liqSize.threshold of type protocol.LiqEntryWireSizeThreshold"},
		{"liqEntry nested threshold field", "liqEntry", `"liqSize":{"threshold":{"count":3.7}}`,
			"json: cannot unmarshal number 3.7 into Go struct field LiqEntryWireSizeThreshold.liqSize.threshold.count of type int"},
		{"liqEntry direct envelope", "liqEntry", `"contextKey":1`,
			"json: cannot unmarshal number into Go struct field LiqEntryWireRequest.contextKey of type string"},
		{"trigger folded band and leaf", "trigger", `"BAND":{"READY":9}`,
			"json: cannot unmarshal number into Go struct field OlbTriggerBandFacts.band.ready of type bool"},
		{"trigger folded band", "trigger", `"BAND":{"ready":9}`,
			"json: cannot unmarshal number into Go struct field OlbTriggerBandFacts.band.ready of type bool"},
		{"trigger folded leaf", "trigger", `"band":{"READY":9}`,
			"json: cannot unmarshal number into Go struct field OlbTriggerBandFacts.band.ready of type bool"},
		{"trigger folded envelope", "trigger", `"CONTEXTKEY":9`,
			"json: cannot unmarshal number into Go struct field OlbTriggerRequest.Envelope.contextKey of type string"},
		{"trigger unicode-folded envelope", "trigger", `"CONTEXT\u212aEY":9`,
			"json: cannot unmarshal number into Go struct field OlbTriggerRequest.Envelope.contextKey of type string"},
		{"trigger folded direct field", "trigger", `"SIDE":9`,
			"json: cannot unmarshal number into Go struct field OlbTriggerRequest.side of type string"},
		{"liqEntry folded market", "liqEntry", `"MARKET":[]`,
			"json: cannot unmarshal array into Go struct field LiqEntryWireRequest.market of type protocol.LiqEntryWireMarketFacts"},
		{"liqEntry folded threshold field", "liqEntry", `"LIQSIZE":{"THRESHOLD":{"COUNT":7.25}}`,
			"json: cannot unmarshal number 7.25 into Go struct field LiqEntryWireSizeThreshold.liqSize.threshold.count of type int"},
		{"liqEntry folded numeric sentinel", "liqEntry", `"LIQ":{"SIZEUSD":{"$NUM":7}}`,
			"json: cannot unmarshal number into Go struct field .$num of type string"},
		{"unroutable body", "", `[]`,
			"request is not valid JSON: json: cannot unmarshal array into Go value of type protocol.MessageEnvelope"},
		{"unroutable folded request ID", "", `{"REQUESTID":[],"op":"trigger","protocolVersion":1,"algorithmVersion":1}`,
			"request is not valid JSON: json: cannot unmarshal array into Go struct field MessageEnvelope.requestId of type string"},
		{"unroutable folded operation", "", `{"OP":[],"requestId":"test","protocolVersion":1,"algorithmVersion":1}`,
			"request is not valid JSON: json: cannot unmarshal array into Go struct field MessageEnvelope.op of type string"},
		{"unroutable folded protocol version", "", `{"PROTOCOLVERSION":[],"op":"liqEntry","requestId":"test","algorithmVersion":1}`,
			"request is not valid JSON: json: cannot unmarshal array into Go struct field MessageEnvelope.protocolVersion of type int"},
		{"unroutable syntax error", "", `{"requestId":"test",}`,
			"request is not valid JSON: invalid character '}' looking for beginning of object key string"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			request := tt.fields
			message := tt.message
			if tt.op != "" {
				request = `{"protocolVersion":1,"algorithmVersion":1,"requestId":"test","op":"` +
					tt.op + `",` + tt.fields + `}`
				message = tt.op + " request: " + message
			}
			var in, out bytes.Buffer
			if err := binary.Write(&in, binary.BigEndian, uint32(len(request))); err != nil {
				t.Fatal(err)
			}
			in.WriteString(request)
			w := worker{out: &writer{w: &out}, opts: options{workers: 1, deadlineMs: 5000}}
			w.serve(&in, nil)

			var length uint32
			if err := binary.Read(&out, binary.BigEndian, &length); err != nil || int(length) != out.Len() {
				t.Fatalf("invalid reply frame length %d for %d bytes (%v)", length, out.Len(), err)
			}
			var got ErrorFrame
			if err := json.Unmarshal(out.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if got.Kind != "error" || got.Code != "malformed_request" || got.Message != message {
				t.Fatalf("got %s, want malformed_request with message %q", out.Bytes(), message)
			}
			if tt.op == "" && got.RequestID != nil || tt.op != "" && (got.RequestID == nil || *got.RequestID != "test") {
				t.Fatalf("wrong request ID in %s", out.Bytes())
			}
		})
	}
}
