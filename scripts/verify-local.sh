#!/usr/bin/env bash
# Local stand-in for .github/workflows/ci.yml, so a change can be verified
# without GitHub-hosted runners (see AGENTS.md, "Infrastructure").
#
#   bash scripts/verify-local.sh            engine + server tests + screen crawl
#   bash scripts/verify-local.sh --release  also build every release archive (rebuild/release.sh)
#   bash scripts/verify-local.sh --docker   also build the server container
#
# Needs: Go 1.24+, Node 22.13+. The screen crawl needs Playwright with Chromium
# (require('playwright') must resolve); it is skipped, and says so, when absent.
# Exit code is non-zero if any step that ran failed. Local verification is not
# the same as remote CI: report which one you ran.
set -u
cd "$(dirname "$0")/.."
fail=0
step() { printf '\n== %s\n' "$1"; }
run() { "$@" || { echo "FAILED: $*"; fail=1; }; }

step "Engine: vet, test, build"
( cd rebuild/engine && go vet ./... && go test ./... && CGO_ENABLED=0 go build -o trellis-engine . ) || { echo "FAILED: engine"; fail=1; }

step "Server tests (expect: 0 failed; 4 'need' unpublished fixtures is normal)"
run node rebuild/server/test/run.mjs

step "Screen crawl"
if node -e "require('playwright')" 2>/dev/null || [ -n "${NODE_PATH:-}" ]; then
  run node rebuild/ui/test/smoke.cjs
else
  echo "SKIPPED: Playwright not found (npm i playwright && npx playwright install chromium, or set NODE_PATH)"
fi

for arg in "$@"; do
  case "$arg" in
    --release) step "Release archives (rebuild/release.sh)"; run bash rebuild/release.sh ;;
    --docker)  step "Server container"; if command -v docker >/dev/null; then run docker build -t trellis:local .; else echo "SKIPPED: docker not installed"; fi ;;
  esac
done

printf '\n== Result: %s (local verification, %s)\n' "$([ $fail = 0 ] && echo PASS || echo FAIL)" "$(git rev-parse --short HEAD 2>/dev/null)"
exit $fail
