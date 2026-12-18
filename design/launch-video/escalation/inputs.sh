#!/bin/bash
# The demo clone's inputs in /tmp/demo (once): the so-arena paper (from thesis), the Drive's stock
# photos (../fetch.py's photos part) and production's task lists for tavya and thesis
# (../workspace/fetch.py, private ones dropped). Needs KARMAX_GATEWAY_URL and KARMAX_TOKEN.
set -euo pipefail
E=$(cd "$(dirname "$0")" && pwd); T=$(cd "$E/.." && pwd); D=/tmp/demo
mkdir -p $D/src $D/photos-original
[ -s $D/src/so-arena.pdf ] || curl -sfL -H "Authorization: Bearer $KARMAX_TOKEN" -o $D/src/so-arena.pdf \
  "$KARMAX_GATEWAY_URL/api/projects/proj_mtc2alsy06bd448e6d/files/raw?path=so-arena/docs/paper/main.pdf"
python3 - "$T" <<'PY'
import json, os, sys, urllib.request
T = sys.argv[1]; D = '/tmp/demo'
m = json.load(open(os.path.join(T, 'assets/photos.json')))
for ph in m['photos']:
    dest = f"{D}/photos-original/{ph['file']}"
    if not os.path.exists(dest): urllib.request.urlretrieve(f"https://picsum.photos/id/{ph['picsum']}/1600/1067", dest)
for dup in m['duplicates']:
    open(f"{D}/photos-original/{dup['file']}", 'wb').write(open(f"{D}/photos-original/{dup['copyOf']}", 'rb').read())
json.dump({ph['file']: ph['album'] for ph in m['photos']}, open(f'{D}/photo-albums.json', 'w'), indent=1)
print('photos', len(m['photos']))
PY
python3 $T/workspace/fetch.py
ls -la $D/src $D/prod
