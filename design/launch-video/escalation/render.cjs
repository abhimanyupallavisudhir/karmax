// Renders this folder's stage.html frame by frame into an MP4 (H.264, 60 fps): 1920×1080, or with --portrait
// (or LAYOUT=portrait) 1080×1350, and OUT.json: the cuts, the sounds and swells for mix.py, where ocr-sweep.py may see a name (../workspace/render.cjs).
// Usage: ASSETS=/tmp/demo/ws-assets node design/launch-video/escalation/render.cjs out.mp4 [--portrait] [--stills t1,t2,…] [--from s --to s] [--workers n]
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const ASSETS = process.env.ASSETS || '/tmp/demo/ws-assets';
const args = process.argv.slice(2);
const out = args[0];
const opt = (name, d) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : d; };
const PORTRAIT = args.includes('--portrait') || process.env.LAYOUT === 'portrait';
const VIEW = PORTRAIT ? { width: 1080, height: 1350 } : { width: 1920, height: 1080 };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-video-'));
for (const f of ['stage.html', 'timeline.js']) fs.copyFileSync(path.join(__dirname, f), path.join(root, f));
fs.symlinkSync(ASSETS, path.join(root, 'assets'));
fs.symlinkSync(path.resolve(__dirname, '../../../web/fonts'), path.join(root, 'fonts'));

async function open(browser) {
  const page = await browser.newPage({ viewport: VIEW, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  await page.goto(`file://${root}/stage.html${PORTRAIT ? '?layout=portrait' : ''}`);
  await page.waitForFunction(() => window.DURATION > 0);
  await page.evaluate(() => Promise.all([document.fonts.load('700 80px "Inter Display"'), document.fonts.load('600 20px Inter')]).then(() => document.fonts.ready));
  return page;
}
const frameAt = (page, t) => page.evaluate((t) => window.seek(t), t).then(() => page.screenshot({ type: 'png' }));

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox', '--allow-file-access-from-files', '--font-render-hinting=none'] });
  const page = await open(browser);
  const duration = await page.evaluate(() => window.DURATION);
  const fps = await page.evaluate(() => window.FPS);
  fs.writeFileSync(`${out}.json`, JSON.stringify(await page.evaluate(() => ({ duration: window.DURATION, scenes: window.SCENES, sfx: window.SFX, swells: window.SWELLS, allow: window.ALLOW, poster: window.POSTER }))));
  const stills = opt('--stills');
  if (stills) {
    fs.mkdirSync(out, { recursive: true });
    for (const t of stills.split(',').map(Number)) fs.writeFileSync(path.join(out, `t${t.toFixed(2)}.png`), await frameAt(page, t));
    await browser.close(); return;
  }
  const from = Number(opt('--from', 0)), to = Number(opt('--to', duration));
  const workers = Number(opt('--workers', 3));
  const total = Math.round((to - from) * fps);
  const per = Math.ceil(total / workers);
  console.log(`duration ${duration.toFixed(2)} s, ${total} frames, ${workers} workers`);
  const parts = [];
  await Promise.all(Array.from({ length: workers }, async (_, w) => {
    const p = w === 0 ? page : await open(browser);
    const a = w * per, b = Math.min(total, a + per);
    if (a >= b) return;
    const part = `${out}.part${w}.mp4`; parts[w] = part;
    const ff = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '14', '-pix_fmt', 'yuv420p', part], { stdio: ['pipe', 'inherit', 'inherit'] });
    for (let i = a; i < b; i++) {
      const png = await frameAt(p, from + i / fps);
      if (!ff.stdin.write(png)) await new Promise((r) => ff.stdin.once('drain', r));
      if (i % 150 === 0) console.log(`worker ${w}: frame ${i}/${b}`);
    }
    ff.stdin.end();
    await new Promise((r) => ff.on('close', r));
  }));
  await browser.close();
  const list = `${out}.parts.txt`;
  // MP4 rounds each part's duration to milliseconds. Give concat the actual
  // frame counts so the joins stay on the 60 fps clock across all workers.
  fs.writeFileSync(list, parts.map((p, i) => {
    const frames = Math.min(per, total - i * per);
    return `file '${path.resolve(p)}'\nduration ${(frames / fps).toFixed(6)}`;
  }).join('\n'));
  await new Promise((r) => spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', `${out}.video.mp4`], { stdio: 'inherit' }).on('close', r));
  for (const p of parts.filter(Boolean)) fs.rmSync(p); fs.rmSync(list);
  console.log('wrote', `${out}.video.mp4`);
})().catch((e) => { console.error(e); process.exit(1); });
