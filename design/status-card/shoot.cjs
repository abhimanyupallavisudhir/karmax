// Screenshots of a task's Status card (wiki features/task-status): the rail's
// card, the Status tab on an expanded item, a seen fold, the tab's Review
// foot, a phone (the bar at the foot of the conversation, then the Status tab)
// and the desktop app's narrowest window (380 px). The console is loaded from web/ with a scripted /api, as in
// web/task-status*.browser.test.cjs.
//
//   node design/status-card/shoot.cjs [out-dir]
//   TODOS_JSON=card.json TITLE='CEO' node design/status-card/shoot.cjs out   # another card's items (GET /api/tasks/:id/status)
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const web = path.resolve(__dirname, '../../web');
const out = path.resolve(process.argv[2] || __dirname);
const MIN = 60_000, DAY = 24 * 60 * MIN, now = Date.now();
const item = (over) => ({ section: 'work', owner: over.section === 'you' ? 'you' : 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent',
  createdAt: now - DAY, updatedAt: now - DAY, changedAt: now - DAY, ...over });

// The card this very change would keep: its own work, as an example.
const sample = { now: { text: 'Writing the wiki page', at: now - 2 * MIN, state: 'do/active/' }, reviewsForYou: [], unseen: 4, items: [
  item({ id: 'form:a9:0', kind: 'question', section: 'you', title: 'Keep "Dropped" items seeable?', createdBy: 'system:asks', messageId: 'a9', mayDecide: true,
    form: '{"label": "Keep Dropped items seeable?", "options": ["Yes, like Done", "No, only dismissable"]}', body: 'Your brief says only Done work is seen; Dropped is finished too.',
    dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/status/form%3Aa9%3A0/dismiss' } }),
  item({ id: 'pg', section: 'you', title: 'Approve the Postgres 16 CI image bump', body: 'In **GitHub → Settings → Actions**, allow `postgres:16` for the CI service container.' }),
  item({ id: 'ceo-old', section: 'answers', title: 'Why did the CEO card look old?', unseen: true, updated: true, from: { messageId: 'a7', at: now - 40 * MIN },
    body: 'It was **the same card**. With no open questions or requests, a card showed only checkbox items, exactly like the first version, and its finished items folded under "65 done" as before.\n\n| ceo #2 | Items |\n|---|---|\n| On the card | 70 |\n| Open asks | 0 |\n| Done | 65 |' }),
  item({ id: 'seen-scope', section: 'answers', title: 'Is "seen" shared in a team?', seenAt: now - 3 * DAY, body: 'No: per person. Done and dismissed Needs-you steps stay shared.' }),
  item({ id: 'design', section: 'info', group: 'Design', title: 'Four sections, headings only', unseen: true, body: 'Needs you · Answers · Info · Agent\'s work.' }),
  item({ id: 'now-line', section: 'info', group: 'Design', title: 'The Now line', unseen: true, body: 'The agent\'s line while the task is as it was when written; else the task\'s state.' }),
  item({ id: 'cost', section: 'info', group: 'Trade-offs', title: 'One extra query per task list', seenAt: now - 2 * DAY, body: 'Unseen counts are one grouped query.' }),
  item({ id: 'card', title: 'Status card in the sidebar', status: 'done', done: true, unseen: true }),
  item({ id: 'tab', title: 'The whole card as a Status tab', status: 'working', body: 'Edit, reorder, add, tick, mark seen, reply.' }),
  item({ id: 'for-me', title: 'Needs-you steps in For me', status: 'blocked', note: 'Waits on your answer above', waitsOn: 'form:a9:0' }),
  item({ id: 'wiki', title: 'Wiki page features/task-status', status: 'todo' }),
  item({ id: 'emoji', title: 'Emoji status icons', status: 'dropped', note: 'Glyphs read better at 13px', seenAt: now - DAY }),
  item({ id: 'old-1', title: 'Read the #1120 code', status: 'done', done: true, seenAt: now - 20 * DAY, archived: true }),
  item({ id: 'old-2', title: 'Find the CEO card cause', status: 'done', done: true, seenAt: now - 16 * DAY, archived: true }),
] };
const original = process.env.TODOS_JSON ? JSON.parse(fs.readFileSync(process.env.TODOS_JSON, 'utf8')) : sample;
const fresh = () => JSON.parse(JSON.stringify(original));
let todos = fresh();
const title = process.env.TITLE || 'Status card';

async function boot(page, extra = {}) {
  const record = { id: 't1', projectId: 'p1', num: 1202, title, workflow: 'software-dev', attemptNumber: 1, tags: [], params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'active' } };
  const view = { taskId: 't1', num: 1202, title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master', editableParams: [], agents: {}, worldAvailable: true,
    stage: 'do', status: 'active', agentTurn: { turnId: 'x', role: 'do', state: 'running' },
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }],
    messages: [{ id: 'm0', role: 'user', text: 'Turn the sidebar to-do into a Status card. And why does the CEO still show the old card?', ts: now - 90 * MIN },
      { id: 'a7', role: 'agent', text: 'It is the same card: the CEO\'s had nothing on it that looked new — no open asks, and its 65 finished items folded as before.', ts: now - 40 * MIN }],
    ...extra, todos };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p.startsWith('/api/')) {
      let data = [];
      if (p === '/api/tasks/t1') data = view;
      else if (p.endsWith('/attempts')) data = { intentId: 'i1', principalAttemptId: 't1', attempts: [record] };
      else if (p.endsWith('/sessions') || p.endsWith('/merge-eligibility')) data = {};
      else if (p.endsWith('/events')) data = { events: [], turns: [] };
      else if (p.startsWith('/api/tasks/t1/resources')) data = p.endsWith('/inventory') ? { entries: [] }
        : [{ resource: { id: 'r1', name: 'release-assets', publish: 'review', target: { kind: 'path', path: 'dist/' } }, summary: { added: 3, modified: 1, deleted: 0, changedPaths: ['dist/app.js'] }, excluded: false }];
      else if (p.endsWith('/widgets')) data = extra.widgets || [];
      return route.fulfill({ json: data });
    }
    const file = path.join(web, p === '/' ? 'index.html' : p);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
    let body = fs.readFileSync(file, 'utf8');
    if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m, 'window.shot = { S, openTask, openStatusTab }; installLinkRouter(); bindKeys();');
    return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('http://status.test/');
  await page.waitForFunction(() => window.shot);
  await page.evaluate(async (record) => {
    const { S, openTask } = window.shot;
    document.querySelector('#app').innerHTML = '<main id="main" style="height:100vh;display:flex;flex-direction:column"></main>';
    S.tasks = [record]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
    S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
    S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
    await openTask('t1');
  }, record);
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const prefix = process.env.PREFIX || '';
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    await boot(page);
    const card = page.locator('#task-status');
    await card.waitFor();
    await page.waitForTimeout(300);
    await card.screenshot({ path: path.join(out, `${prefix}1-sidebar-card.png`) });
    await page.screenshot({ path: path.join(out, `${prefix}2-task-page.png`) });
    for (const fold of await card.locator('[data-status-fold^="seen:"]').all()) await fold.click();
    await page.waitForTimeout(200);
    await card.screenshot({ path: path.join(out, `${prefix}3-seen-folds.png`) });
    const first = todos.items.find((entry) => entry.body && !entry.kind && entry.section === 'answers') || todos.items.find((entry) => entry.body) || todos.items[0];
    await page.evaluate((id) => window.shot.openStatusTab(window.shot.S.view, id), first.id);
    await page.locator('#status-tab .todo-ov-item[aria-expanded="true"]').waitFor();
    await page.locator('#tp-body').evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${prefix}4-status-tab.png`) });
    await page.close();

    if (!process.env.TODOS_JSON) {
      const review = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
      todos = fresh();
      for (const entry of todos.items) if (entry.section === 'work' && !['done', 'dropped'].includes(entry.status)) Object.assign(entry, { status: 'done', done: true });
      for (const entry of todos.items) if (entry.section === 'you') Object.assign(entry, { done: true });
      todos.reviewsForYou = ['t1'];
      await boot(review, { stage: 'review', status: 'waiting', agentTurn: undefined, waitingFor: { kind: 'human', audience: ['@creator'] },
        actions: [{ name: 'confirm', kind: 'signal', label: 'Finish', tip: 'Approve and merge the PR', enabled: true }],
        reviewInfo: { caption: 'Check the card, the Status tab and the phone in the screenshots.', actions: [{ kind: 'open', label: 'Screenshots', target: 'design/status-card/1-sidebar-card.png' }, { kind: 'run', label: 'Card tests', command: 'node web/task-status.browser.test.cjs' }] },
        checkouts: [{ name: 'karmax', branch: 'tavya/t1', base: 'master', target: 'master', pr: { repo: 'karmax', slug: 'o/karmax', number: 1102, url: 'https://github.com/o/karmax/pull/1102', state: 'open' } }],
        widgets: [{ title: 'Changed files', widgets: [{ type: 'list', data: ['web/app.js', 'web/styles.css', 'src/platform/task-todos.ts', 'src/domain/todos.ts'], total: 31 }] }] });
      await review.locator('#todo-confirm').waitFor();
      await review.locator('#todo-expand').click();
      await review.locator('#status-foot .resource-exclude').waitFor();
      await review.waitForTimeout(300);
      await review.locator('#status-foot').scrollIntoViewIfNeeded();
      await review.screenshot({ path: path.join(out, `${prefix}5-status-tab-review-foot.png`) });
      await review.close();
    }

    // A phone (360 px), then the desktop app's narrowest window (380 px, a mouse): the bar opens the tab.
    for (const [size, mobile] of [[{ width: 360, height: 780 }, true], [{ width: 380, height: 760 }, false]]) {
      const phone = await browser.newPage({ viewport: size, deviceScaleFactor: mobile ? 3 : 2, isMobile: mobile, hasTouch: mobile });
      todos = fresh();
      await boot(phone);
      await phone.locator('#status-peek').waitFor();
      await phone.waitForTimeout(300);
      if (mobile) await phone.screenshot({ path: path.join(out, `${prefix}6-phone-bar.png`) });
      await phone.locator('#status-peek').click();
      await phone.locator('#status-tab').waitFor();
      const first = todos.items.find((entry) => entry.body && !entry.kind && entry.section === 'answers') || todos.items[0];
      await phone.evaluate((id) => window.shot.openStatusTab(window.shot.S.view, id), first.id);
      await phone.locator('#status-tab .todo-ov-item[aria-expanded="true"]').waitFor();
      await phone.locator('#tp-body').evaluate((el) => { el.scrollTop = 0; });
      await phone.waitForTimeout(300);
      await phone.screenshot({ path: path.join(out, `${prefix}${mobile ? '7-phone-status-tab' : '8-desktop-app-380'}.png`) });
      await phone.close();
    }
  } finally { await browser.close(); }
  console.log(`screenshots in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
