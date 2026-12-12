#!/bin/bash
# Renders the escalation cut: frames → H.264 (60 fps), the narration with the score ducked under it
# and the UI accents (mix.py), muxed. Screens and cartoons: ASSETS (capture.sh, extras.sh, prep.sh).
# Usage: make.sh OUT.mp4 [render.cjs options: --portrait, --workers n, --stills t1,t2]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); out=$(realpath -m "$1"); shift || true
ASSETS=${ASSETS:-/tmp/demo/ws-assets}
bash "$here/prep.sh" "$ASSETS" >/dev/null
ASSETS="$ASSETS" node "$here/render.cjs" "$out" "$@"
case " $* " in *" --stills "*) exit 0;; esac
python3 "$here/mix.py" "$out.wav" "$out.json" "$ASSETS/esc/narration.wav" "$ASSETS/esc/narration.json" "${out%.mp4}.audio.json"
dur=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['duration'])" "$out.json")
ffmpeg -loglevel error -y -i "$out.video.mp4" -i "$out.wav" -c:v copy -c:a aac -b:a 192k -t "$dur" -movflags +faststart "$out"
cp "$out.json" "${out%.mp4}.render.json"
rm -f "$out.video.mp4" "$out.json" "$out.wav"
echo "wrote $out"
