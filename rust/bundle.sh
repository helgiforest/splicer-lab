#!/bin/sh
# Builds "Splicer Lab.app" (native Rust edition) into rust/dist/.
# MI-GAN ships inside; LaMa downloads on first use (like the Electron app).
set -e
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --release -p splicer
VERSION=$(grep -m1 '^version' Cargo.toml | cut -d'"' -f2)
APP="dist/Splicer Lab.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/models"
cp target/release/splicer "$APP/Contents/MacOS/splicer"
cp ../build/icon.icns "$APP/Contents/Resources/icon.icns"
cp ../electron/models/migan_pipeline_v2.onnx ../electron/models/LICENSE-MIGAN ../electron/models/LICENSE-LAMA "$APP/Contents/Resources/models/"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Splicer Lab</string>
  <key>CFBundleDisplayName</key><string>Splicer Lab</string>
  <key>CFBundleIdentifier</key><string>com.splicerlab.native</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleExecutable</key><string>splicer</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.photography</string>
  <key>LSMinimumSystemVersion</key><string>13.4</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
codesign --force --deep --sign - "$APP" 2>/dev/null || true
echo "built $APP"
