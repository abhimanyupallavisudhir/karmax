// A large task's page, end to end on the real gateway (pramana#335: a page
// blank for minutes before it drew). The page is never blank: its shell shows
// before the console's script has even arrived, says when it is slow or could
// not load, with Try again; a task draws its header, message box and newest
// messages without reading the whole conversation, and earlier ones as the
// reader scrolls up; and each load reports how long it took to draw.
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, BrowserContext, Request } from 'playwright';
import type { Message, TaskView } from '../src/domain/types.js';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
let fixture: Promise<{ taskId: string; num: number }> | undefined;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

// The shape of pramana#335: 54 messages of about 200 KB of Markdown (math,
// code, tables), 29 turns of steps with their output.
const MESSAGES = 54;
function answer(i: number): string {
  const para = `The estimate for case ${i} follows from $\\sum_{k=1}^{n} k^2 = \\frac{n(n+1)(2n+1)}{6}$ and the bound below. `.repeat(12);
  return [`## Result ${i}`, para, '```ts', ...Array.from({ length: 40 }, (_, l) => `const value${l} = compute(${i}, ${l}); // step ${l}`), '```',
    '| case | value | note |', '|---|---|---|', ...Array.from({ length: 20 }, (_, r) => `| ${r} | ${r * i} | checked |`), para].join('\n');
}
function largeTask(owner: { organization: { id: string } }, context: Parameters<typeof consoleRequest>[0]) {
  return fixture ??= (async () => {
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${owner.organization.id}/projects`, { name: 'Pramana' });
    const task = await g.store.createTask({ projectId: project.id, title: 'A long-running analysis', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'Question 0' } });
    await g.store.numberTask(task.id);
    const T0 = Date.now() - 2 * 86_400_000;
    const messages = Array.from({ length: MESSAGES }, (_, i): Message => (i % 2
      ? { id: `a${i}`, role: 'agent', text: answer(i), ts: T0 + i * 3_600_000 }
      : { id: `m${i}`, role: 'user', text: `Question ${i}: ${'please look at the next case and say what changed. '.repeat(20)}`, ts: T0 + i * 3_600_000 }) as Message);
    expect(messages.reduce((sum, m) => sum + m.text.length, 0)).toBeGreaterThan(150_000);
    await g.store.saveView(task.id, { taskId: task.id, title: 'A long-running analysis', workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human' }, messages, transcripts: [{ role: 'do', label: 'Do agent', messages }],
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 } as TaskView);
    for (let turn = 0; turn < 29; turn++) {
      const ts = T0 + (2 * turn + 1) * 3_600_000 - 1_800_000;
      const event = (id: string, at: number, phase: string, extra: Record<string, unknown> = {}) => g.store.appendEvent({ type: 'agent.activity', taskId: task.id, ts: at,
        payload: { id, kind: 'command', phase, title: `step ${id}`, role: 'do', attempt: 1, turnId: `t${turn}`, ...extra } });
      await event('turn', ts, 'started', { kind: 'turn', title: 'Agent started working' });
      for (let s = 0; s < 40; s++) await event(`s${s}`, ts + s * 1000, 'completed', { detail: `output of step ${s}\n`.repeat(30) });
      await event('turn', ts + 60_000, 'completed', { kind: 'turn', title: 'Agent finished' });
    }
    return { taskId: task.id, num: (await g.store.getTask(task.id))!.num! };
  })();
}

/** A load is counted only in a browser a person uses, not one a script drives
 *  (navigator.webdriver, as under Playwright): these tests count theirs. */
const asAPerson = (context: BrowserContext) =>
  context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }));

it('draws a large task’s header, message box and newest messages first, and earlier ones as the reader scrolls up', async () => {
  const owner = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.81', viewport: { width: 1440, height: 900 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    await asAPerson(context);
    const { taskId, num } = await largeTask(owner, context);
    const sizes = new Map<string, number>();
    page.on('response', async (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith(`/api/tasks/${taskId}`)) sizes.set(url.pathname + url.search, (await response.body().catch(() => Buffer.alloc(0))).length);
    });
    const timings = page.waitForRequest((request) => request.url().endsWith('/api/console/timings') && request.method() === 'POST');
    const rows = () => page.locator('#ck-thread [data-conversation-key^="message:"]').count();

    await step('the header, message box and newest message draw from a window of the conversation', async () => {
      await page.goto(`${g.url}/acme/pramana/tasks/${num}`);
      await page.locator('.task-page .tp-head').waitFor();
      await page.locator('.task-page .followup-box').waitFor();
      await page.locator('#ck-thread [data-conversation-key="message:a53"]').waitFor();
      const viewRead = [...sizes.keys()].find((read) => read.startsWith(`/api/tasks/${taskId}?messages=`));
      expect(viewRead).toBe(`/api/tasks/${taskId}?messages=100&chars=40000`);
      // A window of about 40,000 characters, not the 200 KB of all 54.
      expect(sizes.get(viewRead!)!).toBeLessThan(80_000);
      const drawn = await rows();
      expect(drawn).toBeGreaterThan(0);
      expect(drawn).toBeLessThan(MESSAGES);
      expect((await page.locator('#ck-thread [data-earlier-messages]').innerText()).trim()).toBe(`${MESSAGES - drawn} earlier messages`);
      // The attempts read is each attempt as a row: no conversation in it.
      await expect.poll(() => [...sizes.keys()].some((read) => read.endsWith('/attempts'))).toBe(true);
      expect(sizes.get(`/api/tasks/${taskId}/attempts`)!).toBeLessThan(20_000);
      if (shots) await page.screenshot({ path: path.join(shots, 'task-page-large.png') });
    });

    await step('the load says how long it took to draw', async () => {
      const body = (await timings as Request).postDataJSON() as { phases: Record<string, number>; failed?: string; left?: string };
      expect(Object.keys(body.phases).sort()).toEqual(['conversation', 'shell', 'task']);
      expect(body.phases.shell).toBeLessThanOrEqual(body.phases.task!);
      expect(body.failed ?? body.left).toBeUndefined();
    });

    await step('scrolling up reads the earlier messages, a window at a time, until there are none', async () => {
      const before = await rows();
      const thread = page.locator('#ck-thread');
      for (let i = 0; i < 20 && await rows() < MESSAGES; i++) {
        await thread.hover();
        await page.mouse.wheel(0, -50_000);
        await page.waitForTimeout(150);
      }
      await expect.poll(rows, { timeout: 15_000 }).toBe(MESSAGES);
      expect(before).toBeLessThan(MESSAGES);
      expect([...sizes.keys()].some((read) => /\/transcript\?role=do&before=\d+&limit=\d+&chars=120000/.test(read))).toBe(true);
      expect(await page.locator('#ck-thread [data-conversation-key="message:m0"]').count()).toBe(1);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 180_000);

it('is never blank: the shell shows before the console’s script arrives, and says when it is slow', async () => {
  const { page, step, context } = await openConsole(browser, { ip: '192.0.2.82', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const reports: string[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/api/console/timings')) reports.push(request.url()); });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/app\.js(\?|$)/, async (route) => { await held; await route.continue(); });
    await step('the boot shell is up at once', async () => {
      await page.goto(`${g.url}/acme/pramana`, { waitUntil: 'commit' });
      await page.locator('#boot-shell').waitFor({ state: 'visible', timeout: 3000 });
      expect(await page.locator('#app').evaluate((app) => app.childNodes.length)).toBe(0);
      expect(await page.locator('#boot-note').isHidden()).toBe(true);
    });
    await step('after 10 s it says it is still loading, with Try again', async () => {
      await page.locator('#boot-note').waitFor({ state: 'visible', timeout: 15_000 });
      expect(await page.locator('#boot-note-title').innerText()).toBe('Still loading…');
      expect(await page.locator('#boot-retry').isVisible()).toBe(true);
      if (shots) await page.screenshot({ path: path.join(shots, 'boot-slow-phone.png') });
    });
    await step('and gives way to the console once it draws', async () => {
      release();
      await page.locator('.rail, .sidebar').first().waitFor();
      await expect.poll(() => page.locator('#boot-shell').count()).toBe(0); // gone, not only hidden
      await expect.poll(() => page.locator('#boot-shell, [role="status"][aria-busy="true"]').count()).toBe(0);
      // A browser a script drives (navigator.webdriver) is no one waiting: no load counted.
      await page.waitForTimeout(500);
      expect(reports).toEqual([]);
    });
  } finally {
    await context.close();
  }
}, 60_000);

it('says it could not load when the console’s script fails even after reloading, with Try again, and counts it', async () => {
  const { page, step, context } = await openConsole(browser, { ip: '192.0.2.83', viewport: { width: 1440, height: 900 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    await asAPerson(context);
    const reports: unknown[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/api/console/timings')) reports.push(request.postDataJSON()); });
    await page.route(/\/app\.js(\?|$)/, (route) => route.abort());
    await step('one reload, then Couldn’t load', async () => {
      await page.goto(`${g.url}/acme/pramana`);
      await page.locator('#boot-shell[data-state="failed"]').waitFor({ timeout: 15_000 });
      expect(await page.locator('#boot-note-title').innerText()).toBe('Couldn’t load');
      expect(await page.locator('#boot-retry').isVisible()).toBe(true);
      await expect.poll(() => reports).toEqual([{ phases: { shell: expect.any(Number) }, failed: 'shell' }]);
      if (shots) await page.screenshot({ path: path.join(shots, 'boot-failed-laptop.png') });
    });
    await step('Try again loads it once the script is there', async () => {
      await page.unroute(/\/app\.js(\?|$)/);
      await page.locator('#boot-retry').click();
      await page.locator('.rail, .sidebar').first().waitFor();
      await expect.poll(() => page.locator('#boot-shell').count()).toBe(0);
    });
  } finally {
    await context.close();
  }
}, 60_000);

it('says a task is still loading, then that it couldn’t, each with Try again', async () => {
  const owner = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' }).catch(() => null);
  const { page, step, context } = await openConsole(browser, { ip: '192.0.2.84', viewport: { width: 1440, height: 900 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const { taskId, num } = await largeTask(owner!, context);
    const view = new RegExp(`/api/tasks/${taskId}\\?messages=`);
    let mode: 'slow' | 'fail' | 'pass' = 'slow';
    await page.route(view, async (route) => {
      if (mode === 'slow') { await new Promise((resolve) => setTimeout(resolve, 9_500)); return route.continue().catch(() => {}); }
      if (mode === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database unavailable' }) });
      return route.continue();
    });
    await step('a slow read says so after 8 s, the page around it already drawn', async () => {
      await page.goto(`${g.url}/acme/pramana/tasks/${num}`);
      await page.locator('.rail, .sidebar').first().waitFor();
      await page.getByText('Still loading…').waitFor({ timeout: 12_000 });
      expect(await page.locator('#task-load-retry').isVisible()).toBe(true);
    });
    await step('a failed read says so, with Try again that loads it', async () => {
      mode = 'fail';
      await page.locator('#task-load-retry').click();
      await page.getByText('Couldn’t load this task').waitFor({ timeout: 12_000 });
      mode = 'pass';
      await page.locator('#task-load-retry').click();
      await page.locator('.task-page .tp-head').waitFor();
      await page.locator('#ck-thread [data-conversation-key="message:a53"]').waitFor();
    });
  } finally {
    await context.close();
  }
}, 90_000);
