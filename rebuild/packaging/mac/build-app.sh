#!/bin/bash
# Build "Currents Desk.app" and a .dmg from a macOS release archive.
#   mac/build-app.sh dist/currents-desk-macos-arm64.tar.gz 1.0.0 arm64 dist/
# The .dmg needs macOS (hdiutil); the .app alone builds anywhere.
set -euo pipefail
archive="$1"; version="$2"; arch="$3"; out="$4"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
app="$work/Currents Desk.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/desk"
tar -xzf "$archive" -C "$app/Contents/Resources/desk"
cp "$here/../launcher.sh" "$app/Contents/Resources/launcher.sh"
cat > "$app/Contents/MacOS/Currents Desk" <<'SH'
#!/bin/bash
exec /bin/bash "$(dirname "$0")/../Resources/launcher.sh"
SH
chmod +x "$app/Contents/MacOS/Currents Desk" "$app/Contents/Resources/launcher.sh"
[ -f "$here/AppIcon.icns" ] && cp "$here/AppIcon.icns" "$app/Contents/Resources/AppIcon.icns"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Currents Desk</string>
  <key>CFBundleDisplayName</key><string>Currents Desk</string>
  <key>CFBundleIdentifier</key><string>com.currents.desk</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleExecutable</key><string>Currents Desk</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST
# Optional signing: set MAC_SIGN_IDENTITY (a Developer ID) to sign the app.
if [ -n "${MAC_SIGN_IDENTITY:-}" ]; then
  codesign --force --deep --options runtime --sign "$MAC_SIGN_IDENTITY" "$app"
fi
mkdir -p "$out"
if command -v hdiutil >/dev/null 2>&1; then
  stage="$work/dmg"; mkdir -p "$stage"
  cp -R "$app" "$stage/"
  ln -s /Applications "$stage/Applications"
  cat > "$stage/Read me first.txt" <<TXT
Currents Desk $version

1. Drag Currents Desk into Applications.
2. Open it. The first time, macOS may say it cannot check the app for
   malicious software, because the app is not signed by Apple yet. Open
   System Settings > Privacy & Security, scroll down and click "Open Anyway"
   (on older macOS: right-click the app, choose Open, then Open).
3. It sets itself up in about a minute, opens in your browser, and from then on
   starts by itself when you log in.

Prefer the terminal? One line does the same:
  curl -fsSL https://raw.githubusercontent.com/awildfig/trellis/main/rebuild/install.sh | bash
TXT
  hdiutil create -quiet -volname "Currents Desk" -srcfolder "$stage" -ov -format UDZO "$out/CurrentsDesk-macos-$arch.dmg"
else
  (cd "$work" && tar -czf "$out/CurrentsDesk-macos-$arch.app.tar.gz" "Currents Desk.app")
fi
rm -rf "$work"
