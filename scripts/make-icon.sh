#!/bin/bash
# Makes AppIcon.icns from mac/Resources/AppIcon.svg. Needs rsvg-convert (brew install librsvg) and iconutil (macOS).
# Usage: scripts/make-icon.sh <out.icns>
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=${1:?usage: make-icon.sh <out.icns>}
SVG=mac/Resources/AppIcon.svg
command -v rsvg-convert >/dev/null || { echo "make-icon: rsvg-convert not found (brew install librsvg)" >&2; exit 1; }
SET=$(mktemp -d)/AppIcon.iconset
mkdir -p "$SET"
for s in 16 32 128 256 512; do
  rsvg-convert -w "$s" -h "$s" "$SVG" -o "$SET/icon_${s}x${s}.png"
  rsvg-convert -w $((s * 2)) -h $((s * 2)) "$SVG" -o "$SET/icon_${s}x${s}@2x.png"
done
iconutil -c icns "$SET" -o "$OUT"
rm -rf "$(dirname "$SET")"
