# Verification

Run the offline project gate with Go, Node 22.13 or later, and Playwright Chromium.

```sh
TRELLIS_OFFLINE=1 bash scripts/verify-local.sh
```

Engine vet, tests and build passed. The server suite passed 73 test files with zero failures, and the Chromium crawl passed all 20 screens with zero warnings.

- The instance regression covers a second port on the same folder, independent folders and restart after an unclean exit. The Unix launcher tests cover bounded log rotation and background startup. [Core audit](../../../rebuild/server/test/audit-core.test.mjs) · [Installer audit](../../../rebuild/server/test/audit-install.test.mjs)
- A practice Bybit fixture kept the legacy record while a position or order existed and archived it once the pair was clear. A phone-width Chromium check exercised the same flow. Tests also cover filter refusals and Manual settings export and disabled import. [Audit follow-ups](../../../rebuild/server/test/audit-followups.test.mjs)
- Practice Hedge tests cover proportional reduction, partial fills, lost responses, restarts, refusal backoff and stop replacement. If an exchange refuses the replacement while the old stop is on, Trellis retains the old reduce-only stop and holds new hedge entries. [Hedge audit](../../../rebuild/server/test/audit-hedge-grid.test.mjs)
- Practice venue tests cover order-type caps and rounded fill evidence. The Demo report tests distinguish automatic results from pending manual evidence. [Venue desk tests](../../../rebuild/server/test/other-exchanges-desk.test.mjs) · [Demo report tests](../../../rebuild/server/test/live-check.test.mjs)

Native Mac and Windows installations and live Demo verification are pending. No exchange orders were placed outside practice copies.
