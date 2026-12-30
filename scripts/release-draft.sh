#!/usr/bin/env bash
# Prepare an unpublished GitHub release draft from a local machine, because
# GitHub-hosted runners are not available (see docs/operations/INFRASTRUCTURE.md).
# Never publishes: the draft stays a draft until the owner says publish.
#
#   bash scripts/release-draft.sh build VERSION   build what this computer can into dist/ and packages/
#        Linux: every archive + .deb files.  macOS: every archive + both .dmg files.
#        (Windows .exe: see INFRASTRUCTURE.md, "Releases without GitHub runners".)
#   bash scripts/release-draft.sh upload VERSION FILE...   upload a receipt and the assets it covers
#   bash scripts/release-draft.sh seal VERSION    verify all build receipts and write SHA256SUMS.txt
#   bash scripts/release-draft.sh status VERSION  list the draft's files and their dates
#
# Build on a Mac with dpkg-deb for all but the Windows setup. See INFRASTRUCTURE.md
# for the Windows build and how to create the draft against the exact commit.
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

release_source() {
  local actual status
  actual="$(node -p 'require("./rebuild/server/package.json").version')"
  [ "$version" = "$actual" ] || { echo "Requested version $version does not match the source version $actual." >&2; exit 2; }
  commit="$(git rev-parse --verify HEAD)"
  status="$(git status --porcelain --untracked-files=normal)"
  [ -z "$status" ] || { echo "Use a clean checkout of $commit for draft builds and uploads." >&2; exit 2; }
}

draft_check() {
  command -v gh >/dev/null || { echo "The GitHub CLI (gh) is not installed." >&2; exit 2; }
  gh auth status >/dev/null 2>&1 || { echo "The GitHub CLI is not signed in: run gh auth login." >&2; exit 2; }
  local state target err
  err="$(mktemp)"
  if ! state="$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft 2>"$err")"; then
    if grep -qi "not found" "$err"; then echo "No release $tag exists. See the draft procedure in INFRASTRUCTURE.md." >&2
    else cat "$err" >&2; fi
    rm -f "$err"; exit 2
  fi
  rm -f "$err"
  [ "$state" = "true" ] || { echo "$tag is already published. This script only changes drafts." >&2; exit 2; }
  target="$(gh api "repos/$repo/releases" --paginate --jq ".[] | select(.tag_name == \"$tag\" and .draft) | .target_commitish")"
  [ "$target" = "$commit" ] || { echo "Draft $tag must target the full source commit $commit (currently ${target:-unknown})." >&2; exit 2; }
}

case "$cmd" in
  build)
    release_source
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
    else echo "WARNING: dpkg-deb not found, so no .deb files were built."; fi
    [ "$(tar -xOf dist/trellis-linux-x64.tar.gz ./BUILD-COMMIT)" = "$commit" ] || { echo "The archive did not come from $commit." >&2; exit 2; }
    rm -f dist/SHA256SUMS.txt   # seal writes the full list from the draft
    shopt -s nullglob
    node scripts/release-assets.mjs record "$version" "$commit" dist/TRELLIS-BUILD.json dist/install.* dist/trellis-* packages/*.dmg packages/*.deb
    echo; echo "Built $version from $commit:"; ls -1 dist packages ;;
  upload)
    release_source
    [ $# -gt 0 ] || { echo "upload needs files" >&2; exit 2; }
    node scripts/release-assets.mjs verify "$version" "$commit" "$@"
    draft_check
    gh release upload "$tag" "$@" --repo "$repo"
    echo "Uploaded $# file(s) to draft $tag. Run seal when every file is up." ;;
  seal)
    release_source
    draft_check
    work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
    mkdir "$work/assets"
    gh release download "$tag" --repo "$repo" --dir "$work/assets" --pattern '*'
    node scripts/release-assets.mjs seal "$version" "$commit" "$work/assets/"* > "$work/SHA256SUMS.txt"
    if [ ! -f "$work/assets/SHA256SUMS.txt" ]; then
      gh release upload "$tag" "$work/SHA256SUMS.txt" --repo "$repo"
    fi
    echo "Draft $tag sealed: SHA256SUMS.txt covers every file." ;;
  status)
    gh release view "$tag" --repo "$repo" --json isDraft,assets --jq '"draft: \(.isDraft)", (.assets[] | "\(.updatedAt)  \(.name)")' ;;
  *) usage ;;
esac
