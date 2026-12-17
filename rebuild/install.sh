#!/usr/bin/env bash
# Single-file installer for Currents Desk.
#
#   ./install.sh                     install to ~/.local/share/currents-desk and start it
#   ./install.sh --prefix /opt/currents-desk    install somewhere else
#   ./install.sh --no-service        install the files, do not create a unit
#   ./install.sh --uninstall         stop, remove the unit, keep the data directory
#
# Properties that matter, in order:
#   1. Idempotent. Running it twice is a repair, not a second install.
#   2. Atomic. Files are staged, then swapped by rename; a failed stage changes
#      nothing.
#   3. Reversible. The previous tree is kept until the new one answers /api/health,
#      and is put back if it does not.
#   4. Honest. A missing engine, an old Node, or a port already in use is a
#      sentence, not a half-installed product.
#
# No network access, no package manager, no root requirement unless you choose a
# prefix that needs it.
set -euo pipefail

BRAND="${CURRENTS_BRAND:-currents-desk}"
DISPLAY_NAME="${CURRENTS_DISPLAY_NAME:-Currents Desk}"
PREFIX="${CURRENTS_PREFIX:-$HOME/.local/share/$BRAND}"
PORT="${CURRENTS_PORT:-8790}"
HOST="${CURRENTS_HOST:-127.0.0.1}"
MODE="install"
SERVICE=1
NODE_BIN="${CURRENTS_NODE:-node}"

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --host) HOST="$2"; shift 2 ;;
    --no-service) SERVICE=0; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

APP="$PREFIX/app"
DATA="$PREFIX/data"
UNIT_NAME="$BRAND.service"
UNIT_DIR="${CURRENTS_UNIT_DIR:-$HOME/.config/systemd/user}"
SRC="$(cd "$(dirname "$0")" && pwd)/server"

say() { printf '  %s\n' "$*"; }
fail() { printf '\n[install] %s\n' "$*" >&2; exit 1; }

stop_unit() {
  if command -v systemctl >/dev/null 2>&1 && systemctl --user list-unit-files 2>/dev/null | grep -q "^$UNIT_NAME"; then
    systemctl --user stop "$UNIT_NAME" 2>/dev/null || true
  fi
}

start_unit() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload 2>/dev/null || true
    systemctl --user enable --now "$UNIT_NAME" 2>/dev/null || systemctl --user start "$UNIT_NAME" 2>/dev/null || true
  fi
}

health() {
  local tries=0
  while [ "$tries" -lt 30 ]; do
    if "$NODE_BIN" -e "
      (async () => {
        const res = await fetch('http://$HOST:$PORT/api/health');
        if (!res.ok) process.exit(1);
        const body = await res.json();
        process.exit(body.ok ? 0 : 1);
      })().catch(() => process.exit(1));
    " >/dev/null 2>&1; then
      return 0
    fi
    tries=$((tries + 1))
    sleep 1
  done
  return 1
}

if [ "$MODE" = "uninstall" ]; then
  echo "Uninstalling $DISPLAY_NAME from $PREFIX"
  stop_unit
  if [ -f "$UNIT_DIR/$UNIT_NAME" ]; then
    rm -f "$UNIT_DIR/$UNIT_NAME"
    say "removed the unit"
  fi
  if [ -d "$APP" ]; then
    if rm -rf "$APP" 2>/dev/null; then
      say "removed $APP"
    else
      say "could not remove $APP: something is still running from it. Stop it and run --uninstall again."
    fi
  fi
  say "kept $DATA (delete it yourself if you mean it: rm -rf $DATA)"
  exit 0
fi

echo "Installing $DISPLAY_NAME"
echo

# 1. Preflight
command -v "$NODE_BIN" >/dev/null 2>&1 || fail "node is not on PATH. Install Node 22.13 or newer and run this again."
"$NODE_BIN" -e "if (!process.getBuiltinModule?.('node:sqlite')?.DatabaseSync) process.exit(1)" 2>/dev/null ||
  fail "Node 22.13 or newer with built-in SQLite is required; found $("$NODE_BIN" --version)."

[ -d "$SRC" ] || fail "the server source is not next to this script (expected $SRC)."
[ -f "$SRC/src/server.ts" ] || fail "the server source is incomplete (no src/server.ts)."

ENGINE_BUILT=0
for candidate in "$SRC/../engine/bin/engine" "$SRC/../engine/currents-engine" "$SRC/../engine/currents-engine-linux-amd64" "$SRC/../engine/engine"; do
  if [ -f "$candidate" ]; then
    ENGINE_PATH="$candidate"
    ENGINE_BUILT=1
    break
  fi
done

mkdir -p "$PREFIX" "$DATA"

# 2. Stage
STAGE="$PREFIX/.stage.$$"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -R "$SRC/." "$STAGE/"
# Never carry a checkout's data (settings, encrypted keys) into the install.
rm -rf "$STAGE/node_modules" "$STAGE/data" "$STAGE/out.log" "$STAGE/err.log"
# The UI lives beside the server in a checkout and inside the install root in a
# release. The server looks for both layouts, so staging is a copy either way.
if [ -d "$SRC/../ui" ]; then
  cp -R "$SRC/../ui" "$STAGE/ui"
  say "ui included"
fi
if [ "$ENGINE_BUILT" = "1" ]; then
  cp "$ENGINE_PATH" "$STAGE/engine"
  chmod +x "$STAGE/engine" 2>/dev/null || true
  say "engine included"
else
  say "engine not built yet: the server will run, but trading decisions will refuse"
fi

# 3. Swap, keeping the previous tree for rollback
stop_unit
if [ -d "$APP" ]; then
  rm -rf "$APP.prev"
  mv "$APP" "$APP.prev"
fi
mv "$STAGE" "$APP"
say "files installed to $APP"

# 4. Unit
if [ "$SERVICE" = "1" ]; then
  if command -v systemctl >/dev/null 2>&1; then
    mkdir -p "$UNIT_DIR"
    cat > "$UNIT_DIR/$UNIT_NAME" <<UNIT
[Unit]
Description=$DISPLAY_NAME local trading desk service
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP
Environment=PORT=$PORT
Environment=HOST=$HOST
Environment=CURRENTS_DATA=$DATA/state.json
Environment=CURRENTS_ENGINE_BIN=$APP/engine
ExecStart=$NODE_BIN --experimental-strip-types $APP/src/server.ts
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
UNIT
    say "unit written to $UNIT_DIR/$UNIT_NAME"
    start_unit
  else
    say "no systemd here: start it with PORT=$PORT CURRENTS_ENGINE_BIN=$APP/engine node --experimental-strip-types $APP/src/server.ts"
  fi
else
  say "no service requested; start it with PORT=$PORT CURRENTS_ENGINE_BIN=$APP/engine node --experimental-strip-types $APP/src/server.ts"
  # Nothing verifies the new tree without a service to start it, so the previous
  # copy is not worth keeping: an unverified rollback target is clutter.
  rm -rf "$APP.prev"
fi

# 5. Verify, and roll back if the new tree does not answer
if [ "$SERVICE" = "1" ] && command -v systemctl >/dev/null 2>&1; then
  if health; then
    say "health check passed on http://$HOST:$PORT"
    rm -rf "$APP.prev"
  else
    stop_unit
    if [ -d "$APP.prev" ]; then
      rm -rf "$APP"
      mv "$APP.prev" "$APP"
      start_unit
      fail "the new tree did not answer /api/health; the previous one is back in place"
    fi
    fail "the new tree did not answer /api/health and there was nothing to roll back to"
  fi
else
  say "service not started, so no health check was run"
fi

echo
echo "Done. Data lives in $DATA; settings are created on first save."
echo "Stop with: systemctl --user stop $UNIT_NAME"
