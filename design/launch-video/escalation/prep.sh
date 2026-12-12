#!/bin/bash
# The escalation cut's own inputs beside the console screens in ASSETS (capture.sh, ../workspace/extras.sh):
# the narration (narration.py → esc/narration.{wav,json}), the cartoons as frame sequences (24 fps JPEG,
# so seek(t) shows an exact frame), the cartoon stills, the logos, the brand mark.
# Usage: prep.sh [ASSETS=/tmp/demo/ws-assets]
set -euo pipefail
E=$(cd "$(dirname "$0")" && pwd); K=$(cd "$E/../../.." && pwd); A=${1:-/tmp/demo/ws-assets}
mkdir -p "$A/esc" "$A/brand"
cp "$K/web/brand/royal-gold-arrow/icon-512.png" "$A/brand/icon-512.png"
[ -s "$A/esc/narration.json" ] && [ "$A/esc/narration.json" -nt "$E/narration.py" ] || python3 "$E/narration.py" "$A/esc"
for c in dev gemini claude; do
  rm -rf "$A/esc/$c" && mkdir -p "$A/esc/$c"
  ffmpeg -loglevel error -i "$E/cartoons/$c.mp4" -vf "scale=1920:1080:flags=lanczos" -q:v 3 -start_number 0 "$A/esc/$c/%04d.jpg"
done
cp "$E"/cartoons/*.jpg "$A/esc/"
rm -rf "$A/esc/logos" && cp -r "$E/logos" "$A/esc/logos"
cp /tmp/demo/photos-original/IMG_{4012,4304,4401}.jpg "$A/esc/"
# The gallery player shows this cut’s own opening scene.
preview=$(mktemp -d)
ASSETS="$A" node "$E/render.cjs" "$preview/frames" --stills 5
cp "$preview/frames/t5.00.png" "$A/esc/film.png"
rm -rf "$preview"
ls "$A/esc" && for c in dev gemini claude; do echo "$c $(ls "$A/esc/$c" | wc -l) frames"; done
