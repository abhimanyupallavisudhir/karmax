// Real browser: attachments on a Status item (wiki features/task-status §
// Attachments). The evidence an agent attached shows under the item's body
// in the Status tab — thumbnails for images and videos, small chips for other
// files, pages and commands — and as a paperclip with a count on its row (the
// rail's card, a folded row of the tab), which opens the item's files in the
// artifact viewer (← → through them). Files open through the item's own
// route (`POST /status/:item/attachment`), commands run through it, pages are
// plain links. Attaching again redraws only that item. On a phone (360 px)
// nothing spills sideways and the chips are big enough to tap.
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ section: 'work', status: over.section && over.section !== 'work' ? undefined : 'todo', owner: over.section === 'you' ? 'you' : 'agent', done: false,
  createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
const EVIDENCE = [
  { kind: 'open', label: 'Landed per week', target: 'out/landed.png', artifact: 'review-chart1' },
  { kind: 'open', label: 'Weekly report', target: 'out/report.md', artifact: 'review-report1' },
  { kind: 'open', label: 'Walkthrough', target: 'out/walkthrough.mp4', artifact: 'review-video1' },
  { kind: 'open', label: 'Metrics dashboard', target: 'https://example.com/metrics' },
  { kind: 'run', label: 'Recount', command: 'node scripts/count-landed.js' },
];
const REPORT = '# Weekly report\n\n| Week | Landed |\n|---|---|\n| 48 | 9 |\n| 49 | 12 |\n';

function fixture() {
  return { items: [
    item({ id: 'q-landed', section: 'answers', title: 'How many tasks landed this week?', unseen: true, position: 1,
      body: '**12**, up from 9: CI holds fell from 7 to 2 after #1240.', attachments: EVIDENCE }),
    item({ id: 'q-plain', section: 'answers', title: 'Is staging healthy?', position: 2, body: 'Yes.', seenAt: Date.now() - 1000 }),
    item({ id: 'shot', section: 'info', title: 'The new card', position: 3, unseen: true, body: 'As it looks now.', attachments: [EVIDENCE[0]] }),
    item({ id: 'ship', title: 'Ship the weekly report', status: 'working', position: 4, attachments: [EVIDENCE[4]] }),
  ], reviewsForYou: [], unseen: 2 };
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    // A real chart to show: drawn once in the browser, served as the saved copy.
    const painter = await browser.newPage({ viewport: { width: 480, height: 300 } });
    await painter.setContent(`<body style="margin:0;background:#fff;font:14px system-ui"><div style="padding:18px 22px">
      <div style="font-weight:600;margin-bottom:12px;color:#222">Tasks landed per week</div>
      <div style="display:flex;align-items:flex-end;gap:18px;height:200px;border-bottom:1px solid #ccc">${[5, 7, 9, 12]
        .map((n, i) => `<div style="flex:1;text-align:center;color:#555"><div style="height:${n * 14}px;background:${i === 3 ? '#4f6bed' : '#b9c4f7'};border-radius:4px 4px 0 0"></div><div style="margin-top:6px">${46 + i}</div></div>`).join('')}</div></div></body>`);
    const chart = await painter.screenshot();
    await painter.close();

    const errors = [];
    const requests = [];
    const record = { id: 't1', projectId: 'p1', num: 2, title: 'CEO', workflow: 'software-dev', attemptNumber: 1, tags: [],
      params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'waiting' } };
    const base = {
      taskId: 't1', num: 2, title: record.title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master',
      editableParams: [], agents: {}, worldAvailable: true, stage: 'do', status: 'waiting', waitingFor: { kind: 'timer', until: Date.now() + 3600000 },
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }],
      messages: [{ id: 'm0', role: 'user', text: 'How many landed?', ts: 1 }, { id: 'm1', role: 'agent', text: 'Twelve; the evidence is on the card.', ts: 2 }],
    };
    let todos = fixture();
    const view = () => ({ ...base, todos });
    const route = async (target) => target.route('**/*', async (r) => {
      const url = new URL(r.request().url());
      const p = url.pathname;
      if (p.startsWith('/saved/')) {
        const name = p.slice('/saved/'.length);
        if (name === 'landed.png') return r.fulfill({ body: chart, contentType: 'image/png' });
        if (name === 'report.md') return r.fulfill({ body: REPORT, contentType: 'text/markdown' });
        return r.fulfill({ status: 404, body: '' });
      }
      if (p.startsWith('/api/')) {
        const body = r.request().postData() ? JSON.parse(r.request().postData()) : undefined;
        let data = [];
        const attachment = p.match(/^\/api\/tasks\/t1\/status\/([^/]+)\/attachment$/);
        if (attachment) {
          requests.push({ path: p, body });
          const list = todos.items.find((entry) => entry.id === decodeURIComponent(attachment[1]))?.attachments || [];
          const picked = body.target !== undefined ? list.find((a) => a.kind === 'open' && a.target === body.target) : list[body.index];
          if (!picked) return r.fulfill({ status: 404, json: { error: 'This attachment is no longer on the item' } });
          if (picked.kind === 'run') data = { kind: 'run', procId: 'proc1', server: false, openUrls: [] };
          else {
            const name = picked.target.split('/').pop();
            data = { kind: 'open', url: `/saved/${name}`, external: false, name, artifact: picked.artifact,
              mediaType: name.endsWith('.png') ? 'image/png' : name.endsWith('.md') ? 'text/markdown' : 'video/mp4', bytes: name.endsWith('.md') ? REPORT.length : 1000 };
          }
        } else if (p === '/api/tasks/t1') data = view();
        else if (p.startsWith('/api/tasks/t1/status')) { requests.push({ path: p, body }); data = {}; }
        else if (p.endsWith('/attempts')) data = { intentId: 'i1', principalAttemptId: 't1', attempts: [record] };
        else if (p.endsWith('/sessions') || p.endsWith('/merge-eligibility')) data = {};
        else if (p.includes('/defaults/')) data = { task: { inherited: {} } };
        else if (p.includes('explanation-settings')) data = { effective: { enabled: false } };
        else if (p.endsWith('/credentials')) data = { credentials: [], task: { own: {}, enabled: [] } };
        else if (p.endsWith('/accounts')) data = { logins: [] };
        return r.fulfill({ json: data });
      }
      const file = path.join(root, p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return r.abort();
      let text = fs.readFileSync(file, 'utf8');
      if (p === '/app.js') text = text.replace(/^boot\(\)\.catch\(.*$/m,
        'window.todoTest = { S, openTask, refreshTask, openStatusTab, setTaskTab }; installLinkRouter(); bindKeys();');
      return r.fulfill({ body: text, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    const boot = async (target) => {
      target.on('pageerror', (e) => errors.push(e.message));
      await route(target);
      await target.goto('http://att.test/');
      await target.waitForFunction(() => window.todoTest);
      await target.evaluate(async (rec) => {
        const { S, openTask } = window.todoTest;
        document.querySelector('#app').innerHTML = '<main id="main" style="height:100vh;display:flex;flex-direction:column"></main>';
        S.tasks = [rec]; S.projects = [{ id: 'p1', slug: 'ceo', name: 'CEO', organizationId: 'o1', config: {} }];
        S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
        S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
        await openTask('t1');
      }, record);
    };
    const shotDir = process.env.SCREENSHOT_DIR;
    const shot = async (name, target, clip) => {
      if (!shotDir) return;
      fs.mkdirSync(shotDir, { recursive: true });
      await target.screenshot({ path: path.join(shotDir, name), ...(clip ? { clip } : {}) });
    };
    const viewer = (target) => target.locator('.artifact-reader');
    const closeViewer = async (target) => {
      await target.keyboard.press('Escape');
      await target.waitForFunction(() => !document.querySelector('.artifact-reader'));
    };

    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await boot(page);
    const card = page.locator('#task-status');
    await card.waitFor();

    // The card: a paperclip with the count on each item that has attachments, nothing on the others; no text.
    const clip = (id) => card.locator(`.todo-item[data-todo-id="${id}"] .status-att-clip`);
    assert.equal(await clip('q-landed').innerText(), '5');
    assert.equal(await clip('q-landed').getAttribute('title'), '5 attachments (o)');
    assert.equal(await clip('shot').innerText(), '', 'one attachment: the clip alone');
    assert.equal(await clip('shot').getAttribute('title'), 'Landed per week (o)');
    assert.equal(await clip('q-plain').count(), 0);
    assert.equal(await card.locator('.status-att').count(), 0, 'no chips on the card: headings only');
    await page.locator('#tp-rail').evaluate((el) => { el.scrollTop = 0; });
    await shot('status-card-clips.png', page.locator('#tp-rail'));

    // The clip opens the item's files in the viewer, at the first, stepping through the files only.
    const asked = requests.length;
    await clip('q-landed').click();
    await viewer(page).waitFor();
    assert.equal(await page.locator('.artifact-reader-name').innerText(), 'landed.png');
    assert.match(await page.locator('.artifact-reader-count').innerText(), /1\D+3/);
    await page.locator('.artifact-reader img').waitFor();
    // (The files either side of it then load ahead.)
    assert.deepEqual(requests[asked], { path: '/api/tasks/t1/status/q-landed/attachment', body: { index: 0, target: 'out/landed.png' } });
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('.artifact-reader-name')?.textContent === 'report.md');
    await page.locator('.artifact-reader table').waitFor();
    await closeViewer(page);
    // With only a command attached, the clip opens the item in the Status tab instead.
    await clip('ship').click();
    await page.waitForFunction(() => document.getElementById('tp-body')?.dataset.tab === 'status');
    const pane = page.locator('#status-tab');
    assert.equal(await pane.locator('.todo-ov-item[data-todo-id="ship"] .todo-ov-title').getAttribute('aria-expanded'), 'true');

    // The tab: under the body, a thumbnail per image and video, a chip per other file, page and command.
    await page.evaluate(() => window.todoTest.openStatusTab(window.todoTest.S.view, 'q-landed'));
    const row = pane.locator('.todo-ov-item[data-todo-id="q-landed"]');
    const att = row.locator('.status-att');
    await att.waitFor();
    assert.equal(await row.locator('.todo-ov-row .status-att-clip').count(), 0, 'open: the chips, not the clip');
    assert.equal(await pane.locator('.todo-ov-item[data-todo-id="shot"] .todo-ov-row .status-att-clip').count(), 1, 'folded: the clip');
    assert.ok(await row.evaluate((el) => {
      const md = el.querySelector('.todo-md'), strip = el.querySelector('.status-att');
      return md.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING;
    }), 'under the body');
    assert.deepEqual(await att.locator('.status-att-media').evaluateAll((els) => els.map((el) => el.dataset.thumb)), ['image', 'video']);
    assert.deepEqual(await att.locator('.status-att-chip').evaluateAll((els) => els.map((el) => el.textContent.trim())),
      ['MDWeekly report', '↗Metrics dashboard', '⚡Recount']);
    // No wordy text: a thumbnail is named by its tooltip; a chip by its label alone.
    assert.equal(await att.locator('.status-att-thumb').first().innerText(), '');
    assert.equal(await att.locator('.status-att-thumb').first().getAttribute('title'), 'Landed per week');
    // The image's thumbnail is the saved copy itself.
    await att.locator('.status-att-thumb img').waitFor();
    assert.equal(await att.locator('.status-att-thumb img').getAttribute('src'), '/saved/landed.png');
    assert.ok(await att.locator('.status-att-thumb img').evaluate((img) => img.complete && img.naturalWidth > 0), 'the thumbnail loaded');
    // A page is a plain link that opens in a new tab.
    const link = att.locator('a.status-att-chip');
    assert.equal(await link.getAttribute('href'), 'https://example.com/metrics');
    assert.equal(await link.getAttribute('target'), '_blank');
    await shot('status-tab-attachments.png', page, await row.boundingBox());

    // A file chip opens the viewer at that file.
    await att.locator('.status-att-chip', { hasText: 'Weekly report' }).click();
    await viewer(page).waitFor();
    assert.equal(await page.locator('.artifact-reader-name').innerText(), 'report.md');
    await page.locator('.artifact-reader table').waitFor();
    await shot('status-attachment-viewer.png', page);
    await closeViewer(page);
    // The thumbnail opens its image; clicking it never folds the item.
    await att.locator('.status-att-thumb').first().click();
    await viewer(page).waitFor();
    assert.equal(await page.locator('.artifact-reader-name').innerText(), 'landed.png');
    await closeViewer(page);
    assert.equal(await row.locator('.todo-ov-title').getAttribute('aria-expanded'), 'true');
    // A command runs through the item's route by its index: the client never names a command.
    await att.locator('.status-att-chip', { hasText: 'Recount' }).click();
    await page.waitForFunction(() => document.querySelector('.todo-ov-item[data-todo-id="q-landed"] .status-att-out:not(.hidden)'));
    assert.deepEqual(requests.at(-1), { path: '/api/tasks/t1/status/q-landed/attachment', body: { index: 4 } });

    // Attached again (fewer, a new copy): only that item is drawn anew, Updated; the viewer opens the new list.
    const keep = await pane.locator('.todo-ov-item[data-todo-id="ship"]').elementHandle();
    todos = fixture();
    Object.assign(todos.items[0], { updated: true, attachments: [{ ...EVIDENCE[1], artifact: 'review-report2' }] });
    await page.evaluate(() => window.todoTest.refreshTask());
    await page.waitForFunction(() => document.querySelectorAll('.todo-ov-item[data-todo-id="q-landed"] .status-att > *').length === 1);
    assert.ok(await keep.evaluate((el) => el.isConnected), 'other rows are kept');
    assert.equal(await row.locator('.status-tag.updated').count(), 1);
    await row.locator('.status-att-chip').click();
    await viewer(page).waitFor();
    assert.deepEqual(requests.at(-1), { path: '/api/tasks/t1/status/q-landed/attachment', body: { index: 0, target: 'out/report.md' } });
    await closeViewer(page);
    // An item without attachments draws none.
    await page.evaluate(() => window.todoTest.openStatusTab(window.todoTest.S.view, 'q-plain'));
    assert.equal(await pane.locator('.todo-ov-item[data-todo-id="q-plain"] .status-att').count(), 0);
    await page.close();

    // A phone (360 px): the tab with the item open — thumbnails and chips wrap inside the screen, large enough to tap.
    todos = fixture();
    const phone = await browser.newPage({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
    await boot(phone);
    await phone.waitForFunction(() => window.todoTest.S.view?.todos);
    await phone.evaluate(() => window.todoTest.openStatusTab(window.todoTest.S.view, 'q-landed'));
    const phoneAtt = phone.locator('.todo-ov-item[data-todo-id="q-landed"] .status-att');
    await phoneAtt.waitFor();
    await phoneAtt.locator('.status-att-thumb img').waitFor();
    const overflow = await phone.evaluate(() => ({ page: document.documentElement.scrollWidth, body: document.getElementById('tp-body').scrollWidth,
      view: document.getElementById('tp-body').clientWidth }));
    assert.ok(overflow.page <= 360 && overflow.body <= overflow.view + 1, `no sideways scroll (${JSON.stringify(overflow)})`);
    for (const box of await phoneAtt.locator('.status-att-thumb, .status-att-chip').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))) {
      assert.ok(box.left >= 0 && box.right <= 360, `fits the screen (${JSON.stringify(box)})`);
      assert.ok(box.height >= 32, `big enough to tap (${JSON.stringify(box)})`);
    }
    await phone.locator('.todo-ov-item[data-todo-id="q-landed"]').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await shot('status-tab-attachments-phone.png', phone);
    await phoneAtt.locator('.status-att-thumb').first().tap();
    await viewer(phone).waitFor();
    assert.equal(await phone.locator('.artifact-reader-name').innerText(), 'landed.png');
    await phone.close();

    assert.deepEqual(errors, []);
    console.log('Status attachments browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
