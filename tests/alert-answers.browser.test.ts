// #1883: the page's own alert (the banner a tavya page shows while it is in sight, standing in for the held ring)
// answers an ask in place, as its notification and list row do. «indike»-org #96's "Let agents use sshoc.eu as you?"
// showed only an open link and ×. Drawn by the real console (web/app.js, web/styles.css) from what the server's
// GET /api/inbox/:id/answers gives (pageAlertAnswers over itemAnswers: the one list, src/domain/ask-answers.ts):
// a grant under its own title, a quick question's options, a code ask's Resend code only, a payment's Deny only;
// and each state of an answer: answering, answered (the task's next ask takes its place, then it goes), already
// answered, and one that didn't go through (a click opens the task). In light and dark, at a desktop's and a phone's width.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/alert-answers.browser.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launchChromium } from './helpers/browser.js';
import { askAlertTitle, itemAnswers } from '../src/domain/ask-answers.js';
import { pageAlertAnswers } from '../src/collaboration/push-delivery.js';
import type { TodoItemView } from '../src/domain/todos.js';

const SHOTS = process.env.KARMAX_SHOTS;
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });

const route = (p: string, body: unknown = {}) => ({ method: 'POST' as const, path: p, body });
const task = (id: string, num: number, title: string) => ({ id, num, title, projectId: 'p' });
// Each inbox row with the Status item its notification answers, as the server holds them.
const ASKS = {
  grant: { row: { id: 'inbox_grant', kind: 'approval-requested', task: task('task_96', 96, 'Why is our Google search visibility so poor?'),
    ask: 'Let agents use sshoc.eu as you?' },
  item: { id: 'credential:vreq_1', kind: 'credential', requestId: 'vreq_1', section: 'you', title: 'Let agents use sshoc.eu as you?', mayDecide: true, open: true,
    actions: [{ label: 'Allow', primary: true, route: route('/api/vault/requests/vreq_1/resolve', { action: 'always' }) },
      { label: 'Deny', route: route('/api/vault/requests/vreq_1/resolve', { action: 'deny' }) }] } },
  quick: { row: { id: 'inbox_quick', kind: 'escalated', task: task('task_44', 44, 'Refresh the landing page'), ask: 'Which hero image?' },
    item: { id: 'form:msg_1:0', kind: 'question', section: 'you', title: 'Which hero image?', mayDecide: true, open: true,
      form: JSON.stringify({ label: 'Which hero image?', options: [{ label: 'Skyline', recommended: true }, 'Workshop', 'Keep it'] }) } },
  code: { row: { id: 'inbox_code', kind: 'escalated', task: task('task_56', 56, 'Verify the Google account'), ask: 'Google texted you a code' },
    item: { id: 'form:msg_2:0', kind: 'question', section: 'you', title: 'Google code', mayDecide: true, open: true,
      form: JSON.stringify({ title: 'Google code', fields: [{ name: 'code', label: 'Code', type: 'code' }] }),
      actions: [{ label: 'Resend code', route: route('/api/tasks/task_56/asks/form%3Amsg_2%3A0/resend') }] } },
  pay: { row: { id: 'inbox_pay', kind: 'approval-requested', task: task('task_31', 31, 'Book the venue for the offsite'), ask: 'Pay Hall & Co. for the deposit' },
    item: { id: 'spend:pay_1', kind: 'spend', requestId: 'pay_1', section: 'you', title: 'Pay Hall & Co. $250.00 for the deposit', mayDecide: true, open: true,
      actions: [{ label: 'Pay', primary: true, route: route('/api/payments/requests/pay_1/approve') }, { label: 'Deny', route: route('/api/payments/requests/pay_1/deny') }] } },
} as const;
type AskName = keyof typeof ASKS;
/** What GET /api/inbox/:id/answers says for each (the server's own functions over the same item). */
const offered = (name: AskName) => {
  const item = ASKS[name].item as unknown as TodoItemView;
  const answers = itemAnswers(ASKS[name].row.task.id, item).map(({ route: _route, ...words }) => words);
  return pageAlertAnswers(answers, item.id, askAlertTitle(item));
};
const inboxRow = (name: AskName) => ({ ...ASKS[name].row, taskId: ASKS[name].row.task.id, organizationId: 'org', urgency: 'critical',
  unread: true, actionable: true, notify: true, createdAt: Date.now() });

/** The console, with the API answered here: `answer` decides what POST /api/inbox/:id/answer says. */
async function openPage(page: Page, theme: 'light' | 'dark', answer: (id: string, body: any) => { status: number; json: unknown } = () => ({ status: 200, json: { outcome: 'answered', label: 'Allow' } })) {
  const calls: Array<{ id: string; body: any }> = [];
  const receipts: any[] = [];
  await page.route('http://alerts.test/**', async (r) => {
    const url = new URL(r.request().url());
    if (url.pathname === '/') return r.fulfill({ contentType: 'text/html', body: `<html data-theme="${theme}"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main id="main"></main></body></html>` });
    if (url.pathname.startsWith('/fonts/')) return r.fulfill({ body: fs.readFileSync(`web${url.pathname}`) });
    const answers = url.pathname.match(/^\/api\/inbox\/([^/]+)\/answers$/);
    if (answers) {
      const name = (Object.keys(ASKS) as AskName[]).find((key) => ASKS[key].row.id === answers[1]);
      return r.fulfill({ json: name ? offered(name) : { answers: [] } });
    }
    const answered = url.pathname.match(/^\/api\/inbox\/([^/]+)\/answer$/);
    if (answered) {
      const body = JSON.parse(r.request().postData() || '{}');
      calls.push({ id: answered[1]!, body });
      const said = answer(answered[1]!, body);
      return r.fulfill({ status: said.status, json: said.json });
    }
    if (url.pathname === '/api/inbox/receipts') { receipts.push(...JSON.parse(r.request().postData() || '{}').receipts); return r.fulfill({ json: { recorded: 1 } }); }
    return r.fulfill({ json: {} });
  });
  await page.goto('http://alerts.test/');
  await page.addStyleTag({ content: fs.readFileSync('web/styles.css', 'utf8') });
  await page.addStyleTag({ content: 'html, body { margin: 0; min-height: 100vh; background: var(--bg); }' });
  for (const file of ['web/totp-qr.js', 'web/markdown.js', 'web/recipients.js']) await page.addScriptTag({ content: fs.readFileSync(file, 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync('web/app.js', 'utf8').replace(/^boot\(\)\.catch\(.*$/m, '') });
  await page.evaluate(() => (globalThis as any).eval(`
    Object.assign(S, { user: { id: 'user' }, projects: [{ id: 'p', organizationId: 'org', name: 'Site', slug: 'site' }], organizationId: 'org', meta: {}, inbox: [] });
    window.__toasts = []; window.__went = [];
    toast = (text) => window.__toasts.push(String(text));
    loadInbox = async () => {};
    go = (route) => window.__went.push(route);
  `));
  return { calls, receipts };
}
const announce = (page: Page, names: AskName[]) => page.evaluate((rows) => (globalThis as any).eval(`
  S.inbox = ${JSON.stringify(rows)};
  announceInbox(S.inbox);
`), names.map(inboxRow));
const banner = (page: Page, name: AskName) => page.locator(`#notification-alerts > .notification-alert[data-id="${ASKS[name].row.id}"]`);
const labels = (page: Page, name: AskName) => banner(page, name).locator('[data-alert-answer]').allInnerTexts();

it('offers what the ask’s notification offers: a grant under its own title, a question’s options, a code ask’s Resend only, a payment’s Deny only', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    const { receipts } = await openPage(page, 'light');
    await announce(page, ['pay', 'code', 'quick', 'grant']);
    await banner(page, 'grant').locator('[data-alert-answer]').first().waitFor();
    await banner(page, 'quick').locator('[data-alert-answer]').first().waitFor();
    await banner(page, 'code').locator('[data-alert-answer]').first().waitFor();
    // A grant: Allow (primary) and Deny, under what it grants; the task under it.
    expect(await labels(page, 'grant')).toEqual(['Allow', 'Deny']);
    expect(await banner(page, 'grant').locator('.notification-open strong').innerText()).toBe('Let agents use sshoc.eu as you?');
    expect(await banner(page, 'grant').locator('.notification-open span').innerText()).toBe('critical · #96 · Why is our Google search visibility so poor?');
    expect(await banner(page, 'grant').locator('.btn.primary').innerText()).toBe('Allow');
    // No unlock rule on the page (a phone's browser keeps grants open-only; this is the person's own open page).
    expect(offered('grant').unlock).toBe(true);
    // A quick question: every option.
    expect(await labels(page, 'quick')).toEqual(['Skyline', 'Workshop', 'Keep it']);
    // A code ask: the code needs words, so only its Resend code.
    expect(await labels(page, 'code')).toEqual(['Resend code']);
    expect(await banner(page, 'code').locator('input').count()).toBe(0);
    // A payment: never Pay (the alert cannot say how much, or to whom); Deny moves no money.
    await banner(page, 'pay').locator('[data-alert-answer]').first().waitFor();
    expect(await labels(page, 'pay')).toEqual(['Deny']);
    // Each alert's receipt says how many buttons it put up.
    await expect.poll(() => Object.fromEntries(receipts.filter((r) => r.surface === 'in-app').map((r) => [r.inboxId, r.buttons])))
      .toEqual({ inbox_grant: 2, inbox_quick: 3, inbox_code: 1, inbox_pay: 1 });
    expect(errors).toEqual([]);
  } finally { await page.close(); }
});

it('answering: pressed, the others wait; answered, the task’s next ask takes its place, then it goes; through the notification’s call', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const { calls } = await openPage(page, 'light', () => {
      if (!first) return { status: 200, json: { outcome: 'answered', label: 'Allow' } };
      first = false;
      // The task's next ask (one inbox row stands for both): its notification, with its own answers.
      return { status: 200, json: { outcome: 'answered', label: 'Allow', next: { title: 'Let agents use wikimedia.org as you?', body: '#96 · Lend wikimedia.org',
        url: '/site/tasks/96/status', tag: 'tavya:task_96', urgency: 'critical', ask: 'inbox_grant', item: 'credential:vreq_2', unlock: true,
        answers: [{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'deny', label: 'Deny', negative: true }] } } };
    });
    await page.route('http://alerts.test/api/inbox/inbox_grant/answer', async (r) => { await held; await r.fallback(); });
    await announce(page, ['grant']);
    await banner(page, 'grant').locator('[data-alert-answer="allow"]').click();
    // Answering: every button waits.
    await expect.poll(() => banner(page, 'grant').locator('[data-alert-answer]:disabled').count()).toBe(2);
    release();
    await expect.poll(() => banner(page, 'grant').locator('.notification-open strong').innerText()).toBe('Let agents use wikimedia.org as you?');
    expect(calls[0]).toEqual({ id: 'inbox_grant', body: { answer: 'allow', item: 'credential:vreq_1', surface: 'in-app' } });
    expect(await banner(page, 'grant').locator('.notification-open span').innerText()).toBe('critical · #96 · Lend wikimedia.org');
    expect(await page.locator('#notification-alerts > .notification-alert').count()).toBe(1);
    // The next ask's own buttons answer it (named by its own item); then nothing is left, and it goes.
    await banner(page, 'grant').locator('[data-alert-answer="allow"]').click();
    await expect.poll(() => page.locator('#notification-alerts > .notification-alert').count()).toBe(0);
    expect(calls[1]!.body).toEqual({ answer: 'allow', item: 'credential:vreq_2', surface: 'in-app' });
    expect(await page.evaluate(() => (globalThis as any).__toasts)).toEqual(['Allowed', 'Allowed']);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
});

it('answered elsewhere already, it says so and goes; one that didn’t go through says so, and a click opens the task', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, 'light', (id) => id === 'inbox_quick' ? { status: 200, json: { outcome: 'already' } }
      : { status: 409, json: { outcome: 'changed', error: 'This ask changed: open it to answer.' } });
    await announce(page, ['quick', 'grant']);
    await banner(page, 'quick').locator('[data-alert-answer="o0"]').click();
    await expect.poll(() => banner(page, 'quick').locator('.notification-answered').innerText()).toBe('Already answered');
    await expect.poll(() => banner(page, 'quick').count(), { timeout: 8_000 }).toBe(0);

    await banner(page, 'grant').locator('[data-alert-answer="deny"]').click();
    await expect.poll(() => banner(page, 'grant').locator('.notification-answered.warn').innerText()).toBe('Didn’t go through');
    expect(await banner(page, 'grant').locator('[data-alert-answer]').count()).toBe(0);
    // It stays, and its click opens the task, where it can be answered.
    await banner(page, 'grant').locator('.notification-open').click();
    expect(await page.evaluate(() => (globalThis as any).__went)).toEqual([expect.stringContaining('/tasks/96')]);
  } finally { await page.close(); }
});

it('screens: the grant’s alert with Allow and Deny, light and dark, desktop and phone', async () => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    for (const [name, viewport, mobile] of [['desktop', { width: 1280, height: 260 }, false], ['phone', { width: 390, height: 260 }, true]] as const) {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
      const page = await context.newPage();
      try {
        await openPage(page, theme);
        await announce(page, ['grant']);
        await banner(page, 'grant').locator('[data-alert-answer]').first().waitFor();
        await page.evaluate(() => (globalThis as any).document.fonts.ready);
        const box = (await page.locator('#notification-alerts').boundingBox())!;
        const clip = mobile ? { x: 0, y: 0, width: viewport.width, height: box.y + box.height + 16 }
          : { x: box.x - 24, y: 0, width: viewport.width - box.x + 24, height: box.y + box.height + 24 };
        await page.screenshot({ path: path.join(SHOTS, `alert-answers-${theme}-${name}.png`), clip });
      } finally { await context.close(); }
    }
  }
});
