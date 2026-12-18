#!/bin/bash
# Builds dist/Heresay.app: universal (arm64 + x86_64), hardened runtime, signed ad hoc unless SIGN_ID is set.
# Needs dist/web from `make web` first. Usage: scripts/bundle-app.sh
#   SIGN_ID=<identity>   sign with a local identity instead of ad hoc (keeps the mic permission across rebuilds)
#   ARCHS="arm64"        build one architecture only (quicker local builds)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
MIN=15.0
SIGN_ID=${SIGN_ID:--}
ARCHS=${ARCHS:-"arm64 x86_64"}
APP=dist/Heresay.app
C=$APP/Contents
VERSION=$(node -p 'require("./package.json").version')

[ -f dist/web/ui-files.json ] || { echo "bundle-app: run 'make web' first" >&2; exit 1; }

# 1. Build each architecture, then join them with lipo.
BINS=()
for A in $ARCHS; do
  (cd mac && swift build -c release --triple "$A-apple-macosx$MIN" --product Heresay)
  (cd mac && swift build -c release --triple "$A-apple-macosx$MIN" --product heresay-mcp)
  BINS+=("$(cd mac && swift build -c release --triple "$A-apple-macosx$MIN" --show-bin-path)")
done

rm -rf "$APP"
mkdir -p "$C/MacOS" "$C/Resources/Licenses"
for EXE in Heresay heresay-mcp; do
  ARGS=()
  for B in "${BINS[@]}"; do ARGS+=("$B/$EXE"); done
  lipo -create -output "$C/MacOS/$EXE" "${ARGS[@]}"
done

# 2. Info.plist with the version, icon, web UI, licences and the agent instructions template.
cp mac/Resources/Info.plist "$C/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" -c "Set :CFBundleVersion $VERSION" "$C/Info.plist"
printf 'APPL????' > "$C/PkgInfo"
scripts/make-icon.sh "$C/Resources/AppIcon.icns"
cp -R dist/web "$C/Resources/web"
cp LICENSE NOTICE THIRD_PARTY_NOTICES.md "$C/Resources/Licenses/"
cp protocol/AGENT-INSTRUCTIONS.md "$C/Resources/AGENT-INSTRUCTIONS.md"
# The first-run sample (SPEC §5), copied into Application Support on first launch.
if [ -f samples/riverbend/v1.pdf ]; then
  mkdir -p "$C/Resources/Sample"
  cp samples/riverbend/v1.pdf "$C/Resources/Sample/Riverbend grant application.pdf"
else
  echo "bundle-app: warning: samples/riverbend/v1.pdf is missing, so the app has no sample" >&2
fi

# 3. Sign: the helper first (no entitlements), then the app (audio-input only). No --deep.
codesign --force --options runtime --sign "$SIGN_ID" --identifier io.github.jaspereb.heresay.mcp "$C/MacOS/heresay-mcp"
codesign --force --options runtime --entitlements mac/Resources/Heresay.entitlements --sign "$SIGN_ID" "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

lipo -info "$C/MacOS/Heresay" "$C/MacOS/heresay-mcp"
"$C/MacOS/heresay-mcp" --version
echo "bundle-app: $ROOT/$APP"
