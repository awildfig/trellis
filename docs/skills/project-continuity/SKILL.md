---
name: project-continuity
description: Start, run and close any substantial project session so a fresh agent on any model can continue it. Use at the start of every session (orient, verify, resume), at milestones (preserve), and before ending (full close protocol and successor prompt).
---

# project-continuity

A portable framework for session continuity. The repository is the source of truth; conversations are disposable. Works with any provider or model. In a repository that already has `docs/continuity/`, follow that repository's canonical `SESSION-START.md` and `SESSION-CLOSE.md`; this skill is the general form and the installer for them.

## When to use
- **Session start**: before any other work on a project.
- **Milestones**: after anything worth keeping (continuity loop).
- **Session end / handover**: before stopping, or when asked to hand over or close.

## Install or repair (both at start and at close)
Check the repository for these and apply MISSING → create, INCOMPLETE → repair, OUTDATED → update, WORKING → reuse, CONFLICTING → reconcile (latest owner instruction wins), UNAVAILABLE → plain-Markdown fallback:
- `AGENTS.md` (concise operating guide and map, ~100 lines) plus thin provider adapters (e.g., `CLAUDE.md` containing `@AGENTS.md`).
- `docs/continuity/SESSION-START.md`, `SESSION-CLOSE.md`, `OPERATING-PRINCIPLES.md`, `MODEL-ROUTING.md`, `LESSONS-LEARNED.md`, `NEW-SESSION-PROMPT.md`.
- `docs/skills/project-continuity/SKILL.md` (this file, version-controlled copy).
- `START-HERE.md`, `INDEX.md`, `NEXT.md`, `ROADMAP.md`, `CHANGELOG.md`, `PROJECT-STATE.json`.
- `docs/handovers/INDEX.md`, `LATEST.md`, `YYYY-MM-DD-HHMM/{HANDOVER.md,MANIFEST.json,VERIFICATION.md,NEW-SESSION-PROMPT.md}`.
- A local verification script equivalent to CI (e.g., `scripts/verify-local.sh`).
Keep permanent behaviour (AGENTS.md, continuity docs, this skill) apart from changing state (PROJECT-STATE.json, NEXT.md, ROADMAP.md, handovers). Link, don't duplicate.

## Session start
1. Inspect instructions and capabilities; install or repair the framework (above).
2. Discover current models, reasoning settings, subagents, tools, skills, network reach, budgets. Use the cheapest capability that reliably meets acceptance criteria; adopt newer ones without asking; never add spend or permissions without the owner.
3. Read START-HERE → README → INDEX → PROJECT-STATE.json → latest handover → NEXT, then only what the first task needs (requirements, architecture, decisions, lessons).
4. Verify reality: what changed since the handover checkpoint (`git log <checkpoint>..origin/main`), open PRs and their owners, local leftovers, then run local verification to reproduce the baseline.
5. Establish North Star, definition of done and critical path.
6. Begin the first task in NEXT.md. Do not stop at a plan.

## During the session: seven loops
Micro (understand → inspect → define success → implement → test → challenge → improve → retest → verify); Macro (North Star → audit → gaps → prioritise → execute → verify integration → reassess); Learning (observe → cause → improve workflow → apply → verify → retain/revise/revert); Capability (gap → discover → create/improve → validate → integrate → measure); Orchestration (decompose → assess → discover → select model/reasoning → delegate or execute → verify → integrate → evaluate cost); Continuity (milestone → update state → record decisions → commit → push → verify → continue); Session (orientate → verify → execute → improve → learn → preserve → close → successor prompt → repeat).

Principles: own outcomes; investigate before asking; decide reversible things yourself; ask only real decisions once with a recommendation; never scope down silently; verify before claiming and name the kind of verification (local, remote CI, live); preserve others' work; fix docs at the source; concise British English.

## Permanent infrastructure constraint (where the owner has set it)
GitHub billed usage is exhausted permanently: do not depend on GitHub-hosted Actions, Codespaces, LFS or paid storage; do not request billing or upgrades; use ordinary git/PRs/issues/releases; local verification is the gate; distinguish local verification from remote CI; never bypass branch protection.

## Delegation brief template
Objective / context / authoritative inputs / scope and files it may touch / expected output / acceptance criteria / verification / resource limits / escalation conditions. The lead integrates and verifies. Independent reviewers get materials, not conclusions.

## Session close (summary; the full text is the repository's SESSION-CLOSE.md)
1. Re-run install/repair. 2. Audit reality and intent; classify components (PLANNED, PARTIAL, IN_PROGRESS, IMPLEMENTED_UNVERIFIED, TESTED, VERIFIED, DEPLOYED, OPERATIONAL, BLOCKED, FAILED, UNKNOWN, DEPRECATED). 3. Update PROJECT-STATE.json, NEXT.md, ROADMAP.md, INDEX.md, CHANGELOG where relevant; write a dated handover; update LATEST. 4. Retrospective into LESSONS-LEARNED.md and improved instructions/scripts. 5. Path to completion with P0-P3 and task states PLANNED → READY → IN_PROGRESS → IMPLEMENTED → TESTING → VERIFIED → COMPLETE (+ BLOCKED, FAILED, DEFERRED, REWORK). 6. Commit (no secrets; in public repos nothing private), push, tag a checkpoint, verify the remote commit matches. 7. Cold-start test from a clean clone; independent reviewer where possible; fix findings. 8. Portable ZIP with docs and a `git bundle`. 9. Generate a complete first-person successor prompt from SESSION-START.md (not from the last prompt), including this paragraph verbatim:

> "Before ending this session, execute the complete canonical session-close protocol stored in the repository. Audit the project, preserve completed and unfinished work, learn from outcomes, improve relevant skills and operating instructions, review current capabilities and resource efficiency, refresh the index, update the roadmap, commit, push and verify recoverability. Generate a new, fully curated opening prompt for your successor using the complete canonical opening protocol, current operating principles, permanent infrastructure constraints, latest verified project state and relevant accumulated intelligence. Your successor must inherit every mandatory operating responsibility, including authority to select appropriate current capabilities and the responsibility to prepare its own successor. Do not allow the operating framework to degrade between sessions."

10. Report: closure verdict, framework status, summary, preservation receipt (repo, visibility, branches, final and remote commit, tag, links, timestamp), critical path, lessons and risks, ZIP, successor prompt in one code block.

## Never
Force-push, rewrite shared history, publish private material, commit credentials, deploy, spend, or change permissions without the owner's explicit go. Never claim automatic execution of this skill without evidence.
