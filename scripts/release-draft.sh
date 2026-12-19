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
# upload and seal need the GitHub CLI signed in (`gh auth status`) with write access.
# VERSION is the release version (e.g. 1.0.0); the release tag is v<VERSION>.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="awildfig/trellis"
cmd="${1:-}"; shift || true
version="${1:-}"
if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then shift; else
  [ -z "$cmd" ] || { echo "Give the release version, e.g. 1.0.0" >&2; exit 2; }
fi
tag="v$version"

draft_check() {
  local state
  state="$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft 2>/dev/null || echo missing)"
  case "$state" in
    true) ;;
    missing) echo "No release $tag exists. Create the draft first (INFRASTRUCTURE.md step 6)." >&2; exit 2 ;;
    *) echo "$tag is already published. This script only changes drafts." >&2; exit 2 ;;
  esac
}

case "$cmd" in
  build)
    rm -rf dist packages; mkdir -p packages
    bash rebuild/release.sh --version "$version"
    case "$(uname -s)" in
      Darwin)
        for arch in arm64 x64; do bash rebuild/packaging/mac/build-app.sh "dist/trellis-macos-$arch.tar.gz" "$version" "$arch" packages/; done ;;
      Linux)
        if command -v dpkg-deb >/dev/null; then
          for arch in x64 arm64; do bash rebuild/packaging/linux/build-deb.sh "dist/trellis-linux-$arch.tar.gz" "$version" "$arch" packages/; done
        else echo "dpkg-deb not found: .deb files skipped"; fi ;;
    esac
    rm -f dist/SHA256SUMS.txt   # seal writes the full list from the draft
    echo; echo "Built $version from $(git rev-parse --short HEAD):"; ls -1 dist packages ;;
  upload)
    [ $# -gt 0 ] || { echo "upload needs files" >&2; exit 2; }
    draft_check
    gh release upload "$tag" "$@" --clobber --repo "$repo"
    echo "Uploaded $# file(s) to draft $tag. Run seal when every file is up." ;;
  seal)
    draft_check
    work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
    gh release download "$tag" --repo "$repo" --dir "$work" --pattern '*' --skip-existing
    rm -f "$work/SHA256SUMS.txt"
    (cd "$work" && sha256sum -- * 2>/dev/null || shasum -a 256 -- *) > "$work/SHA256SUMS.txt.new"
    mv "$work/SHA256SUMS.txt.new" "$work/SHA256SUMS.txt"
    cat "$work/SHA256SUMS.txt"
    gh release upload "$tag" "$work/SHA256SUMS.txt" --clobber --repo "$repo"
    echo "Draft $tag sealed: SHA256SUMS.txt covers every file." ;;
  status)
    gh release view "$tag" --repo "$repo" --json isDraft,assets --jq '"draft: \(.isDraft)", (.assets[] | "\(.updatedAt)  \(.name)")' ;;
  *)
    sed -n 2,16p "$0"; exit 2 ;;
esac
