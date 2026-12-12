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
    // Keep the default repair automation and its event name out of the public demo.
    await page.locator('.task-row').filter({ hasText: /failed/i }).evaluateAll((rows) => rows.forEach((r) => { r.style.display = 'none'; }));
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
  } catch (e) { failed = e; console.error('capture-extra failed:', e); await page.screenshot({ path: path.join(OUT, 'failure-extra.png') }).catch(() => {}); }
  if (relay) relay.kill('SIGINT');
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
