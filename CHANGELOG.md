# Changelog

Everything a user would notice, newest first. Versions follow
[semantic versioning](https://semver.org).

## Unreleased

### Install and update
- One-line install on macOS, Linux and Windows. No administrator rights, no Go
  and no settings to type: if Node 22 is missing the installer downloads it into
  the install folder, and every download is checked against its SHA-256.
- Starts at login on all three systems: a launchd agent on macOS (new), a
  systemd user service on Linux (optionally at boot), and a hidden logon task on
  Windows. Without any of those it runs in the background.
- New `currents-desk` command: `status`, `open`, `start`, `stop`, `restart`,
  `logs`, `update` (with automatic roll-back), `backup` and `uninstall`.
- The installer creates the secret that seals your exchange keys, so keys can
  be saved on a fresh install. Earlier installs' `state.json` is renamed to
  `desk.json`. Tests are no longer copied into the install.
- Prebuilt releases for Linux (x64, arm64), macOS (Intel, Apple silicon) and
  Windows (x64), with a SHA-256 list and signed build provenance.

### Privacy and security
- The brand fonts are now served by the desk itself, so the page loads nothing
  from outside your computer, and the Content-Security-Policy allows only the
  desk's own address.

### Project
- `SECURITY.md`, `CONTRIBUTING.md`, issue templates and this changelog.
