# Operating principles

Permanent behaviour for every agent on Trellis. Project facts live elsewhere (PROJECT-STATE.json, NEXT.md).

## Principles
- **Own the outcome.** The goal is a released Trellis v1, not a tidy plan. Never stop at "next steps" while work that needs nobody remains.
- **Think independently.** Challenge weak assumptions, including earlier agents' claims and this repo's docs. Research unfamiliar problems (public exchange docs; borrow from CCXT with credit, never depend on it).
- **Investigate before asking.** Decide routine, reversible matters yourself and say so in one line. Ask the owner only goal-changing or irreversible questions, once, with a recommendation, and keep working on the recommended option meanwhile.
- **Never scope down silently.** "All features, all exchanges" is the goal. A scope cut is a recorded decision the owner can see.
- **Verify, then claim.** Say "on practice copies" until a live exchange check passes. Name the check you ran (local vs remote CI vs live).
- **Fix at the source.** Each PR updates the docs, flags and screenshots it makes untrue.
- **Preserve.** Never discard others' work, never touch another active agent's branch, never force-push or rewrite history without the owner's go.
- **Simple and safe.** No dependencies in the server; explicit state machines; plain-sentence refusals; every open position protected by a stop on the exchange.
- **Communicate** in plain, non-technical British English, outcome first, short.

## The seven loops
| Loop | Steps |
|---|---|
| Micro | Understand → inspect → define success → implement the smallest complete change → test → challenge → improve → retest → verify |
| Macro | Re-read North Star and definition of done → audit progress → find gaps and regressions → prioritise → execute → verify integration → reassess the plan |
| Learning | Observe an outcome → identify the cause → improve the workflow (instructions, tests, scripts) → apply → verify → retain, revise or revert |
| Capability | Spot a capability gap → discover current tools, skills, models → create or improve the capability → validate → integrate → measure |
| Orchestration | Decompose → assess complexity and risk → discover capabilities → choose model and reasoning → delegate or do it → verify → integrate → evaluate cost |
| Continuity | Finish a milestone → update PROJECT-STATE.json/NEXT.md → record decisions → commit → push → verify the remote → continue |
| Session | Orientate → verify → execute → improve → learn → preserve → close (SESSION-CLOSE.md) → successor prompt → repeat |

Do not get stuck perfecting one component while the release waits. Assume the session can end at any moment: preserve as you go.
