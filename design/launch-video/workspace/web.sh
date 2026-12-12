#!/bin/bash
# The landing's copy of a render: a web encode (H.264 two-pass at 830 kb/s, preset slower, 60 fps,
# AAC 96k, +faststart: ~7.5 MB for 1:04, SSIM within 0.002 of CRF 26 at two thirds of its size)
# and a poster (the close, settled: 2.6 s before the end, or the render's own poster time: POSTER_AT, or
# RENDER=…render.json with a "poster"). Usage: web.sh FILM.mp4 web/media/NAME
# Env: VKBPS (video kb/s), PRESET (x264 preset, default slower), X264 (extra -x264-params, e.g. aq-mode=3).
#   → web/media/NAME.mp4 and web/media/NAME-poster.jpg
set -euo pipefail
film=$1; out=$2; log=$(mktemp -d)/x264
v=(-c:v libx264 -preset "${PRESET:-slower}" -b:v "${VKBPS:-830}k" -profile:v high -pix_fmt yuv420p -passlogfile "$log")
[ -n "${X264:-}" ] && v+=(-x264-params "$X264")
ffmpeg -loglevel error -y -i "$film" "${v[@]}" -pass 1 -an -f mp4 /dev/null
ffmpeg -loglevel error -y -i "$film" "${v[@]}" -pass 2 -c:a aac -b:a 96k -movflags +faststart "$out.mp4"
rm -rf "$(dirname "$log")"
[ -n "${RENDER:-}" ] && POSTER_AT=${POSTER_AT:-$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('poster') or '')" "$RENDER")}
at=${POSTER_AT:-$(python3 -c "import sys;print(float(sys.argv[1]) - 2.6)" "$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$film")")}
ffmpeg -loglevel error -y -ss "$at" -i "$film" -frames:v 1 -q:v 3 "$out-poster.jpg"
ls -la "$out.mp4" "$out-poster.jpg"
