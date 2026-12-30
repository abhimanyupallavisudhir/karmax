// The report of task #1878's measurements: benchmarks/console-memory.sh's runs
// (one JSON line each) and the memory-capped runs (the same, in a container
// under `docker run --memory`, with its cgroup's peak and OOM kills), as a
// Markdown report and an SVG chart beside it.
//   node benchmarks/console-memory-report.mjs matrix.jsonl capped.jsonl benchmarks/results/console-memory-2026-12-30
// writes <out>.md, <out>.svg and <out>.json (the runs).
import fs from 'node:fs';
import path from 'node:path';

const [matrixFile, cappedFile, out] = process.argv.slice(2);
const lines = (file) => (file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)) : []);
const runs = lines(matrixFile).filter((run) => run.flow);
const capped = lines(cappedFile);

const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};
const PHOTO_NAMES = { '': 'no photo (text only)', '12mp-3mb.jpg': '12 MP JPEG, 3.1 MB', '12.5mp-6.5mb.jpg': '12.5 MP JPEG, 6.2 MB', '50mp-25mb.jpg': '50 MP JPEG, 24 MB',
  '108mp-24mb.jpg': '108 MP JPEG, 23 MB', 'iphone.heic': 'iPhone HEIC, 2.9 MB', '12mp-3mb.jpg,12.5mp-6.5mb.jpg,50mp-25mb.jpg': '3 photos at once (12, 12.5, 50 MP)' };
const SHOT_NAMES = { table: 'a table', mixed: '4 messages (table, code)', long: 'the last 30 messages', all: 'the whole conversation (240)' };
const caseName = (run) => (run.flow === 'photo' ? PHOTO_NAMES[run.case] ?? run.case : SHOT_NAMES[run.case] ?? run.case);

/** One row per flow × profile × case: each build's medians. */
const rows = [];
for (const run of runs) {
  const key = `${run.flow}|${run.profile}|${run.case}`;
  let row = rows.find((each) => each.key === key);
  if (!row) rows.push(row = { key, flow: run.flow, profile: run.profile, case: run.case, name: caseName(run), before: [], after: [] });
  row[run.build].push(run);
}
const summary = (list) => list.length ? {
  n: list.length,
  crashed: list.filter((run) => run.crashed).length,
  failed: list.filter((run) => run.error && !run.crashed).length,
  renderer: median(list.filter((run) => run.rise).map((run) => run.rise.renderer)),
  gpu: median(list.filter((run) => run.rise).map((run) => run.rise.gpu)),
  retained: median(list.filter((run) => run.settled).map((run) => run.settled.renderer - run.baseline.renderer)),
  ms: median(list.map((run) => run.ms)),
  image: list.find((run) => run.image)?.image,
  // Runs from before the harness said how a photo went waited for it to show as a picture: one that finished was one.
  sentAs: list.map((run) => run.sentAs ?? (run.flow === 'photo' && run.case && run.peak ? 'picture' : undefined)).find(Boolean),
} : null;
for (const row of rows) { row.b = summary(row.before); row.a = summary(row.after); }
const ORDER = [...Object.keys(PHOTO_NAMES), ...Object.keys(SHOT_NAMES)];
rows.sort((a, b) => ORDER.indexOf(a.case) - ORDER.indexOf(b.case));

const cell = (s, field) => {
  if (!s) return '—';
  if (s.crashed === s.n) return '**crashed**';
  const value = s[field];
  return value == null ? '—' : `${value}${s.crashed ? ` (${s.crashed}/${s.n} crashed)` : ''}`;
};
const sent = (s) => (!s?.sentAs || s.sentAs === 'nothing' ? '—' : s.sentAs);
const seconds = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)} s`);

const table = (flow, profile) => {
  const list = rows.filter((row) => row.flow === flow && row.profile === profile);
  if (!list.length) return '';
  const head = flow === 'photo'
    ? '| Photo attached | Renderer peak, before | after | GPU peak, before | after | Renderer kept, before | after | Sent as, before | after |\n|---|--:|--:|--:|--:|--:|--:|---|---|'
    : '| Selection | Renderer peak, before | after | GPU peak, before | after | Time, before | after | Card |\n|---|--:|--:|--:|--:|--:|--:|--:|';
  return `${head}\n${list.map((row) => (flow === 'photo'
    ? `| ${row.name} | ${cell(row.b, 'renderer')} | ${cell(row.a, 'renderer')} | ${cell(row.b, 'gpu')} | ${cell(row.a, 'gpu')} | ${cell(row.b, 'retained')} | ${cell(row.a, 'retained')} | ${sent(row.b)} | ${sent(row.a)} |`
    : `| ${row.name} | ${cell(row.b, 'renderer')} | ${cell(row.a, 'renderer')} | ${cell(row.b, 'gpu')} | ${cell(row.a, 'gpu')} | ${seconds(row.b?.ms)} | ${seconds(row.a?.ms)} | ${row.a?.image ? `${row.a.image.width}×${row.a.image.height}` : '—'} |`)).join('\n')}\n`;
};

// ── The capped runs: per case, cap and build, how many crashed.
const cappedRows = [];
for (const run of capped) {
  const key = `${run.flow}|${run.profile}|${run.case}|${run.cap}`;
  let row = cappedRows.find((each) => each.key === key);
  if (!row) cappedRows.push(row = { key, run, before: [], after: [] });
  row[run.build]?.push(run);
}
const cappedCell = (list) => {
  if (!list.length) return '—';
  const crashed = list.filter((run) => run.crashed || run.oomKills).length;
  const peak = median(list.map((run) => run.cgroupPeakMiB));
  return crashed ? `**${crashed}/${list.length} crashed** (OOM-killed)` : `${list.length}/${list.length} finished, peak ${peak} MiB`;
};
const cappedTable = cappedRows.length ? `| Flow | Container memory | Before | After |\n|---|--:|---|---|\n${cappedRows.map(({ run, before, after }) =>
  `| ${run.flow === 'photo' ? `phone, attach ${PHOTO_NAMES[run.case] ?? run.case}` : `${run.profile}, Screenshot of ${SHOT_NAMES[run.case] ?? run.case}`} | ${run.cap === '4g' ? '4 GB (no pressure)' : run.cap.replace('m', ' MiB')} | ${cappedCell(before)} | ${cappedCell(after)} |`).join('\n')}\n` : '';

// ── The chart: renderer peak growth, before and after, for each case of the phone's photo flow and the laptop's screenshot flow.
const COLORS = { before: '#257de0', after: '#f47230' };
const INK = '#191919', MUTED = '#666666', GRID = '#e6e6e6';
function panel(title, list, y0, width) {
  const labelW = 230, right = 70, barH = 12, gap = 2, rowH = 2 * barH + gap + 14;
  const max = Math.max(100, ...list.flatMap((row) => [row.b?.renderer ?? 0, row.a?.renderer ?? 0]));
  const step = max > 1000 ? 250 : max > 400 ? 100 : 50;
  const top = Math.ceil(max / step) * step;
  const x = (v) => labelW + (v / top) * (width - labelW - right);
  let svg = `<text x="0" y="${y0 + 14}" font-size="14" font-weight="600" fill="${INK}">${title}</text>`;
  const plotTop = y0 + 30, plotBottom = plotTop + list.length * rowH;
  for (let v = 0; v <= top; v += step) svg += `<line x1="${x(v)}" x2="${x(v)}" y1="${plotTop - 4}" y2="${plotBottom}" stroke="${GRID}"/><text x="${x(v)}" y="${plotBottom + 14}" font-size="11" fill="${MUTED}" text-anchor="middle">${v}</text>`;
  svg += `<text x="${x(top)}" y="${plotBottom + 30}" font-size="11" fill="${MUTED}" text-anchor="end">MiB more than before the action (renderer, peak)</text>`;
  list.forEach((row, i) => {
    const y = plotTop + i * rowH;
    svg += `<text x="${labelW - 10}" y="${y + barH + 4}" font-size="12" fill="${INK}" text-anchor="end">${row.name}</text>`;
    for (const [n, build] of [[0, 'before'], [1, 'after']]) {
      const s = build === 'before' ? row.b : row.a;
      const by = y + n * (barH + gap);
      if (!s) continue;
      if (s.crashed === s.n) { svg += `<text x="${labelW + 4}" y="${by + 10}" font-size="11" fill="${INK}">crashed</text>`; continue; }
      const v = s.renderer ?? 0, w = Math.max(2, x(v) - labelW);
      svg += `<path d="M${labelW},${by} h${w - 4} a4,4 0 0 1 4,4 v${barH - 8} a4,4 0 0 1 -4,4 h${-(w - 4)} z" fill="${COLORS[build]}"/>`;
      svg += `<text x="${labelW + w + 5}" y="${by + 10}" font-size="11" fill="${INK}">${v}</text>`;
    }
  });
  return { svg, height: plotBottom + 40 - y0 };
}
function chart() {
  const width = 760;
  const photo = rows.filter((row) => row.flow === 'photo' && row.profile === 'phone');
  const shot = rows.filter((row) => row.flow === 'shot' && row.profile === 'laptop');
  let y = 40, body = '';
  body += `<rect x="0" y="6" width="12" height="12" rx="2" fill="${COLORS.before}"/><text x="18" y="16" font-size="12" fill="${INK}">Before (master)</text>`;
  body += `<rect x="130" y="6" width="12" height="12" rx="2" fill="${COLORS.after}"/><text x="148" y="16" font-size="12" fill="${INK}">After (this change)</text>`;
  for (const [title, list] of [['Phone: attach a photo and send it', photo], ['Laptop: Screenshot of a selection', shot]]) {
    if (!list.length) continue;
    const p = panel(title, list, y, width);
    body += p.svg;
    y += p.height + 16;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width + 20}" height="${y}" viewBox="-10 0 ${width + 20} ${y}" font-family="Inter, system-ui, sans-serif"><rect x="-10" width="${width + 20}" height="${y}" fill="#ffffff"/>${body}</svg>\n`;
}

const svgFile = `${out}.svg`;
fs.writeFileSync(svgFile, chart());
fs.writeFileSync(`${out}.json`, `${JSON.stringify({ runs, capped }, null, 1)}\n`);
const report = `# Console memory: attaching photos and Screenshot cards, before and after #1878

Measured ${new Date().toISOString().slice(0, 10)} by \`benchmarks/console-memory.sh\` (\`benchmarks/console-memory.cjs\`). It runs the shipped
console against the fake API in Chromium (Playwright 1.63, headless), on a 240-message conversation of tables, code, math and
photos. **Before** is master's \`web/app.js\` and \`web/selection-share.js\`, **after** is this change. Each figure is the
median of ${Math.max(...rows.map((row) => row.before.length), 1)} runs, in MiB above the tab's memory just before the action. *Renderer* and *GPU* are the
peak resident memory of the tab's renderer and the GPU process, sampled every 10 ms from \`/proc\`. Headless Chromium
rasterises in software, so most picture memory shows in the renderer; with GPU rasterisation, as on most phones, a
decoded picture is also held in the GPU process. *Kept* is what the renderer still held after a garbage collection.

![Peak renderer growth, before and after](${path.basename(svgFile)})

## Phone (412×915 CSS px at 2.625×, Android Chrome's user agent): attach a photo, send the message

${table('photo', 'phone')}
## Screenshot of a selection

Laptop (1536×864 at 1.25×):

${table('shot', 'laptop')}
Phone:

${table('shot', 'phone')}
Before, the cost grew with the selection: it was all laid out, copied node by node with its computed styles, and drawn.
After, it stops growing at about a card's height. What a full card still costs is mostly its raster: 16 million pixels
at most, 64 MB for each copy (the SVG's image, the canvas, the PNG shown). Before, a card made of whole messages showed
their cited pictures as alt text (fixed here), so after, such a card draws the pictures. That is why 4 messages take
about half a second longer.

## Out of memory: the same runs in a memory-capped container

The Playwright image under \`docker run --memory=…\` (no swap). The whole browser shares the cap, and the kernel
OOM-kills the largest process, the tab's renderer: Chrome's "Aw, Snap!". *Peak* is the container's cgroup
\`memory.peak\`, which counts reclaimable page cache too.

${cappedTable || '_not run_\n'}
## Photos

Real camera files from Wikimedia Commons and libheif's examples: an iPhone 14 Pro Max photo (4032×3024), a moto g52 photo
(4080×3072), an OM System OM-1 photo (8160×6120), a Galaxy S21 Ultra 108 MP photo (12000×9000), and an iPhone HEIC.
They are not in the repository. Any camera files of those sizes serve: \`PHOTOS=<folder> benchmarks/console-memory.sh\`.
`;
fs.writeFileSync(`${out}.md`, report);
console.log(`wrote ${out}.md, ${svgFile}, ${out}.json (${runs.length} runs, ${capped.length} capped)`);
