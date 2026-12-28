#!/bin/zsh
# Builds the game.
#
#   Game/build.sh        makes Game/.build/release/PumAndBu, to run from the command line with --assets Game/Assets
#   Game/build.sh app    also wraps it up as "Pum and Bu.app", next to the Game folder

set -e
cd "$(dirname "$0")"

# The toys' physics is JavaScript. macOS only runs it at full speed in programs that declare, with this signature, that
# they compile code while they run. Without it the toys are about ten times slower.
sign() { codesign -f -s - --entitlements jit.entitlements "$1" 2>/dev/null }

swift build -c release
sign .build/release/PumAndBu
[[ "$1" == app ]] || exit 0

APP="../Pum and Bu.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp .build/release/PumAndBu "$APP/Contents/MacOS/PumAndBu"
rsync -a --delete Assets/ "$APP/Contents/Resources/Assets/"
[[ -f icon.icns ]] && cp icon.icns "$APP/Contents/Resources/icon.icns"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Pum and Bu</string>
  <key>CFBundleDisplayName</key><string>Pum and Bu</string>
  <key>CFBundleIdentifier</key><string>local.pum-and-bu</string>
  <key>CFBundleExecutable</key><string>PumAndBu</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.adventure-games</string>
  <key>GCSupportsGameMode</key><true/>
</dict>
</plist>
PLIST

sign "$APP"
echo "made $APP"
