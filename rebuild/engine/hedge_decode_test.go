package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"testing"
)

func TestHedgeDecodeRefusals(t *testing.T) {
	const start = "json: cannot unmarshal "
	const target = " into Go struct field "
	cases := []struct {
		name, fields, value, field, typ string
	}{
		{"chunk member", `"chunkCounts":[{"chunks":"x"}]`,
			"string", "WireHedgeChunkCount.chunkCounts.chunks", "float64"},
		{"folded member at index one", `"CHUNKCOUNTS":[{},{"CHUNKS":"x"}]`,
			"string", "WireHedgeChunkCount.chunkCounts.chunks", "float64"},
		{"chunk identity", `"ChunkCounts":[{},{"TrancheID":false}]`,
			"bool", "WireHedgeChunkCount.chunkCounts.trancheId", "int64"},
		{"whole chunk list", `"CHUNKCOUNTS":{}`,
			"object", ".chunkCounts", "[]protocol.WireHedgeChunkCount"},
		{"chunk list element", `"CHUNKCOUNTS":[{},1]`,
			"number", ".chunkCounts", "protocol.WireHedgeChunkCount"},
		{"whole extras object", `"EXTRAS":[]`,
			"array", ".extras", "protocol.WireHedgeTickExtras"},
		{"extras member", `"EXTRAS":{"PTPUNREACHABLE":1}`,
			"number", "WireHedgeTickExtras.extras.ptpUnreachable", "bool"},
		{"extras nested object", `"extras":{"LASTPAIREDTPEMIT":"x"}`,
			"string", "WireHedgeTickExtras.extras.lastPairedTPEmit", "protocol.WireHedgePairedTPEmit"},
		{"extras nested member", `"extras":{"lastPairedTPEmit":{"HEDGEOPEN":1}}`,
			"number", ".extras.lastPairedTPEmit.hedgeOpen", "bool"},
		{"embedded state member", `"STATE":{"MAIN":{"EXISTS":"true"}}`,
			"string", ".state.wire.main.exists", "bool"},
		{"embedded tranche list", `"state":{"TRANCHES":{}}`,
			"object", ".state.wire.tranches", "[]protocol.WireHedgeTranche"},
		{"embedded closed list", `"STATE":{"CLOSED":{}}`,
			"object", ".state.wire.closed", "[]protocol.WireHedgeTranche"},
		{"active row is not an object", `"State":{"TRANCHES":[{},"x"]}`,
			"string", ".state.wire.tranches", "main.plain"},
		{"closed row is not an object", `"State":{"CLOSED":[{},"x"]}`,
			"string", ".state.wire.closed", "main.plain"},
		{"active row field", `"State":{"TRANCHES":[{},{"STATUS":1}]}`,
			"number", ".state.wire.tranches", "string"},
		{"closed row field", `"State":{"CLOSED":[{},{"STATUS":1}]}`,
			"number", ".state.wire.closed", "string"},
		{"nested row list element", `"state":{"tranches":[{"OPENREASONS":["ok",7]}]}`,
			"number", ".state.wire.tranches", "string"},
		{"nested row list member", `"state":{"tranches":[{"TRAILLOG":[{},{"KIND":7}]}]}`,
			"number", ".state.wire.tranches", "string"},
		{"active list before closed list", `"state":{"tranches":[{"status":1}],"closed":[{"id":"x"}]}`,
			"number", ".state.wire.tranches", "string"},
		{"closed list before active list", `"state":{"closed":[{"id":"x"}],"tranches":[{"status":1}]}`,
			"string", ".state.wire.closed", "int64"},
		{"early whole list before bad row", `"state":{"closed":{},"tranches":[{"status":1}]}`,
			"object", ".state.wire.closed", "[]protocol.WireHedgeTranche"},
		{"bad duplicate list before valid replacement", `"state":{"tranches":[{"id":"x"}],"tranches":[]}`,
			"string", ".state.wire.tranches", "int64"},
		{"second case-folded duplicate list is bad", `"state":{"closed":[],"CLOSED":[{"status":1}]}`,
			"number", ".state.wire.closed", "string"},
		{"two bad duplicate lists", `"state":{"closed":[{"id":"x"}],"CLOSED":[{"status":1}]}`,
			"string", ".state.wire.closed", "int64"},
		{"duplicate state keeps the first bad row", `"state":{"closed":[{"id":"x"}]},"STATE":{"tranches":[{"status":1}]}`,
			"string", ".state.wire.closed", "int64"},
		{"duplicate row member keeps the first bad value", `"state":{"tranches":[{"ID":"x","id":1,"status":1}]}`,
			"string", ".state.wire.tranches", "int64"},
		{"direct field before bad row", `"now":"x","state":{"closed":[{"status":1}]}`,
			"string", ".now", "float64"},
		{"state field before bad row", `"state":{"main":{"exists":"x"},"closed":[{"status":1}]}`,
			"string", ".state.wire.main.exists", "bool"},
		{"bad row before direct field", `"state":{"closed":[{"status":1}]},"now":"x"`,
			"number", ".state.wire.closed", "string"},
		{"row member before wrapped sentinel", `"state":{"closed":[{"status":1,"base":{"$num":7}}]}`,
			"number", ".state.wire.closed", "string"},
		{"nested row member before number parser", `"state":{"closed":[{"trailSuppressed":{"reason":1},"stopPrice":"x"}]}`,
			"number", ".state.wire.closed", "string"},
		{"config list element", `"CONFIG":{"LEVELS":[{},"x"]}`,
			"string", ".config.levels", "protocol.WireHedgeActivationLevel"},
		{"direct number", `"NOW":"0"`,
			"string", ".now", "float64"},
	}
	for _, op := range []struct {
		name, requestType string
	}{
		{"hedgeTick", "HedgeTickRequest"},
		{"hedgeTickFinish", "HedgeTickFinishRequest"},
	} {
		t.Run(op.name, func(t *testing.T) {
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					field := tc.field
					if field[0] == '.' {
						field = op.requestType + field
					}
					checkHedgeDecode(t, op.name, tc.fields, start+tc.value+target+field+" of type "+tc.typ)
				})
			}
			t.Run("wrapped sentinel in a list", func(t *testing.T) {
				checkHedgeDecode(t, op.name, `"config":{"levels":[{},{"SIZE":{"$NuM":false}}]}`,
					"protocol: WireNumber: "+start+"bool"+target+".$num of type string")
			})
			t.Run("wrapped sentinel before row member", func(t *testing.T) {
				checkHedgeDecode(t, op.name, `"state":{"closed":[{"base":{"$NuM":7},"status":1}]}`,
					"protocol: WireNumber: "+start+"number"+target+".$num of type string")
			})
			t.Run("wrapped parse error", func(t *testing.T) {
				checkHedgeDecode(t, op.name, `"price":"95"`,
					`protocol: WireNumber: strconv.ParseFloat: parsing "\"95\"": invalid syntax`)
			})
		})
	}
}

func checkHedgeDecode(t *testing.T, op, fields, message string) {
	t.Helper()
	request := `{"protocolVersion":1,"algorithmVersion":1,"requestId":"test","op":"` + op + `",` + fields + `}`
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
		reply.Code != "malformed_request" || reply.Message != op+" request: "+message {
		t.Fatalf("got %s, want malformed_request with message %q", out.Bytes(), message)
	}
}
