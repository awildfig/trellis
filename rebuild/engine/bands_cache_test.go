package main

import (
	"encoding/json"
	"testing"
)

func TestBandsReportsWindowAdmission(t *testing.T) {
	tests := []struct {
		name       string
		version    int
		prefix     int
		count      int
		cachedJSON string
	}{
		{"v1 omits cache outcome", 1, 0, 1, ""},
		{"full at the cache limit", 2, 0, maxCachedCandles, "true"},
		{"full above the cache limit", 2, 0, maxCachedCandles + 1, "false"},
		{"delta at the cache limit", 2, maxCachedCandles - 1, maxCachedCandles, "true"},
		{"delta above the cache limit", 2, maxCachedCandles, maxCachedCandles + 1, "false"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			const key = "bands-test"
			w := worker{windows: make(map[string]*cachedWindow)}
			candles := make([]WireCandle, tt.count)
			req := OlbBandsRequest{Candles: candles[tt.prefix:]}
			req.ProtocolVersion = tt.version
			if tt.version == 2 {
				req.Window = &BandsWindowSync{Key: key, Count: tt.count, Digest: digestCandles(candles)}
				if tt.prefix > 0 {
					prefix := candles[:tt.prefix]
					req.Window.Base = digestCandles(prefix)
					w.putWindow(key, prefix, req.Window.Base)
				}
			}

			series, cached, refusal := w.composeWindow(&req)
			if refusal != nil || len(series) != tt.count {
				t.Fatalf("want %d candles to compute, got %d and refusal %+v", tt.count, len(series), refusal)
			}
			if held := w.getWindow(key) != nil; held != (tt.cachedJSON == "true") {
				t.Fatalf("cache holds window = %t, expected wire outcome %q", held, tt.cachedJSON)
			}
			wire, err := json.Marshal(OlbBandsResult{WindowCached: cached})
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(wire, &fields); err != nil {
				t.Fatal(err)
			}
			if got := string(fields["windowCached"]); got != tt.cachedJSON {
				t.Fatalf("windowCached = %q, want %q", got, tt.cachedJSON)
			}
		})
	}
}
