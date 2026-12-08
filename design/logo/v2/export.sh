#!/usr/bin/env bash
# Rebuild every raster icon from public/favicon.svg (tile, mark at 90%) and design/logo/v2/final.svg.
# Run from the repo root. Needs rsvg-convert + ImageMagick 7 (machine tools, not repo deps).
set -euo pipefail
w=/var/tmp/meowquiz-logo/apply; mkdir -p "$w"; rm -f "$w"/*
sed 's#translate(3.2 3.2) scale(.9)#translate(6.4 6.4) scale(.8)#' public/favicon.svg > "$w/tile80.svg"   # maskable-safe 80%
grep -q 'scale(.8)' "$w/tile80.svg"
t80() { rsvg-convert -w "$1" -h "$1" "$w/tile80.svg" -o "$2"; }
t90() { rsvg-convert -w "$1" -h "$1" public/favicon.svg -o "$2"; }   # small sizes: bigger glyph reads better
t80 192 public/icon-192.png
t80 512 public/icon-512.png
t80 512 src-tauri/icons/icon.png
t80 128 src-tauri/icons/128x128.png
t80 256 src-tauri/icons/128x128@2x.png
t90 32 src-tauri/icons/32x32.png
rsvg-convert -w 256 -h 256 design/logo/v2/final.svg -o assets/branding-catuser.png
ico=()
for s in 16 24 32 48 64; do t90 $s "$w/ico-$s.png"; ico+=("$w/ico-$s.png"); done
for s in 128 256; do t80 $s "$w/ico-$s.png"; ico+=("$w/ico-$s.png"); done
magick "${ico[@]}" src-tauri/icons/icon.ico
