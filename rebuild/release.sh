#!/usr/bin/env bash
# Build the release archives: one per system and processor, each with its own
# prebuilt engine, so nobody who installs needs Go.
#
#   ./release.sh                     every target, version from server/package.json
#   ./release.sh --version 1.0.0     assert the source version
#   ./release.sh --target linux-x64  one target only (repeatable)
#   ./release.sh --host              only the target for this computer
#
# Output in dist/:
#   trellis-linux-x64.tar.gz     trellis-linux-arm64.tar.gz
#   trellis-macos-x64.tar.gz     trellis-macos-arm64.tar.gz
#   trellis-windows-x64.zip
#   install.sh, install.ps1            the one-line installers, as release files
#   SHA256SUMS.txt                     one line per file above; the installers check it
#
# The archive names carry no version, so the installers can always ask GitHub
# for "the latest release" by a fixed name. The version is in each archive's
# VERSION file and in the release tag.
#
# Needs: Go 1.24 or newer, Node (to read the version), tar, and zip or python3.
# The engine is pure Go with CGO off, so one Linux machine builds every target.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(dirname "$here")"
version=""
targets=()
ALL_TARGETS=(linux-x64 linux-arm64 macos-x64 macos-arm64 windows-x64)

host_target() {
  local os arch
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=macos ;; MINGW*|MSYS*|CYGWIN*) os=windows ;; *) os=unknown ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) arch=unknown ;; esac
  echo "$os-$arch"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="${2#v}"; shift 2 ;;
    --target) targets+=("$2"); shift 2 ;;
    --host) targets+=("$(host_target)"); shift ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ ${#targets[@]} -gt 0 ] || targets=("${ALL_TARGETS[@]}")
source_version="$(node -p 'require(process.argv[1]).version' "$here/server/package.json")"
if [ -n "$version" ] && [ "$version" != "$source_version" ]; then
  echo "Requested version $version does not match the source version $source_version." >&2
  exit 2
fi
version="$source_version"
# Two different builds must never carry one number: the Mac and Linux launchers
# only replace an installed copy with a higher one (docs/operations/VERSIONING.md).
set_at="$(git -C "$root" log -1 --format=%h -G'"version":' -- rebuild/server/package.json 2>/dev/null || true)"
if [ -n "$set_at" ]; then
  since="$(git -C "$root" rev-list --count "$set_at..HEAD" -- rebuild ':!rebuild/server/test' ':!rebuild/ui/test' 2>/dev/null || echo 0)"
  [ "$since" = 0 ] || echo "WARNING: the program changed in $since commit(s) since version $version was set. Before giving this build to anyone, run: node scripts/new-version.mjs" >&2
fi
command -v go >/dev/null 2>&1 || { echo "Go 1.24 or newer is needed to build the engine." >&2; exit 1; }

umask 022
source_dir="$here"
commit="uncommitted"
if candidate="$(git -C "$root" rev-parse --verify HEAD 2>/dev/null)" &&
   status="$(git -C "$root" status --porcelain --untracked-files=normal)" && [ -z "$status" ]; then
  snapshot="$(mktemp -d)"
  trap 'rm -rf "$snapshot"' EXIT
  git -C "$root" archive "$candidate" rebuild | tar -x -C "$snapshot"
  source_dir="$snapshot/rebuild"
  commit="$candidate"
fi

out="$root/dist"
rm -rf "$out"
mkdir -p "$out"

sha256_line() { # file name
  if command -v sha256sum >/dev/null 2>&1; then printf '%s  %s\n' "$(sha256sum "$1" | cut -d' ' -f1)" "$2"
  else printf '%s  %s\n' "$(shasum -a 256 "$1" | cut -d' ' -f1)" "$2"; fi
}

make_zip() { # dir zipfile
  if command -v zip >/dev/null 2>&1; then (cd "$1" && zip -qrX "$2" .)
  else python3 - "$1" "$2" <<'PY'
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for base, dirs, files in os.walk(src):
        dirs.sort()
        for f in sorted(files):
            full = os.path.join(base, f)
            z.write(full, os.path.relpath(full, src))
PY
  fi
}

for target in "${targets[@]}"; do
  os="${target%-*}"; arch="${target#*-}"
  case "$os" in linux) goos=linux ;; macos) goos=darwin ;; windows) goos=windows ;; *) echo "unknown target $target" >&2; exit 2 ;; esac
  case "$arch" in x64) goarch=amd64 ;; arm64) goarch=arm64 ;; *) echo "unknown target $target" >&2; exit 2 ;; esac

  stage="$out/.stage-$target"
  mkdir -p "$stage"
  cp -R "$source_dir/server" "$stage/server"
  cp -R "$source_dir/ui" "$stage/ui"
  # A release is the product, not the workbench.
  rm -rf "$stage/server/node_modules" "$stage/server/data" "$stage/server/test" "$stage/ui/test"
  find "$stage" -name '*.log' -delete
  cp "$source_dir/LICENSE" "$source_dir/NOTICE.md" "$stage/"
  printf '%s\n' "$version" > "$stage/VERSION"
  printf '%s\n' "$commit" > "$stage/BUILD-COMMIT"

  engine_name="engine"; [ "$os" = windows ] && engine_name="engine.exe"
  echo "  building the engine for $target"
  # BUILD-COMMIT identifies the archived source. Go has no checkout to inspect there.
  (cd "$source_dir/engine" && GOOS=$goos GOARCH=$goarch CGO_ENABLED=0 \
    go build -buildvcs=false -trimpath -ldflags "-s -w" -o "$stage/$engine_name" .)

  if [ "$os" = windows ]; then
    cp "$source_dir/install.ps1" "$source_dir/install.cmd" "$source_dir/trellis.ps1" "$source_dir/trellis.cmd" "$stage/"
    cat > "$stage/README.txt" <<EOF
Trellis $version for Windows

To install, double-click install.cmd. It needs no administrator rights and
nothing else installed first: if Node 22 is missing it downloads it into the
install folder only. When it finishes, the desk opens in your browser at
http://127.0.0.1:8790 and starts every time you log in.

Afterwards, in a new terminal window:
  trellis status | stop | start | open | logs | update | backup | uninstall

Your settings and encrypted keys are kept in %LOCALAPPDATA%\\trellis\\data
and are not removed when you uninstall.
EOF
  else
    cp "$source_dir/install.sh" "$source_dir/trellis" "$stage/"
    chmod +x "$stage/install.sh" "$stage/trellis" "$stage/$engine_name"
    cat > "$stage/README.txt" <<EOF
Trellis $version for $os ($arch)

To install, run this in a terminal in this folder:
  ./install.sh

It needs no administrator rights and nothing else installed first: if Node 22 is
missing it downloads it into the install folder only. When it finishes, the desk
is running at http://127.0.0.1:8790 and starts every time you log in.

Afterwards:
  trellis status | stop | start | open | logs | update | backup | uninstall

Your settings and encrypted keys are kept in ~/.local/share/trellis/data
and are not removed when you uninstall.
EOF
  fi

  # A per-file manifest inside the archive, for anyone who wants to check a tree.
  (cd "$stage" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | while read -r f; do
      sha256_line "$f" "$f"; done > SHA256SUMS)

  if [ "$os" = windows ]; then
    make_zip "$stage" "$out/trellis-$target.zip"
  else
    # No names from the computer that built it: GNU tar's options first, then the
    # Mac's own tar, which also must not add its "._" companion files.
    (cd "$stage" && export COPYFILE_DISABLE=1 &&
      { tar --owner=0 --group=0 --numeric-owner -czf "$out/trellis-$target.tar.gz" . 2>/dev/null ||
        tar --uid 0 --gid 0 --uname "" --gname "" -czf "$out/trellis-$target.tar.gz" .; })
  fi
  rm -rf "$stage"
done

cp "$source_dir/install.sh" "$source_dir/install.ps1" "$out/"
(cd "$out" && sums="$(for f in $(ls | LC_ALL=C sort); do sha256_line "$f" "$f"; done)" && printf "%s\n" "$sums" > SHA256SUMS.txt)

echo
echo "Trellis $version in $out"
(cd "$out" && ls -l | awk 'NR > 1 {printf "  %-36s %6.1f MB\n", $9, $5 / 1048576}')
