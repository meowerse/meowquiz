#!/usr/bin/env bash
# Contact sheet for logo concepts: render.sh OUT.png a.svg b.svg ...
# Each row: dark 512/128/32/16 + 16px zoomed x6, light the same, then the app tile 128/32/16.
set -euo pipefail
out=$1; shift
w=/var/tmp/meowquiz-logo/work; mkdir -p "$w"; rm -f "$w"/*
rows=()
for svg in "$@"; do
  n=$(basename "$svg" .svg)
  inner=$(sed '1d;$d' "$svg")
  sed 's/#3DDC97/#178A5E/g' "$svg" > "$w/$n-light.svg"
  printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0B0C0F"/><g transform="translate(6.4 6.4) scale(.8)">%s</g></svg>\n' "$inner" > "$w/$n-tile.svg"
  cells=()
  for v in dark light; do
    src=$svg; bg='#0B0C0F'; [ $v = light ] && src=$w/$n-light.svg && bg='#F7F3EC'
    for s in 512 128 32 16; do
      rsvg-convert -w $s -h $s -b "$bg" "$src" -o "$w/$n-$v-$s.png"
      magick "$w/$n-$v-$s.png" -background "$bg" -gravity center -extent 528x528 "$w/c-$n-$v-$s.png"; cells+=("$w/c-$n-$v-$s.png")
    done
    magick "$w/$n-$v-16.png" -filter point -resize 600% -background "$bg" -gravity center -extent 528x528 "$w/c-$n-$v-z.png"; cells+=("$w/c-$n-$v-z.png")
  done
  for s in 512 32 16; do
    rsvg-convert -w $s -h $s "$w/$n-tile.svg" -o "$w/$n-tile-$s.png"
    magick "$w/$n-tile-$s.png" -background '#F7F3EC' -gravity center -extent 528x528 "$w/c-$n-tile-$s.png"; cells+=("$w/c-$n-tile-$s.png")
  done
  magick "${cells[@]}" +append -gravity northwest -fill '#888' -pointsize 28 -annotate +8+4 "$n" "$w/row-$n.png"
  rows+=("$w/row-$n.png")
done
magick "${rows[@]}" -append "$out"
