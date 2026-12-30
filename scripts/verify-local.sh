#!/usr/bin/env bash
# Local stand-in for .github/workflows/ci.yml, so a change can be verified
# without GitHub-hosted runners (see AGENTS.md, "Infrastructure").
#
#   bash scripts/verify-local.sh            engine + server tests + screen crawl
#   bash scripts/verify-local.sh --release  also build every release archive (rebuild/release.sh)
#   bash scripts/verify-local.sh --docker   also build the server container
#
# Needs Go 1.24+, Node 22.13+ and Playwright with Chromium.
# Exit code is non-zero if any step that ran failed. Local verification is not
# the same as remote CI: report which one you ran.
set -u
cd "$(dirname "$0")/.."
fail=0
step() { printf '\n== %s\n' "$1"; }
run() { "$@" || { echo "FAILED: $*"; fail=1; }; }

step "Engine: vet, test, build"
( cd rebuild/engine && go vet ./... && go test ./... && CGO_ENABLED=0 go build -o trellis-engine . ) || { echo "FAILED: engine"; fail=1; }

step "Server tests (expect: 0 failed)"
run node rebuild/server/test/run.mjs

step "Screen crawl"
if node -e "require('playwright')" 2>/dev/null; then
  run node rebuild/ui/test/smoke.cjs
else
  echo "FAILED: Playwright not found. Install Playwright and Chromium, or set NODE_PATH to the installed module directory."
  fail=1
fi

for arg in "$@"; do
  case "$arg" in
    --release) step "Release archives (rebuild/release.sh)"; run bash rebuild/release.sh ;;
    --docker)  step "Server container"; if command -v docker >/dev/null; then run docker build -t trellis:local .; else echo "SKIPPED: docker not installed"; fi ;;
  esac
done

printf '\n== Result: %s (local verification, %s)\n' "$([ $fail = 0 ] && echo PASS || echo FAIL)" "$(git rev-parse --short HEAD 2>/dev/null)"
exit $fail
