# Canonical session-start protocol (Trellis)

Version 1.0, 18 December 2026. Standalone: a fresh agent with nothing but this repository can follow it. It installs or repairs the continuity framework, orients, verifies reality and starts real work. Its counterpart is [SESSION-CLOSE.md](SESSION-CLOSE.md). Both perpetuate the whole session lifecycle.

## 0. Ground rules
- The repository is the source of truth. Conversation history is not available and not needed.
- Permanent behaviour lives in AGENTS.md, this folder and the skill. Changing project context lives in PROJECT-STATE.json, NEXT.md, ROADMAP.md and `docs/handovers/`.
- Do not stop at orientation or plans. The session's first output after orientation is work.

## 1. Install or repair the framework
Check that these exist and are coherent; apply MISSING → install, INCOMPLETE → repair, OUTDATED → review and update, WORKING → reuse, CONFLICTING → reconcile (latest owner instruction wins), UNAVAILABLE → fallback (plain Markdown here).

| Mechanism | Location |
|---|---|
| Agent guide | `AGENTS.md` (+ `CLAUDE.md` adapter that imports it) |
| Opening / closing protocols | `docs/continuity/SESSION-START.md`, `SESSION-CLOSE.md` |
| Principles, routing, lessons | `docs/continuity/OPERATING-PRINCIPLES.md`, `MODEL-ROUTING.md`, `LESSONS-LEARNED.md` |
| Continuity skill | `docs/skills/project-continuity/SKILL.md` (install at user level where the harness supports skills; otherwise read it directly) |
| Orientation and state | `START-HERE.md`, `INDEX.md`, `NEXT.md`, `ROADMAP.md`, `PROJECT-STATE.json` |
| Handovers | `docs/handovers/INDEX.md`, `LATEST.md`, dated folders |
| Local verification | `scripts/verify-local.sh` |

Do not duplicate guidance between files; link instead.

## 2. Discover capabilities
List what this runtime actually offers: models and reasoning settings, subagents, tools, skills, connectors, network reach (which exchange hosts answer; Bybit and Binance geo-block some regions), compute, context limits, budgets. Treat model names and prices as dated observations. Apply [MODEL-ROUTING.md](MODEL-ROUTING.md). Adopt newer suitable capabilities without asking; never add spending, subscriptions, data sharing or permissions without the owner.

## 3. Read, with progressive disclosure
1. `docs/skills/project-continuity/SKILL.md`
2. `START-HERE.md`, `AGENTS.md`, `README.md`
3. `INDEX.md`, `PROJECT-STATE.json`
4. `docs/handovers/LATEST.md` → the dated handover it points to, then `NEXT.md`
5. Only what the first task needs from requirements, architecture, decisions, lessons.

## 4. Establish the mission
State to yourself the North Star, the definition of done (`docs/verification/VERIFICATION.md#definition-of-done`) and the critical path (`ROADMAP.md`).

## 5. Verify current reality
```sh
git fetch origin && git log --oneline <handover checkpoint>..origin/main   # what moved since the handover
git status && git stash list                                              # local leftovers
gh api 'repos/awildfig/trellis/pulls?state=open'                          # open work and owners (or the GitHub UI)
gh api repos/awildfig/trellis/releases                                    # draft/published releases
bash scripts/verify-local.sh                                              # baseline
```
Expected baseline: engine ok, server tests 0 failed and a completed 20-screen crawl. Check the latest handover for the exact tally and expected warnings. A new failure is the first task. Reconcile any difference with the handover in your notes before relying on it. If another agent changed a PR or branch in the last 2 hours, treat that work as theirs.

## 6. Review decisions, failures and lessons
Skim `docs/decisions/DECISIONS.md` and `docs/continuity/LESSONS-LEARNED.md` for anything touching the first task. Do not reopen decided questions without new evidence.

## 7. Start work
Take NEXT.md's first action. Run the loops in [OPERATING-PRINCIPLES.md](OPERATING-PRINCIPLES.md): micro, macro, learning, capability, orchestration, continuity, session.

## 8. Throughout the session
- After each milestone: update PROJECT-STATE.json / NEXT.md as needed, commit, push, verify (continuity loop). Assume the session can end at any moment.
- Respect the permanent infrastructure constraint: GitHub billed usage is exhausted; local verification is the gate; never depend on GitHub-hosted runners.
- Respect authority limits in AGENTS.md.

## 9. Before ending
Execute [SESSION-CLOSE.md](SESSION-CLOSE.md) in full, including a new curated successor prompt built from this file (not from the previous prompt).
