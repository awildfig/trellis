# Infrastructure and operations

Updated 30 Dec 2026.

## Permanent constraint: no billed GitHub resources

GitHub billed usage for this repository's owner is exhausted and will not be restored (owner, 18 Dec 2026). Treat this as permanent.

- Do not depend on GitHub-hosted Actions runners, Codespaces, LFS or paid storage.
- Do not request billing restoration, recommend plan upgrades, buy usage or wait for a reset.
- Do not add workflows that need billed GitHub resources.
- Ordinary git, pull requests, issues, releases and the REST API remain available.
- The workflow files in `.github/workflows/` stay as documentation of the checks and may run if capacity ever exists; their results are extra evidence only. Never wait on them.

**The gate is local verification**: `bash scripts/verify-local.sh` (engine vet, test and build, server tests and screen crawl). Options: `--release` also builds every release archive into `dist/`; `--docker` also builds the container image. Always report which you ran and the result line.

## Where things run

| What | Where | Notes |
|---|---|---|
| Source of truth | `github.com/awildfig/trellis`, branch `main` (public, MIT) | Agents work on their own branch, open a PR, verify locally, squash-merge (owner's standing approval) |
| Build and tests | Any Linux, macOS or Windows machine with Go 1.24+ and Node 22 | No package installs needed: the server has no dependencies, the engine is stdlib Go |
| Screen crawl | Needs Playwright with Chromium | The gate fails if Playwright or Chromium is missing |
| Live exchange checks | The owner's own computer | Bybit and Binance block some cloud regions (Bybit answers with a CloudFront country block, Binance with HTTP 451). The owner types demo keys into the app's Accounts screen; keys never go in chat, files or commits |
| Landing page | joincurrents.io/trellis, from a separate private site repository | Not indexed until the owner's go |

## Releases without GitHub runners

Run packaging on a clean checkout of the exact versioned commit that passed local verification. Use a Mac with hdiutil and dpkg-deb for the five archives, two disk images and two Debian packages. Use Windows with Inno Setup 6 for the setup executable. Cloud sessions can build the archives and Debian packages. Native installer checks run on the owner's computers.

For an approved archive prerelease, verify the exact files against their build receipt, include the receipt in `SHA256SUMS.txt`, and verify the draft downloads before publishing. GitHub may accept draft changes while rejecting binary uploads with the managed credential. In that case, use an isolated GitHub CLI device sign-in and have the authorised user complete GitHub's approval. Verify the public tag and every download after publication. The full native package set is required for the stable release seal below.

1. **Pin the build.** Follow [VERSIONING.md](VERSIONING.md) if the code changed since the last version was set. In the clean checkout, set the version and source commit for this run.

   ```sh
   version=$(node -p 'require("./rebuild/server/package.json").version')
   source_commit=$(git rev-parse HEAD)
   bash scripts/verify-local.sh
   bash scripts/release-draft.sh build "$version"
   ```

   The build writes `dist/TRELLIS-BUILD.json` with the source version, commit and asset hashes. Each archive includes `VERSION` and `BUILD-COMMIT`. Linux can run the same command for the archives and Debian packages. Use the Mac output as the complete base set for the draft.

2. **Build the Windows setup.** At the same commit on Windows, copy `trellis-windows-x64.zip` and `TRELLIS-BUILD.json` from the Mac build into the ignored `dist/` folder. In PowerShell, run the wrapper with the path to your Inno Setup compiler.

   ```powershell
   $version = (Get-Content rebuild/server/package.json -Raw | ConvertFrom-Json).version
   $sourceCommit = git rev-parse HEAD
   node scripts/release-assets.mjs windows $version $sourceCommit dist/trellis-windows-x64.zip dist/TRELLIS-BUILD.json 'C:\Program Files (x86)\Inno Setup 6\ISCC.exe'
   ```

   The wrapper verifies the input archive and writes the setup executable and `TRELLIS-WINDOWS-BUILD.json` under `packages/`. Keep them together.

3. **Test the same build.** Install and test the Mac and Windows packages locally and record the exact version and commit in the [verification matrix](../verification/VERIFICATION.md). Use those packages for the isolated Demo session.
4. **Prepare a version-matched draft on the owner's go.** With GitHub CLI access, create the draft using the command below and add notes from the changelog. The v1.0.0 draft holds older assets. Use the new version's tag and leave the old draft in place. Copy the Windows output into `packages/` on the Mac before uploading.

   ```sh
   gh release create "v$version" --draft --target "$source_commit" --title "Trellis $version"
   bash scripts/release-draft.sh upload "$version" dist/* packages/*
   bash scripts/release-draft.sh seal "$version"
   ```

   Upload requires the receipts and their files. Seal downloads the draft assets and checks the target commit, expected file list, both receipts and every hash before writing `SHA256SUMS.txt`. It verifies an existing identical checksum file on retry. Any replacement needs the owner's explicit approval.

5. **Publish only on the owner's go.** Publish as a normal release so the one-line installer can find it via `releases/latest`. Verify the installer after publish. Publishing creates the version tag and may start the existing workflow. Use the locally sealed assets and continue without waiting for hosted checks.

## History scrub (Stage 4, owner's go only)

`scripts/scrub-history.sh` rewrites old names in text files, paths, commit and tag messages, and Git identities. It reads a private rules file (`old==>new` or `regex:pattern==>new` per line) that is kept outside the repository.

- `scripts/scrub-history.sh rehearse <rules> [<repo-url>]` rewrites branches and tags in a temporary copy and runs local verification.
- With the owner's approval, verify a recoverable backup and push only the reviewed branches and tags atomically, with an explicit lease for each remote tip. A fresh mirror and a reachable-object scan verify the result. GitHub's `refs/pull/*` require GitHub's assistance.

Completed on 30 December 2026. The rewrite preserved the branch tip file trees and the two prerelease source trees. An independent public replacement then took the canonical URL with 15 clean branches and both tags. The original repository and its historical pull requests are private. A fresh mirror found no matches, the tested historic public URLs returned 404 and all 22 prerelease downloads matched the originals.

## Access

- GitHub: through the agent's normal GitHub connection. Repository settings (About text, vulnerability reporting, visibility) are the owner's.
- Exchange keys: entered by the owner in the app only. The app stores them sealed under `data/install.secret`; never commit `data/`.
- Environment variables the desk reads (names only): `PORT`, `TRELLIS_PUBLIC_ORIGIN`, `TRELLIS_OFFLINE`, `TRELLIS_BOTS`, `TRELLIS_BANDS`, `TRELLIS_LIQ_FEED`, `TRELLIS_UNIVERSE`, `TRELLIS_PREVIEW_EXCHANGES`, `TRELLIS_DATA`, `TRELLIS_SECRET`, `TRELLIS_LOGIN_PASSWORD_HASH`, `TRELLIS_TLS_CERT`, `TRELLIS_TLS_KEY`, `TRELLIS_<EXCHANGE>_REST`, `TRELLIS_BYBIT_WS`, `TRELLIS_ENGINE_*` (full list: `grep -rhoE "TRELLIS_[A-Z_]+" rebuild/server/src | sort -u`). In some cloud sandboxes Node's `fetch` needs `NODE_USE_ENV_PROXY=1`.
