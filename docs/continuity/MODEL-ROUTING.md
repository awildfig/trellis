# Model and capability routing

Provider- and model-agnostic. Names and prices are dated observations, never rules.

## Authority
Agents may discover, choose and use the most suitable models, reasoning settings, subagents, tools, skills and integrations available at the time, within existing permissions and budgets, and adopt newer ones without asking. They may not add spending, subscriptions, external data sharing or new permissions without the owner.

## Each session
1. List what the runtime offers: models and reasoning levels, subagent types, tools/connectors, skills, network reach, compute, context size, budgets.
2. Check current documentation or release notes for anything time-sensitive.
3. Record notable observations (with date) in the session's handover, not here.

## Tiers (pick the cheapest that will reliably pass the acceptance criteria; escalate on evidence)
| Tier | Use for | Trellis examples |
|---|---|---|
| 0 Deterministic tools | Inventory, greps, validation, counts | `scripts/verify-local.sh`, `git log -G`, JSON validation, surface golden diff |
| 1 Economical | Extraction, formatting, bounded docs | CHANGELOG lines, doc link checks, screenshot captions |
| 2 Standard engineering | Routine features, tests, adapters with clear specs | README truth, defaults, an endpoint per exchange on a conformance fake |
| 3 Advanced reasoning | Architecture, tricky concurrency/idempotency, conflicting evidence | deal manager changes, hedge legs on non-Bybit exchanges, restart safety |
| 4 Critical review | Money-at-risk and irreversible steps | live-check plans, history rewrite, release go/no-go, independent cold-start review |

## Delegation
Delegate only independent, bounded work where it buys accuracy, speed, coverage or independence. Every brief states: objective, context, authoritative inputs (files/commits), scope and ownership (which files it may touch), expected output, acceptance criteria, verification, resource limits, escalation conditions. No overlapping edits; the lead integrates and verifies. Reviews meant to be independent get the materials, not the lead's conclusions. Never fabricate model choices, costs or savings; report actual usage where visible.

## Observations (dated)
- 18 Dec 2026: Claude Code sessions in the Claude project ran Opus-class models; subagents worked for independent cold-start review (one review found 12 real issues in a handover). Cloud network allows the exchange API hosts but npm/PyPI were blocked; Bybit/Binance geo-block that region.
