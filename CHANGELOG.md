# Changelog

Everything a user would notice, newest first. Versions follow
[semantic versioning](https://semver.org).

## Unreleased

### Bots
- Averaging bots trade on Bybit: the stop and target go on the exchange as soon
  as a trade opens, the next averaging orders rest there, and Trellis picks up
  where it left off after a restart without sending anything twice.
- Stop all bots, on My bots, halts every bot at once, with the choice to close
  every open bot trade too. Resume bots undoes it.
- Trellis checks each connected account at start and every half minute, and
  shows positions on the exchange that no bot opened. It leaves them alone.

### Trading on Bybit
- Accounts lists all seven exchanges with what connecting each one needs and
  whether it has demo money. Bybit is ready; the others show "Coming later"
  until each passes a check on the real exchange.

### Install and update
- Double-click installers: a `.dmg` for Mac (Apple silicon and Intel), a setup
  `.exe` for Windows and a `.deb` for Ubuntu and Debian. Not code-signed yet, so
  the first open shows the system's "unverified developer" warning.
- One-line install on macOS, Linux and Windows. No administrator rights, no Go
  and no settings to type: if Node 22 is missing the installer downloads it into
  the install folder, and every download is checked against its SHA-256.
- Starts at login on all three systems: a launchd agent on macOS (new), a
  systemd user service on Linux (optionally at boot), and a hidden logon task on
  Windows. Without any of those it runs in the background.
- New `trellis` command: `status`, `open`, `start`, `stop`, `restart`,
  `logs`, `update` (with automatic roll-back), `backup` and `uninstall`.
- The installer creates the secret that seals your exchange keys, so keys can
  be saved on a fresh install. Earlier installs' `state.json` is renamed to
  `trellis.json`. Tests are no longer copied into the install.
- Prebuilt releases for Linux (x64, arm64), macOS (Intel, Apple silicon) and
  Windows (x64), with a SHA-256 list and signed build provenance.

### Run it on a server
- Server mode: the desk can run on a server and be opened from any browser.
  It asks for a password (stored only as a hash), keeps sessions in secure
  cookies, locks an address out after five wrong passwords, and signs every
  other device out when the password changes.
- `install.sh --server https://your.address` sets it up on Linux, starts it at
  boot, and prints a first password once. `trellis password` changes it.
- Docker: `docker compose up -d` with your domain in `.env` runs the desk behind
  Caddy with free automatic HTTPS.

### Privacy and security
- The brand fonts are now served by the desk itself, so the page loads nothing
  from outside your computer, and the Content-Security-Policy allows only the
  desk's own address.

### Project
- `SECURITY.md`, `CONTRIBUTING.md`, issue templates, this changelog, and `docs/LIFECYCLES.md`, which draws the install, running, session and sign-in state machines.
- An install cut short is finished or undone by the next run, and `trellis status` says so.
