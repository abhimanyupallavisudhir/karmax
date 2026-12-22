#!/bin/bash
# Records the demo of tavya's browser from the desktop app (task #1695):
# the end-to-end test tests/desktop-browser.electron.test.ts, paced, on a
# 1600x900 X display, then captions it and cuts the server's one-minute
# wait for a recently dropped browser. Needs Xvfb, openbox, ffmpeg, DejaVu
# fonts, Google Chrome and the keyring packages the test needs (see
# .github/workflows/desktop.yml). Writes design/desktop-browser/demo.mp4.
set -u
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../.." && pwd); out="$here/out"
mkdir -p "$out"; rm -f "$out"/*
Xvfb :95 -screen 0 1600x900x24 >/dev/null 2>&1 & XV=$!; sleep 1
DISPLAY=:95 openbox >/dev/null 2>&1 & WM=$!; sleep 1
start=$(date +%s%3N)
ffmpeg -y -loglevel error -f x11grab -video_size 1600x900 -framerate 15 -i :95 -c:v libx264 -preset veryfast -pix_fmt yuv420p "$out/raw.mp4" & FF=$!
(cd "$repo" && DISPLAY=:95 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=${CHROME:-/usr/bin/google-chrome-stable} KARMAX_DEMO_PACE=1200 KARMAX_DEMO_LOG="$out/captions.tsv" \
  timeout 900 npx vitest run tests/desktop-browser.electron.test.ts -t "tray opens it|computer off") > "$out/test.log" 2>&1
code=$?; sleep 2; kill -INT $FF; wait $FF; kill $WM $XV
[ $code = 0 ] || { echo "test failed: $out/test.log"; exit 1; }
# Captions from the test's log (epoch ms TAB text); keep 12 s → the computer going off, then the return.
python3 - "$start" "$out" <<'PY'
import sys
start, out = int(sys.argv[1]), sys.argv[2]
caps = [((int(t) - start) / 1000, s) for t, s in (l.rstrip('\n').split('\t') for l in open(f'{out}/captions.tsv') if l.strip())]
off = next(t for t, s in caps if 'goes off' in s); back = next(t for t, s in caps if 'is back' in s)
caps.append((off + 3.4, 'Its task waits; tavya asks Ada to open the app (no command)')); caps.sort()
ends = [t for t, _ in caps[1:]] + [back + 9.2]
font = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
parts = []
for i, ((t, s), e) in enumerate(zip(caps, ends)):
    open(f'{out}/cap{i}.txt', 'w').write(s)
    parts.append(f"drawtext=fontfile={font}:textfile={out}/cap{i}.txt:fontsize=30:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=14:x=(w-text_w)/2:y=h-90:enable='between(t,{t:.2f},{e:.2f})'")
cut1, cut2 = off + 5.9, back - 3.6
open(f'{out}/filter.txt', 'w').write(','.join(parts) + f"[c];[c]split[a][b];[a]trim=12:{cut1:.2f},setpts=PTS-STARTPTS[a1];[b]trim={cut2:.2f}:{back + 9.2:.2f},setpts=PTS-STARTPTS[b1];[a1][b1]concat=n=2:v=1:a=0,format=yuv420p[out]")
PY
ffmpeg -v error -y -i "$out/raw.mp4" -filter_complex_script "$out/filter.txt" -map '[out]' -c:v libx264 -crf 26 -preset slow -movflags +faststart "$here/demo.mp4"
echo "$here/demo.mp4"
