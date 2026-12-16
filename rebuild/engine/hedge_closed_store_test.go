package main

import (
	"fmt"
	"sync"
	"testing"
)

func TestHedgeClosedStoreConcurrentAccess(t *testing.T) {
	// Fewer keys than the store's capacity, so every write must survive.
	const clients = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	for id := 1; id <= clients; id++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			<-start

			key := fmt.Sprintf("closed-store-test-%d", id)
			raw := [][]byte{[]byte(fmt.Sprintf(`{"id":%d}`, id))}
			rows := []hedgeTranche{{ID: int64(id)}}
			digest := hedgeClosedDigest(raw)
			hedgeStorePut(key, raw, rows, digest)

			held := hedgeStoreGet(key)
			if held == nil || len(held.raw) != 1 || len(held.rows) != 1 ||
				held.rows[0].ID != int64(id) || held.digest != digest ||
				hedgeClosedDigest(held.raw) != digest {
				t.Errorf("closed history %s was lost or changed", key)
			}
		}(id)
	}
	close(start)
	wg.Wait()
}
