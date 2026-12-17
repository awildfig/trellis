#!/bin/bash
# Build a .deb (Debian, Ubuntu, Mint, Pop!_OS...) from a Linux release archive.
#   linux/build-deb.sh dist/currents-desk-linux-x64.tar.gz 1.0.0 x64 dist/
# The package puts the program in /usr/lib/currents-desk and a "Currents Desk"
# entry in the app menu. Opening that entry sets the desk up for the person
# opening it (in their home folder, started at their login) and opens it.
set -euo pipefail
archive="$1"; version="$2"; arch="$3"; out="$4"
here="$(cd "$(dirname "$0")" && pwd)"
case "$arch" in x64) debarch=amd64 ;; arm64) debarch=arm64 ;; *) echo "unknown arch $arch" >&2; exit 2 ;; esac
root="$(mktemp -d)"
chmod 755 "$root"
lib="$root/usr/lib/currents-desk"
mkdir -p "$lib/desk" "$root/usr/bin" "$root/usr/share/applications" "$root/usr/share/icons/hicolor/scalable/apps" "$root/DEBIAN"
tar -xzf "$archive" -C "$lib/desk"
cp "$here/../launcher.sh" "$lib/launcher.sh"
chmod 755 "$lib/launcher.sh"
ln -s ../lib/currents-desk/launcher.sh "$root/usr/bin/currents-desk-open"
cp "$here/../../ui/assets/current-mark.svg" "$root/usr/share/icons/hicolor/scalable/apps/currents-desk.svg"
cat > "$root/usr/share/applications/currents-desk.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Currents Desk
Comment=Your trading desk, in your browser
Exec=/usr/lib/currents-desk/launcher.sh
Icon=currents-desk
Terminal=false
Categories=Office;Finance;
DESK
size="$(du -sk "$root/usr" | cut -f1)"
cat > "$root/DEBIAN/control" <<CTRL
Package: currents-desk
Version: $version
Section: misc
Priority: optional
Architecture: $debarch
Installed-Size: $size
Maintainer: Currents Desk <https://github.com/awildfig/trellis>
Homepage: https://github.com/awildfig/trellis
Description: Free, open source desk for trading bots on perpetual futures
 Runs on your own computer and opens in your browser. Open "Currents Desk"
 from the app menu to set it up; it then starts by itself when you log in.
CTRL
mkdir -p "$out"
dpkg-deb --root-owner-group --build "$root" "$out/currents-desk_${version}_${debarch}.deb" >/dev/null
rm -rf "$root"
