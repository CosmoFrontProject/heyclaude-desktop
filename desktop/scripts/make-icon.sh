#!/bin/bash
# Rebuild the app icon from the full-bleed artwork (packaging/icon-art.png, 1024x1024, no rounded corners):
#   packaging/icon.icns     the packaged app's icon (scripts/package-app.mjs)
#   packaging/icon-dev.png  the Dock icon of `npm run dev` (src/main/index.ts)
# Shape: Apple's macOS icon grid, an 824x824 rounded square (radius 185) centred on a 1024 canvas with a soft drop
# shadow. Needs ImageMagick 7 (`magick`) besides the system's iconutil. Run it only when the artwork changes; the
# outputs are committed, so packaging does not need ImageMagick.
set -euo pipefail
cd "$(dirname "$0")/.."
art=packaging/icon-art.png
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

magick -size 824x824 xc:none -fill white -draw "roundrectangle 0,0 823,823 185,185" "$tmp/mask.png"
magick "$art" -resize 824x824 -alpha set "$tmp/mask.png" -compose DstIn -composite "$tmp/body.png"
magick -size 1024x1024 xc:none \
  \( "$tmp/body.png" -background black -shadow 30x10+0+0 \) -gravity center -geometry +0+10 -compose Over -composite \
  "$tmp/body.png" -gravity center -geometry +0+0 -composite -depth 8 -strip "$tmp/icon-1024.png"

set_dir="$tmp/icon.iconset"
mkdir "$set_dir"
for size in 16 32 128 256 512; do
  magick "$tmp/icon-1024.png" -resize "${size}x${size}" -strip "$set_dir/icon_${size}x${size}.png"
  magick "$tmp/icon-1024.png" -resize "$((size * 2))x$((size * 2))" -strip "$set_dir/icon_${size}x${size}@2x.png"
done
/usr/bin/iconutil -c icns -o packaging/icon.icns "$set_dir"
cp "$set_dir/icon_512x512.png" packaging/icon-dev.png
ls -l packaging/icon.icns packaging/icon-dev.png
