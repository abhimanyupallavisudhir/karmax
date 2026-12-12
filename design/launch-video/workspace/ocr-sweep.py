#!/usr/bin/env python3
"""Searches a film (or a folder of stills) for words that must never be on screen: frames every STEP
seconds, upscaled 2x, read by tesseract; prints every hit with its time. Exit 1 if any.
Banned: the review-gate words (no file changes, failed, cancelled), Avatār/Avatar, God, My files, the
owner's surname, and every pattern of the private wiki's list (ops/launch-video, through ../private.py,
when that page is checked out beside karmax).
--render RENDER.json (the escalation cut's render.cjs output) names windows where a private name is on
screen on purpose (the Pramāṇa slide credits its author): there, and only there, a hit on that credit
(Pramāṇa, Niṣāda, indike.org) is allowed and listed as such.
Usage: ocr-sweep.py FILM.mp4|DIR [STEP=0.25] [JOBS=4] [--render RENDER.json]"""
import concurrent.futures as cf, json, os, re, subprocess, sys, tempfile
args = [a for a in sys.argv[1:]]
render = None
if '--render' in args:
    i = args.index('--render'); render = json.load(open(args[i + 1])); del args[i:i + 2]
BANNED = [r'no file changes|file changes detected|fail(ed|ure)|cancel(l)?ed|avat[aā]r|\bgod\b|my files|pallavi|sudhir']
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
try:
    from private import TERMS  # noqa: E402
    BANNED += TERMS
except SystemExit:
    print('ocr-sweep: the private wiki page is not checked out; private terms are not checked', file=sys.stderr)
BANNED = re.compile('|'.join(f'(?:{t})' for t in BANNED), re.I)
CREDIT = re.compile(r'pram[aā]+[nṇ]a|ni[sṣ][aā]+da|indike', re.I)
ALLOW = [(w['from'], w['to']) for w in (render or {}).get('allow', [])]
src = args[0]; step = float(args[1]) if len(args) > 1 else 0.25; jobs = int(args[2]) if len(args) > 2 else 4
tmp = tempfile.mkdtemp()
if os.path.isdir(src):
    frames = [(f, None, os.path.join(src, f)) for f in sorted(os.listdir(src)) if f.endswith('.png')]
else:
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', src, '-vf', f'fps={1/step},scale=iw*2:ih*2:flags=lanczos,format=gray',
                    os.path.join(tmp, '%05d.png')], check=True)
    # ffmpeg's fps filter takes the frame nearest each tick: frame k shows time k·STEP.
    frames = [(f'{(int(f[:5]) - 1) * step:6.2f}s', (int(f[:5]) - 1) * step, os.path.join(tmp, f)) for f in sorted(os.listdir(tmp))]
def read(item):
    label, t, path = item
    try:  # one OpenMP thread per worker: parallel tesseracts with their own thread pools stall each other
        text = subprocess.run(['tesseract', path, '-', '--psm', '11'], capture_output=True, text=True, timeout=180,
                              env={**os.environ, 'OMP_THREAD_LIMIT': '1'}).stdout
    except subprocess.TimeoutExpired:
        return label, t, ['UNREAD (tesseract timed out)']
    return label, t, [l.strip() for l in text.splitlines() if BANNED.search(l)]
hits = allowed = 0
with cf.ThreadPoolExecutor(jobs) as pool:
    for label, t, lines in pool.map(read, frames):
        for l in lines:
            # Allowed only if every banned match on the line is the credit, inside its window.
            ok = t is not None and any(a <= t <= b for a, b in ALLOW) and all(CREDIT.search(m.group(0)) for m in BANNED.finditer(l))
            if ok: allowed += 1; print(f'{label}: (allowed: the Pramāṇa credit) {l}')
            else: hits += 1; print(f'{label}: {l}')
print(f'{os.path.basename(src)}: {len(frames)} frames, {hits} hits' + (f', {allowed} allowed (the Pramāṇa credit)' if allowed else ''))
sys.exit(1 if hits else 0)
