package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"testing"
)

func TestLifecycleDecodeRefusals(t *testing.T) {
	const prefix = "lifecycle.tick.decision request: "
	cases := []struct {
		name, fields, message string
	}{
		{"nested stop flag", `"phase":"stopTouch","stopTouch":{"isOpen":1}`,
			"json: cannot unmarshal number into Go struct field WireLifecycleStopTouchFacts.stopTouch.isOpen of type bool"},
		{"whole facts", `"phase":"preTp","preTp":5`,
			"json: cannot unmarshal number into Go struct field LifecycleTickDecisionRequest.preTp of type protocol.WireLifecyclePreTpFacts"},
		{"whole nested trail", `"phase":"preTp","preTp":{"trailCurrent":"x"}`,
			"json: cannot unmarshal string into Go struct field WireLifecyclePreTpFacts.preTp.trailCurrent of type protocol.WireLifecycleTrailState"},
		{"whole rung array", `"phase":"timedRung","timedRung":{"resolvedRungs":{}}`,
			"json: cannot unmarshal object into Go struct field WireLifecycleTimedRungFacts.timedRung.resolvedRungs of type []protocol.WireLifecycleDcaRung"},
		{"array element", `"phase":"timedRung","timedRung":{"resolvedRungs":[{},1]}`,
			"json: cannot unmarshal number into Go struct field WireLifecycleTimedRungFacts.timedRung.resolvedRungs of type protocol.WireLifecycleDcaRung"},
		{"folded rung member at index one", `"phase":"timedRung","TIMEDRUNG":{"RESOLVEDRUNGS":[{},{"KIND":5}]}`,
			"json: cannot unmarshal number into Go struct field WireLifecycleDcaRung.timedRung.resolvedRungs.kind of type string"},
		{"fired index element", `"phase":"timedRung","timedRung":{"firedTimedRungs":[0,"1"]}`,
			"json: cannot unmarshal string into Go struct field WireLifecycleTimedRungFacts.timedRung.firedTimedRungs of type int"},
		{"nested context", `"phase":"timedRung","timedRung":{"ctx":{"side":5}}`,
			"json: cannot unmarshal number into Go struct field WireLifecycleTimedRungContext.timedRung.ctx.side of type string"},
		{"direct field", `"phase":1`,
			"json: cannot unmarshal number into Go struct field LifecycleTickDecisionRequest.phase of type string"},
		{"wire-number parse refusal", `"phase":"stopTouch","stopTouch":{"stopPrice":"x"}`,
			`protocol: WireNumber: strconv.ParseFloat: parsing "\"x\"": invalid syntax`},
		{"wire-number sentinel in a rung", `"phase":"timedRung","timedRung":{"resolvedRungs":[{},{"SIZE":{"$NuM":3}}]}`,
			"protocol: WireNumber: json: cannot unmarshal number into Go struct field .$num of type string"},
		{"wire-number sentinel in stop facts", `"phase":"stopTouch","stopTouch":{"STOPPRICE":{"$NUM":false}}`,
			"protocol: WireNumber: json: cannot unmarshal bool into Go struct field .$num of type string"},
		{"wire-number unrecognized sentinel", `"phase":"stopTouch","stopTouch":{"stopPrice":{"$num":"unknown"}}`,
			`protocol: WireNumber: unrecognised $num value "unknown"`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			request := `{"protocolVersion":1,"algorithmVersion":1,"requestId":"test","op":"lifecycle.tick.decision",` + tc.fields + "}"
			var in, out bytes.Buffer
			if err := binary.Write(&in, binary.BigEndian, uint32(len(request))); err != nil {
				t.Fatal(err)
			}
			in.WriteString(request)
			w := worker{out: &writer{w: &out}, opts: options{workers: 1, deadlineMs: 5000}}
			w.serve(&in, nil)

			var size uint32
			if err := binary.Read(&out, binary.BigEndian, &size); err != nil || int(size) != out.Len() {
				t.Fatalf("invalid frame length %d for %d bytes (%v)", size, out.Len(), err)
			}
			var reply ErrorFrame
			if err := json.Unmarshal(out.Bytes(), &reply); err != nil {
				t.Fatal(err)
			}
			if reply.Kind != "error" || reply.RequestID == nil || *reply.RequestID != "test" ||
				reply.Code != "malformed_request" || reply.Message != prefix+tc.message {
				t.Fatalf("got %s, want malformed_request with message %q", out.Bytes(), prefix+tc.message)
			}
		})
	}
}
