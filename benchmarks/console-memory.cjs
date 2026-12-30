// How much memory a console tab takes while it attaches a photo or draws a
// selection's Screenshot card (task #1878: "Aw, Snap!" on a phone attaching a
// camera photo, and on a laptop taking a screenshot of a selection with a
// table). The shipped console (web/) in Chromium against the fake API of
// tests/helpers/fake-console.cjs, on a long conversation (tables, code,
// photos), measured from outside the page: the peak resident memory of the
// tab's renderer process and of the GPU process (sampled from /proc every
// 10 ms), and whether the tab crashed. Run it in a memory-capped container to
// see a crash happen: benchmarks/console-memory.sh runs both builds,
// benchmarks/console-memory-capped.sh under a memory cap, and
// benchmarks/console-memory-report.mjs writes the report.
//
//   node benchmarks/console-memory.cjs --flow photo --profile phone --photo /path/to/12mp.jpg [--build before|after]
//   node benchmarks/console-memory.cjs --flow shot --profile laptop --selection table|mixed|long
//
// `--build before` serves web/app.js and web/selection-share.js as they are
// at BASE_REVISION (default origin/master) instead of the working tree's.
// Prints one JSON line: { flow, profile, build, case, crashed, baseline, peak, after, … } in MiB
// (`ms`: a screenshot's time from the click to the card shown).
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fakeConsole, launch, taskView, conversationWindowApi } = require('../tests/helpers/fake-console.cjs');

const args = Object.fromEntries(process.argv.slice(2).join(' ').split(/\s*--/).filter(Boolean).map((part) => {
  const [key, ...rest] = part.split(/\s+/);
  return [key, rest.join(' ') || 'true'];
}));
const FLOW = args.flow || 'photo';
const PROFILE = args.profile || 'phone';
const BUILD = args.build || 'after';
const REPO = path.join(__dirname, '..');
const BASE = process.env.BASE_REVISION || 'origin/master';
const PHOTOS = (args.photo || '').split(',').filter(Boolean);
const SELECTION = args.selection || 'table';
const MESSAGES = Number(args.messages || 240);

const PROFILES = {
  // A mid-range Android phone (Chrome on Android: a Pixel 7's screen).
  phone: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' },
  // A Linux laptop at 1080p.
  laptop: { viewport: { width: 1536, height: 864 }, deviceScaleFactor: 1.25 },
};

/** The console file as served for this build. */
function webFile(name) {
  if (BUILD === 'before') return execFileSync('git', ['-C', REPO, 'show', `${BASE}:web/${name}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return fs.readFileSync(path.join(REPO, 'web', name), 'utf8');
}

// ── The conversation: a long, heavy one, as an agent's report writes them.
const T0 = Date.parse('2026-12-29T09:00:00Z');
const TABLE = `| | Search impressions/day | Search clicks/day | Mail impressions/day | Mail clicks/day |
|---|--:|--:|--:|--:|
| 2 Oct – 16 Oct (before the redesign) | ≈ 3,800 | ≈ 55 | ≈ 70 | ≈ 3 |
| 1–14 Nov | 42 | 5.1 | ≈ 210 | ≈ 9 |
| **15–21 Nov** | **58** | **6.2** | **243** | **≈ 12** |`;
const CODE = ['```ts', ...Array.from({ length: 40 }, (_, i) => `export function step${i}(input: Record<string, number>): number { return Object.values(input).reduce((a, b) => a + b * ${i}, 0); }`), '```'].join('\n');
const PROSE = 'Search still has not recovered, and the newsletter now brings more visitors than search does. I pulled these numbers from both dashboards just now; the latest full day is 21 Nov, and the week before it shows the same shape. ';
/** `photos`: [{ id, bytes }] stored as attachments: every 6th message (a person's) carries one, and agents' code messages show one in their Markdown. */
function conversation(photos) {
  const messages = [];
  for (let i = 0; i < MESSAGES; i++) {
    const ts = T0 + i * 60_000;
    if (i % 6 === 0) messages.push({ id: `u${i}`, role: 'user', author: 'user:u', text: `Can you check these numbers (${i})?`, ts,
      ...(photos.length ? { images: [photos[(i / 6) % photos.length]].map(({ id, bytes }) => ({ id, mediaType: 'image/jpeg', bytes })) } : {}) });
    else if (i % 6 === 1) messages.push({ id: `a${i}`, role: 'agent', text: `${PROSE.repeat(3)}\n\n${TABLE}\n\n${PROSE}`, ts });
    else if (i % 6 === 2) messages.push({ id: `a${i}`, role: 'agent', text: `The change:\n\n${CODE}\n\nAnd the result:\n\n$$\\sum_i x_i \\le 1$$${photos.length ? '\n\n![the site after](screens/after.jpg)' : ''}`, ts });
    else messages.push({ id: `a${i}`, role: 'agent', text: `${PROSE.repeat(4)}\n\n- one point\n- another point with \`code\`\n- a [link](https://example.com)`, ts });
  }
  return messages;
}

// ── Memory, from outside the page: the renderer and GPU processes' resident set.
function rssMiB(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024;
  } catch { return 0; }
}
async function processes(browser) {
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  await session.detach();
  return { renderers: processInfo.filter((p) => p.type === 'renderer').map((p) => p.id), gpu: processInfo.filter((p) => p.type === 'GPU').map((p) => p.id) };
}
/** Samples every 10 ms until stopped: the peak of the renderers' (summed) and the GPU's resident memory. */
const timeline = [];
function sampler(pids) {
  const sum = (list) => list.reduce((total, pid) => total + rssMiB(pid), 0);
  const peak = { renderer: sum(pids.renderers), gpu: sum(pids.gpu) };
  const timer = setInterval(() => {
    const renderer = sum(pids.renderers);
    if (args.trace) timeline.push([Date.now(), Math.round(renderer)]);
    peak.renderer = Math.max(peak.renderer, renderer);
    peak.gpu = Math.max(peak.gpu, sum(pids.gpu));
  }, 10);
  return { stop: () => { clearInterval(timer); return { renderer: Math.round(peak.renderer), gpu: Math.round(peak.gpu) }; }, now: () => ({ renderer: Math.round(sum(pids.renderers)), gpu: Math.round(sum(pids.gpu)) }) };
}

(async () => {
  const browser = await launch({ args: ['--enable-precise-memory-info'] });
  const result = { flow: FLOW, profile: PROFILE, build: BUILD, crashed: false };
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US', timezoneId: 'UTC', ...PROFILES[PROFILE] });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://tavya.io' });
    const project = { id: 'p', organizationId: 'o', name: 'Research', config: {} };
    const task = { id: 't', projectId: 'p', num: 1878, title: 'Weekly traffic report', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
    // Photos in the conversation: the shot flow's (as the gateway stores them, at most 5 MB each).
    const stored = new Map();
    const conversationPhotos = (args.conversationPhotos || '').split(',').filter(Boolean);
    conversationPhotos.forEach((file, n) => stored.set(`photo${n}`, { body: fs.readFileSync(file), type: 'image/jpeg' }));
    const messages = conversation([...stored].map(([id, { body }]) => ({ id, bytes: body.length })));
    const followUp = { name: 'followUp', kind: 'signal', label: 'Send', enabled: true, args: [{ name: 'text' }] };
    const view = () => taskView(task, { num: 1878, messages, stage: 'do', status: 'waiting', waitingFor: { kind: 'human', summary: 'Needs input' }, actions: [followUp] });
    const windowed = conversationWindowApi('t', view);
    let uploads = 0;
    await fakeConsole(context, { origin: 'https://tavya.io', project, tasks: [task], api(p, request, url) {
      if (p === '/api/meta') return { siteName: 'tavya', hosted: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [] };
      if (p === '/api/tasks/t/events') return { events: [], turns: [], from: 0, seq: 0 };
      if (request.method() === 'POST' && p === '/api/attachments') {
        // A File the page sends as it is (not read into memory) reaches the route without its bytes: they are the chosen file's.
        const id = `up${++uploads}`;
        const body = request.postDataBuffer() || fs.readFileSync(PHOTOS[uploads - 1] || PHOTOS[0]);
        stored.set(id, { body, type: request.headers()['content-type'] });
        return { id, mediaType: request.headers()['content-type'], bytes: body.length };
      }
      if (p.endsWith('/signal')) {
        const body = JSON.parse(request.postData());
        const message = { id: `m${messages.length}`, role: 'user', author: 'user:u', text: body.text, ts: Date.now(), images: body.images, files: body.files };
        messages.push(message);
        return { ok: true, message, role: 'do' };
      }
      return windowed(p, url);
    } });
    await context.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
    const page = await context.newPage();
    // --trace: when each stage of a screenshot ran (the library's own hooks), to set beside the memory timeline.
    if (args.trace) await page.addInitScript(() => {
      window.__marks = [];
      const mark = (name) => window.__marks.push([name, Date.now()]);
      let lib;
      Object.defineProperty(globalThis, 'modernScreenshot', { configurable: true, get: () => lib && new Proxy(lib, { get(target, key) {
        if (key !== 'domToBlob') return target[key];
        return async (node, options) => { mark('draw:start'); try { return await target.domToBlob(node, { ...options,
          onCloneNode: () => mark('cloned'), onEmbedNode: () => mark('embedded'), onCreateForeignObjectSvg: () => mark('svg made') }); } finally { mark('png made'); } };
      } }), set: (value) => { lib = value; } });
      document.addEventListener('click', (event) => { if (event.target.closest?.('[data-sel="shot"]')) mark('click'); }, true);
      new MutationObserver(() => { if (document.querySelector('.shot-frame') && !window.__framed) { window.__framed = 1; mark('frame in page'); } if (document.querySelector('.shot-overlay') && !window.__shown) { window.__shown = 1; mark('overlay'); } }).observe(document.documentElement, { childList: true, subtree: true });
    });
    // Before page routes: this build's console, and the stored photos.
    for (const name of ['app.js', 'selection-share.js']) {
      const body = webFile(name);
      await page.route(`https://tavya.io/${name}*`, (route) => route.fulfill({ contentType: 'text/javascript', body }));
    }
    // A picture an agent cites (Markdown), read from its task's files: the first photo.
    await page.route('https://tavya.io/api/projects/p/files/raw?*', (route) => (stored.has('photo0') ? route.fulfill({ body: stored.get('photo0').body, contentType: 'image/jpeg' }) : route.fulfill({ status: 404, body: '' })));
    await page.route('https://tavya.io/api/attachments/*', (route) => {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
      const got = stored.get(id);
      return got ? route.fulfill({ body: got.body, contentType: got.type }) : route.fulfill({ status: 404, body: '' });
    });
    page.on('crash', () => { result.crashed = true; });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    context.setDefaultTimeout(120_000);
    await page.goto('https://tavya.io/org/research/tasks/1878');
    await page.locator('#ck-thread .msg').first().waitFor();
    await page.waitForTimeout(1500);
    const pids = await processes(browser);
    const before = sampler(pids).now();
    result.baseline = before;

    if (FLOW === 'photo') {
      result.case = PHOTOS.map((file) => path.basename(file)).join(',');
      const watch = sampler(pids);
      const box = page.locator('.followup-box');
      // No photo: the same message sent without one (what sending alone costs).
      if (PHOTOS.length) await box.locator('input[type=file]').setInputFiles(PHOTOS);
      // Every chip done uploading (no [data-upload] left), then the message sent and its photo shown.
      if (PHOTOS.length) await page.waitForFunction(() => document.querySelector('.followup-box .img-chip, .followup-box .file-chip') && !document.querySelector('.followup-box [data-upload]'), null, { timeout: 180_000 }).catch((error) => { if (!result.crashed) throw error; });
      if (!result.crashed) {
        result.attached = watch.now();
        await box.locator('.followup-input').fill('Here it is');
        await box.locator('.followup-send').click();
        // Sent, and whatever it shows loaded: a picture, or a file (a photo too big for a picture, a HEIC the server keeps as a file).
        await page.waitForFunction((photos) => [...document.querySelectorAll('#ck-thread .msg')].some((msg) => msg.textContent.includes('Here it is')
          && (!photos || msg.querySelector('.msg-files a') || [...msg.querySelectorAll('.msg-images img')].some((img) => img.complete && (img.naturalWidth || img.src)))), PHOTOS.length, { timeout: 120_000 }).catch((error) => { if (!result.crashed) throw error; });
        result.sentAs = await page.evaluate(() => { const msg = [...document.querySelectorAll('#ck-thread .msg')].find((each) => each.textContent.includes('Here it is')); return msg?.querySelector('.msg-images img') ? 'picture' : msg?.querySelector('.msg-files a') ? 'file' : 'nothing'; });
        await page.waitForTimeout(1000);
      }
      Object.assign(result, { peak: watch.stop() });
    } else {
      result.case = SELECTION;
      // Select as a person would: from a message's start to another's end.
      await page.evaluate((which) => {
        const thread = document.getElementById('ck-thread');
        const texts = [...thread.querySelectorAll('.msg .msg-text')];
        const withTable = texts.findLastIndex((el) => el.querySelector('table'));
        const [from, to] = which === 'table' ? [withTable, withTable] : which === 'mixed' ? [withTable - 1, withTable + 2] : which === 'all' ? [0, texts.length - 1] : [Math.max(0, texts.length - 30), texts.length - 1];
        const range = document.createRange();
        range.setStartBefore(texts[from].firstChild);
        range.setEndAfter(texts[Math.min(to, texts.length - 1)].lastChild);
        texts[from].scrollIntoView({ block: 'start' });
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      }, SELECTION);
      await page.locator('.sel-menu:not([hidden]) [data-sel="shot"]').waitFor();
      const watch = sampler(pids);
      const started = Date.now();
      await page.locator('.sel-menu [data-sel="shot"]').click();
      await page.locator('.shot-overlay .shot-view img').waitFor({ timeout: 300_000 }).catch((error) => { if (!result.crashed) throw error; });
      result.ms = Date.now() - started;
      if (!result.crashed) {
        result.image = await page.evaluate(() => { const img = document.querySelector('.shot-overlay .shot-view img'); return img.decode().then(() => ({ width: img.naturalWidth, height: img.naturalHeight })); });
        await page.waitForTimeout(1000);
      }
      Object.assign(result, { peak: watch.stop() });
    }
    result.after = result.crashed ? null : sampler(pids).now();
    if (!result.crashed) {
      // What the page still holds once the browser may collect (its decoded images, canvases, blobs).
      const session = await context.newCDPSession(page);
      await session.send('HeapProfiler.collectGarbage');
      await page.waitForTimeout(3000);
      result.settled = sampler(pids).now();
      result.jsHeapMiB = Math.round((await session.send('Runtime.getHeapUsage')).usedSize / 1048576);
    }
    if (args.trace && !result.crashed) {
      const marks = await page.evaluate(() => window.__marks);
      const at = (t) => timeline.filter(([when]) => when <= t).at(-1)?.[1];
      const peakBetween = (a, b) => Math.max(0, ...timeline.filter(([when]) => when >= a && when <= b).map(([, mib]) => mib));
      result.stages = marks.map(([name, t], i) => ({ stage: name, ms: t - marks[0][1], rssAt: at(t), peakUntilNext: peakBetween(t, marks[i + 1]?.[1] ?? Infinity) }));
    }
    result.rise = { renderer: result.peak.renderer - result.baseline.renderer, gpu: result.peak.gpu - result.baseline.gpu };
    if (errors.length) result.errors = errors.slice(0, 3);
  } catch (error) {
    result.error = String(error.message || error).split('\n')[0];
  } finally {
    await browser.close().catch(() => {});
  }
  console.log(JSON.stringify(result));
  process.exit(0);
})();
