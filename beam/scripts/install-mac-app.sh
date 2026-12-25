#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="/Applications/Beam.app"
ICONSET="/tmp/BeamAppIcon_$$.iconset"
ICON_PNG="/tmp/BeamIcon1024_$$.png"

if [ ! -d "$PROJECT_DIR/node_modules" ]; then
  echo "Installing dependencies..."
  (cd "$PROJECT_DIR" && npm install --no-audit --no-fund)
fi

rm -rf "$APP_DIR" "$ICONSET" "$ICON_PNG"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

# Generate Liquid Glass AppIcon.icns when Swift is available
if command -v swift >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  mkdir -p "$ICONSET"
  swift - "$ICON_PNG" <<'SWIFT'
import AppKit

let outPath = CommandLine.arguments[1]
let size = CGSize(width: 1024, height: 1024)
let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: Int(size.width),
    pixelsHigh: Int(size.height),
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
)!

NSGraphicsContext.saveGraphicsState()
let ctx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = ctx
let cg = ctx.cgContext

let rect = CGRect(x: 96, y: 96, width: 832, height: 832)
let path = NSBezierPath(roundedRect: rect, xRadius: 186, yRadius: 186)

cg.saveGState()
cg.setShadow(offset: CGSize(width: 0, height: -22), blur: 36, color: NSColor(calibratedRed: 0, green: 0.35, blue: 0.85, alpha: 0.35).cgColor)
NSColor(calibratedRed: 0.0, green: 0.48, blue: 1.0, alpha: 1.0).setFill()
path.fill()
cg.restoreGState()

cg.saveGState()
path.addClip()

let colors = [
    NSColor(calibratedRed: 0.24, green: 0.69, blue: 1.00, alpha: 1.0).cgColor,
    NSColor(calibratedRed: 0.00, green: 0.48, blue: 1.00, alpha: 1.0).cgColor,
    NSColor(calibratedRed: 0.00, green: 0.36, blue: 0.88, alpha: 1.0).cgColor
] as CFArray
let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0.0, 0.55, 1.0])!
cg.drawLinearGradient(grad, start: CGPoint(x: 512, y: 928), end: CGPoint(x: 512, y: 96), options: [])

let sheenColors = [
    NSColor(calibratedWhite: 1.0, alpha: 0.34).cgColor,
    NSColor(calibratedWhite: 1.0, alpha: 0.0).cgColor
] as CFArray
let sheen = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: sheenColors, locations: [0.0, 1.0])!
cg.drawRadialGradient(sheen, startCenter: CGPoint(x: 512, y: 930), startRadius: 20, endCenter: CGPoint(x: 512, y: 720), endRadius: 560, options: [])

let rimPath = NSBezierPath(roundedRect: rect.insetBy(dx: 4, dy: 4), xRadius: 182, yRadius: 182)
rimPath.lineWidth = 6
NSColor(calibratedWhite: 1.0, alpha: 0.35).setStroke()
rimPath.stroke()

let bolt = NSBezierPath()
bolt.move(to: CGPoint(x: 546, y: 774))
bolt.line(to: CGPoint(x: 320, y: 492))
bolt.line(to: CGPoint(x: 492, y: 492))
bolt.line(to: CGPoint(x: 462, y: 250))
bolt.line(to: CGPoint(x: 704, y: 536))
bolt.line(to: CGPoint(x: 530, y: 536))
bolt.close()
bolt.lineJoinStyle = .round

cg.saveGState()
cg.setShadow(offset: CGSize(width: 0, height: -12), blur: 22, color: NSColor(calibratedRed: 0, green: 0.18, blue: 0.55, alpha: 0.35).cgColor)
NSColor.white.setFill()
bolt.fill()
cg.restoreGState()

cg.restoreGState()
NSGraphicsContext.restoreGraphicsState()

let png = rep.representation(using: .png, properties: [:])!
try! png.write(to: URL(fileURLWithPath: outPath))
SWIFT

  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "$ICON_PNG" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z "$sz2" "$sz2" "$ICON_PNG" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$APP_DIR/Contents/Resources/AppIcon.icns"
  rm -rf "$ICONSET" "$ICON_PNG"
fi

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Beam</string>
  <key>CFBundleDisplayName</key>
  <string>Beam</string>
  <key>CFBundleIdentifier</key>
  <string>com.beam.lan-transfer</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>Beam</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

cat > "$APP_DIR/Contents/MacOS/Beam" <<SH
#!/bin/zsh
export PATH="/opt/homebrew/bin:/usr/local/bin:\$HOME/.volta/bin:\$HOME/.fnm/current/bin:\$HOME/.asdf/shims:\$HOME/.local/share/mise/shims:/usr/bin:/bin:\$PATH"

# Fallback to nvm if node is not yet in PATH
if ! command -v node >/dev/null 2>&1 && [ -d "\$HOME/.nvm/versions/node" ]; then
  LATEST_NVM="\$(ls -1d "\$HOME/.nvm/versions/node/"* 2>/dev/null | sort -V | tail -n 1)"
  [ -n "\$LATEST_NVM" ] && export PATH="\$LATEST_NVM/bin:\$PATH"
fi

NODE_BIN="\$(command -v node || true)"
if [ -z "\$NODE_BIN" ]; then
  osascript -e 'display dialog "未检测到 Node.js（需要 v18 及以上版本），请先安装 Node.js 后再启动 Beam。" buttons {"好"} default button 1 with title "Beam" with icon stop'
  exit 1
fi

SERVER_JS="${PROJECT_DIR}/server.mjs"
PORT="\${PORT:-8765}"
URL="http://localhost:\${PORT}"

if ! curl -sf "http://127.0.0.1:\${PORT}/api/info" >/dev/null 2>&1; then
  nohup "\$NODE_BIN" "\$SERVER_JS" --auto-exit >/tmp/beam-server.log 2>&1 &
  for _ in {1..40}; do
    if curl -sf "http://127.0.0.1:\${PORT}/api/info" >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
fi

open "\$URL"
SH

chmod +x "$APP_DIR/Contents/MacOS/Beam"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_DIR" >/dev/null 2>&1 || true

echo "✅ Beam.app 已安装到 /Applications/Beam.app"
echo "   项目路径：$PROJECT_DIR"
