// Screenshots of the Status card's Artifacts and of evidence on an ask (wiki
// features/task-status § Artifacts, § Evidence on an ask): the task's review
// info at the top of its card (one row of thumbnails on the rail, large tiles
// in the Status tab, seen ones folded), an agent's question carrying the
// screenshots it asks a person to decide on, a Review under Needs you pointing
// at the artifacts, For you rows. The console is loaded from web/ with a
// scripted /api (tests/helpers/fake-console.cjs), at 1280×800 and 390 px.
//
//   node design/ask-evidence/shoot.cjs [out-dir] [prefix]
// Run from a checkout of master with the same script for the "before" shots.
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'shots'));
const prefix = process.argv[3] || '';
fs.mkdirSync(out, { recursive: true });
const MIN = 60_000, DAY = 24 * 60 * MIN, now = Date.now();

// The evidence itself: made-up screens, rendered once and served as the saved copies.
const SCREENS = {
  'autonomy-desktop.png': [1280, 800, 'Autonomy', false, false], 'autonomy-phone.png': [390, 844, 'Autonomy', true, false],
  'autonomy-limits.png': [1280, 800, 'Spending limits', false, true], 'apps-accounts.png': [1280, 800, 'Apps · accounts', false, true],
  'apps-picker.png': [1280, 800, 'Choose an account', false, false], 'apps-phone.png': [390, 844, 'Apps', true, true],
  'pricing.png': [1280, 800, 'Pricing', false, true],
};
function page(title, phone, table) {
  const bg = '#f7f6f3', ink = '#1d1c1a', line = '#e3e0d9', accent = '#c2410c';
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
const run = (label, command) => ({ kind: 'run', label, command, server: true });
// A task's review info, and its artifacts as the card lists them (one read-only item each).
// "before-" shots run on master, which has no artifact items: leave them out there.
const artifactItems = (actions, seen) => prefix.startsWith('before') ? [] : actions.map((action, index) => item({ id: `artifact:${index}${action.label.replace(/\W/g, '').slice(0, 6)}`, kind: 'artifact', section: 'artifacts',
  title: action.label, action: { ...action, index }, createdBy: 'system:artifacts', ...(seen ? { seenAt: now - 30 * MIN } : { unseen: true }) }));

// #1555: a question with its own evidence, in a task that also keeps artifacts.
const evidence = [shot('shots/autonomy-desktop.png', 'Autonomy · desktop'), shot('shots/autonomy-phone.png', 'Autonomy · phone'),
  shot('shots/autonomy-limits.png', 'Spending limits'), { kind: 'open', label: 'Design notes', target: 'docs/autonomy.md', artifact: 'review-docs/autonomy.md' }];
const form = '{"label": "Approve the Autonomy screens?", "options": ["Approve", "Needs changes"]}';
const askText = 'The Autonomy page, rebuilt from your notes: one switch per rule, limits beside it.\n\n```form\n' + form + '\n```';
const info1 = { caption: 'Settings → Autonomy: one switch per rule', actions: [shot('shots/autonomy-desktop.png', 'Autonomy'), shot('shots/autonomy-limits.png', 'Limits'), run('Start the console', 'npm start')] };
const todos1 = { now: { text: 'Waiting on your answer', at: now - 5 * MIN, state: 'do/waiting/human' }, reviewsForYou: [], unseen: 4, items: [
  ...artifactItems(info1.actions),
  item({ id: 'form:ask-14:0', kind: 'question', section: 'you', owner: 'you', title: 'Approve the Autonomy screens?', createdBy: 'system:asks', messageId: 'ask-14', mayDecide: true, open: true, wait: true,
    form, body: 'The Autonomy page, rebuilt from your notes: one switch per rule, limits beside it.', attachments: evidence,
    dismiss: 'not-now', dismissRoute: { method: 'POST', path: '/api/tasks/t1/status/form%3Aask-14%3A0/dismiss' } }),
  item({ id: 'pg', section: 'you', owner: 'you', title: 'Add the redirect URI in Google Cloud', body: 'In **APIs → Credentials**, add `https://tavya.io/oauth/callback`.' }),
  item({ id: 'answers-1', section: 'answers', title: 'Can a teammate approve instead of me?', unseen: true, body: 'Yes: anyone who holds the same authority.' }),
  item({ id: 'w1', title: 'Autonomy settings page', status: 'blocked', note: 'Waits on your answer', waitsOn: 'form:ask-14:0' }),
  item({ id: 'w2', title: 'Apps: several accounts per app', status: 'working' }),
  item({ id: 'w3', title: 'Read the current Settings code', status: 'done', done: true, seenAt: now - 30 * MIN }),
] };
const messages1 = [
  { id: 'm0', role: 'user', text: 'Rebuild the Autonomy settings page from my notes, and let Apps hold several accounts.', ts: now - 120 * MIN },
  { id: 'a3', role: 'agent', text: 'Read the Settings code; the Autonomy page now has one switch per rule. Screens next.', ts: now - 70 * MIN },
  { id: 'ask-14', role: 'agent', text: askText, ts: now - 5 * MIN, asks: true, attachments: evidence },
];

// #1556: in Review, a step of the person's still open: the Review item points at the artifacts.
const info2 = { caption: 'Apps → an app with two accounts; a task picks one', actions: [shot('shots/apps-accounts.png', 'Apps · accounts'), shot('shots/apps-picker.png', 'Account picker'),
  shot('shots/apps-phone.png', 'Phone'), { kind: 'open', label: 'Test report', target: 'reports/apps.html', artifact: 'review-reports/apps.html' }, run('Start the console', 'npm start')] };
const todos2 = { now: { text: '', at: now, state: '' }, reviewsForYou: ['t2'], unseen: 5, items: [
  ...artifactItems(info2.actions),
  item({ id: 'gh', section: 'you', owner: 'you', title: 'Allow the GitHub app on the new org', body: 'In **GitHub → Settings → Applications**, approve tavya.' }),
  item({ id: 'review:t2', kind: 'review', section: 'you', owner: 'you', title: 'Review and finish', createdBy: 'system:asks', mayDecide: true, open: true, requestId: 't2' }),
  item({ id: 'w1', title: 'Apps: several accounts per app', status: 'done', done: true, unseen: true }),
] };
// #1540: finished; its artifacts new to this reader.
const info4 = { caption: 'Pricing page: three plans, yearly toggle', actions: [shot('shots/pricing.png', 'Pricing'), shot('shots/autonomy-phone.png', 'Phone'), { kind: 'open', label: 'https://tavya.io/pricing', target: 'https://tavya.io/pricing' }] };
const todos4 = { now: { text: '', at: now, state: '' }, reviewsForYou: [], unseen: 3, items: [
  ...artifactItems(info4.actions),
  item({ id: 'w1', title: 'Pricing page copy', status: 'done', done: true, seenAt: now - DAY }),
  item({ id: 'w2', title: 'Yearly toggle', status: 'done', done: true, seenAt: now - DAY }),
] };
// #1541: the same finished task with every artifact seen: they fold.
const todos6 = { ...todos4, unseen: 0, items: [...artifactItems(info4.actions, true), ...todos4.items.filter((i) => i.section !== 'artifacts')] };

(async () => {
  const browser = await launch();
  const files = {};
  {
    const p = await browser.newPage();
    for (const [name, [w, h, title, phone, table]] of Object.entries(SCREENS)) {
      await p.setViewportSize({ width: w, height: h });
      await p.setContent(page(title, phone, table));
      files[name] = await p.screenshot();
    }
    await p.close();
  }
  const project = { id: 'p', organizationId: 'o', name: 'tavya', config: {} };
  const record = (id, num, title, lastView) => ({ id, projectId: 'p', num, title, workflow: 'software-dev', params: { prompt: 'x' }, tags: [], createdAt: now - num * MIN, lastView });
  const tasks = [
    record('t1', 1555, 'Autonomy screens', { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: askText } }),
    record('t2', 1556, 'Apps: several accounts per app', { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }),
    record('t4', 1540, 'Pricing page', { stage: 'done', status: 'done' }),
    record('t6', 1541, 'Pricing page (all seen)', { stage: 'done', status: 'done' }),
  ];
  const cards = { t1: todos1, t2: todos2, t4: todos4, t6: todos6 };
  for (const card of Object.values(cards)) card.unseen = card.items.filter((it) => it.unseen).length;
  const fresh = JSON.parse(JSON.stringify(cards));
  const reset = () => Object.keys(cards).forEach((id) => { cards[id] = JSON.parse(JSON.stringify(fresh[id])); });
  const followUp = { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] };
  const base = (t, extra) => taskView(t, { num: t.num, branch: `tavya/${t.id}`, targetBranch: 'master', editableParams: [], agents: {}, worldAvailable: true, ...extra });
  const done = (t, info) => base(t, { stage: 'done', status: 'done', reviewInfo: info, actions: [followUp], todos: cards[t.id],
    messages: [{ id: 'm0', role: 'user', text: 'Write the pricing page.', ts: now - 3 * DAY }, { id: 'a1', role: 'agent', text: 'Landed: three plans and a yearly toggle.', ts: now - 2 * DAY }] });
  const views = {
    t1: () => base(tasks[0], { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: askText, audience: ['@creator'] }, reviewInfo: info1, actions: [followUp], messages: messages1, todos: cards.t1 }),
    t2: () => base(tasks[1], { stage: 'review', status: 'waiting', reviewInfo: info2, todos: cards.t2,
      actions: [{ name: 'confirm', kind: 'signal', label: 'Finish', tip: 'End the task', enabled: true }, followUp],
      messages: [{ id: 'm0', role: 'user', text: 'Let Apps hold several accounts per app.', ts: now - 90 * MIN },
        { id: 'a2', role: 'agent', text: 'Done: an app lists each account, and a task picks one. Ready for your review.', ts: now - 10 * MIN }] }),
    t4: () => done(tasks[2], info4),
    t6: () => done(tasks[3], info4),
  };
  const infos = { t1: info1, t2: info2, t4: info4, t6: info4 };
  const forMe = { t1: ['escalated'], t2: ['review-requested'] };
  const search = (q) => {
    const mine = /(^|\s)for:me\b/.test(q);
    const listed = tasks.filter((t) => !mine || forMe[t.id]);
    return { tasks: listed, total: listed.length, offset: 0, limit: 200, tags: [], projects: [{ id: 'p', name: 'tavya', slug: 'tavya', organizationId: 'o' }],
      ...(mine ? { reasons: Object.fromEntries(listed.map((t) => [t.id, forMe[t.id]])) } : {}), mine: forMe };
  };
  const opened = (target) => /^https?:/.test(target) ? { kind: 'open', url: target, external: true }
    : { kind: 'open', url: `/evidence/${path.basename(target)}`, external: false, name: path.basename(target),
      mediaType: target.endsWith('.png') ? 'image/png' : target.endsWith('.html') ? 'text/html' : 'text/markdown', artifact: `review-${target}` };
  const api = (p, req, url) => {
    const id = p.match(/^\/api\/tasks\/(t\d)/)?.[1];
    if (id && p === `/api/tasks/${id}`) return views[id]();
    if (id && p === `/api/tasks/${id}/status`) return cards[id];
    if (id && p === `/api/tasks/${id}/status/seen`) {
      const { ids, seen } = req.postDataJSON();
      for (const it of cards[id].items) if (ids.includes(it.id)) Object.assign(it, seen === false ? { unseen: true, seenAt: undefined } : { unseen: false, updated: false, seenAt: Date.now() });
      cards[id].unseen = cards[id].items.filter((it) => it.unseen).length;
      return cards[id];
    }
    if (p === '/api/organizations/o/search' || p === '/api/search' && url.searchParams.get('countBy') !== 'project') return search(url.searchParams.get('q') || '');
    if (p === '/api/search') return { total: 2, counts: { p: 2 }, organizations: { o: 2 } };
    if (p === '/api/inbox') return [];
    const att = p.match(/^\/api\/tasks\/(t\d)\/(status\/([^/]+)\/attachment|review-action)$/);
    if (att) {
      const body = req.postDataJSON() || {};
      const list = att[2] === 'review-action' ? infos[att[1]].actions : evidence;
      const action = body.target ? list.find((a) => a.target === body.target) : list[Number(body.index)];
      return opened(action?.target || 'shots/autonomy-desktop.png');
    }
    if (p.endsWith('/events')) return { events: [], turns: [] };
    if (p.endsWith('/widgets') || p.endsWith('/resources')) return [];
    if (p.endsWith('/merge-eligibility')) return {};
  };

  const sizes = [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]];
  for (const [size, viewport] of sizes) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport, deviceScaleFactor: 2, ...(size === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
    await fakeConsole(context, { project, tasks, schema: [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }], api });
    await context.route('http://console.test/evidence/**', (route) => {
      const file = path.basename(new URL(route.request().url()).pathname);
      return files[file] ? route.fulfill({ body: files[file], contentType: 'image/png' }) : route.fulfill({ body: '# Notes\n\nOne switch per rule.', contentType: 'text/markdown' });
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error('page:', error.message));
    const go = async (url) => { try { await page.goto(url); } catch { await page.waitForTimeout(300); await page.goto(url); } };
    const snap = async (name, wait) => {
      if (wait) await page.locator(wait).first().waitFor({ timeout: 6000 }).catch(() => console.error(`${prefix}${size}-${name}: no ${wait}`));
      await page.waitForTimeout(900);
      await page.screenshot({ path: path.join(out, `${prefix}${size}-${name}.png`) });
    };
    const task = (num, tab = '') => go(`http://console.test/org/tavya/tasks/${num}${tab}`);
    reset();

    await task(1555); await snap('1-ask-task-page', '.msg-text');
    await task(1555, '/status'); await snap('2-ask-status-tab', '#todo-ov-list li');
    if (size === 'desktop') {
      await task(1555);
      const thumb = page.locator('#task-status [data-todo-id="form:ask-14:0"] .status-att-thumb').first();
      await thumb.waitFor({ timeout: 6000 }).catch(() => console.error('no thumbnail to open'));
      if (await thumb.count()) { await thumb.click(); await page.waitForTimeout(800); await snap('3-viewer'); await page.keyboard.press('Escape'); }
    }
    await go('http://console.test/org?q=for%3Ame'); await snap('4-for-you', '.task-row');
    await task(1556); await snap('5-review-task-page', '.msg-text');
    await task(1556, '/status'); await snap('6-review-status-tab', '#todo-ov-list li');
    await task(1540); await snap('7-finished-task-page', '.msg-text');
    await task(1540, '/status'); await snap('8-finished-status-tab', '#todo-ov-list li');
    await task(1541); await snap('9-all-seen-task-page', '.msg-text');
    await task(1541, '/status'); await snap('10-all-seen-status-tab', '#todo-ov-list li');
    // Marking all as seen from the card folds them (desktop) / from the tab (phone).
    if (await page.locator('[data-status-seen-all="artifacts"]').count() === 0) {
      await task(1540, size === 'phone' ? '/status' : '');
      const all = page.locator('[data-status-seen-all="artifacts"]').first();
      if (await all.count()) { await all.click(); await snap('11-after-mark-all-seen'); }
    }
    await context.close();
  }
  await browser.close();
  console.log(`screens in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
