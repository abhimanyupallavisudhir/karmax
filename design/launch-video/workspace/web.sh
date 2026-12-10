#!/bin/bash
# The landing's copy of a render: a web encode (H.264 CRF 26, 60 fps, AAC 128k, +faststart)
# and a poster (the close, settled: 2.6 s before the end). Usage: web.sh FILM.mp4 web/media/NAME
#   → web/media/NAME.mp4 and web/media/NAME-poster.jpg
set -euo pipefail
film=$1; out=$2
ffmpeg -loglevel error -y -i "$film" -c:v libx264 -preset slow -crf "${CRF:-26}" -profile:v high -pix_fmt yuv420p \
  -c:a aac -b:a 128k -movflags +faststart "$out.mp4"
at=$(python3 -c "import sys;print(float(sys.argv[1]) - 2.6)" "$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$film")")
ffmpeg -loglevel error -y -ss "$at" -i "$film" -frames:v 1 -q:v 3 "$out-poster.jpg"
ls -la "$out.mp4" "$out-poster.jpg"
