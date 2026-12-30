#!/usr/bin/env bash
# History scrub for Trellis: replace old names everywhere in history.
#
#   scripts/scrub-history.sh rehearse <rules-file> [<repo-url>]
#       Mirror-clones the repository into a temporary folder, rewrites every
#       branch and tag there, checks no old name is left, and runs the local
#       verification on the rewritten main. Pushes nothing.
#   scripts/scrub-history.sh run <rules-file> <mirror-folder>
#       Rewrites an existing mirror clone in place after a backup. Apply only
#       reviewed branch and tag updates with the owner's approval and explicit leases.
#
# The rules file is private (old==>new per line); it is never committed.
# Pull-request refs on GitHub cannot be rewritten from here: after the real
# run, ask GitHub Support to purge cached refs/pull/* views.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
mode="${1:-}"; rules="${2:-}"
[ -n "$mode" ] && [ -f "$rules" ] || { sed -n '2,15p' "$0"; exit 2; }

# Lines of history (names, messages, changes) that still hold an old name.
# Node does the matching, so the same patterns work on macOS, Linux and Windows.
count_left() {  # $1 = git dir
  git --git-dir="$1" log --branches --tags -p --format='%an %ae%n%B' | node -e '
    const fs = require("node:fs");
    const rules = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/).map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && l.includes("==>")).map((l) => l.slice(0, l.indexOf("==>")))
      .map((f) => f.startsWith("regex:") ? new RegExp(f.slice(6)) : new RegExp(f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const lines = fs.readFileSync(0, "utf8").split("\n");
    console.log(lines.filter((line) => rules.some((r) => r.test(line))).length);
  ' "$rules"
}

rewrite() {  # $1 = source git dir, $2 = target git dir
  git init -q --bare "$2"
  git --git-dir="$1" fast-export --branches --tags --signed-tags=strip --tag-of-filtered-object=rewrite --reencode=yes \
    | node "$here/scrub-history.mjs" "$rules" \
    | git --git-dir="$2" fast-import --quiet --force
  git --git-dir="$2" symbolic-ref HEAD refs/heads/main
}

case "$mode" in
  rehearse)
    url="${3:-https://github.com/awildfig/trellis.git}"
    work="$(mktemp -d)"
    git clone -q --mirror "$url" "$work/before.git"
    echo "== Old names in history before: $(count_left "$work/before.git")"
    rewrite "$work/before.git" "$work/after.git"
    left="$(count_left "$work/after.git")"
    echo "== Old names in history after: $left"
    echo "== Branches: $(git --git-dir="$work/before.git" for-each-ref refs/heads | wc -l) before, $(git --git-dir="$work/after.git" for-each-ref refs/heads | wc -l) after"
    echo "== Commits: $(git --git-dir="$work/before.git" rev-list --branches --tags | wc -l) before, $(git --git-dir="$work/after.git" rev-list --branches --tags | wc -l) after"
    git clone -q "$work/after.git" "$work/checkout"
    (cd "$work/checkout" && bash scripts/verify-local.sh)
    echo "== Rehearsal folder: $work (nothing was pushed)"
    [ "$left" = "0" ]
    ;;
  run)
    mirror="${3:?mirror folder}"
    backup="${mirror%/}.backup-$(date +%Y%m%d%H%M%S)"
    cp -a "$mirror" "$backup"
    echo "== Backup: $backup"
    rewrite "$backup" "$mirror.new"
    left="$(count_left "$mirror.new")"
    echo "== Old names left: $left"
    [ "$left" = "0" ] || { echo "Stopped: old names remain; nothing replaced."; exit 1; }
    git --git-dir="$mirror.new" remote add origin "$(git --git-dir="$backup" remote get-url origin)"
    rm -rf "$mirror"; mv "$mirror.new" "$mirror"
    echo "== Rewritten mirror: $mirror. See the history scrub procedure in docs/operations/INFRASTRUCTURE.md for applying reviewed refs."
    ;;
  *) sed -n '2,15p' "$0"; exit 2 ;;
esac
