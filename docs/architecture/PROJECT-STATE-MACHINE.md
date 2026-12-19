# Project completion machine

The project itself is run as a state machine. Current state is in [PROJECT-STATE.json](../../PROJECT-STATE.json).


```
HANDOVER_RECEIVED -> ORIENTATING -> ENVIRONMENT_VERIFIED -> CURRENT_STATE_VERIFIED
 -> REQUIREMENTS_CONFIRMED -> EXECUTION_READY -> IMPLEMENTING -> TESTING -> INTEGRATING
 -> LIVE_DEMO_VALIDATING (the owner's computer) -> ACCEPTANCE_REVIEW (the owner) -> RELEASE_READY
 -> PUBLISHED (the owner's go) -> OPERATIONALLY_VERIFIED -> COMPLETE
side states: BLOCKED, AWAITING_DECISION, AWAITING_EXTERNAL_DEPENDENCY, FAILED_VALIDATION, REWORK_REQUIRED, ROLLBACK_REQUIRED, PAUSED
```

**Actual state (19 Dec 2026, `main` `3160511`): IMPLEMENTING.** Remaining cloud-buildable work is in [ROADMAP.md](../../ROADMAP.md) stage 1; then LIVE_DEMO_VALIDATING in one sitting at the owner's computer. LIVE_DEMO_VALIDATING has never been entered.

| State | Entry condition | Required actions | Evidence to exit | Next | Failure handling | Owner |
|---|---|---|---|---|---|---|
| ORIENTATING | Package read | Read START-HERE order | Can answer cold-start questions | ENVIRONMENT_VERIFIED | Re-read; check project memory | Agent |
| ENVIRONMENT_VERIFIED | Repos cloned | `git ls-remote`, `gh api` read works, Go + Node 22 present, engine builds | Command output | CURRENT_STATE_VERIFIED | If GitHub denied: the owner connects GitHub | Agent |
| CURRENT_STATE_VERIFIED | Environment ok | Run baseline (SESSION-START step 5), list PRs, read in-flight thread | 0 failed tests or a recorded new failure | REQUIREMENTS_CONFIRMED | New failures -> INVESTIGATING then fix | Agent |
| REQUIREMENTS_CONFIRMED | Baseline known | Diff REQUIREMENTS.md against new messages from the owner | Updated matrix | EXECUTION_READY | Conflicts: latest the owner word wins | Agent |
| IMPLEMENTING | Task picked from PATH-TO-COMPLETION | Smallest complete change, tests, draft PR | PR with `scripts/verify-local.sh` PASS | TESTING/INTEGRATING | Rework | Agent |
| INTEGRATING | Local verification PASS | Mark ready, squash-merge (standing approval), reset branch to main | Merged commit on main | IMPLEMENTING (next task) or LIVE_DEMO_VALIDATING when P1-P3 done | Merge API 500: retry after a few minutes | Agent |
| LIVE_DEMO_VALIDATING | All cloud work merged; fresh release draft; checklist ready | The owner adds demo keys in the app; agent drives a Remote Control session on his Mac; run VERIFICATION live matrix | Screenshots + order ids per test | ACCEPTANCE_REVIEW or REWORK_REQUIRED | Any money-risk surprise: Stop all bots, close positions, record, fix | Agent + the owner |
| ACCEPTANCE_REVIEW | Live matrix green | Plain-English summary to the owner with evidence | The owner's ok | RELEASE_READY | The owner's changes -> REWORK_REQUIRED | The owner |
| RELEASE_READY | The owner ok | History scrub (P6), rebuild release draft from final main, README/screenshots final | Draft assets dated after final merge; `git log` scrub check empty | PUBLISHED | Scrub breaks something: restore from backup refs | Agent |
| PUBLISHED | The owner says publish | Publish the draft as a normal release | `releases/latest` = 1.0.0; one-liner works on a clean machine | OPERATIONALLY_VERIFIED | Pull release back to draft | The owner approves, agent executes |
| OPERATIONALLY_VERIFIED | Published | Fresh install on the owner's computer from the one-liner; landing page claims checked; then index the page with the owner's go | Install log + screenshots | COMPLETE | Fix and patch release | Agent + the owner |

Shortest valid path from here: finish P1-P3 in the cloud -> fresh draft -> LIVE_DEMO_VALIDATING on the owner's computer -> fixes -> acceptance -> scrub -> publish -> verify install.
