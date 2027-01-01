# Versions

One number names one build. It is written in one place, `version` in `rebuild/server/package.json`, and everything else reads it from there: the foot of every screen, Settings, `trellis version`, the installers, the package names and the settings file export.

## The rule

**Before any build is given to a person, even to test, it gets a new number.** Never give two different builds the same one: the Mac app and the Linux package replace an installed copy only when theirs is higher, and nobody can tell two equal numbers apart.

1. While working, list what a user would notice under "Unreleased" in [CHANGELOG.md](../../CHANGELOG.md). Leave the number alone.
2. When a build is wanted: `node scripts/new-version.mjs minor` for new features, `patch` for fixes only. It sets the number and moves the notes under it.
3. Add a row below, run `bash scripts/verify-local.sh`, and merge as "Version X.Y.Z".
4. Build from that commit ([steps](INFRASTRUCTURE.md#releases-without-github-runners)). `rebuild/release.sh` refuses a mismatched version and records the commit of clean builds. The draft workflow requires build receipts for that commit.

`rebuild/server/test/version.test.mjs` fails if the number, the changelog and `PROJECT-STATE.json` disagree.

## What this does not do

Changing the number publishes nothing. A release becomes public only when the owner says so and the draft is published. Do not push `v*` tags: they start the release workflow, which makes a draft. The commit in the table is the record until then.

## Builds given out

**Source provenance after the history cleanup.** The table records the original build commits embedded in the published archives. The v1.3.0 tag now points to `46f981f73394b4571047632d378f538acd6e88da` and v1.3.1 points to `79af6a2abd07bbc8e0d98f508141c5a2bdf1d1bb`. Both source trees and all published archive bytes were verified after retagging. Give the next build a new version and record its clean-history commit.

| Version | Built from | Date | Status |
|---|---|---|---|
| 1.6.0 | The commit that sets `rebuild/server/package.json` to 1.6.0 | 1 Jan 2027 | Cruiser archive candidate for Mac, Windows and Linux. |
| 1.5.1 | The commit that sets `rebuild/server/package.json` to 1.5.1 | 31 Dec 2026 | Local-first runtime and TradingView alert setup candidate. |
| 1.5.0 | The commit that sets `rebuild/server/package.json` to 1.5.0 | 31 Dec 2026 | TA-Lib and Smart Money Concepts release candidate. |
| 1.4.0 | `d44dadb585f968135c784733674c9497e8e9d6ee` | 30 Dec 2026 | [GitHub archive prerelease](https://github.com/awildfig/trellis/releases/tag/v1.4.0). Native installer and live Demo checks pending. |
| 1.3.1 | `652e7749811e8368aab261fbcbfa40d5909f5ccb` | 30 Dec 2026 | [GitHub prerelease](https://github.com/awildfig/trellis/releases/tag/v1.3.1) with five verified archives and two Debian packages. Native installers and live Demo verification pending |
| 1.3.0 | `f3d32cf0021e1656733e7038181c30fa4f2c8748` | 30 Dec 2026 | [GitHub prerelease](https://github.com/awildfig/trellis/releases/tag/v1.3.0) with five verified archives and two Debian packages. Native installers and live Demo verification pending |
| 1.2.1 | the commit that sets `rebuild/server/package.json` to 1.2.1 | 30 Dec 2026 | Release candidate. Native installer and Demo verification pending |
| 1.2.0 | the commit "Version 1.2.0" (`git log -1 -G'"version": "1.2.0"' -- rebuild/server/package.json`) | 29 Dec 2026 | Windows test build: new ready-made bots |
| 1.1.0 | `1c88816` | 29 Dec 2026 | Not built for anyone |
| 1.0.0 | `96515ff` | 29 Dec 2026 | Windows test build; the program is the same as 1.1.0 apart from its number |
| 1.0.0 | `2bd15fb`, `cbeb5f1` | 29 Dec 2026 | Withdrawn: the Manual bot could leave part of a trade without a stop |
| 1.0.0 | `cc30640`, `3034d7f`, `3160511` | 18 to 28 Dec 2026 | Older test builds, replaced |
