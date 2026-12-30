// Screenshots of the Review action under its new name, Finish (task #1870,
// wiki features/task-status § Words): a task in Review with a pull request and
// Finish's tooltip open, a report-only task in Review, For you rows with the
// inline Finish, and the "Finished by …" line of a finished task — in light and
// dark, at a desktop's (1280 px) and a phone's (390 px) width. The console is
// the real one (web/), its /api scripted (tests/helpers/fake-console.cjs).
//
// A desktop tooltip is the browser's own (a `title`), which a page screenshot
// never shows: the desktop shots run a headed Chromium under Xvfb and capture
// the screen. On a phone the tip opens on tap (the ⓘ beside Finish): a toast.
//
//   xvfb-run -a -s "-screen 0 1280x900x24" node design/finish-rename/shoot.cjs [out-dir]   # needs xdotool and ImageMagick
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const { fakeConsole, taskView } = require('../../tests/helpers/fake-console.cjs');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'shots'));
fs.mkdirSync(out, { recursive: true });
const MIN = 60_000, now = Date.now();
const project = { id: 'p', organizationId: 'o', name: 'tavya', config: {} };
const record = (id, num, title, lastView) => ({ id, projectId: 'p', num, title, workflow: 'software-dev', params: { prompt: 'x' }, tags: [], createdAt: now - num * MIN, lastView });
const item = (over) => ({ section: 'work', owner: 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent',
  createdAt: now - 60 * MIN, updatedAt: now - 60 * MIN, changedAt: now - 60 * MIN, ...over });
const followUp = { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] };
const cancel = { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true };
// What the workflow declares (src/domain/finish-action.ts).
const finish = (tip) => ({ name: 'confirm', kind: 'signal', label: 'Finish', tip, enabled: true });
const pr = (number) => ({ repo: 'karmax', slug: 'acme/karmax', number, url: `https://github.com/acme/karmax/pull/${number}`, state: 'open' });

const tasks = [
  record('t1', 1870, 'Rename Confirm to Finish', { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }),
  record('t2', 1871, 'Why did the nightly export stop?', { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }),
  record('t3', 1868, 'Dark mode for the console', { stage: 'done', status: 'done' }),
];
const reviewItem = (id) => item({ id: `review:${id}`, kind: 'review', section: 'you', owner: 'you', title: 'Review and finish', createdBy: 'system:asks', mayDecide: true, open: true, requestId: id });
const cards = {
  t1: { now: { text: '', at: now, state: '' }, reviewsForYou: ['t1'], unseen: 0, items: [
    reviewItem('t1'),
    item({ id: 'w1', title: 'The Review action reads Finish everywhere', status: 'done', done: true, seenAt: now - 5 * MIN }),
    item({ id: 'w2', title: 'Hover tip on Finish', status: 'done', done: true, seenAt: now - 5 * MIN }),
  ] },
  t2: { now: { text: '', at: now, state: '' }, reviewsForYou: ['t2'], unseen: 0, items: [
    reviewItem('t2'),
    item({ id: 'a1', section: 'answers', title: 'Why did the nightly export stop?', body: 'Its storage token expired on 27 December; renewed, and the export ran.', seenAt: now - 5 * MIN }),
  ] },
  t3: { now: { text: '', at: now, state: '' }, reviewsForYou: [], unseen: 0, items: [
    item({ id: 'w1', title: 'Dark mode for the console', status: 'done', done: true, seenAt: now - 5 * MIN }),
  ] },
};
const tips = { t1: 'Approve and merge the PR', t2: 'End the task' };
// For you: each Review's one-tap answer, as GET /api/tasks/:id/status?answers=1 gives it (src/domain/ask-answers.ts).
const withAnswers = (id) => ({ ...cards[id], items: cards[id].items.map((it) => it.kind === 'review'
  ? { ...it, inlineAnswers: [{ id: 'confirm', label: 'Finish', primary: true, unlock: true, tip: tips[id] }] } : it) });

const base = (t, extra) => taskView(t, { num: t.num, branch: `tavya/${t.id}`, targetBranch: 'master', editableParams: [], agents: {}, worldAvailable: true, todos: cards[t.id], ...extra });
const views = {
  t1: () => base(tasks[0], { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] },
    actions: [finish(tips.t1), followUp, cancel], prs: [pr(1620)],
    checkouts: [{ name: 'karmax', branch: 'tavya/t1', base: 'master', target: 'master', pr: pr(1620) }],
    reviewInfo: { caption: 'Check the Finish button and its tip.', changedFiles: ['web/app.js', 'src/workflows/software-dev.ts'] },
    messages: [{ id: 'm0', role: 'user', text: 'Let\'s change "Confirm" to "Finish" everywhere.', ts: now - 90 * MIN },
      { id: 'a1', role: 'agent', text: 'Done: the Review action is **Finish** everywhere people and agents read it, with a tip saying what it does. PR opened.', ts: now - 8 * MIN }] }),
  t2: () => base(tasks[1], { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] },
    actions: [finish(tips.t2), followUp, cancel], prs: [], reviewInfo: { changedFiles: [] },
    messages: [{ id: 'm0', role: 'user', text: 'Why did the nightly export stop?', ts: now - 50 * MIN },
      { id: 'a1', role: 'agent', text: 'Its storage token expired on 27 December. I renewed it and ran the export again: it finished in 4 minutes. Nothing to merge.', ts: now - 6 * MIN }] }),
  t3: () => base(tasks[2], { stage: 'done', status: 'done', actions: [followUp],
    messages: [{ id: 'm0', role: 'user', text: 'Add a dark mode to the console.', ts: now - 3 * 60 * MIN },
      { id: 'a1', role: 'agent', text: 'Ready: the console follows the system theme, and Profile → Preferences picks one.', ts: now - 70 * MIN },
      { id: 'review-note-2', role: 'system', to: [], text: 'Finished by Ada Lovelace.', ts: now - 60 * MIN }] }),
};
const forMe = { t1: ['review-requested'], t2: ['review-requested'] };
const search = (q) => {
  const mine = /(^|\s)for:me\b/.test(q);
  const listed = tasks.filter((t) => !mine || forMe[t.id]);
  return { tasks: listed, total: listed.length, offset: 0, limit: 200, tags: [], projects: [{ id: 'p', name: 'tavya', slug: 'tavya', organizationId: 'o' }],
    ...(mine ? { reasons: Object.fromEntries(listed.map((t) => [t.id, forMe[t.id]])) } : {}), mine: forMe };
};
const api = (p, req, url) => {
  const id = p.match(/^\/api\/tasks\/(t\d)/)?.[1];
  if (id && p === `/api/tasks/${id}`) return views[id]();
  if (id && p === `/api/tasks/${id}/status`) return url.searchParams.get('answers') ? withAnswers(id) : cards[id];
  if (p === '/api/organizations/o/search' || p === '/api/search' && url.searchParams.get('countBy') !== 'project') return search(url.searchParams.get('q') || '');
  if (p === '/api/search') return { total: 2, counts: { p: 2 }, organizations: { o: 2 } };
  if (p === '/api/inbox') return [];
  if (p.endsWith('/events')) return { events: [], turns: [] };
  if (p.endsWith('/widgets') || p.endsWith('/resources')) return [];
  if (p.endsWith('/merge-eligibility')) return {};
};

(async () => {
  const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }];
  // Desktop: headed, so the browser's own tooltip is drawn; the screen is captured with ImageMagick.
  const headed = !!process.env.DISPLAY;
  const desktop = await chromium.launch({ headless: !headed, args: ['--no-sandbox', '--window-position=0,0', '--window-size=1280,900', '--force-device-scale-factor=1'] });
  const mobile = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-shot-'));
  for (const scheme of ['light', 'dark']) {
    for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
      const phone = size === 'phone';
      const context = await (phone ? mobile : desktop).newContext({ serviceWorkers: 'block', viewport, colorScheme: scheme,
        ...(phone ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : { deviceScaleFactor: 1 }) });
      await fakeConsole(context, { project, tasks, schema, api });
      const page = await context.newPage();
      page.on('pageerror', (error) => console.error('page:', error.message));
      const name = (what) => path.join(out, `${scheme}-${size}-${what}.png`);
      const go = async (url, wait) => {
        try { await page.goto(url); } catch { await page.waitForTimeout(300); await page.goto(url); }
        if (wait) await page.locator(wait).first().waitFor({ timeout: 8000 }).catch(() => console.error(`${scheme}-${size}: no ${wait} at ${url}`));
        await page.waitForTimeout(900);
      };
      const snap = (what) => page.screenshot({ path: name(what) });
      // The tip: hovered (desktop, the screen captured with the tooltip) or tapped (phone, its toast).
      const tip = async (what) => {
        const finishButton = page.locator('#tp-foot [data-act="confirm"]').first();
        if (phone) {
          await page.locator('#tp-foot .touch-tip').first().tap();
          await page.waitForTimeout(500);
          return snap(what);
        }
        if (!headed) { await finishButton.hover(); await page.waitForTimeout(300); return snap(what); }
        // The browser draws its tooltip at the screen's pointer, which Playwright's events do not move: move it (xdotool).
        const top = await page.evaluate(() => window.outerHeight - window.innerHeight);
        const box = await finishButton.boundingBox();
        execFileSync('xdotool', ['mousemove', '5', String(top + 5)]);
        await page.waitForTimeout(300);
        execFileSync('xdotool', ['mousemove', String(Math.round(box.x + box.width / 2)), String(Math.round(top + box.y + box.height / 2))]);
        await page.waitForTimeout(2200);
        const raw = path.join(tmp, 'screen.png');
        execFileSync('import', ['-window', 'root', raw]);
        // The page's own area: below the browser's top bar (measured from the window's inner/outer height).
        execFileSync('convert', [raw, '-crop', `1280x800+0+${top}`, '+repage', name(what)]);
      };

      await go('http://console.test/org/tavya/tasks/1870', '#tp-foot [data-act="confirm"]');
      await snap('1-review-with-pr');
      await tip('2-review-with-pr-tip');
      await go('http://console.test/org/tavya/tasks/1871', '#tp-foot [data-act="confirm"]');
      await tip('3-report-only-tip');
      await go('http://console.test/org?q=for%3Ame', '[data-ask-answer="confirm"]');
      await snap('4-for-you');
      await go('http://console.test/org/tavya/tasks/1868', '.msg-text');
      await snap('5-finished-by');
      await context.close();
    }
  }
  await desktop.close();
  await mobile.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`screens in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
