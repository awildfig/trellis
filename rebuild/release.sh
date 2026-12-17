#!/usr/bin/env bash
# Assemble the Linux release archive without PowerShell.
#
#   ./release.sh                 build dist/currents-desk-<version>-linux-x64.tar.gz
#   ./release.sh --version 0.2.0 stamp another version
#   ./release.sh --stage-only    leave the staged tree in dist/.stage-linux
#
# Why this exists: `release.ps1` assembled the tar through WSL, so a Linux
# machine (and therefore CI) could not build its own artefact and the installed
# build check skipped there. This is the same staging in the tools Linux has.
#
# What goes in and what never goes in are the same rules as release.ps1: the
# rebuild, not the study of the original. vendor/, ghar*, evidence/, corpus/ and
# fixtures are not part of a release.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(dirname "$here")"
brand="${CURRENTS_BRAND:-currents-desk}"
display="${CURRENTS_DISPLAY_NAME:-Currents Desk}"
version=""
stage_only=0

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --stage-only) stage_only=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$version" ]; then
  version="$(node -e 'process.stdout.write(require("'"$here"'/server/package.json").version)')"
fi

out="$root/dist"
stage="$out/.stage-linux"
rm -rf "$stage"
mkdir -p "$stage" "$out"

cp "$here/install.sh" "$here/install.ps1" "$here/LICENSE" "$here/NOTICE.md" "$stage/"
cp -R "$here/server" "$stage/server"
cp -R "$here/ui" "$stage/ui"

# A workbench is not a product: drop test runs, logs and any installed modules.
rm -rf "$stage/server/node_modules" "$stage/server/data" "$stage/server/test"
find "$stage/server" "$stage/ui" -maxdepth 1 -type f -name "*.log" -delete 2>/dev/null || true

# The core, under the name install.sh looks for. Build it when a Go toolchain is
# present so the archive cannot quietly carry a stale binary.
engine=""
for candidate in "$here/engine/currents-engine-linux-amd64" "$here/engine/currents-engine" "$here/engine/bin/engine"; do
  [ -f "$candidate" ] && engine="$candidate" && break
done
if command -v go >/dev/null 2>&1; then
  echo "  building the engine: linux/amd64"
  ( cd "$here/engine" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o "$stage/engine" . )
  engine="$stage/engine"
elif [ -n "$engine" ]; then
  echo "  no Go toolchain: using $engine"
  cp "$engine" "$stage/engine"
else
  echo "  warning: no Linux engine binary; the tarball will refuse trading decisions"
fi

cat > "$stage/README.txt" <<EOF
$display $version

Install on Linux:
  ./install.sh

Install on Windows:
  Right-click install.ps1, Run with PowerShell, or:
    powershell -ExecutionPolicy Bypass -File install.ps1

Both installers are idempotent (running again repairs), keep the previous tree
until the new one answers /api/health, and keep your data when you uninstall.
The server needs Node 22.13 or newer with built-in SQLite.

Data lives beside the install, not inside it, so an upgrade never touches it.
Uninstall:
  ./install.sh --uninstall
  powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
EOF

# The manifest is written after every file is in place, itself excluded.
( cd "$stage" && find . -type f ! -name SHA256SUMS -printf '%P\n' | LC_ALL=C sort | while read -r file; do
    printf '%s  %s\n' "$(sha256sum "$file" | cut -d' ' -f1)" "$file"
  done > SHA256SUMS )

echo "  staged: $stage"
if [ "$stage_only" = "1" ]; then exit 0; fi

tar_path="$out/$brand-$version-linux-x64.tar.gz"
rm -f "$tar_path"
( cd "$stage" && tar --numeric-owner --owner=0 --group=0 -czf "$tar_path" . )
rm -rf "$stage"

echo
echo "Release $version in $out"
ls -lh "$tar_path" | awk '{print "  " $9 "  " $5}'
