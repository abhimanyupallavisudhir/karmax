// Screenshots of the Status tab's message box (task #1743): the box at the
// tab's end, Reply here once the end is scrolled away, and the box opened
// where you read — desktop and phone, light and dark. The console is loaded
// from web/ with a scripted /api (tests/helpers/fake-console.cjs).
//
//   node design/status-followup/shoot.cjs <out-dir> [prefix]
const fs = require('node:fs');
const path = require('node:path');
const { devices } = require('playwright');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'shots'));
const prefix = process.argv[3] || '';
fs.mkdirSync(out, { recursive: true });
const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
const schema = [{ name: 'software-dev', params: [], stages: [{ key: 'do', label: 'Working' }, { key: 'review', label: 'Review' }] }];
const item = (over) => ({ section: 'work', status: 'todo', owner: 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
const todos = { reviewsForYou: [], unseen: 3, items: [
  item({ id: 'pg', section: 'you', status: undefined, owner: 'you', title: 'Approve the Postgres 16 CI image bump', body: 'In **GitHub → Settings → Actions**, allow `postgres:16`.' }),
  item({ id: 'why', section: 'answers', status: undefined, unseen: true, title: 'Why did the CEO card look old?', body: 'Same component; nothing on it looked new.' }),
  item({ id: 'plan', section: 'info', status: undefined, unseen: true, group: 'Design', title: 'One message box, shared with Chat', body: 'Same draft, same recipient.' }),
  ...['Box at the bottom of the Status tab', 'Reply here on the Status tab', 'f opens the box', 'Phones at 360 and 390 px', 'Browser tests',
    'Screenshots', 'Wiki page', 'Open the PR', 'Land after CI', 'Tell the CEO', 'Check production', 'Close the loop'].map((title, i) =>
    item({ id: `w${i}`, title, position: i, status: i < 2 ? 'done' : i === 2 ? 'working' : 'todo', done: i < 2 })),
] };

(async () => {
  const browser = await launch();
  const shoot = async (name, options) => {
    const task = { id: 't1', projectId: 'p', num: 1743, title: 'Status tab: a message box', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
    const view = taskView(task, { num: 1743, stage: 'do', status: 'waiting', todos,
      actions: [{ name: 'followUp', enabled: true, args: ['text'] }, { name: 'openPr', label: 'Open PR', enabled: true }],
      messages: [{ id: 'm0', role: 'user', text: 'Add a message box to the Status tab.', ts: 1 }, { id: 'm1', role: 'agent', text: 'On it.', ts: 2 }] });
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    await fakeConsole(context, { project, tasks: [task], schema, api(p) {
      if (p === '/api/tasks/t1') return view;
      if (p === '/api/contributions') return { slots: [], events: [], commands: [{ id: 'task.followUp', workflow: 'software-dev', title: 'Send follow-up', keybinding: 'f' }] };
    } });
    const page = await context.newPage();
    await page.goto('http://console.test/org/workspace/tasks/1743/status');
    await page.locator('#status-tab .todo-ov-item').first().waitFor();
    await page.waitForTimeout(400);
    const body = page.locator('#tp-body');
    await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${prefix}${name}-1-end.png`) });
    await body.evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${prefix}${name}-2-scrolled-up.png`) });
    const reply = page.locator('#status-tab .ck-reply');
    if (await reply.count() && await reply.isVisible()) {
      const r = await reply.boundingBox();
      await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
      await page.keyboard.type('Ship it once CI is green, please.');
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `${prefix}${name}-3-reply-here.png`) });
    }
    await context.close();
  };
  for (const scheme of ['light', 'dark']) {
    await shoot(`desktop-${scheme}`, { viewport: { width: 1280, height: 800 }, colorScheme: scheme });
    await shoot(`phone-${scheme}`, { ...devices['iPhone 13'], viewport: { width: 390, height: 664 }, colorScheme: scheme });
  }
  await browser.close();
  console.log(`screenshots in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
