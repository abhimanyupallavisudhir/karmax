// The escalation cut's screens beyond ../workspace/capture.cjs's, shot from the same demo tavya
// right after it (capture.sh runs both against one server):
//   triggers        acme-app's list: an automation from the Task store (Update dependencies) and three
//                   of our own (Fix errors in deployment, a nightly wiki "dream", a breaking-news webhook), beside the
//                   follow-up that waits on another task.
//   relay-off/-on   Profile in the desktop app: "Route agents' browsing through this computer", off,
//                   then on. The switch belongs to the app's shell (desktop/src/plugins/relay.cjs),
//                   which a browser has not: a stand-in with the same shape (desktop/src/preload.cjs)
//                   answers for it, and turning it on starts a real `tavya relay` against this
//                   tavya, so Profile → Personal → My computer shows what the server really sees.
//   relay-mine      that My computer row, online.
//   files-data      thesis's versioned data (so-arena/data): datasets and a SQLite database.
//   drive-video     a video in the Drive (Videos/Santorini sunset.mp4), in its viewer.
//   film-review     this film, made as a tavya task: its Review gallery (the film, the portrait cut, the poster).
//   film-player     that Review's player, open on the film (the "This video" proof).
// Usage (through capture.sh): node capture-extra.cjs OUT_DIR [shot-regex]
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const APP = 'http://127.0.0.1:48950';
const OUT = process.argv[2] || '/tmp/demo/ws-assets';
const ONLY = process.argv[3] ? new RegExp(process.argv[3]) : null;
const want = (name) => !ONLY || ONLY.test(name);
const K = path.resolve(__dirname, '../../..');
const projects = JSON.parse(fs.readFileSync('/tmp/demo/projects.json', 'utf8'));
const TOKEN = JSON.parse(fs.readFileSync('/tmp/demo/cli-token.json', 'utf8')).token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const manifest = fs.existsSync(path.join(OUT, 'shots.json')) ? JSON.parse(fs.readFileSync(path.join(OUT, 'shots.json'), 'utf8')) : {};
let page, context, relay;

const api = async (method, p, body) => {
  const r = await context.request.fetch(APP + p, { method, data: body, headers: { origin: APP } });
  if (!r.ok()) throw new Error(`${method} ${p}: ${r.status()} ${await r.text()}`);
  return r.json().catch(() => ({}));
};
const go = async (url, wait = 1500) => { await page.goto(APP + url); await page.locator('#main').waitFor(); await sleep(wait); };
const box = async (locator) => {
  const b = await locator.first().boundingBox().catch(() => null);
  return b && { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
};
async function shot(name, marks = {}) {
  if (!want(name)) return;
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const boxes = {};
  for (const [k, loc] of Object.entries(marks)) boxes[k] = await box(loc);
  manifest[name] = { kind: 'still', boxes };
  fs.writeFileSync(path.join(OUT, 'shots.json'), JSON.stringify(manifest, null, 1));
  console.log('shot', name, JSON.stringify(boxes));
}

// The desktop shell's bridge, as desktop/src/preload.cjs gives it: window.Capacitor with TavyaDesktop
// (its own settings) and TavyaRelay, whose set() asks this script to start or stop the real relay.
function shell() {
  const listeners = {};
  let state = { enabled: false, status: 'stopped', detail: '', active: 0, tasks: [], recent: [], caps: null, lan: [], label: 'MacBook Pro' };
  const emit = (name, data) => (listeners[name] || []).forEach((f) => f(data));
  window.__relayState = (next) => { state = { ...state, ...next }; emit('relayStatus', state); };
  const plugin = (methods, events = []) => ({ ...methods, addListener: async (name, f) => { if (events.includes(name)) (listeners[name] ||= []).push(f); return { remove() {} }; } });
  const Plugins = {
    TavyaDesktop: plugin({
      getHotkey: async () => ({ accelerator: 'CommandOrControl+Shift+Space', registered: true }),
      getLaunchAtLogin: async () => ({ enabled: true }),
      getUpdateStatus: async () => ({ state: 'none', current: '1.4.0' }),
      setBadge: async () => ({}), show: async () => ({}), checkForUpdates: async () => ({ state: 'none', current: '1.4.0' }),
    }, ['open', 'updateStatus']),
    TavyaRelay: plugin({
      get: async () => state,
      set: async ({ enabled }) => { state = { ...state, enabled, status: enabled ? 'connecting' : 'stopped' }; await window.__relaySwitch(enabled); return state; },
    }, ['relayStatus']),
  };
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'electron', isPluginAvailable: (n) => n in Plugins, Plugins };
}

// ── "This video": the launch film made as a task of the tavya project, its film in Review ──
// The mock agent acts out the film's real pipeline (one take per line, the cartoons, the render, the
// privacy sweep) and puts the landing's current film in Review. Task worlds here are local worktrees,
// which take a path, not a tavya-hosted URL, so the project first runs on its local copy (capture.sh
// restores the clone before every take).
const FILM_PROMPT = 'Make the launch film: “Congratulations, you just built tavya”. Narrated, 60 fps, landscape and portrait.';
async function filmTask() {
  const tavya = projects.tavya;
  for (const r of await api('GET', `/api/projects/${tavya}/repositories`)) await api('DELETE', `/api/projects/${tavya}/repositories/${r.repositoryId ?? r.id}`).catch((e) => console.error('detach', e.message));
  const project = await api('GET', `/api/projects/${tavya}`);
  await api('PATCH', `/api/projects/${tavya}`, { config: { ...project.config, repos: ['/tmp/demo/repos/karmax.git'] } });
  const media = path.join(K, 'web/media');
  const script = JSON.parse(fs.readFileSync('/tmp/demo/script.json', 'utf8')).filter((e) => !e.match.startsWith('^Make the launch film'));
  const say = 'The launch film is in Review: **landscape and portrait**, both under 9.5 MB.\\n\\n- One take per line, voiced with `generate`; the cartoons too.\\n- The privacy sweep read every quarter second of both cuts: nothing banned on screen.';
  script.push({ match: '^Make the launch film', directives: [
    '@step read Read design/launch-video/ESCALATION-BRIEF.md',
    '@sleep 400', '@step tool tavya · generate :: speech · MAI-Voice-2.1 (en-IN) → voice/L01–L19.mp3',
    '@sleep 400', '@step tool tavya · generate :: image · Nano Banana 3 → cartoons/dev.jpg, gemini.jpg, claude.jpg',
    '@sleep 400', '@step tool tavya · generate :: video · Veo 3.1 Fast → cartoons/dev.mp4, gemini.mp4, claude.mp4',
    '@sleep 400', '@step command ./make.sh out.mp4 --workers 7 && ./make.sh portrait.mp4 --portrait :: 1920×1080 + 1080×1350 · 60 fps',
    '@sleep 400', '@step command ./ocr-sweep.py out.mp4 0.25 :: 0 banned on screen',
    `@run mkdir -p film && cp ${media}/tavya-launch.mp4 film/tavya-launch.mp4 && cp ${media}/tavya-launch-portrait.mp4 film/tavya-launch-portrait.mp4 && cp ${media}/tavya-launch-poster.jpg film/poster.jpg && git add -A && git commit -qm "Launch film"`,
    '@openaction Launch film :: film/tavya-launch.mp4',
    '@openaction Portrait cut :: film/tavya-launch-portrait.mp4',
    '@openaction Poster :: film/poster.jpg',
    '@summary The launch film, landscape and portrait.',
    `@say ${say}`,
  ].join('\n') });
  fs.writeFileSync('/tmp/demo/script.json', JSON.stringify(script, null, 1));
  const t = await api('POST', `/api/projects/${tavya}/tasks`, { prompt: FILM_PROMPT, params: { prompt: FILM_PROMPT, 'agent:do': { provider: 'mock' }, confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] } } });
  for (let i = 0; i < 300; i++) { const v = await api('GET', `/api/tasks/${t.id}`); if (v.stage === 'review') break; if (i === 299) throw new Error(`film task never reached review (${v.stage}/${v.status})`); await sleep(800); }
  await go(`/personal/tavya/tasks/${t.num}`, 3000);
  // Real runs take hours; the mock's take seconds.
  await page.evaluate(() => {
    const fix = () => document.querySelectorAll('.fold-label').forEach((l) => { if (l.textContent.startsWith('Worked ') && l.textContent !== 'Worked 2 h 40 min') l.textContent = 'Worked 2 h 40 min'; });
    fix(); new MutationObserver(fix).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  const gallery = page.locator('#tp-body .review-gallery').first();
  await gallery.scrollIntoViewIfNeeded(); await sleep(2500);
  await shot('film-review', { review: gallery, msg: page.locator('#tp-body .msg.agent').last(), tile: page.locator('#tp-body .review-tile').first() });
  // The Review player, opened on the film and paused on its first step (the developer holding the lid open).
  await page.locator('#tp-body .review-tile').first().click(); await sleep(2500);
  const video = page.locator('video').filter({ visible: true }).last();
  await video.evaluate((v) => new Promise((resolve) => { v.pause(); v.muted = true; v.onseeked = () => resolve(); v.currentTime = 3.2; setTimeout(resolve, 6000); }));
  await sleep(1200);
  await shot('film-player', { video, dialog: page.locator('dialog[open], [role="dialog"], .viewer, .lightbox').filter({ visible: true }).last() });
  await page.keyboard.press('Escape');
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox', '--font-render-hinting=none'] });
  context = await browser.newContext({ storageState: '/tmp/demo/state.json', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  await context.route('**/api/meta', async (route) => { const r = await route.fetch(); route.fulfill({ response: r, json: { ...(await r.json()), hosted: true, hostLocal: false } }); });
  await context.addInitScript(() => {
    try { Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }); } catch {}
    try { localStorage.setItem('karmax-theme', 'light'); } catch {}
    document.addEventListener('DOMContentLoaded', () => {
      const s = document.createElement('style');
      s.textContent = '*{caret-color:transparent!important} ::-webkit-scrollbar{width:0!important;height:0!important}';
      document.head.appendChild(s);
    });
  });
  page = await context.newPage();
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  page.setDefaultTimeout(60000);
  let failed;
  try {
    // ── triggers: automations that start themselves ──
    const acme = projects['acme-app'];
    // From the Task store as it comes; "Fix reported errors" is our own here, as its series row would show
    // the store's title template ({{summary}}) rather than a title.
    await api('POST', `/api/projects/${acme}/task-store/update-dependencies`, {}).catch((e) => console.error('store', e.message));
    const own = (title, prompt, triggers) => api('POST', `/api/projects/${acme}/tasks`, { title, prompt, params: { prompt, repeatable: true, 'agent:do': { provider: 'mock' }, triggers } })
      .catch((e) => console.error('repeatable', title, e.message));
    await own('Fix errors in deployment', 'When the deployed app reports an error, find its cause, fix it and open a pull request.', [{ kind: 'event', type: 'app.error', recurring: true }]);
    await own('Nightly dream: tidy the wiki’s memory', 'Read today’s tasks and fold what they learned into the project wiki: merge duplicates, drop what is stale.', [{ kind: 'schedule', cron: '0 3 * * *', recurring: true }]);
    await own('Breaking news: check our dependencies', 'When a dependency we use is in the news (a CVE, a breaking release), check whether we are affected and open a fix if so.', [{ kind: 'event', type: 'webhook.news', recurring: true }]);
    // Every task, newest first: the automations, then the follow-up waiting on another task.
    await go(`/personal/acme-app?q=${encodeURIComponent('-is:archived -is:draft sort:created-desc')}`, 2500);
    const titled = (text) => page.locator('.task-row').filter({ hasText: text }).first();
    await shot('triggers', { list: page.locator('#main .task-list').first(), news: titled('Breaking news'), dream: titled('Nightly dream'),
      fix: titled('Fix errors in deployment'), deps: titled('Update dependencies'), after: page.locator('[data-armed]').first() });

    // ── relay: the desktop app's switch, then what tavya sees ──
    await page.exposeFunction('__relaySwitch', async (on) => {
      if (on && !relay) {
        relay = spawn(process.execPath, [path.join(K, 'bin/tavya.js'), 'relay', '--name', 'MacBook Pro'],
          { env: { ...process.env, KARMAX_GATEWAY_URL: APP, KARMAX_TOKEN: TOKEN, TAVYA_NO_UPDATE_CHECK: '1' }, stdio: ['ignore', 'inherit', 'inherit'] });
      } else if (!on && relay) { relay.kill('SIGINT'); relay = null; }
    });
    await page.addInitScript(shell);
    await go('/profile', 2500);
    const row = page.locator('#app-relay-row');
    await row.scrollIntoViewIfNeeded(); await page.evaluate(() => window.scrollBy?.(0, 0)); await sleep(800);
    await shot('relay-off', { row, toggle: page.locator('#app-relay'), card: page.locator('#this-app') });
    await page.locator('#app-relay').click({ force: true });
    for (let i = 0; i < 60; i++) { const v = await api('GET', '/api/user/relay'); if (v.relay?.online) break; await sleep(500); }
    const flight = ((await api('GET', `/api/projects/${projects.admin_docs}/search?q=${encodeURIComponent('sort:created-desc')}`)).tasks || [])[0];
    await page.evaluate((num) => window.__relayState({ enabled: true, status: 'online', tasks: num != null ? [{ num }] : [] }), flight?.num ?? null);
    await sleep(2500);
    await row.scrollIntoViewIfNeeded(); await sleep(600);
    await shot('relay-on', { row, toggle: page.locator('#app-relay'), note: page.locator('#app-relay-note'), card: page.locator('#this-app') });
    const mine = page.locator('#profile-personal .personal-relay');
    await mine.scrollIntoViewIfNeeded(); await sleep(800);
    await shot('relay-mine', { row: mine, dot: page.locator('.relay-dot.on'), card: page.locator('#profile-personal') });

    // ── files-data / drive-video: Step 3's "huge datasets and databases, and videos" ──
    if (want('files-data')) {
      await go('/personal/thesis/files/so-arena/data', 2500);
      await shot('files-data', { list: page.locator('.files-list, .file-list, #main table, #main [role="grid"]').first(),
        jsonl: page.getByText('questions.jsonl', { exact: true }).first(), sqlite: page.getByText('runs.sqlite', { exact: true }).first(), runs: page.getByText('runs', { exact: true }).first() });
    }
    if (want('drive-video')) {
      await go(`/personal/Drive/files/Videos/${encodeURIComponent('Santorini sunset.mp4')}`, 3000);
      const v = page.locator('#main video').first();
      await v.evaluate((el) => new Promise((resolve) => { el.pause(); el.muted = true; el.onseeked = () => resolve(); el.currentTime = 2; setTimeout(resolve, 5000); })).catch(() => {});
      await sleep(800);
      await shot('drive-video', { video: v, crumb: page.getByText('Santorini sunset.mp4').first() });
    }

    // ── film-review / film-player: this film, made as a tavya task (the "This video" proof) ──
    if (want('film-review') || want('film-player')) await filmTask();
  } catch (e) { failed = e; console.error('capture-extra failed:', e); await page.screenshot({ path: path.join(OUT, 'failure-extra.png') }).catch(() => {}); }
  if (relay) relay.kill('SIGINT');
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
