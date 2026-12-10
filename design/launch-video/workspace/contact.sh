#!/bin/bash
# A keyframe contact sheet of a render: one frame every STEP seconds (default 3), labelled
# with its time, in a grid. Usage: contact.sh FILM.mp4 OUT.png [STEP]
set -euo pipefail
film=$1; out=$2; step=${3:-3}; tmp=$(mktemp -d)
dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$film")
python3 - "$film" "$out" "$step" "$dur" "$tmp" <<'PY'
import subprocess, sys
from PIL import Image, ImageDraw, ImageFont
film, out, step, dur, tmp = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4]), sys.argv[5]
times = [round(t * step + step / 2, 2) for t in range(int(dur // step))]
frames = []
for i, t in enumerate(times):
    p = f'{tmp}/{i:03d}.png'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-ss', str(t), '-i', film, '-frames:v', '1', p], check=True)
    frames.append((t, Image.open(p).convert('RGB')))
w0, h0 = frames[0][1].size
cols = 4 if w0 > h0 else 6
tw = 640 if w0 > h0 else 400; th = round(h0 * tw / w0)
rows = -(-len(frames) // cols)
sheet = Image.new('RGB', (cols * (tw + 12) + 12, rows * (th + 40) + 12), '#111')
d = ImageDraw.Draw(sheet)
try: font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 20)
except OSError: font = ImageFont.load_default()
for i, (t, im) in enumerate(frames):
    x, y = 12 + (i % cols) * (tw + 12), 12 + (i // cols) * (th + 40)
    sheet.paste(im.resize((tw, th)), (x, y + 28))
    d.text((x, y + 2), f'{int(t // 60)}:{t % 60:05.2f}', fill='#f0bf55', font=font)
sheet.save(out)
print(out, sheet.size, len(frames), 'frames')
PY
rm -rf "$tmp"
