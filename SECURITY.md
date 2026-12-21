# Security

Trellis holds exchange API keys and can send real orders, so security
reports are taken seriously and answered first.

## How to report

Please report privately, not in a public issue: open the repository's
**Security** tab and choose **Report a vulnerability**. Include what you found,
how to reproduce it, and what someone could do with it. You will get a reply
within a week, and a fix or a plan within 30 days for anything that puts keys,
funds or a computer at risk. Credit is given in the changelog unless you ask
otherwise.

## What is in scope

- Anything that lets another website, another program or another person on the
  network read or use the keys you saved, place or cancel orders, or change
  settings.
- Ways around the desk's safety limits: refusing withdrawal-enabled keys, the
  stop-loss and size limits on bots, the emergency stop.
- The installers and release files: a download that is not checked, a file
  written somewhere it should not be, a way to run code as you.
- Anything the desk sends out that is not listed under "What it sends out" in
  the README.

Not in scope: losses from a strategy behaving as configured, exchange outages,
and problems that need someone to already control your user account.

## How the desk protects you, and where that stops

- **Installed for one computer, it listens only there** (127.0.0.1). Other
  devices on your network cannot reach it. Browser requests are accepted only
  from the desk's own page: requests from other sites are refused by checking
  the Host, Origin and Sec-Fetch-Site headers, and the page sends a strict
  Content-Security-Policy and loads nothing from outside.
- **Keys are sealed on disk** with AES-256-GCM under a key derived (scrypt) from
  a random secret the installer creates in `data/install.secret`, readable only
  by your user. Anyone who can read both that file and `data/accounts.json`
  can open your keys, so protect backups the same way.
- **Never give it a key that can withdraw funds.** Use a sub-account and
  trade-only permissions, and restrict the key to your IP address where the
  exchange allows it.
- **On a server, use server mode** (`--server` or the Docker setup), never a
  tunnel or port forward to a desk installed for one computer. Server mode
  needs a password for every page and call, except the sign-in page, a health
  check that says only the version, and the TradingView alert address, which needs
  the bot's own secret; the password is stored only as an
  scrypt hash in `data/login.hash`; sessions are random 256-bit tokens in
  HttpOnly, SameSite=Strict cookies (Secure and `__Host-` over HTTPS) that end
  after 12 hours idle or 7 days and on any password change; five wrong
  passwords lock that address (for IPv6, its /64 network) out for 15 minutes; requests must name the
  desk's own address (Host) and writes must come from its own page (Origin).
  It refuses an `http://` address unless told the network is private, and sends
  HSTS over HTTPS. Sessions are kept in memory, so a restart signs everyone out.
- **Releases** are built from this repository on the maintainer's own computer
  with `scripts/release-draft.sh` and published with a SHA-256 list that both
  installers check before they unpack anything. The list comes from the same
  release as the files, so it catches a damaged or swapped download, not a
  compromised GitHub account. The files are not code-signed. To check one
  yourself, build the same version from source with `rebuild/release.sh`.
