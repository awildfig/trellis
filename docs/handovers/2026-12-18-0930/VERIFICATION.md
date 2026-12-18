# Verification at this handover

| Check | Command | Result (18 Dec 2026) |
|---|---|---|
| Local gate | `bash scripts/verify-local.sh` on `0451731` | PASS in 49 s |
| Engine | `go vet ./... && go test ./...` in `rebuild/engine` | ok |
| Server tests | `node rebuild/server/test/run.mjs` | 52 passed, 0 failed, 4 need |
| Screen crawl | `node rebuild/ui/test/smoke.cjs` | ok 17 screens (Terminal 503 warnings offline, expected) |
| Release archives | `bash rebuild/release.sh` | exit 0, all five archives + SHA256SUMS.txt |
| Old names in tree | `git grep` with the old-name pattern | none |
| Old names in history | `git log --all -G` with the pattern | 6 commits (scrub planned last) |
| Live exchange checks | — | NOT_RUN (need the owner's computer) |

The continuity commit itself is re-verified after merge with the same local gate; see PROJECT-STATE.json `verification`.
