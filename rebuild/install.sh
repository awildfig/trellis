#!/usr/bin/env bash
# Currents Desk installer for Linux and macOS.
#
# One command, from anywhere:
#   curl -fsSL https://raw.githubusercontent.com/awildfig/trellis/main/rebuild/install.sh | bash
#
# Or from an unpacked release archive or a checkout:
#   ./install.sh                       install to ~/.local/share/currents-desk and start it
#   ./install.sh --prefix DIR          install somewhere else
#   ./install.sh --port 8790           choose the port (default 8790)
#   ./install.sh --no-service          install the files only; start it with `currents-desk start`
#   ./install.sh --at-boot             Linux: keep it running after you log out and start it at boot
#   ./install.sh --no-open             do not open the browser at the end
#   ./install.sh --version 1.0.0       install that release instead of the latest
#   ./install.sh --uninstall           stop it and remove the program; your data is kept
#
# On a server (reached from other computers, so it asks for a password):
#   ./install.sh --server https://desk.example.com
#       The address people will open. The desk listens on 127.0.0.1 behind your
#       HTTPS proxy (Caddy: caddy reverse-proxy --from desk.example.com --to 127.0.0.1:8790),
#       starts at boot, and prints a first sign-in password once.
#   --host 0.0.0.0                     listen on every address instead (with --tls-cert and --tls-key,
#                                      or behind a proxy on another machine)
#   --tls-cert FILE --tls-key FILE     serve HTTPS itself with your certificate
#   --insecure-http                    allow an http:// address (a private network only)
#
# What it does, in order:
#   1. Finds Node 22.13 or newer. If there is none, it downloads Node 22 from
#      nodejs.org into the install folder (checksum verified), so nothing else on
#      the computer changes. No Go, no compiler, no environment variables.
#   2. When run on its own (piped from curl), it downloads the release archive for
#      this computer from GitHub and checks it against the published SHA-256 list.
#   3. Copies the program into place next to the old one, swaps them, starts it,
#      and puts the old one back if the new one does not answer.
#   4. Starts it at login: a launchd agent on macOS, a systemd user service on
#      Linux, or a background process when neither is available.
#   5. Puts a `currents-desk` command on your PATH: start, stop, status, open,
#      logs, update, backup, uninstall.
#
# No root needed unless you choose a prefix that needs it. Running it again is a
# repair, never a second install. Uninstalling keeps your data folder.
set -euo pipefail

BRAND="currents-desk"
DISPLAY_NAME="Currents Desk"
REPO="${CURRENTS_REPO:-awildfig/trellis}"
PREFIX="${CURRENTS_PREFIX:-$HOME/.local/share/$BRAND}"
PORT=""
HOST="127.0.0.1"
MODE="install"
SERVICE=1
AT_BOOT=0
OPEN=1
WANT_VERSION=""
FORCE_DOWNLOAD=0
NODE_MAJOR=22
SERVER_ORIGIN=""
INSECURE_HTTP=""
TLS_CERT=""
TLS_KEY=""
HOST_GIVEN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --host) HOST="$2"; HOST_GIVEN=1; shift 2 ;;
    --server) SERVER_ORIGIN="${2%/}"; shift 2 ;;
    --insecure-http) INSECURE_HTTP=1; shift ;;
    --tls-cert) TLS_CERT="$2"; shift 2 ;;
    --tls-key) TLS_KEY="$2"; shift 2 ;;
    --no-service) SERVICE=0; shift ;;
    --at-boot) AT_BOOT=1; shift ;;
    --no-open) OPEN=0; shift ;;
    --version) WANT_VERSION="${2#v}"; shift 2 ;;
    --download) FORCE_DOWNLOAD=1; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    -h|--help) sed -n '2,44p' "${BASH_SOURCE[0]:-$0}" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done
# The desk is started later from another folder, so keep certificate paths absolute.
abs_path() { case "$1" in ""|/*) printf '%s' "$1" ;; *) printf '%s/%s' "$PWD" "$1" ;; esac; }
TLS_CERT="$(abs_path "$TLS_CERT")"
TLS_KEY="$(abs_path "$TLS_KEY")"

say() { printf '  %s\n' "$*"; }
fail() { printf '\n[install] %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Where this script is running from
# ---------------------------------------------------------------------------
# Piped from curl, BASH_SOURCE is empty and there is nothing next to the script.
HERE=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=macos ;;
  *) fail "This installer is for Linux and macOS. On Windows, use install.ps1 (see the README)." ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) fail "This computer's processor ($(uname -m)) has no prebuilt release. See 'Running from source' in the README." ;;
esac
# An Apple silicon Mac running this shell under Rosetta still wants arm64.
if [ "$OS" = macos ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then ARCH=arm64; fi

APP="$PREFIX/app"
DATA="$PREFIX/data"
LOGS="$PREFIX/logs"
BIN="$PREFIX/bin"
ENV_FILE="$PREFIX/desk.env"
UNIT_NAME="$BRAND.service"
UNIT_FILE="$HOME/.config/systemd/user/$UNIT_NAME"
AGENT_LABEL="com.currents.desk"
AGENT_FILE="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
LINK_DIR="$HOME/.local/bin"

# A previous install remembers its port and service kind; reuse them unless told otherwise.
PREV_SERVICE=""
if [ -f "$ENV_FILE" ]; then
  [ -n "$PORT" ] || PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE" | head -n1)"
  PREV_SERVICE="$(sed -n 's/^SERVICE=//p' "$ENV_FILE" | head -n1)"
  # A server install stays a server install across updates and repairs.
  [ -n "$SERVER_ORIGIN" ] || SERVER_ORIGIN="$(sed -n 's/^CURRENTS_PUBLIC_ORIGIN=//p' "$ENV_FILE" | head -n1)"
  [ -n "$INSECURE_HTTP" ] || INSECURE_HTTP="$(sed -n 's/^CURRENTS_ALLOW_INSECURE_HTTP=//p' "$ENV_FILE" | head -n1)"
  [ -n "$TLS_CERT" ] || TLS_CERT="$(sed -n 's/^CURRENTS_TLS_CERT=//p' "$ENV_FILE" | head -n1)"
  [ -n "$TLS_KEY" ] || TLS_KEY="$(sed -n 's/^CURRENTS_TLS_KEY=//p' "$ENV_FILE" | head -n1)"
  [ "$HOST_GIVEN" = 1 ] || HOST="$(sed -n 's/^HOST=//p' "$ENV_FILE" | head -n1)"
fi
HOST="${HOST:-127.0.0.1}"
if [ -n "$SERVER_ORIGIN" ]; then
  case "$SERVER_ORIGIN" in
    https://*) ;;
    http://*) [ "$INSECURE_HTTP" = 1 ] || fail "--server $SERVER_ORIGIN is plain http, so the password would cross the network readable. Use an https:// address, or add --insecure-http on a private network you trust." ;;
    *) fail "--server needs the full address people will open, starting with https:// (for example https://desk.example.com)." ;;
  esac
  if { [ -n "$TLS_CERT" ] || [ -n "$TLS_KEY" ]; } && { [ ! -f "$TLS_CERT" ] || [ ! -f "$TLS_KEY" ]; }; then
    fail "--tls-cert and --tls-key must both name files that exist."
  fi
  [ "$OS" = linux ] && AT_BOOT=1
fi
PORT="${PORT:-8790}"

download() { # url file
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else fail "Neither curl nor wget is installed, so nothing can be downloaded."; fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

verify() { # file sums-file name
  local want got
  want="$(awk -v n="$3" '$2 == n || $2 == "*"n {print $1; exit}' "$2")"
  [ -n "$want" ] || fail "$3 is not in the published checksum list, so it cannot be trusted."
  got="$(sha256_of "$1")"
  [ "$want" = "$got" ] || fail "$3 did not match its published checksum (expected $want, got $got). Nothing was installed."
}

# ---------------------------------------------------------------------------
# Service control (shared with the currents-desk command)
# ---------------------------------------------------------------------------
has_systemd() {
  [ "$OS" = linux ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1
}

stop_running() {
  if [ -f "$UNIT_FILE" ] && command -v systemctl >/dev/null 2>&1; then
    systemctl --user stop "$UNIT_NAME" 2>/dev/null || true
  fi
  if [ -f "$AGENT_FILE" ]; then
    launchctl bootout "gui/$(id -u)/$AGENT_LABEL" 2>/dev/null || launchctl unload "$AGENT_FILE" 2>/dev/null || true
  fi
  if [ -x "$BIN/currents-desk" ]; then
    "$BIN/currents-desk" stop --quiet 2>/dev/null || true
  fi
}

health() {
  local tries=0
  while [ "$tries" -lt 40 ]; do
    # With built-in TLS the desk speaks only HTTPS. The probe asks this machine
    # about itself, so the certificate's name (the public one) is not checked.
    local scheme=http probe_host="$HOST"
    [ -z "$TLS_CERT" ] || scheme=https
    case "$probe_host" in 0.0.0.0|::|"[::]") probe_host=127.0.0.1 ;; esac
    if NODE_TLS_REJECT_UNAUTHORIZED=0 "$NODE_BIN" --no-warnings -e "
      fetch('$scheme://$probe_host:$PORT/api/health').then(r => r.ok ? r.json() : null)
        .then(b => process.exit(b && b.ok ? 0 : 1)).catch(() => process.exit(1));
    " >/dev/null 2>&1; then
      return 0
    fi
    tries=$((tries + 1))
    sleep 1
  done
  return 1
}

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
if [ "$MODE" = "uninstall" ]; then
  echo "Removing $DISPLAY_NAME from $PREFIX"
  NODE_BIN="$(sed -n 's/^NODE_BIN=//p' "$ENV_FILE" 2>/dev/null | head -n1)"
  stop_running
  if [ -f "$UNIT_FILE" ]; then
    systemctl --user disable "$UNIT_NAME" 2>/dev/null || true
    rm -f "$UNIT_FILE"
    systemctl --user daemon-reload 2>/dev/null || true
    say "removed the login service"
  fi
  if [ -f "$AGENT_FILE" ]; then rm -f "$AGENT_FILE"; say "removed the login agent"; fi
  if [ -L "$LINK_DIR/currents-desk" ]; then rm -f "$LINK_DIR/currents-desk"; fi
  rm -rf "$APP" "$APP.prev" "$BIN" "$PREFIX/node" "$ENV_FILE" "$PREFIX/desk.pid" "$PREFIX/install.state"
  say "removed the program"
  say "kept your data in $DATA (it holds your settings and encrypted keys)"
  say "to delete that too: rm -rf \"$DATA\""
  exit 0
fi

# ---------------------------------------------------------------------------
# Download mode: fetch the release for this computer and run its installer
# ---------------------------------------------------------------------------
if [ "$FORCE_DOWNLOAD" = 1 ] || [ -z "$HERE" ] || [ ! -f "$HERE/server/src/server.ts" ]; then
  ASSET="$BRAND-$OS-$ARCH.tar.gz"
  if [ -n "${CURRENTS_RELEASE_BASE:-}" ]; then BASE="$CURRENTS_RELEASE_BASE"   # a mirror, or the CI test
  elif [ -n "$WANT_VERSION" ]; then BASE="https://github.com/$REPO/releases/download/v$WANT_VERSION"
  else BASE="https://github.com/$REPO/releases/latest/download"; fi
  echo "Downloading $DISPLAY_NAME${WANT_VERSION:+ $WANT_VERSION} for $OS ($ARCH)"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  download "$BASE/SHA256SUMS.txt" "$TMP/SHA256SUMS.txt" ||
    fail "Could not reach the release on GitHub ($BASE). If no release has been published yet, see 'Running from source' in the README."
  download "$BASE/$ASSET" "$TMP/$ASSET" || fail "Could not download $ASSET from $BASE."
  verify "$TMP/$ASSET" "$TMP/SHA256SUMS.txt" "$ASSET"
  say "checksum verified"
  mkdir -p "$TMP/x"
  tar -xzf "$TMP/$ASSET" -C "$TMP/x"
  [ -f "$TMP/x/install.sh" ] || fail "The downloaded archive has no installer in it."
  ARGS=(--prefix "$PREFIX" --port "$PORT" --host "$HOST")
  [ "$SERVICE" = 1 ] || ARGS+=(--no-service)
  [ "$AT_BOOT" = 0 ] || ARGS+=(--at-boot)
  [ "$OPEN" = 1 ] || ARGS+=(--no-open)
  [ -z "$SERVER_ORIGIN" ] || ARGS+=(--server "$SERVER_ORIGIN")
  [ "$INSECURE_HTTP" != 1 ] || ARGS+=(--insecure-http)
  [ -z "$TLS_CERT" ] || ARGS+=(--tls-cert "$TLS_CERT" --tls-key "$TLS_KEY")
  bash "$TMP/x/install.sh" "${ARGS[@]}"
  exit $?
fi

# ---------------------------------------------------------------------------
# Local install, from the folder this script is in
# ---------------------------------------------------------------------------
SRC="$HERE/server"
VERSION="$(cat "$HERE/VERSION" 2>/dev/null || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SRC/package.json" | head -n1)"
echo "Installing $DISPLAY_NAME $VERSION"
echo

mkdir -p "$PREFIX" "$DATA" "$LOGS" "$BIN"
chmod 700 "$DATA"

# The install is a state machine, recorded in install.state so an install cut
# short (power cut, Ctrl-C, closed terminal) is finished or undone by the next run:
#
#   installed | (none) --> staging --> swapped --> installed
#                             |            `--no answer--> rolled-back
#                             `--failure--> (stage removed; previous copy untouched)
#
#   On start: swapped with a previous copy  -> put the previous copy back first.
#             staging                       -> remove the half-made stage.
STATE_FILE="$PREFIX/install.state"
set_state() { printf '%s\n' "$1" > "$STATE_FILE"; }
case "$(cat "$STATE_FILE" 2>/dev/null || echo none)" in
  swapped)
    if [ -d "$APP.prev" ]; then
      say "the last install stopped half way: putting the earlier version back first"
      rm -rf "$APP"; mv "$APP.prev" "$APP"
    fi
    ;;
  staging) rm -rf "$PREFIX"/.stage.* ;;
esac

# 1. Node -------------------------------------------------------------------
node_ok() { # path
  "$1" -e "
    const [a, b] = process.versions.node.split('.').map(Number);
    const ok = (a > 22 || (a === 22 && b >= 13)) && process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    process.exit(ok ? 0 : 1)" >/dev/null 2>&1
}

NODE_BIN=""
for candidate in "${CURRENTS_NODE:-}" "$PREFIX/node/bin/node" "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ] && node_ok "$candidate"; then NODE_BIN="$candidate"; break; fi
done
if [ -z "$NODE_BIN" ]; then
  say "no Node 22.13 or newer found: downloading Node $NODE_MAJOR for this install only"
  NTMP="$(mktemp -d)"
  NODE_BASE="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  [ "$OS" = macos ] && NODE_OS=darwin || NODE_OS=linux
  download "$NODE_BASE/SHASUMS256.txt" "$NTMP/SHASUMS256.txt" || fail "Could not reach nodejs.org to download Node."
  NODE_TAR="$(awk -v s="-$NODE_OS-$ARCH.tar.gz" 'index($2, s) && $2 ~ /^node-v/ {print $2; exit}' "$NTMP/SHASUMS256.txt")"
  [ -n "$NODE_TAR" ] || fail "nodejs.org has no Node $NODE_MAJOR build for $NODE_OS-$ARCH."
  download "$NODE_BASE/$NODE_TAR" "$NTMP/$NODE_TAR" || fail "Could not download $NODE_TAR."
  verify "$NTMP/$NODE_TAR" "$NTMP/SHASUMS256.txt" "$NODE_TAR"
  rm -rf "$PREFIX/node"
  mkdir -p "$PREFIX/node"
  tar -xzf "$NTMP/$NODE_TAR" -C "$PREFIX/node" --strip-components=1
  rm -rf "$NTMP"
  NODE_BIN="$PREFIX/node/bin/node"
  node_ok "$NODE_BIN" || fail "The downloaded Node does not run on this computer."
  say "Node $("$NODE_BIN" --version) installed in $PREFIX/node"
else
  say "using Node $("$NODE_BIN" --version) at $NODE_BIN"
fi
# Newer Node runs TypeScript without a flag; older 22.x needs it. The experimental
# warning is noise for someone running the desk, so it is switched off.
if "$NODE_BIN" -e "process.exit(process.features.typescript ? 0 : 1)" 2>/dev/null; then
  NODE_FLAGS="--disable-warning=ExperimentalWarning"
else
  NODE_FLAGS="--disable-warning=ExperimentalWarning --experimental-strip-types"
fi

# 2. The engine ---------------------------------------------------------------
ENGINE_PATH=""
for candidate in "$HERE/engine" "$HERE/engine/currents-engine" "$HERE/engine/bin/engine"; do
  if [ -f "$candidate" ] && [ -x "$candidate" ]; then ENGINE_PATH="$candidate"; break; fi
done
if [ -z "$ENGINE_PATH" ] && [ -f "$HERE/engine/go.mod" ] && command -v go >/dev/null 2>&1; then
  say "building the engine from source with Go"
  (cd "$HERE/engine" && CGO_ENABLED=0 go build -trimpath -o currents-engine .) && ENGINE_PATH="$HERE/engine/currents-engine"
fi
[ -n "$ENGINE_PATH" ] || fail "There is no engine for this computer next to the installer. Use a release archive (the one-line install in the README downloads it), or install Go 1.24 and run this again from a checkout."

# 3. Stage ------------------------------------------------------------------
set_state staging
STAGE="$PREFIX/.stage.$$"
rm -rf "$STAGE"
mkdir -p "$STAGE"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$SRC" "$STAGE/server"
# Never carry tests, logs, installed modules or a checkout's data into the install.
rm -rf "$STAGE/server/node_modules" "$STAGE/server/data" "$STAGE/server/test"
find "$STAGE/server" -maxdepth 1 -name '*.log' -delete 2>/dev/null || true
cp -R "$HERE/ui" "$STAGE/ui"
rm -rf "$STAGE/ui/test"
cp "$ENGINE_PATH" "$STAGE/currents-engine"
chmod +x "$STAGE/currents-engine"
printf '%s\n' "$VERSION" > "$STAGE/VERSION"
cp "$HERE/currents-desk" "$STAGE/currents-desk"
cp "${BASH_SOURCE[0]}" "$STAGE/install.sh"
say "program files ready"

# 4. Data: one file name everywhere (desk.json). Earlier installers called it state.json.
if [ -f "$DATA/state.json" ] && [ ! -f "$DATA/desk.json" ]; then
  mv "$DATA/state.json" "$DATA/desk.json"
  say "moved your existing settings from state.json to desk.json"
fi

# The secret that seals exchange keys on disk. Made once and kept with the data,
# so an update or reinstall can still open keys saved earlier. Never printed.
if [ ! -s "$DATA/install.secret" ]; then
  (umask 077 && "$NODE_BIN" -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$DATA/install.secret")
  say "created the secret that protects your saved exchange keys"
fi
chmod 600 "$DATA/install.secret"

# 5. Swap, keeping the previous copy until the new one answers
stop_running
if [ -d "$APP" ]; then rm -rf "$APP.prev"; mv "$APP" "$APP.prev"; fi
mv "$STAGE" "$APP"
set_state swapped
trap - EXIT

install -m 0755 "$APP/currents-desk" "$BIN/currents-desk"
install -m 0755 "$APP/install.sh" "$BIN/install.sh"

# 6. Decide how it starts at login
KIND="none"
if [ "$SERVICE" = 1 ]; then
  if [ "$OS" = macos ]; then KIND="launchd"
  elif has_systemd; then KIND="systemd"
  else KIND="background"; fi
fi

cat > "$ENV_FILE" <<ENV
# Written by the installer. Edit PORT here and run: currents-desk restart
PORT=$PORT
HOST=$HOST
CURRENTS_DATA=$DATA/desk.json
CURRENTS_ENGINE_BIN=$APP/currents-engine
CURRENTS_VERSION=$VERSION
NODE_BIN=$NODE_BIN
NODE_FLAGS=$NODE_FLAGS
APP=$APP
LOGS=$LOGS
SERVICE=$KIND
REPO=$REPO
ENV
if [ -n "$SERVER_ORIGIN" ]; then
  {
    echo "CURRENTS_PUBLIC_ORIGIN=$SERVER_ORIGIN"
    [ "$INSECURE_HTTP" != 1 ] || echo "CURRENTS_ALLOW_INSECURE_HTTP=1"
    [ -z "$TLS_CERT" ] || printf 'CURRENTS_TLS_CERT=%s\nCURRENTS_TLS_KEY=%s\n' "$TLS_CERT" "$TLS_KEY"
  } >> "$ENV_FILE"
  # The first sign-in password: made here so it can be shown once, now.
  if [ ! -s "$DATA/login.hash" ]; then
    FIRST_PASSWORD="$(CURRENTS_DATA="$DATA/desk.json" "$NODE_BIN" $NODE_FLAGS "$APP/server/src/set-password.ts" --random)"
  fi
fi

case "$KIND" in
  systemd)
    mkdir -p "$(dirname "$UNIT_FILE")"
    cat > "$UNIT_FILE" <<UNIT
[Unit]
Description=$DISPLAY_NAME, your local trading desk
After=network-online.target

[Service]
Type=simple
ExecStart=$BIN/currents-desk run
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable --now "$UNIT_NAME" >/dev/null 2>&1 || systemctl --user restart "$UNIT_NAME"
    say "starts when you log in (systemd user service $UNIT_NAME)"
    if [ "$AT_BOOT" = 1 ]; then
      if loginctl enable-linger "$(id -un)" 2>/dev/null; then say "also starts at boot and keeps running after you log out"
      else say "could not turn on start-at-boot; ask an administrator to run: loginctl enable-linger $(id -un)"; fi
    fi
    ;;
  launchd)
    mkdir -p "$(dirname "$AGENT_FILE")"
    cat > "$AGENT_FILE" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT_LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$BIN/currents-desk</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
PLIST
    launchctl bootstrap "gui/$(id -u)" "$AGENT_FILE" 2>/dev/null || launchctl load -w "$AGENT_FILE"
    say "starts when you log in (launchd agent $AGENT_LABEL)"
    ;;
  background)
    "$BIN/currents-desk" start --quiet || true
    say "no login service manager here, so it runs in the background until you restart"
    say "start it again after a restart with: currents-desk start"
    ;;
  none)
    rm -f "$UNIT_FILE"
    [ "$PREV_SERVICE" = launchd ] && rm -f "$AGENT_FILE"
    ;;
esac

# 7. The currents-desk command on PATH
mkdir -p "$LINK_DIR"
ln -sf "$BIN/currents-desk" "$LINK_DIR/currents-desk"
case ":$PATH:" in
  *":$LINK_DIR:"*) ;;
  *) say "add $LINK_DIR to your PATH to use the currents-desk command (or run $BIN/currents-desk)" ;;
esac

# 8. Check it answers; roll back if not
URL="$([ -n "$TLS_CERT" ] && echo https || echo http)://$HOST:$PORT"
OPEN_URL="${SERVER_ORIGIN:-$URL}"
if [ "$KIND" = none ]; then
  rm -rf "$APP.prev"
  set_state installed
  echo
  echo "Installed, not started. Start it with: currents-desk start"
  if [ -n "${FIRST_PASSWORD:-}" ]; then
    echo "  Sign-in password: $FIRST_PASSWORD"
    echo "  It is shown only this once. Change it any time with: currents-desk password"
  fi
  exit 0
fi
if health; then
  rm -rf "$APP.prev"
  set_state installed
  say "running and answering on $URL"
else
  stop_running
  if [ -d "$APP.prev" ]; then
    rm -rf "$APP"
    mv "$APP.prev" "$APP"
    install -m 0755 "$APP/currents-desk" "$BIN/currents-desk" 2>/dev/null || true
    "$BIN/currents-desk" start --quiet 2>/dev/null || true
    set_state rolled-back
    fail "The new version did not start, so the previous one is back in place. The log is in $LOGS."
  fi
  fail "It did not start. The log is in $LOGS (or run: currents-desk logs)."
fi

echo
if [ -n "$SERVER_ORIGIN" ]; then
  echo "Done. $DISPLAY_NAME is running on this server, listening on $URL"
  echo "People open it at $SERVER_ORIGIN and sign in with its password."
  if [ -n "${FIRST_PASSWORD:-}" ]; then
    echo
    echo "  Sign-in password: $FIRST_PASSWORD"
    echo "  It is shown only this once. Change it any time with: currents-desk password"
  fi
  if [ -z "$TLS_CERT" ] && [ "${SERVER_ORIGIN#https://}" != "$SERVER_ORIGIN" ]; then
    echo
    echo "  Put HTTPS in front of it, for example with Caddy (free certificates, renewed for you):"
    echo "    caddy reverse-proxy --from ${SERVER_ORIGIN#https://} --to $HOST:$PORT"
  fi
else
  echo "Done. $DISPLAY_NAME is running at $URL"
fi
echo
echo "  Your settings and encrypted keys live in $DATA"
echo "  currents-desk status | stop | start | open | logs | update | backup | uninstall"
if [ "$OPEN" = 1 ] && [ -z "$SERVER_ORIGIN" ]; then
  if [ "$OS" = macos ]; then open "$URL" >/dev/null 2>&1 || true
  elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >/dev/null 2>&1 || true
  fi
fi
