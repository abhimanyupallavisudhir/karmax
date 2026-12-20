// Screenshots of evidence on an ask (wiki features/task-status § Evidence on an
// ask): an agent's question carrying the screenshots it asks a person to decide
// on, drawn where the ask is — the rail's Status card (Needs you), the Status
// tab, the asking message in the conversation, a For you row — and the Review
// under Needs you with its review info. The console is loaded from web/ with a
// scripted /api (tests/helpers/fake-console.cjs), at 1280 px and 390 px.
//
//   node design/ask-evidence/shoot.cjs [out-dir]
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'shots'));
fs.mkdirSync(out, { recursive: true });
const MIN = 60_000, now = Date.now();

// The evidence itself: three made-up screens of an "Autonomy" settings page, rendered once.
const SCREENS = {
  'autonomy-desktop.png': { w: 1280, h: 800, body: (dark) => page('Autonomy', dark, false) },
  'autonomy-phone.png': { w: 390, h: 844, body: (dark) => page('Autonomy', dark, true) },
  'autonomy-limits.png': { w: 1280, h: 800, body: (dark) => page('Spending limits', dark, false, true) },
  'apps-accounts.png': { w: 1280, h: 800, body: (dark) => page('Apps · accounts', dark, false, true) },
};
function page(title, dark, phone, table) {
  const bg = dark ? '#16181d' : '#f7f6f3', ink = dark ? '#e8e6e1' : '#1d1c1a', line = dark ? '#2c2f36' : '#e3e0d9', accent = '#c2410c';
  const rows = ['Agents may spend', 'Ask before paying above', 'Approve sign-ins', 'Auto-approve what I hold', 'Quiet hours'];
  return `<html><body style="margin:0;font:15px Inter,system-ui,sans-serif;background:${bg};color:${ink}">
    <div style="display:flex;height:100%">${phone ? '' : `<div style="width:220px;border-right:1px solid ${line};padding:24px 18px">
      ${['Home', 'Tasks', 'Files', 'Memory', 'Settings'].map((x, i) => `<div style="padding:8px 10px;border-radius:8px;${i === 4 ? `background:${accent}22;color:${accent};font-weight:600` : ''}">${x}</div>`).join('')}</div>`}
    <div style="flex:1;padding:${phone ? '28px 18px' : '40px 56px'}"><div style="font-size:${phone ? 24 : 30}px;font-weight:700;margin-bottom:18px">${title}</div>
      ${rows.map((r, i) => `<div style="display:flex;align-items:center;justify-content:space-between;padding:16px 0;border-bottom:1px solid ${line}">
        <span>${r}</span>${table ? `<span style="font-family:monospace">$${(i + 1) * 25}.00</span>` : `<span style="width:42px;height:24px;border-radius:12px;background:${i % 2 ? line : accent};position:relative"><span style="position:absolute;top:3px;${i % 2 ? 'left:3px' : 'right:3px'};width:18px;height:18px;border-radius:9px;background:#fff"></span></span>`}</div>`).join('')}
    </div></div></body></html>`;
}

const item = (over) => ({ section: 'work', owner: 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent',
  createdAt: now - 60 * MIN, updatedAt: now - 60 * MIN, changedAt: now - 60 * MIN, ...over });
const shot = (target, label) => ({ kind: 'open', label, target, artifact: `review-${target}` });
const evidence = [shot('shots/autonomy-desktop.png', 'Autonomy · desktop'), shot('shots/autonomy-phone.png', 'Autonomy · phone'),
  shot('shots/autonomy-limits.png', 'Spending limits'), { kind: 'open', label: 'Design notes', target: 'docs/autonomy.md', artifact: 'review-docs/autonomy.md' }];
const form = '{"label": "Approve the Autonomy screens?", "options": ["Approve", "Needs changes"]}';
const askText = 'The Autonomy page, rebuilt from your notes: one switch per rule, limits beside it.\n\n```form\n' + form + '\n```';
const reviewEvidence = [{ ...shot('shots/apps-accounts.png', 'Apps · accounts'), index: 0 }, { kind: 'run', label: 'Start the console', command: 'npm start', server: true, index: 1 }];

const todos = { now: { text: 'Waiting on your answer', at: now - 5 * MIN, state: 'do/waiting/human' }, reviewsForYou: [], unseen: 2, items: [
  item({ id: 'form:ask-14:0', kind: 'question', section: 'you', owner: 'you', title: 'Approve the Autonomy screens?', createdBy: 'system:asks', messageId: 'ask-14', mayDecide: true, open: true, wait: true,
    form, body: 'The Autonomy page, rebuilt from your notes: one switch per rule, limits beside it.', attachments: evidence,
    dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/status/form%3Aask-14%3A0/dismiss' } }),
  item({ id: 'pg', section: 'you', owner: 'you', title: 'Add the redirect URI in Google Cloud', body: 'In **APIs → Credentials**, add `https://tavya.io/oauth/callback`.' }),
  item({ id: 'answers-1', section: 'answers', title: 'Can a teammate approve instead of me?', unseen: true, body: 'Yes: anyone who holds the same authority.' }),
  item({ id: 'w1', title: 'Autonomy settings page', status: 'blocked', note: 'Waits on your answer', waitsOn: 'form:ask-14:0' }),
  item({ id: 'w2', title: 'Apps: several accounts per app', status: 'working' }),
  item({ id: 'w3', title: 'Read the current Settings code', status: 'done', done: true, seenAt: now - 30 * MIN }),
] };
const messages = [
  { id: 'm0', role: 'user', text: 'Rebuild the Autonomy settings page from my notes, and let Apps hold several accounts.', ts: now - 120 * MIN },
  { id: 'a3', role: 'agent', text: 'Read the Settings code; the Autonomy page now has one switch per rule. Screens next.', ts: now - 70 * MIN },
  { id: 'ask-14', role: 'agent', text: askText, ts: now - 5 * MIN, asks: true, attachments: evidence },
];

// The Review variant: the same task waiting in Review, its review info under Needs you.
const reviewTodos = { now: { text: '', at: now, state: '' }, reviewsForYou: ['t2'], unseen: 0, items: [
  item({ id: 'review:t2', kind: 'review', section: 'you', owner: 'you', title: 'Review and confirm', createdBy: 'system:asks', mayDecide: true, open: true, requestId: 't2', attachments: reviewEvidence }),
  item({ id: 'w1', title: 'Apps: several accounts per app', status: 'done', done: true, unseen: true }),
] };

(async () => {
  const browser = await launch();
  // Render the evidence screens into the out dir (and serve them as the saved copies).
  const files = {};
  {
    const p = await browser.newPage();
    for (const [name, s] of Object.entries(SCREENS)) {
      await p.setViewportSize({ width: s.w, height: s.h });
      await p.setContent(s.body(false));
      files[name] = await p.screenshot();
    }
    await p.close();
  }
  const project = { id: 'p', organizationId: 'o', name: 'tavya', config: {} };
  const record = (id, num, title, lastView) => ({ id, projectId: 'p', num, title, workflow: 'software-dev', params: { prompt: 'x' }, tags: [], createdAt: now - num * MIN, lastView });
  const tasks = [
    record('t1', 1555, 'Autonomy screens', { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: askText } }),
    record('t2', 1556, 'Apps: several accounts per app', { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }),
    record('t3', 1557, 'Pricing page copy', { stage: 'do', status: 'active' }),
  ];
  const view1 = () => taskView(tasks[0], { num: 1555, stage: 'do', status: 'waiting', branch: 'tavya/t1', targetBranch: 'master', editableParams: [], agents: {}, worldAvailable: true,
    waitingFor: { kind: 'human', detail: askText, audience: ['@creator'] },
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }], messages, todos });
  const view2 = () => taskView(tasks[1], { num: 1556, stage: 'review', status: 'waiting', branch: 'tavya/t2', targetBranch: 'master', editableParams: [], agents: {}, worldAvailable: true,
    reviewInfo: { caption: 'Apps → an app with two accounts', actions: [{ kind: 'open', label: 'Apps · accounts', target: 'shots/apps-accounts.png', artifact: 'review-shots/apps-accounts.png' }, { kind: 'run', label: 'Start the console', command: 'npm start', server: true }] },
    actions: [{ name: 'confirm', kind: 'signal', label: 'Confirm', enabled: true }, { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] }],
    messages: [{ id: 'm0', role: 'user', text: 'Let Apps hold several accounts per app.', ts: now - 90 * MIN },
      { id: 'a2', role: 'agent', text: 'Done: an app lists each account, and a task picks one. Ready for your review.', ts: now - 10 * MIN }], todos: reviewTodos });
  const forMe = { t1: ['escalated'], t2: ['review-requested'] };
  const search = (q) => {
    const mine = /(^|\s)for:me\b/.test(q);
    const listed = tasks.filter((t) => !mine || forMe[t.id]);
    return { tasks: listed, total: listed.length, offset: 0, limit: 200, tags: [], projects: [{ id: 'p', name: 'tavya', slug: 'tavya', organizationId: 'o' }],
      ...(mine ? { reasons: Object.fromEntries(listed.map((t) => [t.id, forMe[t.id]])) } : {}), mine: forMe };
  };
  const opened = (target) => ({ kind: 'open', url: `/evidence/${path.basename(target)}`, external: false, name: path.basename(target),
    mediaType: target.endsWith('.png') ? 'image/png' : 'text/markdown', artifact: `review-${target}` });
  const api = (p, req, url) => {
    if (p === '/api/tasks/t1') return view1();
    if (p === '/api/tasks/t2') return view2();
    if (p === '/api/tasks/t1/status') return todos;
    if (p === '/api/tasks/t2/status') return reviewTodos;
    if (p === '/api/organizations/o/search' || p === '/api/search' && url.searchParams.get('countBy') !== 'project') return search(url.searchParams.get('q') || '');
    if (p === '/api/search') return { total: 2, counts: { p: 2 }, organizations: { o: 2 } };
    if (p === '/api/inbox') return [];
    const att = p.match(/^\/api\/tasks\/(t\d)\/(?:status\/[^/]+\/attachment|review-action)$/);
    if (att) {
      const body = req.postDataJSON() || {};
      const list = att[1] === 't1' ? evidence : view2().reviewInfo.actions;
      const action = body.target ? list.find((a) => a.target === body.target) : list[Number(body.index)];
      return opened(action?.target || 'shots/autonomy-desktop.png');
    }
    if (p.endsWith('/events')) return { events: [], turns: [] };
    if (p.endsWith('/widgets') || p.endsWith('/resources')) return [];
    if (p.endsWith('/merge-eligibility')) return {};
  };

  const sizes = [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]];
  for (const [name, viewport] of sizes) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport, deviceScaleFactor: 2, ...(name === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
    await fakeConsole(context, { project, tasks, schema: [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }], api });
    await context.route('http://console.test/evidence/**', (route) => {
      const file = path.basename(new URL(route.request().url()).pathname);
      return files[file] ? route.fulfill({ body: files[file], contentType: 'image/png' }) : route.fulfill({ body: '# Design notes\n\nOne switch per rule.', contentType: 'text/markdown' });
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error('page:', error.message));
    const settle = async () => { await page.waitForTimeout(900); };
    // A page the console is itself navigating may abort the first try.
    const go = async (url) => { try { await page.goto(url); } catch { await page.waitForTimeout(300); await page.goto(url); } };

    // 1. The task page: the asking message (conversation) and, on desktop, the rail's card.
    await go('http://console.test/org/tavya/tasks/1555');
    await page.locator('.msg-evidence').first().waitFor();
    await settle();
    await page.screenshot({ path: path.join(out, `${name}-task-page.png`) });
    if (name === 'desktop') {
      const card = page.locator('#task-status');
      if (await card.count()) await card.screenshot({ path: path.join(out, `${name}-status-card.png`) });
      // Clicking a thumbnail opens the viewer on it, ← → through the others.
      await page.locator('#task-status .ask-evidence .status-att-thumb').first().click();
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(out, `${name}-viewer.png`) });
      await page.keyboard.press('Escape');
    }
    // 2. The Status tab (on a phone, the way to the card).
    await go('http://console.test/org/tavya/tasks/1555/status');
    await page.locator('.todo-ov-evidence, .todo-ov-item .ask-evidence').first().waitFor();
    await settle();
    await page.screenshot({ path: path.join(out, `${name}-status-tab.png`) });
    // 3. For you: the row carries the ask's evidence, and the Review's.
    await go('http://console.test/org?q=for%3Ame');
    await page.locator('.row-evidence').first().waitFor({ timeout: 8000 }).catch(() => console.error('no row evidence'));
    await settle();
    await page.screenshot({ path: path.join(out, `${name}-for-you.png`) });
    // 4. The Review under Needs you.
    // (A phone has no rail: its Review is the Status tab's foot, as before.)
    await go(`http://console.test/org/tavya/tasks/1556${name === 'phone' ? '/status' : ''}`);
    await page.locator('.alldone-evidence, [data-todo-id="review:t2"], .status-foot').first().waitFor({ timeout: 8000 }).catch(() => console.error('no review evidence'));
    await settle();
    await page.screenshot({ path: path.join(out, `${name}-review.png`) });
    await context.close();
  }
  await browser.close();
  console.log(`screens in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
