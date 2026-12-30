# Lessons learned

Format: trigger → previous behaviour → root cause → improved behaviour → evidence → scope → next check. Newest last. Retire a lesson when a test or script enforces it.

### L1 Never idle while buildable work remains
- Trigger: a work list ends, or a "resume / go-no-go" check is asked for.
- Previous: overnight 17-18 Dec work stopped when a list ran out; a go/no-go reply said "no-go on new building" although only the live test, publishing and the history clean-up were meant to be last. The owner asked why nothing was running.
- Root cause: "do it last" was read as covering everything left.
- Improved: when a list ends, compare main with the definition of done and ROADMAP.md, then start the next item that needs nobody.
- Scope: all sessions. Next check: every session close names what runs next.

### L2 Don't scope the goal down silently
- Previous: proposals to sell only working bots (reversed by the owner) and keeping the Hedge bot Bybit-only without asking.
- Improved: build it, or ask once with a recommendation while continuing; log the cut in docs/decisions/DECISIONS.md.

### L3 Decide reversible questions yourself
- Previous: the BTC starter contract question was asked twice without answer before an agent decided.
- Improved: make the reversible call, say so, record it.

### L4 Geo-blocks are not proxy faults
- Previous: time spent on Bybit/Binance failures from the cloud.
- Improved: read the body (CloudFront "block access from your country", HTTP 451) and move the check to the owner's computer. Do not retry.

### L5 Docs, flags and releases drift after fast merges
- Previous: `rebuild/README.md` contradicted itself; the v1.0.0 draft predated 14 merged PRs; `botTradingReady` was never set.
- Improved: each PR fixes the docs and flags it touches; rebuild release assets only after the last merge and compare asset dates with the last merge.
- Next check: `gh api repos/awildfig/trellis/releases` asset dates vs `git log -1 main`.

### L6 The one-line installer needs a published normal release
- Previous: the owner ran it and got a 404 (no published release; `releases/latest` skips pre-releases).
- Improved: point people to "Running from source" until v1.0.0 is published as a normal release.

### L7 Ask for approvals early and in one batch
- Previous: a network approval sat unanswered overnight.
- Improved: ask early, batch asks, keep working on other things.

### L8 Repository and CI quirks
- Route changes need `node rebuild/server/test/surface.test.mjs --update` and a reviewed golden diff.
- Build the engine binary before server tests; never commit it.
- GitHub's merge API occasionally answers HTTP 500 for minutes: retry, then check.
- GitHub-hosted runners are not to be depended on (billing constraint, 18 Dec): local verification is the gate.

### L9 Announce cross-cutting renames
- Previous: two parallel PRs collided on a product-wide rename.
- Improved: tell other active agents the exact renamed paths; whoever lands second rebases.

### L10 Plain words on screen
- Previous: UI copy exposed API paths and internal terms; the owner called it machinery-heavy.
- Improved: server messages pass through `plain()` in `index.html`; refusals are full everyday sentences.
- For trading confirmations, check each choice against the request it sends. In Stop all bots, Cancel still stops new bot trades, so the prompt must say what Cancel does. Verify both button outcomes against a local practice desk when changing that prompt.
- Put general exchange test coverage and simulation assumptions in Help or an expandable section. Keep the account type, key requirements and order-specific consequences beside their controls. Check the closed and opened states when changing disclosure.

### L11 Recordings and screenshots
- No progress bars, no flicker; record after UI fixes land; show the desk in use, not empty; clear duplicate sample bots before recording.

### L12 Don't depend on CCXT
- Its Bybit code sends its own broker id by default; depending on it risks crediting the owner's volume elsewhere. Borrow knowledge with credit.

### L13 Verify claims by running them
- Re-run the baseline before trusting any summary, including this repo's handovers.

### L14 A first task can rest on a wrong premise
- Trigger: writing NEXT.md / a handover's first task.
- Previous (18 Dec handover draft): the first task said to "set `botTradingReady` true"; an independent reviewer showed that would tell users stops are on the exchange for a legacy path that doesn't place them.
- Improved: trace every caller of a flag before prescribing a change; have an independent reviewer read the first task.

### L15 State moves while you write the handover
- Previous: within 25 minutes of a handover snapshot, PR 35 merged and PRs 36-37 opened.
- Improved: re-fetch main and open PRs immediately before committing state files; record the commit the state describes.

### L16 This repository is public
- Improved: commit only publishable material: no secrets, personal details, device names, private paths or pre-rename vendor names. Private context stays in the owner's private storage.

### L17 A test that passes today can fail in an hour
- Evidence: 18 Dec, `liquidation-bands.test.mjs` passed at 09:10 UTC and failed at 09:19 on the same commit. The test fixed its clock at 09:00, but `createBotBands` did not pass that clock to the `BandWorker`, which used the real time and judged the candles stale.
- Improved: every component that reads time takes an injected clock and passes it on; tests that pin a time must reach every reader. When a test fails on an unchanged commit, suspect the clock first.

### L18 Some GitHub writes only work from the owner's computer
- Evidence: 18 Dec, cloud sessions got HTTP 403 for tag pushes (git and REST) and for creating, editing or deleting releases or their files, even with the owner's yes.
- Improved: record checkpoints by commit; package and refresh releases with `scripts/release-draft.sh` during a Remote Control sitting on the owner's computer; plan those steps into the owner's one sitting instead of discovering them there.

### L19 Batch the owner's part
- Trigger: the owner asked for completion "with you doing as much as possible without me".
- Improved: keep one short list of owner-only asks with a default for each (ROADMAP "What only the owner can do"), proceed on the defaults, and bundle every step that needs the owner's computer into one sitting.

### L20 A practice copy must refuse what the real exchange refuses
- Evidence: 21 Dec, a read-through against the exchanges' public documents found that Bybit, Binance and Aster answer closed trades seven days per request, and a start time alone means "the week after it". A bot trade open for more than a week would never have found its own result. Every practice copy accepted any period, so every test passed.
- Improved: the practice copies now apply the seven-day rule and refuse a longer period (`test/hardening.test.mjs`). When adding an exchange read with a time range, look up its window limit and default, and teach the practice copy the same rule before writing the adapter.
- Also from that read-through: every record book is flushed to disk before it replaces the old one, and an unreadable book is kept aside under a dated name instead of being overwritten (`state/files.ts`).


### L21 Check the inputs again before trading
- A Manual split order could outlive the position reading it used. The practice regressions replace or resize the position while the runner waits for exchange data.
- A strategy could use the previous candle after a new one had closed. The live gate now tests for the expected closing period and retries during publication lag.
- The Demo check used desk-wide commands after checking one pair. It now checks account and desk inventory before global commands and verifies bot cleanup before resuming.
- Next check for each change is the corresponding row on the isolated Bybit Demo desk.

### L22 Bind evidence to the source
- A stale draft version could label a current archive. The build rejects a mismatch, records the commit from clean source, and uses asset receipts at upload and seal.
- A late edit to a handover moved its inferred checkpoint. Resolve a dated handover at its manifest-addition commit and keep the manifest tied to that tree.
- The next release check is a native build using the same version, commit and receipts as the tested desk.

### L23 Test the real active tab while scrolling
- A decorative copy of the tabs matched the active-link selector ahead of the real link. On phones, a deep link or later screen could be selected off the visible rail. Expose one active link at a time and test focus, overflow and the sticky offset after scrolling.
- At the next shell change, run the Chromium navigation checks at phone and laptop widths and confirm focus stays visible below the measured header.
- The owner found the later arrow-based strip hard to browse even though it fit the page. The sticky header now shows a grouped dropdown whenever the tabs would overflow. Verify that both forms preserve the active screen and that resizing leaves focus on a visible control.
- Use the desktop space for links matched to the current task. Keep the All pages menu in a stable position for cross-workflow navigation, and verify the quick links change when the active screen changes.

### L24 Test restored records and shared storage

- A clean screen crawl missed the retired scalper controls because they need a saved deal. The practice fixture now restores a deal, exercises the refusal while the exchange still has exposure, and confirms a clear pair can be archived without changing P&L.
- For changes to process ownership, exercise separate ports, shared and separate folders, and restart after abrupt exit. Preserve the read-only state guarantees of feed routes across restart.

### L25 Verify GitHub asset upload permission separately

- The managed GitHub credential could create the v1.3.1 draft but returned HTTP 401 on binary uploads. An authorised GitHub CLI device sign-in in a separate configuration uploaded the same files successfully.
- Verify the draft files before publication. Check the public tag, receipt and downloaded hashes after publication.
