// #1852: a list row answers its asks in place — a Review with its Artifacts and
// Confirm, two requests, a Needs-you step, a quick question — drawn by the real
// console (web/app.js, web/styles.css) from Status items whose answers the
// server's one list gives (src/domain/ask-answers.ts), in light and dark, at a
// desktop's and a phone's width.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/row-answers-shots.browser.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launchChromium } from './helpers/browser.js';
import { itemAnswers, type AskAnswer } from '../src/domain/ask-answers.js';

const SHOTS = process.env.KARMAX_SHOTS;
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });

const route = (p: string, body: unknown = {}) => ({ method: 'POST' as const, path: p, body });
const IMAGE = fs.readFileSync(path.resolve('web/social-card.png'));
const TASKS = [
  { id: 'task_review', num: 1852, title: 'Answer asks straight from notifications', kinds: ['review-requested'],
    view: { stage: 'review', status: 'waiting', waitingFor: { kind: 'review' } },
    items: [
      { id: 'artifact:rows', section: 'artifacts', title: 'Rows', action: { kind: 'open', label: 'Rows', target: 'shots/rows.png', artifact: 'a1' } },
      { id: 'artifact:push', section: 'artifacts', title: 'Notification', action: { kind: 'open', label: 'Notification', target: 'shots/push.png', artifact: 'a2' } },
      { id: 'artifact:report', section: 'artifacts', title: 'Report', action: { kind: 'open', label: 'Inline answers', target: 'reports/inline-answers.md' } },
      { id: 'review:task_review', kind: 'review', requestId: 'task_review', section: 'you', title: 'Review and confirm', mayDecide: true, open: true },
    ] },
  { id: 'task_two', num: 1731, title: 'Book the venue for the offsite', kinds: ['approval-requested'],
    view: { stage: 'do', status: 'waiting', waitingFor: { kind: 'human' }, pendingDecisions: 2 },
    items: [
      { id: 'spend:pay_1', kind: 'spend', requestId: 'pay_1', section: 'you', title: 'Pay Hall & Co. for the deposit', body: 'The venue holds the date until Friday.', mayDecide: true, open: true,
        actions: [{ label: 'Pay', primary: true, route: route('/api/payments/requests/pay_1/approve') }, { label: 'Deny', route: route('/api/payments/requests/pay_1/deny') }] },
      { id: 'credential:vreq_1', kind: 'credential', requestId: 'vreq_1', section: 'you', title: 'Use your Hall & Co. login', mayDecide: true, open: true,
        actions: [{ label: 'Allow', primary: true, route: route('/api/vault/requests/vreq_1/resolve', { action: 'task' }) }, { label: 'Deny', route: route('/api/vault/requests/vreq_1/resolve', { action: 'deny' }) }] },
    ] },
  { id: 'task_quick', num: 1744, title: 'Refresh the landing page', kinds: ['escalated'],
    view: { stage: 'do', status: 'waiting', waitingFor: { kind: 'human' } },
    items: [
      { id: 'form:msg_1:0', kind: 'question', section: 'you', title: 'Which hero image?', mayDecide: true, open: true,
        form: JSON.stringify({ label: 'Which hero image?', options: [{ label: 'Skyline', recommended: true }, 'Workshop', 'Keep the current one'] }) },
    ] },
  { id: 'task_step', num: 1688, title: 'Set up the support inbox', kinds: ['needs-you'],
    view: { stage: 'do', status: 'active' }, steps: [{ id: 'mx', title: 'Add the MX record at your DNS host', how: 'At your DNS host, add **MX 10 mx.tavya.io** for support.'}],
    items: [] },
];

async function openList(page: Page, theme: 'light' | 'dark') {
  const answered: string[] = [];
  const items = (task: typeof TASKS[number]) => task.items.map((item: any) => ({ ...item, answers: itemAnswers(task.id, item, { confirm: true }) }));
  await page.route('http://rows.test/**', async (r) => {
    const url = new URL(r.request().url());
    if (url.pathname === '/') return r.fulfill({ contentType: 'text/html', body: `<html data-theme="${theme}"><body><main id="main"></main></body></html>` });
    if (url.pathname.startsWith('/fonts/')) return r.fulfill({ body: fs.readFileSync(`web${url.pathname}`) });
    if (/\.(png|jpe?g)$/.test(url.pathname) || url.pathname.includes('/files/')) return r.fulfill({ contentType: 'image/png', body: IMAGE });
    const status = url.pathname.match(/^\/api\/tasks\/([^/]+)\/status$/);
    if (status) {
      const task = TASKS.find((candidate) => candidate.id === status[1])!;
      return r.fulfill({ json: { items: items(task).map(({ answers, actions: _actions, ...item }) => ({ ...item,
        ...(answers.length ? { inlineAnswers: answers.map(({ route: _route, ...words }: AskAnswer) => words) } : {}) })) } });
    }
    const answer = url.pathname.match(/^\/api\/tasks\/[^/]+\/asks\/([^/]+)\/answer$/);
    if (answer) { answered.push(`${decodeURIComponent(answer[1]!)} ${JSON.parse(r.request().postData() || '{}').answer}`); return r.fulfill({ json: { outcome: 'answered' } }); }
    if (url.pathname === '/api/connections') return r.fulfill({ json: [] });
    return r.fulfill({ json: {} });
  });
  await page.goto('http://rows.test/');
  await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
  await page.addStyleTag({ content: 'body { margin: 0; padding: 20px; background: var(--bg); } #main { max-width: 1040px; margin: 0 auto; }' });
  for (const file of ['web/totp-qr.js', 'web/markdown.js', 'web/recipients.js']) await page.addScriptTag({ content: fs.readFileSync(file, 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '') });
  await page.evaluate((tasks) => (globalThis as any).eval(`
    const tasks = ${JSON.stringify(tasks)}.map((t) => ({ id: t.id, num: t.num, title: t.title, projectId: 'p',
      lastView: { taskId: t.id, updatedAt: 1, ...t.view } }));
    const raw = ${JSON.stringify(tasks)};
    Object.assign(S, { user: { id: 'user' }, projects: [{ id: 'p', organizationId: 'org', name: 'Launch' }], organizationId: 'org', tab: 'tasks', meta: {},
      searchResult: { tasks, mine: Object.fromEntries(raw.map((t) => [t.id, t.kinds])), reasons: Object.fromEntries(raw.map((t) => [t.id, t.kinds])),
        statusSteps: Object.fromEntries(raw.filter((t) => t.steps).map((t) => [t.id, t.steps])) } });
    toast = () => {};
    loadInbox = async () => {};
    refreshTasks = async () => {};
    // The artifacts' saved copies (what a thumbnail shows).
    keptReviewArtifact = () => ({ url: '/shot.png' });
    renderMain = () => { document.getElementById('main').innerHTML = '<div class="task-list">' + tasks.map((t) => taskRow(t)).join('') + '</div>'; wireRowAsks(); };
    renderMain();
  `), TASKS);
  await page.locator('[data-ask="review:task_review"] [data-ask-answer="confirm"]').waitFor();
  await page.locator('[data-ask="form:msg_1:0"] [data-ask-answer="o0"]').waitFor();
  await page.locator('[data-ask="review:task_review"] .status-att-media img').first().waitFor();
  await page.evaluate(() => (globalThis as any).document.fonts.ready);
  return answered;
}

it('draws each ask’s answers on its row: Confirm beside the Review’s artifacts, two requests, a step, a quick question', async () => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    const answered = await openList(page, 'light');
    // The server's answers, as the row shows them: the primary one first and marked.
    const labels = (item: string) => page.locator(`[data-ask="${item}"] [data-ask-answer]`).allInnerTexts();
    expect(await labels('review:task_review')).toEqual(['Confirm']);
    expect(await labels('spend:pay_1')).toEqual(['Pay', 'Deny']);
    expect(await labels('credential:vreq_1')).toEqual(['Allow', 'Deny']);
    expect(await labels('form:msg_1:0')).toEqual(['Skyline', 'Workshop', 'Keep the current one']);
    expect(await page.locator('[data-ask="review:task_review"] .status-att-thumb').count()).toBe(2);
    await expect.poll(() => page.locator('[data-ask="spend:pay_1"] .btn.primary').innerText()).toBe('Pay');
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((t) => (globalThis as any).document.documentElement.setAttribute('data-theme', t), theme);
        for (const [name, width] of [['desktop', 1100], ['phone', 400]] as const) {
          await page.setViewportSize({ width, height: 700 });
          await page.waitForTimeout(100);
          await page.locator('.task-list').screenshot({ path: path.join(SHOTS, `rows-${theme}-${name}.png`) });
        }
      }
      await page.setViewportSize({ width: 1100, height: 700 });
    }
    await page.locator('[data-ask="credential:vreq_1"] [data-ask-answer="deny"]').click();
    await expect.poll(() => answered).toEqual(['credential:vreq_1 deny']);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
});
