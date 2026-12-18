#!/bin/bash
# Makes the release files from dist/Heresay.app (run `make app` first):
#   dist/Heresay.dmg        compressed disk image (UDZO): Heresay.app, a link to /Applications, the volume icon
#   dist/Heresay-mac.zip    the app alone (ditto -c -k --keepParent)
#   dist/SHA256SUMS.txt     SHA-256 of both
# Uses only macOS's own tools (hdiutil, ditto, codesign, lipo, shasum, xattr). Checks the app is universal and
# signed, and checks the finished image by mounting it.
#
# Usage: scripts/make-dmg.sh            build all three
#        scripts/make-dmg.sh --sums     only rewrite SHA256SUMS.txt (after stapling a notarization ticket)
#   SIGN_ID=<identity>   also sign the disk image (Developer ID, with a secure timestamp)
#   APP=<path> OUT=<dir> another app or output folder (default dist/Heresay.app and dist)
#   ALLOW_THIN=1         accept an app built for one architecture (local test builds only)
set -euo pipefail
cd "$(dirname "$0")/.."
APP=${APP:-dist/Heresay.app}
OUT=${OUT:-dist}
SIGN_ID=${SIGN_ID:-}
VOLNAME=Heresay
DMG=$OUT/Heresay.dmg
ZIP=$OUT/Heresay-mac.zip

die() { echo "make-dmg: $*" >&2; exit 1; }

sums() {
  (cd "$OUT" && shasum -a 256 Heresay.dmg Heresay-mac.zip > SHA256SUMS.txt && shasum -a 256 -c SHA256SUMS.txt >/dev/null)
  cat "$OUT/SHA256SUMS.txt"
}

if [ "${1:-}" = "--sums" ]; then
  [ -f "$DMG" ] && [ -f "$ZIP" ] || die "run scripts/make-dmg.sh first"
  sums
  exit 0
fi
[ $# -eq 0 ] || die "usage: scripts/make-dmg.sh [--sums]"

# 1. The app must be complete, universal and validly signed.
[ -d "$APP" ] || die "no app at $APP (run make app first)"
for F in Contents/MacOS/Heresay Contents/MacOS/heresay-mcp Contents/Resources/AppIcon.icns Contents/Info.plist; do
  [ -e "$APP/$F" ] || die "$APP is missing $F"
done
for EXE in Heresay heresay-mcp; do
  ARCHS=$(lipo -archs "$APP/Contents/MacOS/$EXE")
  if [ "${ALLOW_THIN:-}" != 1 ]; then
    [[ " $ARCHS " == *" arm64 "* && " $ARCHS " == *" x86_64 "* ]] || die "$EXE is not universal ($ARCHS)"
  fi
done
codesign --verify --deep --strict "$APP" || die "$APP's signature is not valid"
VERSION=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APP/Contents/Info.plist")
HELPER_VERSION=$("$APP/Contents/MacOS/heresay-mcp" --version)
[ "$HELPER_VERSION" = "heresay-mcp $VERSION" ] || die "helper says '$HELPER_VERSION', app says $VERSION"

mkdir -p "$OUT"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/heresay-dmg.XXXXXX")
MNT="$WORK/mnt"
cleanup() {
  if [ -d "$MNT" ] && mount | grep -q " on $MNT "; then hdiutil detach "$MNT" -force -quiet || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

detach() {
  for i in 1 2 3 4 5; do
    hdiutil detach "$1" -quiet && return 0
    sleep "$i"
  done
  hdiutil detach "$1" -force -quiet
}

# 2. The image's contents: the app, a link to /Applications, and the volume icon.
STAGE="$WORK/stage"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/Heresay.app"
ln -s /Applications "$STAGE/Applications"
cp "$APP/Contents/Resources/AppIcon.icns" "$STAGE/.VolumeIcon.icns"

# 3. A writable image, so the volume can be marked as having a custom icon, then compressed.
hdiutil create -quiet -volname "$VOLNAME" -srcfolder "$STAGE" -fs HFS+ -format UDRW -ov "$WORK/rw.dmg"
mkdir -p "$MNT"
hdiutil attach -quiet -nobrowse -noautoopen -mountpoint "$MNT" "$WORK/rw.dmg"
# Finder flags live in com.apple.FinderInfo; bytes 8-9 are the flags, 0x0400 is "has custom icon".
xattr -wx com.apple.FinderInfo "0000000000000000040000000000000000000000000000000000000000000000" "$MNT"
detach "$MNT"
rm -f "$DMG"
hdiutil convert -quiet "$WORK/rw.dmg" -format UDZO -imagekey zlib-level=9 -o "$DMG"
if [ -n "$SIGN_ID" ] && [ "$SIGN_ID" != "-" ]; then
  codesign --force --sign "$SIGN_ID" --timestamp "$DMG"
  codesign --verify --strict "$DMG"
fi
hdiutil verify -quiet "$DMG"

# 4. Check the finished image as a user gets it.
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$MNT" "$DMG"
[ "$(readlink "$MNT/Applications")" = /Applications ] || die "the Applications link is missing"
[ -f "$MNT/.VolumeIcon.icns" ] || die "the volume icon is missing"
codesign --verify --deep --strict "$MNT/Heresay.app" || die "the app in the image has a bad signature"
[ "$("$MNT/Heresay.app/Contents/MacOS/heresay-mcp" --version)" = "heresay-mcp $VERSION" ] || die "the helper in the image doesn't run"
detach "$MNT"

# 5. The zip, and the sums.
rm -f "$ZIP"
ditto -c -k --keepParent "$APP" "$ZIP"
sums
echo "make-dmg: $DMG and $ZIP ($VERSION)"
