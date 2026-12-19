# Verification at this handover

| Check | Command | Result (19 Dec 2026) |
|---|---|---|
| Local gate | `bash scripts/verify-local.sh` | see PROJECT-STATE.json `verification` (run on the handover commit before merge) |
| Release build | `bash scripts/release-draft.sh build 1.0.0` (Linux) | five archives, two installers, two .deb files |
| Links and JSON | link check over every tracked Markdown file; `python3 -m json.tool` | recorded in the PR |
| Cold-start | fresh clone, follow START-HERE, independent reviewer | recorded in the final report to the owner |
| Live exchange checks | — | NOT_RUN (Stage 2) |
