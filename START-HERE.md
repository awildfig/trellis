# Start here

You are picking up **Trellis** (by Currents): a free, MIT-licensed, self-hosted crypto perpetual-futures trading desk with manual trading and eight bot kinds, for Bybit first and six more exchanges. This repository is the complete source of truth; no chat history is needed.

**In five minutes** (the canonical reading order is [SESSION-START.md section 3](docs/continuity/SESSION-START.md#3-read-with-progressive-disclosure); this is the same list):

1. [docs/skills/project-continuity/SKILL.md](docs/skills/project-continuity/SKILL.md): how sessions start and close here.
2. [AGENTS.md](AGENTS.md) and [README.md](README.md): identity, commands, rules, authority.
3. [PROJECT-STATE.json](PROJECT-STATE.json): machine-readable current state.
4. [docs/handovers/LATEST.md](docs/handovers/LATEST.md): the latest handover.
5. [NEXT.md](NEXT.md): what to do now. Then follow [docs/continuity/SESSION-START.md](docs/continuity/SESSION-START.md) and start work.

**Where things stand.** Trellis 1.3.0 is the published prerelease. The code audit fixes are under Unreleased. Use [the latest handover](docs/handovers/LATEST.md) to recover the verified source. The next gate is native Mac and Windows installer verification and the owner's isolated Demo session, starting with Bybit. See [NEXT.md](NEXT.md).

**Never** without the owner's explicit go: publish a release, rewrite history, force-push, place real-money orders, change repository settings, delete anything, or add spending. GitHub-hosted runners are not available, permanently: local verification is the gate.

Full index: [INDEX.md](INDEX.md).
