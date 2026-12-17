#!/bin/bash
# The double-click launcher inside the Mac app and the Linux package.
#
# First open (or after a newer package is installed): sets Currents Desk up
# for this user from the files bundled beside this script, using the same
# install.sh as the one-line install, then opens it in the browser.
# Every other open: starts it if needed and opens the browser.
#
#   not set up ──open──► setting up ──► running ──► browser opens
#        ▲                   └── failed ──► a message saying where the log is
#   older version ──open──► setting up (update)
set -u

# The .deb puts a link in /usr/bin; follow it to find the bundle beside the real file.
self="${BASH_SOURCE[0]}"
while [ -L "$self" ]; do
  link="$(readlink "$self")"
  case "$link" in /*) self="$link" ;; *) self="$(dirname "$self")/$link" ;; esac
done
here="$(cd "$(dirname "$self")" && pwd)"
bundle="${CURRENTS_BUNDLE:-$here/desk}"
PREFIX="$HOME/.local/share/currents-desk"
desk="$PREFIX/bin/currents-desk"
log="$HOME/.local/share/currents-desk-setup.log"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

notify() {
  if [ "$(uname -s)" = Darwin ]; then osascript -e "display notification \"$1\" with title \"Currents Desk\"" >/dev/null 2>&1
  elif command -v notify-send >/dev/null 2>&1; then notify-send "Currents Desk" "$1" >/dev/null 2>&1
  fi
}

problem() {
  if [ "$(uname -s)" = Darwin ]; then
    osascript -e "display dialog \"$1\" with title \"Currents Desk\" buttons {\"OK\"} default button 1 with icon caution" >/dev/null 2>&1
  elif command -v zenity >/dev/null 2>&1; then zenity --error --title="Currents Desk" --text="$1" >/dev/null 2>&1
  elif command -v kdialog >/dev/null 2>&1; then kdialog --error "$1" >/dev/null 2>&1
  else notify "$1"; echo "$1" >&2
  fi
}

# true when version $1 is newer than $2 (numeric, dot separated)
newer() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    n = split(a, x, "."); m = split(b, y, "."); k = n > m ? n : m
    for (i = 1; i <= k; i++) { if ((x[i] + 0) > (y[i] + 0)) exit 0; if ((x[i] + 0) < (y[i] + 0)) exit 1 }
    exit 1 }'
}

bundled="$(cat "$bundle/VERSION" 2>/dev/null || echo 0)"
installed="$(cat "$PREFIX/app/VERSION" 2>/dev/null || echo "")"

if [ ! -x "$desk" ] || [ -z "$installed" ] || newer "$bundled" "$installed"; then
  notify "Setting up Currents Desk $bundled. The first time takes a minute."
  mkdir -p "$(dirname "$log")"
  if ! bash "$bundle/install.sh" --no-open >"$log" 2>&1; then
    problem "Currents Desk could not be set up. The details are in $log. You can also install it from a terminal; see the project's README."
    exit 1
  fi
  notify "Currents Desk is ready. It now starts by itself when you log in."
fi

if ! "$desk" open >>"$log" 2>&1; then
  problem "Currents Desk did not start. Run 'currents-desk logs' in a terminal to see why."
  exit 1
fi
