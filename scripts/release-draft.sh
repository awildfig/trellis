#!/usr/bin/env bash
# Refresh the unpublished GitHub release draft from a local machine, because
# GitHub-hosted runners are not available (see docs/operations/INFRASTRUCTURE.md).
# Never publishes: the draft stays a draft until the owner says publish.
#
#   bash scripts/release-draft.sh build VERSION   build what this computer can into dist/ and packages/
#        Linux: every archive + .deb files.  macOS: every archive + both .dmg files.
#        (Windows .exe: see INFRASTRUCTURE.md, "Releases without GitHub runners", step 4.)
#   bash scripts/release-draft.sh upload VERSION FILE...   replace these files on the draft
#   bash scripts/release-draft.sh seal VERSION    rebuild SHA256SUMS.txt from every file now on the draft
#   bash scripts/release-draft.sh status VERSION  list the draft's files and their dates
#
# Usual order on a Mac: build, upload dist/* packages/*, (exe from Windows: upload), seal.
# seal refuses while any draft file is missing, or older than the commit being released.
# upload and seal need the GitHub CLI signed in (`gh auth status`) with write access.
# VERSION is the release version (e.g. 1.0.0); the release tag is v<VERSION>.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="awildfig/trellis"
cmd="${1:-}"; shift || true
usage() { sed -n 2,19p "$0"; exit 2; }
case "$cmd" in build|upload|seal|status) ;; *) usage ;; esac
version="${1:-}"
if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then shift; else
  echo "Give the release version, e.g. 1.0.0" >&2; exit 2
fi
tag="v$version"

draft_check() {
  command -v gh >/dev/null || { echo "The GitHub CLI (gh) is not installed." >&2; exit 2; }
  gh auth status >/dev/null 2>&1 || { echo "The GitHub CLI is not signed in: run gh auth login." >&2; exit 2; }
  local state err
  err="$(mktemp)"
  if ! state="$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft 2>"$err")"; then
    if grep -qi "not found" "$err"; then echo "No release $tag exists. Create the draft first (INFRASTRUCTURE.md step 6)." >&2
    else cat "$err" >&2; fi
    rm -f "$err"; exit 2
  fi
  rm -f "$err"
  [ "$state" = "true" ] || { echo "$tag is already published. This script only changes drafts." >&2; exit 2; }
}

case "$cmd" in
  build)
    echo "Clearing dist/ and packages/ (build output only)."
    rm -rf dist packages; mkdir -p packages
    bash rebuild/release.sh --version "$version"
    case "$(uname -s)" in
      Darwin)
        for arch in arm64 x64; do bash rebuild/packaging/mac/build-app.sh "dist/trellis-macos-$arch.tar.gz" "$version" "$arch" packages/; done ;;
    esac
    # .deb files build anywhere dpkg-deb exists (Linux; on a Mac: brew install dpkg, free).
    if command -v dpkg-deb >/dev/null; then
      for arch in x64 arm64; do bash rebuild/packaging/linux/build-deb.sh "dist/trellis-linux-$arch.tar.gz" "$version" "$arch" packages/; done
    else echo "WARNING: dpkg-deb not found, so no .deb files were built; seal will refuse while the draft's .deb files are older than this commit."; fi
    rm -f dist/SHA256SUMS.txt   # seal writes the full list from the draft
    echo; echo "Built $version from $(git rev-parse --short HEAD):"; ls -1 dist packages ;;
  upload)
    [ $# -gt 0 ] || { echo "upload needs files" >&2; exit 2; }
    for f in "$@"; do [ -f "$f" ] || { echo "No such file: $f" >&2; exit 2; }; done
    draft_check
    gh release upload "$tag" "$@" --clobber --repo "$repo"
    echo "Uploaded $# file(s) to draft $tag. Run seal when every file is up." ;;
  seal)
    draft_check
    # Refuse if any file on the draft is older than the commit being released.
    since="$(date -u -r "$(git log -1 --format=%ct HEAD)" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$(git log -1 --format=%ct HEAD)" +%Y-%m-%dT%H:%M:%SZ)"
    stale="$(gh release view "$tag" --repo "$repo" --json assets --jq ".assets[] | select(.name != \"SHA256SUMS.txt\" and .updatedAt < \"$since\") | .name")"
    if [ -n "$stale" ] && [ "${FORCE_SEAL:-0}" != "1" ]; then
      echo "These draft files are older than commit $(git rev-parse --short HEAD) ($since):" >&2
      echo "$stale" >&2
      echo "Rebuild and upload them first (or FORCE_SEAL=1 if they truly have not changed)." >&2; exit 2
    fi
    # Refuse if a file people are told to download is not there at all.
    have="$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')"
    missing=""
    for f in install.sh install.ps1 trellis-{linux,macos}-{x64,arm64}.tar.gz trellis-windows-x64.zip \
             Trellis-macos-{arm64,x64}.dmg Trellis-Setup-windows-x64.exe "trellis_${version}_amd64.deb" "trellis_${version}_arm64.deb"; do
      grep -qxF "$f" <<<"$have" || missing="$missing $f"
    done
    if [ -n "$missing" ] && [ "${FORCE_SEAL:-0}" != "1" ]; then
      echo "These files are not on the draft yet:$missing" >&2
      echo "Build and upload them first (or FORCE_SEAL=1 to release without them)." >&2; exit 2
    fi
    work="$(mktemp -d)"; sums="$(mktemp)"; trap 'rm -rf "$work" "$sums"' EXIT
    gh release download "$tag" --repo "$repo" --dir "$work" --pattern '*'
    rm -f "$work/SHA256SUMS.txt"
    (cd "$work" && { sha256sum -- * 2>/dev/null || shasum -a 256 -- *; }) > "$sums"
    mv "$sums" "$work/SHA256SUMS.txt"
    cat "$work/SHA256SUMS.txt"
    gh release upload "$tag" "$work/SHA256SUMS.txt" --clobber --repo "$repo"
    echo "Draft $tag sealed: SHA256SUMS.txt covers every file." ;;
  status)
    gh release view "$tag" --repo "$repo" --json isDraft,assets --jq '"draft: \(.isDraft)", (.assets[] | "\(.updatedAt)  \(.name)")' ;;
  *) usage ;;
esac
