// Captures the workspace cut's screens from the demo tavya (build.sh's clone, the scripted
// mock agents): 2x stills at 1440×900 and the boxes the camera and the overlays aim at
// (shots.json). Run through capture.sh, which restores the clone and starts it:
//   bash capture.sh /tmp/demo/ws-assets [shot-regex]
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const APP = 'http://127.0.0.1:48950';
const OUT = process.argv[2] || '/tmp/demo/ws-assets';
const ONLY = process.argv[3] ? new RegExp(process.argv[3]) : null;
const W = 1440, H = 900, DPR = 2;
const projects = JSON.parse(fs.readFileSync('/tmp/demo/projects.json', 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const want = (...names) => !ONLY || names.some((n) => ONLY.test(n));
const manifest = fs.existsSync(path.join(OUT, 'shots.json')) ? JSON.parse(fs.readFileSync(path.join(OUT, 'shots.json'), 'utf8')) : {};
let page, context;

const api = async (method, p, body) => {
  const r = await context.request.fetch(APP + p, { method, data: body, headers: { origin: APP } });
  if (!r.ok()) throw new Error(`${method} ${p}: ${r.status()} ${await r.text()}`);
  return r.json().catch(() => ({}));
};
const view = (id) => api('GET', `/api/tasks/${id}`);
async function until(id, test, what, timeout = 240000) {
  const t0 = Date.now();
  for (;;) {
    const v = await view(id);
    if (test(v)) return v;
    if (Date.now() - t0 > timeout) throw new Error(`task ${id} never ${what} (${v.stage}/${v.status})`);
    await sleep(800);
  }
}
const said = (v, text) => (v.messages || []).some((m) => m.role === 'agent' && (m.text || '').includes(text));
const go = async (url, wait = 1500) => { await page.goto(APP + url); await page.locator('#main').waitFor(); await sleep(wait); };
const box = async (locator) => {
  const b = await locator.first().boundingBox().catch(() => null);
  return b && { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
};
const save = () => fs.writeFileSync(path.join(OUT, 'shots.json'), JSON.stringify(manifest, null, 1));
/** A still, with the boxes of the named locators (the camera's and overlays' targets). */
async function shot(name, marks = {}) {
  await hideNoChanges();
  if (!want(name)) return;
  await sleep(300);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const boxes = {};
  for (const [k, loc] of Object.entries(marks)) boxes[k] = Array.isArray(loc) ? await Promise.all(loc.map(box)) : await box(loc);
  manifest[name] = { kind: 'still', boxes };
  save();
  console.log('shot', name, JSON.stringify(boxes));
}
/** Real runs take minutes; the mock's take seconds. Show them as they would be. */
async function realisticDurations(durations) {
  await page.evaluate((durations) => {
    const fix = () => {
      const labels = [...document.querySelectorAll('.fold-label')].filter((l) => l.textContent.startsWith('Worked '));
      labels.forEach((l, i) => { const want = `Worked ${durations[i % durations.length]}`; if (l.textContent !== want) l.textContent = want; });
    };
    fix(); new MutationObserver(fix).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, durations);
}
/** Never on camera: the review box of a task with no code changes ("No file changes detected"). */
const hideNoChanges = () => page.evaluate(() => {
  // A text node, not a leaf element: the review row is "<b>Review</b> No file changes detected."
  const walk = document.createTreeWalker(document.querySelector('#main') || document.body, NodeFilter.SHOW_TEXT);
  const hits = [];
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (/No file changes detected/.test(n.nodeValue)) hits.push(n.parentElement);
  for (const el of hits) {
    let card = el;
    while (card.parentElement && card.parentElement.textContent.trim().length < 60) card = card.parentElement;
    card.style.display = 'none';
  }
});
/** Opens the Details of the step rows whose text matches `re` (a step's output). */
const openSteps = (re) => page.evaluate((src) => {
  const re = new RegExp(src);
  for (const d of document.querySelectorAll('#tp-body details')) if (!d.querySelector('summary.fold-head') && re.test(d.parentElement?.textContent || '')) d.open = true;
}, re);

// The OpenCode models a person with an OpenRouter key picks from, beside Claude's and Codex's.
const OPENCODE = [
  { id: 'openrouter/google/gemini-4-neon', displayName: 'Gemini 4 Neon' },
  { id: 'openrouter/deepseek/deepseek-v4.1', displayName: 'DeepSeek V4.1' },
  { id: 'openrouter/moonshotai/kimi-k2.5', displayName: 'Kimi K2.5' },
];
// The picker, curated to one model of each kind (the full list scrolls): Opus 5.5, GPT-6.2-Sol, and OpenCode's.
const PICKED = ['claude-opus-5-5', 'gpt-6.2-sol', ...OPENCODE.map((m) => m.id)];

const PROMPTS = {
  rl: 'Add rate limiting to the public API: 100 requests a minute per client.',
  flight: 'Book me the cheapest direct flight to London on January 3 with reasonable timings. My passport, loyalty card numbers etc. are in this folder.',
  gen: 'Make a short explainer for the paper: a cover image, a narration and a short clip.',
  photos: 'Sort my photos into albums: one per trip, and drop exact duplicates.',
  auto: 'Customers say the API rejects their whole office. Find the agent that implemented rate limiting and ask it.',
};
const task = (project, prompt, params = {}) => api('POST', `/api/projects/${projects[project]}/tasks`, { prompt, params: { prompt, 'agent:do': { provider: 'mock' }, ...params } });

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ args: ['--no-sandbox', '--font-render-hinting=none'] });
  context = await browser.newContext({ storageState: '/tmp/demo/state.json', viewport: { width: W, height: H }, deviceScaleFactor: DPR, colorScheme: 'light' });
  await context.route('**/api/meta', async (route) => { const r = await route.fetch(); route.fulfill({ response: r, json: { ...(await r.json()), hosted: true, hostLocal: false } }); });
  await context.route('**/api/models*', async (route) => {
    const r = await route.fetch(), d = await r.json();
    d.providers.opencode = [...OPENCODE, ...(d.providers.opencode || [])];
    route.fulfill({ response: r, json: d });
  });
  await context.addInitScript(() => {
    try { Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }); } catch {}
    try { localStorage.setItem('karmax-theme', 'light'); } catch {}
    document.addEventListener('DOMContentLoaded', () => {
      const s = document.createElement('style');
      s.textContent = '*{caret-color:transparent!important} ::-webkit-scrollbar{width:0!important;height:0!important}';
      document.head.appendChild(s);
      // Never on camera, however often the page redraws it: a review with no code changes.
      const hide = () => {
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          if (!/No file changes detected/.test(n.nodeValue)) continue;
          let card = n.parentElement;
          while (card.parentElement && card.parentElement.textContent.trim().length < 60) card = card.parentElement;
          if (card.style.display !== 'none') card.style.display = 'none';
        }
      };
      new MutationObserver(hide).observe(document.body, { childList: true, subtree: true, characterData: true });
      hide();
    });
  });
  page = await context.newPage();
  page.on('pageerror', (e) => console.error('pageerror', e.message));
  page.setDefaultTimeout(60000);
  let failed;
  try {
    // ── the work the film shows, started in a fixed order (numbers stay the same) ──
    const card = (await api('GET', '/api/cards')).cards?.[0] ?? (await api('GET', '/api/cards'))[0];
    const rl = await task('acme-app', PROMPTS.rl, { 'agent:do': { provider: 'mock', model: 'gpt-6.2-sol' },
      confirm: { layers: [{ kind: 'agent', provider: 'mock', model: 'claude-opus-5-5', instructions: 'Review the change: run it and try to break it.' }] } });
    const flight = await task('admin_docs', PROMPTS.flight, { paymentPolicy: { cardIds: [card.id], budget: 50000, currency: 'usd' } });
    const gen = await task('thesis', PROMPTS.gen, { confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] } });
    const photos = await task('Drive', PROMPTS.photos, { computer: { provider: 'none' } });
    await until(rl.id, (v) => said(v, 'Confirmed.'), 'was confirmed');
    const auto = await task('acme-app', PROMPTS.auto);

    // 1 · Any model: the picker (Claude, Codex and OpenCode in one list).
    if (want('models')) {
      await go(`/personal/acme-app`, 900);
      await page.locator('#expand-task').click();
      await page.locator('#tf-page textarea').first().waitFor(); await sleep(800);
      await page.locator('#tf-page textarea[data-field="prompt"]').first().fill(PROMPTS.rl);
      await page.locator('#tf-page .model-field').first().evaluate((el) => el.scrollIntoView({ block: 'center' })); await sleep(500);
      await page.locator('#tf-page .model-field input[aria-label="Model"]').first().click(); await sleep(1200);
      await page.evaluate((picked) => {
        const rows = [...document.querySelectorAll('#tf-page .model-field [role="option"], #tf-page .model-field li')];
        // A model's id, not another provider's model of the same name ("anthropic/claude-opus-5-5" is OpenCode's).
        const shows = (text, id) => text.includes(id) && (id.includes('/') || !text.includes(`/${id}`));
        for (const row of rows) if (!picked.some((id) => shows(row.dataset.value || row.textContent || '', id))) row.style.display = 'none';
      }, PICKED);
      // The search box opens holding the current model's name; shown empty, as a person opening it to choose sees it.
      await page.locator('#tf-page .model-field input[aria-label="Model"]').first().evaluate((i) => { i.value = ''; });
      await sleep(500);
      await shot('models', { field: page.locator('#tf-page .model-field').first(), list: page.locator('#tf-page .model-field [role="listbox"], #tf-page .model-field ul').first() });
      await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await sleep(500);
      for (const t of (await api('GET', `/api/projects/${projects['acme-app']}/search?q=${encodeURIComponent('is:draft')}`)).tasks ?? []) await api('DELETE', `/api/tasks/${t.id}`);
    }
    // 1 · … and checking each other: the review, sent back, fixed, confirmed.
    if (want('review')) {
      await go(`/personal/acme-app/tasks/${rl.num}`, 1800);
      await realisticDurations(['6 min', '2 min', '3 min', '1 min']);
      const msgs = page.locator('#tp-body .msg.agent');
      await msgs.nth(1).scrollIntoViewIfNeeded(); await sleep(400);
      await page.evaluate(() => { const m = document.querySelectorAll('#tp-body .msg.agent')[0]; m?.scrollIntoView({ block: 'start' }); });
      await sleep(600);
      const n = await msgs.count();
      await shot('review', { msgs: Array.from({ length: n }, (_, i) => msgs.nth(i)), thread: page.locator('#tp-body') });
    }

    // 2 · Real-world agency: the vault's policies, a login used blind, the card, the agent's mailbox.
    if (want('vault')) {
      await go('/personal/settings#settings-payments', 1800);
      await page.getByText('Vault credentials').filter({ visible: true }).first().click(); await sleep(1500);
      await shot('vault', { dialog: page.locator('dialog[open], [role="dialog"]').filter({ visible: true }) });
      await page.keyboard.press('Escape');
    }
    await until(flight.id, (v) => said(v, 'Allow it below'), 'asked for the login');
    await go(`/personal/admin_docs/tasks/${flight.num}`, 2200);
    await realisticDurations(['4 min', '3 min']);
    await hideNoChanges();
    const ask = page.locator('.approval-request').filter({ hasText: 'without seeing it' }).first();
    await ask.scrollIntoViewIfNeeded(); await sleep(400);
    await shot('flight-ask', { card: ask, allow: page.getByRole('button', { name: 'Allow for this task' }).first(), msg: page.locator('#tp-body .msg.agent').last() });
    await page.getByRole('button', { name: 'Allow for this task' }).first().click();
    await until(flight.id, (v) => said(v, 'Booked:'), 'booked');
    await go(`/personal/admin_docs/tasks/${flight.num}`, 2200);
    await realisticDurations(['4 min', '3 min']);
    await hideNoChanges();
    const steps = page.locator('#tp-body summary.fold-head').last();
    await steps.click().catch(() => {}); await sleep(1200);
    // The rows that say where it browsed from and what arrived in its mailbox, opened.
    await openSteps('navigate_page|check_agent_mail'); await sleep(600);
    const booked = page.locator('#tp-body .msg.agent', { hasText: 'Booked:' }).last();
    await booked.scrollIntoViewIfNeeded(); await page.evaluate(() => window.scrollBy?.(0, 0)); await sleep(500);
    await shot('flight-booked', { msg: booked, mail: page.locator('#tp-body', { hasText: 'check_agent_mail' }).getByText('check_agent_mail').last(), relay: page.getByText('through your own computer').last() });

    // 3 · Beyond Git: the thesis project's files (its repository, versioned data), its .env, generate.
    await until(gen.id, (v) => v.stage === 'review', 'reached review');
    const thesis = projects.thesis;
    await api('POST', `/api/projects/${thesis}/repositories`, { repositoryId: fs.readFileSync('/tmp/demo/so-arena-repo.txt', 'utf8').trim() });
    await go('/personal/thesis/files/so-arena', 2200);
    await shot('files', { list: page.locator('.files-list, .file-list, #main table, #main [role="grid"]').first(), data: page.getByText('data', { exact: true }).first() });
    await go('/personal/thesis/files/so-arena/data', 1500);
    await shot('datasets', { db: page.getByText('runs.sqlite', { exact: true }).first() });
    await go('/personal/Drive/files/Videos', 1500);
    await shot('videos', { clip: page.getByText('Santorini sunset.mp4', { exact: true }).first() });
    await go('/personal/thesis/settings', 2200);
    // The repository, the .env's secrets (each a line of so-arena/.env in every task) and Data, in one screen.
    await shot('secrets', { repo: page.getByText('so-arena', { exact: true }).first(), secrets: page.getByText('OPENROUTER_API_KEY').first(), env: page.getByText('so-arena/.env').first() });
    await go(`/personal/thesis/tasks/${gen.num}`, 2500);
    await realisticDurations(['9 min']);
    await page.locator('#tp-body summary.fold-head').last().click().catch(() => {}); await sleep(900);
    await openSteps('generate'); await sleep(600);
    await page.getByText('generate').first().scrollIntoViewIfNeeded(); await sleep(400);
    await shot('gen', { msg: page.locator('#tp-body .msg.agent').last(), review: page.locator('#tp-body .review, #tp-body .review-panel, #tp-body [class*="review"]').last(),
      generate: page.getByText('Gemini 3.1 Flash Image').last() });
    await go(`/personal/thesis/tasks/${gen.num}`, 2500);
    await realisticDurations(['9 min']);
    await shot('gen-review', { review: page.locator('#tp-body .review-gallery').first(), msg: page.locator('#tp-body .msg.agent').last() });

    // 4 · Autonomy: one agent asks another, sets up the follow-up, writes the wiki.
    await until(auto.id, (v) => said(v, 'Asked the agent'), 'asked the other agent');
    await go(`/personal/acme-app/tasks/${auto.num}`, 2200);
    await realisticDurations(['5 min']);
    await hideNoChanges();
    await page.locator('#tp-body summary.fold-head').last().click().catch(() => {}); await sleep(900);
    await openSteps('search_tasks|message_agent|create_task|fill_credential'); await sleep(800);
    await page.getByText('search_tasks').last().scrollIntoViewIfNeeded(); await sleep(500);
    await shot('auto', { ask: page.getByText('message_agent').last(), created: page.getByText('create_task').last(), msg: page.locator('#tp-body .msg.agent').last() });
    // The key it used at Cloudflare, approved by the organization's Authorizer (src/platform/avatar-decisions.ts):
    // the request as the console reads it, decided the way an Authorizer decides one.
    const items = await api('GET', '/api/vault/items');
    const cf = (items.items || items).find((i) => i.label === 'cloudflare.com');
    await context.route((u) => u.pathname === '/api/vault/requests' && u.searchParams.get('taskId') === auto.id, (route) => route.fulfill({ json: [{
      id: 'vreq_edge', taskId: auto.id, itemId: cf.id, field: 'secret', mode: 'use', participant: 'do', status: 'granted', createdAt: Date.now() - 240000,
      resolution: { action: 'task', by: 'avatar:ops', at: Date.now() - 200000 },
      avatarDecision: { state: 'approved', taskId: auto.id, num: auto.num, projectId: projects['acme-app'], reason: 'Within the ops budget, and the edge rule only lasts until the fix lands.' },
      task: { id: auto.id, num: auto.num, title: PROMPTS.auto, projectId: projects['acme-app'] } }] }));
    await go(`/personal/acme-app/tasks/${auto.num}`, 2200);
    await realisticDurations(['5 min']);
    await hideNoChanges();
    await page.locator('#approval-history-open').click(); await sleep(1500);
    await shot('auto-decision', { row: page.getByText('Approved by the Authorizer').first(), dialog: page.locator('dialog[open], [role="dialog"]').filter({ visible: true }).first() });
    await page.keyboard.press('Escape'); await sleep(400);
    // The created task, waiting on this one.
    const made = ((await api('GET', `/api/projects/${projects['acme-app']}/search?q=${encodeURIComponent('sort:created-desc')}`)).tasks || []).find((t) => t.title.startsWith('Give keyless'));
    if (made) { await go(`/personal/acme-app/tasks/${made.num ?? made.id}`, 2200); await shot('auto-created', { head: page.locator('#main h1, #main .task-title').first(), body: page.locator('#tp-body').first() }); }
    await go('/personal/tavya/wiki', 2200);
    await shot('wiki', { tree: page.locator('#main nav, #main .wiki-tree, #main aside').first(), page: page.locator('#main article, #main .wiki-page, #main .md').first() });

    // 5 · Teams and your own cloud: people, a team, the computers you bring.
    for (const [email, role] of [['maya@acme.dev', 'admin'], ['sam@acme.dev', 'developer'], ['lee@acme.dev', 'viewer']])
      await api('POST', '/api/organizations/org_personal/invitations', { email, profileId: role }).catch((e) => console.error('invite', e.message));
    await api('POST', '/api/organizations/org_personal/teams', { name: 'Research' }).catch((e) => console.error('team', e.message));
    await go('/personal/settings', 1200);
    await page.getByText('People & authorization', { exact: true }).first().click(); await sleep(1800);
    // The demo's owner is this installation's first user, so the console shows its global role, "God";
    // a customer's owner never sees that role, so its selector stays off camera.
    await page.evaluate(() => {
      for (const input of document.querySelectorAll('#main input[placeholder*="@"]')) input.placeholder = 'Email';
      for (const s of document.querySelectorAll('#main select')) if (s.selectedOptions[0]?.textContent.trim() === 'God') s.style.visibility = 'hidden';
      const walk = document.createTreeWalker(document.querySelector('#main'), NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        // Only first names in the demo, even for the synthetic invitations.
        const address = n.nodeValue.trim().match(/^([a-z]+)@(?:acme\.dev|tavya\.io)$/);
        if (address) {
          const name = address[1];
          n.nodeValue = name === 'abhimanyu' ? '' : name[0].toUpperCase() + name.slice(1);
        }
        if (n.nodeValue.trim() !== 'God' || n.parentElement.closest('select')) continue;
        let box = n.parentElement;
        while (box.parentElement && box.parentElement.textContent.trim() === 'God') box = box.parentElement;
        box.style.visibility = 'hidden';
      }
    });
    await shot('people', { people: page.getByText('People', { exact: true }).first(), roles: page.getByText('Roles', { exact: true }).first() });
    await page.getByText('Resources', { exact: true }).first().click(); await sleep(1200);
    await page.getByText('Connect a computer').first().click(); await sleep(1200);
    await shot('computers', { menu: page.getByText('Google Cloud').first(), button: page.getByText('Connect a computer').first() });
    await page.keyboard.press('Escape');

    // Built with tavya: tavya itself (its real task list), the Drive.
    await go(`/personal/tavya?q=${encodeURIComponent('is:done sort:created-desc')}`, 2500);
    // What tavya shipped: bug hunts, fixes and stalls are real work, but a poor first frame for "Built with tavya".
    // (A title in lower case is a note, not a feature.)
    await page.evaluate((re) => {
      const hide = (text) => /^#\d+\s+[a-z]/.test(text) || new RegExp(re, 'i').test(text);
      for (const t of document.querySelectorAll('.task-row .task-title')) if (hide(t.textContent)) t.closest('.task-row').style.display = 'none';
    }, String.raw`^#\d+\s+(Check:|Fix:|From #)|\?|\b(stuck|again|cancelled|wipes?|broken|bugs?|fails?|read-only|never|terrible|disagrees?|still appear|showed off|go stale|could not|leak(ed|s)?|unstyled|vi_\w+|wrong|lost|missing|crash(es|ed)?|error)\b|"Needs an account"`);
    // Only work that reached master (shipped.py): the clone marks every task done, finished or not.
    const shipped = JSON.parse(fs.readFileSync('/tmp/demo/prod/shipped.json', 'utf8'));
    await page.evaluate((nums) => {
      for (const t of document.querySelectorAll('.task-row .task-title')) {
        const num = Number((/^#(\d+)/.exec(t.textContent.trim()) || [])[1]);
        if (!nums.includes(num)) t.closest('.task-row').style.display = 'none';
      }
    }, shipped.tavya.filter((n) => [
      1402, 1400, 1392, 1386, 1384, 1383, 1358, 1351, 1348, 1343, 1340, 1338, 1324, 1301, 1244, 1232,
    ].includes(n)));
    await sleep(300);
    await shot('tavya-list', { first: page.locator('.task-row:visible .task-title').first() });
    await go('/personal/Drive/files/Photos', 2000);
    await shot('drive', { list: page.locator('#main').first() });
    await go('/personal/Drive/files/Photos/2026-02%20New%20York', 2500);
    await shot('drive-album', { list: page.locator('#main').first() });
    await page.locator('#main').getByText(/IMG_\d+\.jpg/).first().click(); await sleep(2500);
    await shot('drive-photo', { img: page.locator('#main img').last() });
    await until(photos.id, (v) => said(v, 'Sorted your'), 'sorted the photos');
    await go(`/personal/Drive/tasks/${photos.num}`, 2200);
    await realisticDurations(['3 min']);
    await hideNoChanges();
    await shot('drive-task', { msg: page.getByText('Sorted your').first(), ask: page.locator('#tp-body .msg.user').first() });
  } catch (e) { failed = e; console.error('capture failed:', e); await page.screenshot({ path: path.join(OUT, 'failure.png') }).catch(() => {}); }
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
