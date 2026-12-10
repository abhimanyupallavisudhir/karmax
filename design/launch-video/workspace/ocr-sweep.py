#!/usr/bin/env python3
"""Searches a film (or a folder of stills) for words that must never be on screen: frames every STEP
seconds, upscaled 2x, read by tesseract; prints every hit with its time. Exit 1 if any.
Usage: ocr-sweep.py FILM.mp4|DIR [STEP=0.25] [JOBS=4]"""
import concurrent.futures as cf, os, re, subprocess, sys, tempfile
BANNED = re.compile(r'no file changes|file changes detected|fail(ed|ure)|cancel(l)?ed|avat[aā]r|\bgod\b|my files', re.I)
src = sys.argv[1]; step = float(sys.argv[2]) if len(sys.argv) > 2 else 0.25; jobs = int(sys.argv[3]) if len(sys.argv) > 3 else 4
tmp = tempfile.mkdtemp()
if os.path.isdir(src):
    frames = [(f, os.path.join(src, f)) for f in sorted(os.listdir(src)) if f.endswith('.png')]
else:
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', src, '-vf', f'fps={1/step},scale=iw*2:ih*2:flags=lanczos,format=gray',
                    os.path.join(tmp, '%05d.png')], check=True)
    frames = [(f'{(int(f[:5]) - 1) * step:6.2f}s', os.path.join(tmp, f)) for f in sorted(os.listdir(tmp))]
def read(item):
    label, path = item
    try:  # one OpenMP thread per worker: parallel tesseracts with their own thread pools stall each other
        text = subprocess.run(['tesseract', path, '-', '--psm', '11'], capture_output=True, text=True, timeout=180,
                              env={**os.environ, 'OMP_THREAD_LIMIT': '1'}).stdout
    except subprocess.TimeoutExpired:
        return label, ['UNREAD (tesseract timed out)']
    return label, [l.strip() for l in text.splitlines() if BANNED.search(l)]
hits = 0
with cf.ThreadPoolExecutor(jobs) as pool:
    for label, lines in pool.map(read, frames):
        for l in lines: hits += 1; print(f'{label}: {l}')
print(f'{os.path.basename(src)}: {len(frames)} frames, {hits} hits')
sys.exit(1 if hits else 0)
