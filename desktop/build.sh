#!/bin/zsh
# Builds "Local Loom.app" (menu bar app) and installs it to ~/Applications (or /Applications if it already lives there).
# Usage: ./desktop/build.sh [--no-install]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT="$ROOT/dist/Local Loom.app"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS" "$OUT/Contents/Resources"

echo "Compiling…"
swiftc -O -target "$(uname -m)-apple-macos13.0" -o "$OUT/Contents/MacOS/LocalLoom" "$HERE/LocalLoom.swift" \
  -framework AppKit -framework Carbon

# Captions and chapter helper: needs the macOS 26 SDK. Optional, so failures only warn.
mkdir -p "$ROOT/bin"
if swiftc -parse-as-library -O -target "$(uname -m)-apple-macos26.0" -o "$ROOT/bin/loom-ai" "$HERE/LoomAI.swift" \
  >"$WORK/loom-ai.log" 2>&1; then
  codesign --force --sign - "$ROOT/bin/loom-ai" >/dev/null 2>&1 || true
  echo "Built bin/loom-ai (captions and chapters)"
else
  rm -f "$ROOT/bin/loom-ai"
  echo "Note: captions need macOS 26 and its command line tools; skipped the captions helper."
fi

# Native screen recorder (ScreenCaptureKit, macOS 13+). Optional: the browser recorder still works without it.
if swiftc -O -target "$(uname -m)-apple-macos13.0" -o "$ROOT/bin/loom-rec" "$HERE/LoomRec.swift" >"$WORK/loom-rec.log" 2>&1; then
  codesign --force --sign - --identifier local.loom.rec "$ROOT/bin/loom-rec" >/dev/null 2>&1 || true
  echo "Built bin/loom-rec (native screen recording)"
else
  rm -f "$ROOT/bin/loom-rec"
  echo "Note: could not build the native screen recorder; recording will use Chrome."
fi

cat > "$OUT/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>local.loom.menubar</string>
  <key>CFBundleName</key><string>Local Loom</string>
  <key>CFBundleDisplayName</key><string>Local Loom</string>
  <key>CFBundleExecutable</key><string>LocalLoom</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.2.0</string>
  <key>CFBundleVersion</key><string>2</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAppleEventsUsageDescription</key><string>Local Loom brings its Chrome window to the front when you use the shortcut.</string>
  <key>LoomRoot</key><string>$ROOT</string>
</dict>
</plist>
PLIST

# Icon: render the favicon SVG and build an .icns (skipped quietly if it fails).
if qlmanage -t -s 1024 -o "$WORK" "$ROOT/public/favicon.svg" >/dev/null 2>&1 && [ -f "$WORK/favicon.svg.png" ]; then
  ICONSET="$WORK/AppIcon.iconset"
  mkdir -p "$ICONSET"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$WORK/favicon.svg.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$WORK/favicon.svg.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$OUT/Contents/Resources/AppIcon.icns" || true
fi

codesign --force --sign - "$OUT" >/dev/null
echo "Built $OUT"

if [[ "${1:-}" != "--no-install" ]]; then
  # Keep whichever Applications folder it already lives in (moving it loses Screen Recording access).
  DEST="$HOME/Applications"
  [[ -d "/Applications/Local Loom.app" && ! -d "$HOME/Applications/Local Loom.app" ]] && DEST="/Applications"
  mkdir -p "$DEST"
  pkill -x LocalLoom 2>/dev/null || true
  rm -rf "$DEST/Local Loom.app"
  cp -R "$OUT" "$DEST/"
  echo "Installed to $DEST/Local Loom.app"
fi
