# Trellis

Trellis is a free, open source desk for running trading bots on perpetual futures. It runs on your own computer or your own server, with no licence key, account, subscription or fee of any kind, and every feature is available to everyone. Trellis code and branding use the [MIT licence](LICENSE). The [third-party notices](rebuild/NOTICE.md) cover bundled software.

The product name and visual identity follow the Currents Trading Desk Brand and Design Guide v1.0 dated 11 December 2026.

## Use at your own risk

Trellis can sign and send real orders to real exchanges with your API keys. It is unfinished, it is not financial advice, and you can lose money with it, including more than you meant to risk on a leveraged position. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before you give it a key, start with a small sub-account, and never give it a key that can withdraw funds. The software is provided as is, without warranty of any kind; see [LICENSE](LICENSE).

## Screenshots

The Dashboard shows open deals, account equity and the bots running on each market. These examples use a local practice exchange. [Browse every desktop and phone screen](docs/SCREENSHOTS.md).

[![Trellis Dashboard with running bots and a closed trade](docs/screenshots/dashboard-desktop.png)](docs/screenshots/dashboard-desktop.png)

### On a phone

| Dashboard | My bots | Terminal | Create a bot |
| --- | --- | --- | --- |
| [![Dashboard on a phone](docs/screenshots/dashboard-phone.png)](docs/screenshots/dashboard-phone.png) | [![My bots on a phone](docs/screenshots/bots-phone.png)](docs/screenshots/bots-phone.png) | [![Terminal on a phone](docs/screenshots/terminal-phone.png)](docs/screenshots/terminal-phone.png) | [![Create a bot on a phone](docs/screenshots/create-phone.png)](docs/screenshots/create-phone.png) |

<details>
<summary>Trading, account setup and bot screens on desktop</summary>

| Trading | Setup and monitoring |
| --- | --- |
| **My bots** [![My bots](docs/screenshots/bots-desktop.png)](docs/screenshots/bots-desktop.png) | **Strategy bot** [![Strategy bot](docs/screenshots/strategy-bot-desktop.png)](docs/screenshots/strategy-bot-desktop.png) |
| **Terminal** [![Terminal](docs/screenshots/terminal-desktop.png)](docs/screenshots/terminal-desktop.png) | **Create a bot** [![Create a bot](docs/screenshots/create-desktop.png)](docs/screenshots/create-desktop.png) |
| **Deals** [![Deals](docs/screenshots/deals-desktop.png)](docs/screenshots/deals-desktop.png) | **Positions and P&L** [![Positions and P&L](docs/screenshots/positions-desktop.png)](docs/screenshots/positions-desktop.png) |
| **Accounts** [![Accounts](docs/screenshots/accounts-desktop.png)](docs/screenshots/accounts-desktop.png) | **Your first trade** [![Your first trade](docs/screenshots/first-trade-desktop.png)](docs/screenshots/first-trade-desktop.png) |
| **Manual bot** [![Manual bot](docs/screenshots/manual-bot-desktop.png)](docs/screenshots/manual-bot-desktop.png) | **Setting it up** [![Setting up the Manual bot](docs/screenshots/manual-setup-desktop.png)](docs/screenshots/manual-setup-desktop.png) |
| **Liquidation scalper** [![Liquidation scalper](docs/screenshots/bots-bot1-desktop.png)](docs/screenshots/bots-bot1-desktop.png) | **Screener** [![Screener](docs/screenshots/liquidity-desktop.png)](docs/screenshots/liquidity-desktop.png) |
| **Strategy builder** [![Strategy builder](docs/screenshots/strategies-desktop.png)](docs/screenshots/strategies-desktop.png) | **TradingView signal bot** [![TradingView signal bot](docs/screenshots/signal-bot-desktop.png)](docs/screenshots/signal-bot-desktop.png) |
| **Hedge bot** [![Hedge bot](docs/screenshots/hedge-desktop.png)](docs/screenshots/hedge-desktop.png) | **Grids** [![Grids](docs/screenshots/grids-desktop.png)](docs/screenshots/grids-desktop.png) |
| **Liquidation bands** [![Liquidation bands](docs/screenshots/bands-desktop.png)](docs/screenshots/bands-desktop.png) | **Band bot** [![Band bot](docs/screenshots/band-bot-desktop.png)](docs/screenshots/band-bot-desktop.png) |

</details>

## What this is

Trellis runs bots, a manual order terminal and market screens for perpetual futures on several exchanges, from one page in your browser. There is no licence check anywhere: no key, lease, account or outside service is needed to build or run it. Requests to Bybit carry the project's Bybit broker ID; see [rebuild/README.md](rebuild/README.md). Bybit Demo Trading is available from [Bybit](https://www.bybit.com/). It is not approved for live trading or production deployment. Read the "What it does not do" section in [rebuild/README.md](rebuild/README.md) before running it.

## Layout

The browser interface talks to the control plane, which serves the API and asks the decision engine to evaluate bot actions. Start with the [product guide](rebuild/README.md) for supported behaviour and limitations.

For development, read the [current checkpoint](PROJECT-STATE.json) and [next tasks](NEXT.md) alongside the [roadmap](ROADMAP.md). The roadmap includes planned work. Check the [verification guide](docs/verification/VERIFICATION.md) for the evidence required before release.

- [rebuild/README.md](rebuild/README.md): what Trellis does, what it does not do yet, and how to run or install it.
- [rebuild/NOTICE.md](rebuild/NOTICE.md): licence, brand and broker ID notices.
- [rebuild/ui/assets/NOTICE.md](rebuild/ui/assets/NOTICE.md): the Currents mark and how to use it.
- `rebuild/server`: TypeScript control plane on Node 22.13 or newer.
- `rebuild/engine`: Go decision core, standard library only.
- `rebuild/ui`: one self-contained HTML interface.
- `rebuild/install.sh` and `rebuild/install.ps1`: installers for macOS, Linux and Windows; `rebuild/trellis` (and `.ps1`/`.cmd`) is the command they put on your PATH; `rebuild/release.sh` builds the release archives.

## Install

**Current download.** Choose your platform’s archive from the [Trellis 1.4.0 prerelease](https://github.com/awildfig/trellis/releases/tag/v1.4.0), unpack it and follow its `README.txt`. The stable installer instructions below apply after the first stable release.

One command. It needs no administrator rights and nothing installed first: if your computer has no Node 22, the installer downloads it into the install folder only. It checks every download against the published SHA-256 list, starts the desk, and opens it in your browser at `http://127.0.0.1:8790`. From then on it starts by itself when you log in.

**Download and double-click.** From the [latest release](https://github.com/awildfig/trellis/releases/latest):

| Computer | File | Then |
| --- | --- | --- |
| Mac with Apple silicon (M1 and later) | `Trellis-macos-arm64.dmg` | Drag Trellis to Applications and open it |
| Mac with Intel | `Trellis-macos-x64.dmg` | The same |
| Windows | `Trellis-Setup-windows-x64.exe` | Run it; no administrator rights needed |
| Ubuntu, Debian, Mint | `trellis_<version>_amd64.deb` (`arm64` for ARM) | Open it to install, then open Trellis from the app menu |

The installers are not signed by Apple or Microsoft yet, so the first time your computer warns that it cannot verify the developer. On a Mac, open System Settings, then Privacy & Security, scroll down and click **Open Anyway**. On Windows, click **More info**, then **Run anyway**. Either way the desk sets itself up in about a minute, opens in your browser, and then starts by itself when you log in.

**Or one line in a terminal**, which does the same without the warning. On macOS and Linux, in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/awildfig/trellis/main/rebuild/install.sh | bash
```

**Windows**, in PowerShell or the Command Prompt:

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/awildfig/trellis/main/rebuild/install.ps1 | iex"
```

Or download the plain archive for your computer from [Releases](https://github.com/awildfig/trellis/releases/latest), unpack it, and run `./install.sh` (macOS, Linux) or double-click `install.cmd` (Windows).

Afterwards, the `trellis` command looks after it:

| Command | What it does |
| --- | --- |
| `trellis status` | says whether it is running, where, and which version |
| `trellis open` | opens the desk in your browser |
| `trellis stop` / `start` / `restart` | stops or starts it |
| `trellis logs` | shows what it has been doing |
| `trellis update` | downloads the latest release, checks it, swaps it in, and goes back to the old one if the new one does not start |
| `trellis backup` | saves your data folder to one file (keep it private: it holds your encrypted keys) |
| `trellis uninstall` | removes the program and keeps your data folder |

Your settings and encrypted exchange keys live in `~/.local/share/trellis/data` (macOS, Linux) or `%LOCALAPPDATA%\trellis\data` (Windows). Uninstalling never deletes them. Installer options (another folder, another port, no start at login, start at boot on Linux) are listed by `install.sh --help` and at the top of `install.ps1`. Another folder has to be one of its own: the installer refuses a folder that already holds something else. To pass options to the one-line install, put them after `bash -s --`, for example `| bash -s -- --port 8791`.

### Privacy

Trellis is MIT-licensed, with no Trellis account, analytics or telemetry. It serves the interface and fonts locally. Settings, exchange keys, activity and problem reports are stored locally. Keys are used to authenticate directly to the exchange you connect. Trellis makes no outbound calls when you start a fresh desk. External trade notifications have been retired.

When you use exchange or market features, the desk talks directly to the relevant exchange. Background public feeds are off until you enable them. Bybit API calls carry the project's documented broker identifier. The installer and manual updater may download files from GitHub and Node.js. The optional Docker setup can pull images and request a TLS certificate for your domain. [Network and feed settings](rebuild/README.md)

## Run it on a server

On a server, the desk asks for a password, and you reach it over HTTPS from any browser. Your phone works too.

![Sign-in page](docs/screenshots/sign-in-desktop.png)

**With Docker** (the simplest way, with free automatic HTTPS). Point a domain name at the server, then:

```sh
git clone https://github.com/awildfig/trellis.git && cd trellis
echo "DOMAIN=trellis.example.com" > .env
docker compose up -d
docker compose logs trellis | grep password      # your first sign-in password, shown once
```

Then open `https://trellis.example.com`. To change the password later, run `docker compose exec trellis trellis-password`, then `docker compose restart trellis`. To update, run `git pull && docker compose up -d --build`; your settings and keys stay in the `trellis-data` volume.

**Without Docker**, on a Linux server:

```sh
curl -fsSL https://raw.githubusercontent.com/awildfig/trellis/main/rebuild/install.sh | bash -s -- --server https://trellis.example.com
```

The installer prints the first sign-in password once and, where the server uses systemd, makes the desk start at boot (run it as the user the desk should belong to, signed in directly rather than through `sudo`; it says so if it could not). The desk listens only on `127.0.0.1`, so put an HTTPS proxy in front, for example `caddy reverse-proxy --from trellis.example.com --to 127.0.0.1:8790`. To use your own certificate instead, add `--host 0.0.0.0 --tls-cert FILE --tls-key FILE`. To change the password, run `trellis password`.

How a server desk protects you:
- Every page and API call needs a sign-in. Only the sign-in page itself, a health check that says the version, and the TradingView alert address (which needs the bot's own secret) answer without one.
- Sessions live in secure, HttpOnly cookies and end after 12 hours idle or 7 days.
- Five wrong passwords in 15 minutes lock that address out for 15 minutes.
- A password change signs out every other device.
- Writes are accepted only from the desk's own page.

See [SECURITY.md](SECURITY.md).

## Manual bot: your trade, its take profit and stop loss

Open a trade on Bybit the way you always do. The Manual bot hears about it on Bybit's live feed and puts your take profit and stop loss on it straight away: about 0.3 seconds on the practice copy of Bybit, with a normal line delay simulated. Add to the trade and both move with your new average. Set your own and it keeps yours. Trades that were already open are left alone until you press "Look after it".

It can also take profit in up to four steps, for example half at 1%, a quarter at 2% and the rest at 3%. When a step you choose fills, the stop loss moves to just past your entry. It can instead step up one level each time, or move after a price move. The steps are orders on Bybit, so they work while Trellis is off; moving the stop loss needs Trellis running.

Set it up under Create a bot, "Manual bot". It starts at a 2% take profit and a 5% stop loss, measured from your entry price. BloFin Demo in standard hedge mode supports one target and one stop. Bybit also supports split targets and a trailing stop.

## Strategies and TradingView alerts

Any averaging bot can wait for a signal before each trade instead of opening straight away:

- **Strategy bot**: build rules from Trellis indicators, TA-Lib and Smart Money Concepts on 1-minute to 1-day candles, plus five liquidation readings from the live feed. Check your rules on the pair now, replay candle rules on past prices, then use a saved strategy in Build your own. [Indicator coverage and settings](rebuild/server/vendor/ta-lib/README.md)
- **TradingView signal bot**: the bot's page gives a webhook address and an alert message with the bot's own secret. An "open" alert opens a trade (once, within two minutes, only while the bot is on and free); a "close" alert closes it. A TradingView strategy's own buy and sell alerts work too.

### Set up a TradingView webhook

1. Run Trellis in password-protected server mode behind HTTPS on port 443. Use the public address as `TRELLIS_PUBLIC_ORIGIN`. Keep the desktop-only loopback desk private.
2. In Trellis, create a **TradingView signal bot** and leave it switched off. Open the bot's **TradingView alerts** panel and copy its **Webhook URL** and the JSON message for the action you want.
3. In TradingView, enable two-factor authentication. Create an alert and select its trigger. Under **Notifications**, enable **Webhook URL** and paste the URL. Paste the JSON into **Message**. To use a TradingView strategy's orders, select its **Order fills** condition and use the strategy message from Trellis.
4. Fire a TradingView alert while the bot is still off. Confirm the bot's alert list shows it arrived with the reason it was not used. The desk’s test buttons check local ingestion without queuing a trade. Use a Demo account before switching the bot on for external alerts.

The JSON contains a bot-specific secret. Keep it in TradingView, and rotate it from the bot's page if exposed. The desk checks the secret and the pair before it can use an alert. A successful webhook response confirms receipt. Check the bot's alert list and exchange position for execution. [TradingView webhook setup](https://www.tradingview.com/support/solutions/43000529348-how-to-configure-webhook-alerts/)

Settings, strategies and bots move between desks with Settings, "Save settings to a file" and "Import settings". Keys, passwords and alert secrets are never in the file.

## Running from source

For development, with Node 22.13 or newer and Go 1.24 or newer:

```sh
git clone https://github.com/awildfig/trellis.git && cd trellis/rebuild
./install.sh            # builds the engine with Go and installs this checkout
# or run it in the foreground without installing:
(cd engine && go build -o trellis-engine .) && node --experimental-strip-types server/src/server.ts
```

Then open `http://127.0.0.1:8790`. Tests: `node rebuild/server/test/run.mjs` and `go test ./...` in `rebuild/engine`. See [CONTRIBUTING.md](CONTRIBUTING.md).
