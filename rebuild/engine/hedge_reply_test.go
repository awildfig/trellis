package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestHedgeReplyEncodingFailure(t *testing.T) {
	const prefix = `"protocolVersion":1,"algorithmVersion":1,"now":1700000000000,`
	cases := []struct {
		op, fields, value string
	}{
		{"hedgeTick", `"price":95,"state":{"main":{"exists":true,"side":"long","base":1,"entry":100},"tranches":[{"id":1,"status":"armed","entry":105,"base":{"$num":"Infinity"},"stopPrice":100}]}`, "+Inf"},
		{"hedgeTickFinish", `"price":200,"state":{"main":{"exists":true,"side":"long","base":1,"entry":100},"tranches":[{"id":1,"status":"armed","entry":105,"base":1,"stopPrice":100}]},"config":{"pairedTP":-1000,"safeZone":1e308}`, "-Inf"},
	}
	ids := []struct {
		name, field, want string
	}{
		{"known", `"requestId":"hedge-reply",`, `"hedge-reply"`},
		{"empty", `"requestId":"",`, "null"},
		{"absent", "", "null"},
	}
	for _, tc := range cases {
		for _, id := range ids {
			t.Run(tc.op+"/"+id.name, func(t *testing.T) {
				body := []byte(`{` + id.field + prefix + `"op":"` + tc.op + `",` + tc.fields + `}`)
				var env MessageEnvelope
				if err := json.Unmarshal(body, &env); err != nil {
					t.Fatal(err)
				}
				var buf bytes.Buffer
				w := worker{out: &writer{w: &buf}}
				w.handle(job{env: env, body: body})
				out := readHedgeErrorFrame(t, buf.Bytes(), id.want)
				if out.Code != "internal_error" ||
					!strings.HasPrefix(out.Message, "the reply could not be encoded: ") ||
					!strings.HasSuffix(out.Message, "json: unsupported value: "+tc.value) {
					t.Fatalf("unexpected encoding refusal: %+v", out)
				}
			})
		}
	}
}

func TestWriterEncodingFailureWithoutEnvelope(t *testing.T) {
	var buf bytes.Buffer
	o := writer{w: &buf}
	o.write(math.NaN())
	out := readHedgeErrorFrame(t, buf.Bytes(), "null")
	if out.Code != "internal_error" || out.Message != "the reply could not be encoded: json: unsupported value: NaN" {
		t.Fatalf("unexpected encoding refusal: %+v", out)
	}
}

func readHedgeErrorFrame(t *testing.T, frame []byte, wantID string) ErrorFrame {
	t.Helper()
	if len(frame) < 4 || int(binary.BigEndian.Uint32(frame[:4])) != len(frame)-4 {
		t.Fatalf("invalid single frame: %q", frame)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(frame[4:], &raw); err != nil {
		t.Fatal(err)
	}
	if got := string(raw["requestId"]); got != wantID {
		t.Fatalf("requestId = %s, want %s", got, wantID)
	}
	var out ErrorFrame
	if err := json.Unmarshal(frame[4:], &out); err != nil || out.Kind != "error" {
		t.Fatalf("invalid error frame: %q (%v)", frame[4:], err)
	}
	return out
}
