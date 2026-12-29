# Infrastructure and operations

Updated 18 Dec 2026.

## Permanent constraint: no billed GitHub resources

GitHub billed usage for this repository's owner is exhausted and will not be restored (owner, 18 Dec 2026). Treat this as permanent.

- Do not depend on GitHub-hosted Actions runners, Codespaces, LFS or paid storage.
- Do not request billing restoration, recommend plan upgrades, buy usage or wait for a reset.
- Do not add workflows that need billed GitHub resources.
- Ordinary git, pull requests, issues, releases and the REST API remain available.
- The workflow files in `.github/workflows/` stay as documentation of the checks and may run if capacity ever exists; their results are extra evidence only. Never wait on them.

**The gate is local verification**: `bash scripts/verify-local.sh` (engine vet, test and build; server tests; screen crawl when Playwright is installed). Options: `--release` also builds every release archive into `dist/`; `--docker` also builds the container image. Always report which you ran and the result line.

## Where things run

| What | Where | Notes |
|---|---|---|
| Source of truth | `github.com/awildfig/trellis`, branch `main` (public, MIT) | Agents work on their own branch, open a PR, verify locally, squash-merge (owner's standing approval) |
| Build and tests | Any Linux, macOS or Windows machine with Go 1.24+ and Node 22 | No package installs needed: the server has no dependencies, the engine is stdlib Go |
| Screen crawl | Needs Playwright with Chromium | Skipped with a warning when missing |
| Live exchange checks | The owner's own computer | Bybit and Binance block some cloud regions (Bybit answers with a CloudFront country block, Binance with HTTP 451). The owner types demo keys into the app's Accounts screen; keys never go in chat, files or commits |
| Landing page | joincurrents.io/trellis, from a separate private site repository | Not indexed until the owner's go |

## Releases without GitHub runners

All packaging runs on local machines. **Preferred method:** `scripts/release-draft.sh` does steps 1-3, 5 and 7 in one place: `bash scripts/release-draft.sh build 1.0.0` (archives, plus .dmg on a Mac or .deb on Linux), `bash scripts/release-draft.sh upload 1.0.0 dist/* packages/*`, then `bash scripts/release-draft.sh seal 1.0.0` once the Windows .exe is also uploaded (`seal` refuses while a file people are told to download is missing or older than the commit). Upload and seal need the GitHub CLI signed in on that computer. Cloud agent sessions cannot edit releases or push tags (HTTP 403), so this runs on the owner's computer, usually by Remote Control during the live sitting.

Nothing is published without the owner's explicit go; pre-releases break the one-line installer (it asks for `releases/latest`).

0. **Version:** run `node scripts/new-version.mjs minor` (or `patch`) and merge that first; see [VERSIONING.md](VERSIONING.md). Use that number wherever the steps below say `1.0.0`. The first public release carries whatever number is current then; the old unpublished `v1.0.0` draft holds 18 Dec files and is superseded.
1. **Archives (any Linux or macOS machine):** `bash rebuild/release.sh --version 1.0.0` writes `dist/trellis-{linux,macos}-{x64,arm64}.tar.gz`, `dist/trellis-windows-x64.zip`, `install.sh`, `install.ps1` and `SHA256SUMS.txt`. Verified 18 Dec 2026 on Linux. Or `bash scripts/verify-local.sh --release`.
2. **macOS .dmg (needs a Mac, for `hdiutil`):** `bash rebuild/packaging/mac/build-app.sh dist/trellis-macos-arm64.tar.gz 1.0.0 arm64 packages/` (and the x64 archive).
3. **Linux .deb (any Linux):** `bash rebuild/packaging/linux/build-deb.sh dist/trellis-linux-x64.tar.gz 1.0.0 x64 packages/` (and arm64).
4. **Windows .exe (needs Windows with Inno Setup 6):** extract `trellis-windows-x64.zip`, then `ISCC.exe /Q /DVersion=1.0.0 /DSource=<extracted folder> /DOutDir=packages rebuild\packaging\windows\trellis.iss`.
5. **Checksums:** `seal` rebuilds `SHA256SUMS.txt` from every file on the draft (manual fallback: hash all release files together into one `SHA256SUMS.txt`).
6. **Draft release via the REST API** (no runner): create or reuse the draft for tag `v1.0.0` (`gh api -X POST repos/awildfig/trellis/releases -f tag_name=v1.0.0 -f target_commitish=<sha> -f name="Trellis 1.0.0" -F draft=true`), then upload each file to the release's `upload_url` (`https://uploads.github.com/repos/awildfig/trellis/releases/<id>/assets?name=<file>`, `Content-Type: application/octet-stream`). Replacing an asset deletes the old copy: the owner approved replacing v1.0.0 draft files on 18 Dec; any other release needs the owner's go. `upload` does this with `--clobber`. Keep the release a **draft** until the owner says publish.
7. **Check:** every asset's `updated_at` is after the last merge; `SHA256SUMS.txt` matches; `draft: true`.

**Publishing warning:** publishing the draft creates the `v1.0.0` tag, which triggers `release.yml` and asks for billed runners. Expect that run to queue or fail; it is not needed because the assets are already attached. Do not wait on it; the owner may disable the workflow in repository settings.

The `release.yml` workflow creates a draft on `v*.*.*` tags. Because pushing such a tag would try to start billed runners, agents record recovery points as commits (tag pushes are refused from cloud sessions; where allowed, use `checkpoint-YYYY-MM-DD-<slug>` tags) and never push `v*` tags without the owner's go.

## History scrub (Stage 4, owner's go only)

`scripts/scrub-history.sh` replaces the old pre-rename names everywhere in history: file contents (text only), file paths, commit and tag messages, and people lines. It reads a private rules file (`old==>new` or `regex:pattern==>new` per line) that is never committed, rewrites through `git fast-export | scripts/scrub-history.mjs | git fast-import`, and needs only git and Node.

- `scripts/scrub-history.sh rehearse <rules> [<repo-url>]` mirror-clones into a temporary folder, rewrites every branch and tag, counts lines still holding an old name, and runs `scripts/verify-local.sh` on the rewritten copy. Pushes nothing.
- `scripts/scrub-history.sh run <rules> <mirror-folder>` backs up the mirror, rewrites it, and stops if any old name is left. The push (`git push --mirror --force`) is the owner's step, on their go.

Rehearsed 21 Dec 2026 (G-22): 777 matching lines before, 0 after, every branch and commit kept, local verification PASS on the rewritten copy, and the current `main` tree identical before and after (current files already hold no old name). GitHub keeps `refs/pull/*` read-only: after the real run, ask GitHub Support to purge cached pull-request views.

## Access

- GitHub: through the agent's normal GitHub connection. Repository settings (About text, vulnerability reporting, visibility) are the owner's.
- Exchange keys: entered by the owner in the app only. The app stores them sealed under `data/install.secret`; never commit `data/`.
- Environment variables the desk reads (names only): `PORT`, `TRELLIS_PUBLIC_ORIGIN`, `TRELLIS_OFFLINE`, `TRELLIS_BOTS`, `TRELLIS_BANDS`, `TRELLIS_LIQ_FEED`, `TRELLIS_UNIVERSE`, `TRELLIS_PREVIEW_EXCHANGES`, `TRELLIS_DATA`, `TRELLIS_SECRET`, `TRELLIS_LOGIN_PASSWORD_HASH`, `TRELLIS_TLS_CERT`, `TRELLIS_TLS_KEY`, `TRELLIS_<EXCHANGE>_REST`, `TRELLIS_BYBIT_WS`, `TRELLIS_ENGINE_*` (full list: `grep -rhoE "TRELLIS_[A-Z_]+" rebuild/server/src | sort -u`). In some cloud sandboxes Node's `fetch` needs `NODE_USE_ENV_PROXY=1`.
