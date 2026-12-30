# AGENTS.md: operating guide for agents working on Trellis

Read this first. Detailed procedures live in the linked files; keep this file short.

## Project identity
- **Trellis** (by Currents): a free, MIT-licensed, self-hosted crypto perpetual-futures trading desk with manual trading and eight bot kinds (Manual, averaging incl. starter bots, strategy, TradingView signal, liquidation scalper, liquidation bands, grids, Hedge). Runs locally or on a server.
- **North Star:** a stranger can download Trellis for free, connect their exchange account, and run every bot safely on every supported exchange (Bybit, Binance, Bitget, Bitunix, BloFin, Aster, WEEX), with the maintainer's broker ID on every order where the exchange supports one.
- **Definition of done:** [docs/verification/VERIFICATION.md](docs/verification/VERIFICATION.md#definition-of-done). Local checks green, live demo checks passed (Bybit first), docs current, history clean, first public release published on the owner's go.
- **Authoritative locations:** this repository, branch `main`. Current state: [PROJECT-STATE.json](PROJECT-STATE.json) and [docs/handovers/LATEST.md](docs/handovers/LATEST.md). Plan to completion: [ROADMAP.md](ROADMAP.md).

## Session start (every session)
1. Load the continuity skill: [docs/skills/project-continuity/SKILL.md](docs/skills/project-continuity/SKILL.md) (install it at user level if your harness supports skills).
2. Follow [docs/continuity/SESSION-START.md](docs/continuity/SESSION-START.md): read [START-HERE.md](START-HERE.md), [INDEX.md](INDEX.md), [NEXT.md](NEXT.md), the latest handover.
3. Verify reality: `git log` since the handover checkpoint, open PRs, then `bash scripts/verify-local.sh`.
4. Resume the first task in NEXT.md. Do not stop at a plan.

## Navigation
| Need | Go to |
|---|---|
| Everything, indexed | [INDEX.md](INDEX.md) |
| Architecture, state machines | [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md), [docs/LIFECYCLES.md](docs/LIFECYCLES.md) |
| Requirements | [docs/requirements/REQUIREMENTS.md](docs/requirements/REQUIREMENTS.md) |
| Decisions | [docs/decisions/DECISIONS.md](docs/decisions/DECISIONS.md) |
| Testing and acceptance | [docs/verification/VERIFICATION.md](docs/verification/VERIFICATION.md) |
| Operations, infrastructure, releases | [docs/operations/INFRASTRUCTURE.md](docs/operations/INFRASTRUCTURE.md) |
| Roadmap | [ROADMAP.md](ROADMAP.md) |
| Lessons | [docs/continuity/LESSONS-LEARNED.md](docs/continuity/LESSONS-LEARNED.md) |
| Recovery / handovers | [docs/handovers/INDEX.md](docs/handovers/INDEX.md) |

## Development commands (verified 18 Dec 2026 on Linux, Go 1.24, Node 22)
```sh
bash scripts/verify-local.sh               # engine vet+test+build, server tests, screen crawl (~50 s)
bash scripts/verify-local.sh --release     # + all release archives into dist/
(cd rebuild/engine && CGO_ENABLED=0 go build -o trellis-engine .)   # engine binary, needed by server tests
node scripts/new-version.mjs minor|patch   # before any build is given to a person (docs/operations/VERSIONING.md)
node rebuild/server/test/run.mjs [name]    # all server tests, or those matching name
node rebuild/server/test/surface.test.mjs --update   # after any route change; review the golden diff
cd rebuild/server && PORT=8790 node --experimental-strip-types src/server.ts   # run from a checkout
```
Expected baseline: 0 failed server tests and a completed 20-screen crawl. Install Playwright and Chromium to run the local gate.
Practice exchange for manual checks: see [docs/verification/VERIFICATION.md](docs/verification/VERIFICATION.md#practice-exchange-recipe).

## Architecture essentials
- `rebuild/server` (Node 22 TypeScript, **no dependencies**), `rebuild/engine` (Go, stdlib only), `rebuild/ui/index.html` (one file, no build step), installers in `rebuild/`.
- Every behaviour is an explicit **state machine** with allowed moves (`domain/lifecycle.ts`, `trading/lifecycle.ts`, `domain/grid-engine.ts`, `domain/hedge-engine.ts`, `domain/signal.ts`). New behaviour follows the same pattern; refusals are plain sentences.
- Protected: `rebuild/server/src/bybit-broker.ts` (broker ID `Jf000991`, never remove or make optional; disclosed in READMEs). `rebuild/server/src/exchange-brokers.ts` (other exchanges' broker slots).
- Never commit `rebuild/engine/trellis-engine`, `data/`, keys, `install.secret`, `login.hash`, `.env`.

## Product rules (from the owner)
- Free and open: MIT for everything; no licence gate, fee or paid tier anywhere.
- No pre-rename vendor product names or terminology anywhere (code, UI, docs, commits).
- Name is "Trellis" everywhere. Match the Currents design system and Trading-desk brand: dense screens, no dead space, plain words.
- Keep screenshots of it in operation in `docs/screenshots` and on the README.
- Build from this repo and public exchange docs only.

## Working principles
Own outcomes; investigate before asking; decide reversible things yourself and say so; ask the owner only real decisions, once, with a recommendation; verify before claiming; say "on practice copies" until live checks pass; preserve others' work; keep docs true in the same PR; never sit idle while buildable work remains. Full text: [docs/continuity/OPERATING-PRINCIPLES.md](docs/continuity/OPERATING-PRINCIPLES.md).

## Model routing
Discover current models, tools and skills each session; use the cheapest capability that reliably meets the acceptance criteria; delegate only bounded, independent work and verify it. See [docs/continuity/MODEL-ROUTING.md](docs/continuity/MODEL-ROUTING.md).

## Infrastructure
- **GitHub billed usage is exhausted, permanently** (owner, 18 Dec 2026). Do not depend on GitHub-hosted Actions, Codespaces, LFS or paid storage; do not request billing or plan upgrades. Ordinary git, PRs, issues and releases are fine.
- **Local verification is the gate**: `bash scripts/verify-local.sh`. Remote CI results, if any appear, are extra evidence only; never wait on them. Report which one you ran.
- Release packaging: use `scripts/release-draft.sh` and the [release procedure](docs/operations/INFRASTRUCTURE.md#releases-without-github-runners). Native checks run on the owner's computers. An authorised GitHub CLI connection can publish verified archive prereleases.
- Bybit and Binance block some cloud regions: live exchange checks run on the owner's own computer with keys the owner types into the app.

## Authority
Agents may branch, open PRs and merge to `main` after local verification passes (owner's standing approval). Never without the owner's explicit go: publish a release, rewrite history, force-push, index the landing page, place real-money orders, change repo settings or visibility, delete branches/files/data, add spending.

## Session close
Run [docs/continuity/SESSION-CLOSE.md](docs/continuity/SESSION-CLOSE.md) before ending any substantial session: update PROJECT-STATE.json, NEXT.md, ROADMAP.md and a dated handover; record lessons; commit, push, verify the remote; generate a complete successor prompt from SESSION-START.md.
