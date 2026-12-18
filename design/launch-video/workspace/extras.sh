#!/bin/bash
# The "Built with tavya" proofs beside capture.cjs's screens: the so-arena paper (title page,
# its author line left blank as the film names no one, and three pages of figures), Pramāṇa's
# public site (indike.org/pramana: home and timeline), and the desktop app.
# Usage: PAPER=so-arena.pdf extras.sh ASSETS
set -euo pipefail
W=$(cd "$(dirname "$0")" && pwd); K=$(cd "$W/../../.." && pwd); out=$1; mkdir -p "$out"
pdftoppm -png -r 150 -f 1 -l 1 -singlefile "$PAPER" "$out/paper-1"
python3 - "$out/paper-1.png" <<'PY'
import sys
from PIL import Image, ImageDraw
im = Image.open(sys.argv[1]).convert('RGB'); ImageDraw.Draw(im).rectangle((0, 392, im.width, 430), fill='white'); im.save(sys.argv[1])
PY
for p in 5 7 12; do pdftoppm -png -r 150 -f $p -l $p -singlefile "$PAPER" "$out/paper-$p"; done
cd $K && node - "$out" <<'JS'
const { chromium } = require('playwright');
(async () => {
  const out = process.argv[2];
  const b = await chromium.launch({ args: ['--no-sandbox'] });
  const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  for (const [path, name] of [['/pramana', 'pramana'], ['/pramana/timeline', 'pramana-timeline']]) {
    await p.goto('https://indike.org' + path, { waitUntil: 'networkidle', timeout: 90000 }).catch((e) => console.error(e.message));
    await p.waitForTimeout(2500);
    await p.screenshot({ path: `${out}/${name}.png` });
  }
  await b.close();
})();
JS
cp $K/web/media/download/desktop-dark.webp "$out/desktop-dark.webp"
ls "$out"/paper-* "$out"/pramana* "$out"/desktop-*
