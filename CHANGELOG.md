# Changelog

Everything a user would notice, newest first. Versions follow
[semantic versioning](https://semver.org).

## Unreleased

- Top Ten has a local paper replay, quote-tape comparison and results screen under Create a bot.

## 1.6.0 - 1 January 2027

- Cruiser is a ready-made Bybit short-reversal bot. It scans the full USDT perpetuals market, enters at 10× cross with 2% of account equity as margin, and manages four take-profit levels per trade. It starts off. See its positions and exchange-reported results under My bots.

## 1.5.1 - 31 December 2026

- A fresh desk starts with background market feeds off. Trade activity stays local and problem reports contain only basic diagnostics.
- Test ready-made bots on historical prices with an explicit click.
- TradingView signal bots show separate open-long and open-short messages where applicable. Setup instructions explain the public HTTPS requirement, and desk test buttons record alerts without queuing orders.

## 1.5.0 - 31 December 2026

- Build custom bot rules with 277 TA-Lib outputs, including all 61 candlestick detectors, and 10 Smart Money Concepts signals such as breaks of structure, liquidity sweeps and fair value gaps.
- Open the Strategy builder from Build your own, check rules on closed candles, test them on past prices, and carry the saved strategy into a bot.
- Two-way strategy bots wait for enough data to rule out the opposite direction before entering.

## 1.4.0 - 30 December 2026

- The app has tighter account, bot and trade screens, with clearer actions and consistent desktop and phone layouts. The README gallery shows the updated app.
- The Manual bot supports one take-profit target and one stop on BloFin Demo in standard hedge mode. Bybit also supports trailing a bot-owned stop.
- Automated bots on Bybit support split targets, with an optional move to break-even. Averaging can use custom price steps, timed adds or volatility-based spacing.
- Liquidation bots can use measured size percentiles. QFL and Resistance Fade scanners use closed candles for signals.
- Grids can extend or shift their range within configured limits and stop at whole-grid profit or loss targets.
- The Hedge bot can attach to a verified managed position on selected pairs and hold its target while hedged.
- TradingView alerts support scoped close-all, reversal, bounded entry sizes, exit changes and pause or resume. Command IDs prevent duplicate execution across restarts.

## 1.3.1 - 30 December 2026

- A second Trellis instance cannot open the same data folder. Unix launchers keep two 5 MiB logs.
- Hedge reduces its steps when you reduce the main position and waits longer between refused attempts.
- Retired scalper deals can be archived once the exchange confirms the pair has no positions or waiting orders.
- Trellis checks pair filters before saving and carries the selected Bybit account’s Manual bot in settings exports.
- Order previews apply venue and order-type size caps. Fill evidence allows rounding at the exchange’s reported precision.

## 1.3.0 - 30 December 2026

- The sticky header shows related pages on desktop, with an All pages menu. On narrow screens, the menu shows the current page.
- Shorter setup and trading text. Account forms and bot choices appear sooner, with key creation and test details available on demand. Order previews keep the warnings that affect that order.

## 1.2.1 - 30 December 2026

- The Manual bot rechecks the position before sending or resizing split take-profit orders.
- Strategy bots wait for the latest closed candle before using its timeframe for an entry.
- The automated Demo check requires an isolated desk and records a separate evidence file for each run.
- Release packaging checks the source version and records the commit and hashes of the build assets.
- The screen tabs stay visible while scrolling. Overflow controls reach later tabs, and the selected page stays in view on narrow screens.
- The first-run dashboard and account setup bring the next step forward. Help answers open inline, and page spacing and form sizes are more consistent.

## 1.2.0 - 29 December 2026

Test build, not published.

### New

- **New ready-made bots.** BTC, ETH, SOL and XRP trend followers replace the four
  averaging ones, which only bought, had no stop, and lost heavily when prices
  fell. The new ones buy in rising markets, sell short in falling ones, and have
  a stop. [How they were chosen, and their losing years](docs/verification/READY-MADE-BOTS.md).
  Bots you already made are not changed.
- **Both ways.** A bot that waits for a strategy can trade its long and its short
  rules, one trade at a time.

### Tests on past prices

- Ready-made bots show their last 12 months as well as the last 90 days.
- Funding is counted when the exchange gives its history, and the result says
  whether it was.
- Trailing entries and exits are charged the market-order fee they really pay.
- Strategies on 4-hour or daily candles are replayed on hourly prices, so stops
  and targets are met more exactly.

## 1.1.0 - 29 December 2026

Test build, not published.

### New

- **Manual bot.** Open a trade on Bybit yourself and Trellis puts your take
  profit and stop loss on it straight away, from Bybit's live feed. Set it up
  under Create a bot.
- **Split take profit and break-even.** The Manual bot can close a trade in up to
  four steps, and move the stop loss to your entry when a level fills, up one
  level each time, or after a price move.

### Restarts and updates

- On Windows, the setup file updates an earlier Trellis, whether that came from
  a setup file or the zip, and keeps your accounts, bots, settings and port. If
  it cannot finish, it now says why instead of saying Trellis is set up.
- On a Mac, `trellis restart`, and a start straight after a stop, wait for the
  old copy to be fully gone. Before, the desk could stay stopped.
- `trellis update` works again when the install folder was given with `..` in
  its path. It used to mistake its own copy for another Trellis and stop.

- **Every build has its own number.** The version at the bottom of every screen
  now tells you which build you are running. Builds up to 29 December all said
  1.0.0, and on a Mac or from a Linux package a second build with the same number
  would not replace the first.

## 1.0.0 - 28 December 2026

First test builds, not published.

### Hedge bot on every exchange

- The Hedge bot now runs on Binance, Bitget, Bitunix, BloFin, Aster and WEEX
  as well as Bybit (preview, like the rest of those exchanges). Each hedge step
  gets its own stop on the exchange that closes just that step, never the
  whole side of the pair.
- On Bitget, Bitunix and BloFin (and on WEEX when the exchange does not link
  the stop to the order it sent) a step closed by its stop is booked at the
  stop's price, because those exchanges do not report the fill with the stop.

### Closed trades on every exchange

- Positions now lists the last seven days of closed trades on Binance, Bitget,
  Bitunix, BloFin, Aster and WEEX too, read from each exchange's own history,
  and a bot's finished trade shows the result the exchange booked.
- Bitget's figure is after fees. On Binance, Aster and WEEX it is the realised
  result of the closing fills before fees, as those exchanges report it.

### Liquidation rules in strategies

- Strategy rules can now read liquidations: liquidation volume, prints,
  imbalance, largest liquidation and acceleration, each over the last few
  minutes, from the liquidation feed. A rule bot opens a trade when they are
  met, alongside any price rules.
- These rules read what the feed has heard since the desk started, so they
  cannot be tested on past prices; Check now shows their live readings.

### Exchange readiness

- The Accounts screen's exchange list now says how far each exchange has been
  checked: on a practice copy only, prices checked on the real exchange, or
  checked with a key. An exchange drops its Preview label only after a key
  check and the owner's go.

### Fixes

- Bot stops are always market orders. The "Stop order: Limit" choice is gone,
  because a stop-limit can miss its fill in a fast fall and leave the trade
  open. A bot saved earlier with a stop-limit stop asks to be saved again.
- A bot built from scratch now starts with the agreed new-bot defaults: a 5%
  stop and 3x leverage (it used to start with no stop at 1x).
- The old one-per-account scalper is retired. Its loop opened positions without
  a stop, so the server no longer starts it. An install that still has one can
  switch it off and delete it; making or changing one points you to the
  liquidation scalper under Create a bot, which keeps its stop and target on the
  exchange.
- The server README no longer describes things that changed (exchanges,
  updates, saving, trying it on the practice exchange).

### Liquidation bands bot

- A new way for a bot to open a trade: after a burst of forced closes that
  pushed the price past the pair's liquidation band around its VWAP (below it
  for a long, above it for a short). The band is learned from the pair's recent
  Bybit prices, worked out again every few minutes, and shown on the new
  Liquidation bands screen and on the bot's own page. "Liquidation bands" is a
  new kind under Create a bot, with a 5% stop and 3x to start.

### Six more exchanges in preview

- Binance, Bitget, Bitunix, BloFin, Aster and WEEX can now be connected in
  Accounts in every install, marked "Preview" until each has been checked with
  a real key. `TRELLIS_PREVIEW_EXCHANGES=0` hides them.
- The Terminal's chart and order book now show the account's own exchange
  (checked against Bitget, Bitunix, BloFin, Aster and WEEX's real public data
  on 18 Dec 2026). BloFin's book is shown in coins, not contracts.

### Groundwork for the other six exchanges

- Binance, Bitget, Bitunix, BloFin, Aster and WEEX accounts can be connected,
  read, and traded by bots through the same engine as Bybit, behind a
  developer switch (`TRELLIS_PREVIEW_EXCHANGES=1`). They are checked against
  practice copies only, so a normal install still offers Bybit alone. Keys are
  checked before they are kept, and a key that can withdraw is refused.
- On those exchanges a trade's stop and target are separate orders. Trellis
  remembers the ones it placed (so a restart does not place a second), and
  takes the leftover one off the exchange when the trade ends.
- Grids also run on those six exchanges in the preview. The Hedge bot stays on
  Bybit: elsewhere a stop closes a whole side of a pair, not one hedge step,
  so hedging there is refused in words rather than done differently.
- Trading by hand works on those six in the preview too: preview, place with
  a stop and target, move them, close half or all, cancel, close everything.
  A limit order cannot carry a stop there; it is set from Positions once the
  order fills.
- First check against the real exchanges (18 Dec 2026, public reads only, no
  key): prices and pair rules read correctly from Bitget, Bitunix, BloFin
  (live and demo), Aster and WEEX. WEEX's price address was wrong and is
  corrected. Binance turns away the country the check ran from, which Trellis
  now says in words instead of reporting "no price". Orders and account reads
  still need a check with a real key on each.
- Fixed: the "stop could not be placed" warning never reached Discord or the
  activity list, because the trade had already moved on to closing.

### Screener live, and a liquidation scalper that finishes its trades

- **The Screener works out of the box.** The liquidation feed and the pair list
  now start with Trellis; nothing has to be switched on. The Screener adds up
  liquidations per pair and lists the latest ones. `TRELLIS_OFFLINE=1` keeps
  an install from reaching out.
- **Liquidation scalper.** A bot can now open its trade "after a burst of forced
  closes": you set how many dollars must be liquidated on its pair, and within
  how many seconds. A long bot counts longs being closed, a short bot shorts,
  across Bybit, Binance and OKX. After that it is the same engine as every
  averaging bot, so each trade gets its stop and target on the exchange, can be
  closed from Deals, and shows its result. One burst opens one trade. Its page
  shows the forced closes it is counting, live.
- The pair list picks up an account connected after start-up, and follows a
  practice exchange when the desk is pointed at one.
- Settings shows the pair filters only; each bot's trading settings live on the
  bot's own page.

### Settings, Diagnostics and Help do what they say

- **Discord alerts work.** Paste a Discord webhook address in Settings, press
  Send a test alert, and from then on Trellis tells you when a bot opens or
  closes a trade, when a trade is left without its stop, and when Stop all bots
  is pressed. The address is stored sealed, like exchange keys, and only
  official Discord webhook addresses are accepted.
- **Diagnostics has a real Activity list**: what the bots and you did, newest
  first, kept across restarts. "Save a problem report" downloads what the screen
  shows as a file (no keys in it) to attach when asking for help.
- **Help saves your note** on your own computer and answers the common questions.
- Settings no longer shows controls that did nothing (the pair list editor and
  the unused preview and run switches).

### One true picture of what the bots hold
- Dashboard, My bots and Deals now show every bot's trades: averaging bots,
  grids and hedges, priced from the exchange. The Dashboard no longer says
  "no exchange account is connected" when one is.
- Each finished bot trade is kept with the result Bybit booked for it.
- Deals has a Close trade button on each averaging bot trade.
- Positions names the bot, grid or hedge that owns each position.
- Dashboard, My bots, Deals and Positions read again by themselves every few
  seconds, and whenever you open them.

### Fixes from the 17 December audit
- A bot no longer sits idle when its margin setting differs from the Bybit
  account's. Bybit sets margin for the whole account, so the bot trades with
  the account's mode and its page says so.
- The Terminal refuses a percent stop of 100 or more instead of sending the
  order with no stop.
- An account cannot be disconnected while a bot, grid or hedge is running on it.
- The BTC ready-made bot trades the USDT contract (BTCUSDT).

### Strategies and TradingView alerts
- Strategy builder: build indicator rules (95 indicators, 1 minute to 1 day),
  check them on a pair now, test them on past prices, save them by name.
- Strategy bots and TradingView signal bots: an averaging bot can wait for its
  strategy's rules or for a TradingView alert before each trade. The bot's page
  gives the webhook address and the alert message, and shows every alert and
  what happened to it.
- Settings can be saved to a file and imported on another desk. Keys,
  passwords and alert secrets are never in the file.
- The AI strategy bot is gone; it needed a paid service.

### Bots
- Averaging bots trade on Bybit: the stop and target go on the exchange as soon
  as a trade opens, the next averaging orders rest there, and Trellis picks up
  where it left off after a restart without sending anything twice.
- Stop all bots, on My bots, halts every bot at once (averaging bots, grids and
  the Hedge bot), with the choice to close every open bot trade too. Grids take
  down their resting buys and sells; a hedge closes only its own steps, never the
  trade it protects. Resume bots undoes it.
- Trellis checks each connected account at start and every half minute, and
  shows positions on the exchange that no bot opened. It leaves them alone.

### Hedge bot and Grids
- The Hedge bot is switched on. Name a pair and it waits for a trade on it
  (yours or a bot's). When price moves against that trade it opens a counter
  trade in steps, puts a stop on each step once it is in profit, follows price
  with those stops, and closes trade and hedge together at a shared target.
  Stopping it closes only its own steps; your trade stays.
- Grids are switched on: buy and sell orders at set steps inside a range, on
  both sides, long only or short only, with a stop beyond the range. "Suggest
  from last week" picks a range from real prices, and "Try it on past prices"
  replays the last ten days with Bybit's fees.
- Both keep running after a restart and check their orders against the exchange
  every few seconds. A grid needs its pair to itself; the Hedge bot can hedge a
  trade a bot opened.
- Averaging bots no longer open a deal on a pair a grid is trading.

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
