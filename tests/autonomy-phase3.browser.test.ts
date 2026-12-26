// Autonomy phase 3 in the shipped console (wiki features/autonomy § What agents
// did as you, § Stop all, § Burst brake), in a real Chromium against a hosted
// gateway: Profile → Autonomy shows Stop all at its top, the Burst brake switch,
// a task the brake paused with Let it go on, and "What agents did as you" with
// its filters, paging and Undo (an agent's settings change undone; an app send
// honestly not undoable). Stop all shows one banner on every page and Resume
// in the pane. With KARMAX_SHOTS=<dir>: each screen at 1280 and 390 pixels.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Locator, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import type { Action } from '../src/platform/autonomy/decide.js';

const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';
let browser: Browser, g: HostedGateway;
beforeAll(async () => { browser = await launchChromium(); g = await hostedGateway(); }, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

/** With KARMAX_SHOTS: `name`-desktop (1280 px) and `name`-phone (390 px) of what `target` finds. */
async function shotBoth(page: Page, name: string, target: () => Locator | Page, options: { tall?: boolean } = {}) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const before = page.viewportSize();
  for (const [suffix, width, height] of [['desktop', 1280, 900], ['phone', 390, 844]] as const) {
    await page.setViewportSize({ width, height: options.tall ? 1900 : height });
    await page.waitForTimeout(500);
    await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 20_000 }).catch(() => {});
    await target().screenshot({ path: path.join(SHOTS, `${name}-${suffix}.png`) });
  }
  if (before) await page.setViewportSize(before);
}

it('Profile → Autonomy: Stop all, the burst brake and its card, What agents did as you with Undo', async () => {
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.71', viewport: { width: 1280, height: 900 } });
  await signIn(context, g.url, 'ada@example.test', PASSWORD);
  const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Launch' });
  const task = async (title: string) => {
    const created = await g.store.createTask({ projectId: project.id, title, workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: user.id }, params: { prompt: title } });
    await g.store.numberTask(created.id);
    return (await g.store.getTask(created.id))!;
  };
  const notes = await task('Post the launch notes'), beta = await task('Email the beta list');
  const autonomy = g.gateway.autonomy;
  const actor = (taskId: string) => ({ taskId, personUserId: user.id, organizationId: organization.id, projectId: project.id, principal: `task:${taskId}` });
  const decide = (taskId: string, action: Action) => autonomy.decide(actor(taskId), action);

  // What two tasks did as Ada: a post, a payment-free send with recipients, a file shared; an ask and a read (not logged).
  expect((await decide(notes.id, { surface: 'browser', row: 'act', kind: 'post', place: { kind: 'site', key: 'x.com' }, what: 'Post “We launched!”', outward: true })).verdict).toBe('allow');
  expect((await decide(notes.id, { surface: 'app', row: 'act', kind: 'send', place: { kind: 'app', key: 'slack' }, what: 'Send “Launch is live” to #general', outward: true })).verdict).toBe('allow');
  expect((await decide(notes.id, { surface: 'browser', row: 'read', kind: 'open', place: { kind: 'site', key: 'news.example' }, what: 'Use news.example', outward: false })).verdict).toBe('allow');
  expect((await decide(notes.id, { surface: 'spend', row: 'money', what: 'Pay $12 for ads', amount: { minor: 1200, currency: 'usd' }, outward: true })).verdict).toBe('ask');
  // The second task writes to many new people in a burst: the brake asks Ada once.
  let tripped: Awaited<ReturnType<typeof decide>> | undefined;
  for (let n = 1; n <= 12 && !tripped; n++) {
    const verdict = await decide(beta.id, { surface: 'app', row: 'act', kind: 'send', place: { kind: 'app', key: 'gmail' }, what: `Email the beta invite`,
      recipients: [`tester${2 * n}@example.test`, `tester${2 * n + 1}@example.test`], outward: true });
    if (verdict.verdict !== 'allow') tripped = verdict;
  }
  expect(tripped).toMatchObject({ verdict: 'ask', cause: 'brake' });
  // An agent of the first task tightened Ada's Act (logged, undoable).
  await autonomy.deps.tables.change({ kind: 'user', id: user.id }, (settings) => { settings.cells.act = 'ask'; },
    { by: `task-agent:${notes.id}:do`, via: 'api', mayLoosen: false });
  await autonomy.deps.actions!.flush();

  await page.goto(`${g.url}/profile#autonomy`);
  const pane = page.locator('.settings-pane[data-pane="autonomy"]');

  await step('the pane: Stop all at its top, the brake switch on, the paused task, the log', async () => {
    await pane.locator('[data-autonomy-stop="stop"]').waitFor();
    expect(await pane.locator('[data-autonomy-stop="stop"]').innerText()).toMatch(/Stop all/);
    expect(await pane.locator('[data-autonomy-stop="stop"]').getAttribute('title')).toBeTruthy();
    const brake = pane.locator('[data-autonomy-brake]');
    expect(await brake.isChecked()).toBe(true);
    const paused = pane.locator(`[data-autonomy-release="${beta.id}"]`);
    await paused.waitFor();
    const log = pane.locator('.autonomy-log-row');
    await expect.poll(() => log.count()).toBeGreaterThanOrEqual(4);
    const text = await pane.locator('.autonomy-log').innerText();
    expect(text).toContain('Post “We launched!”');
    expect(text).toContain('Act: Ask me');
    expect(text).not.toContain('Use news.example');
    expect(text).not.toContain('Pay $12 for ads');
    // Undo only where there is a way back; elsewhere a dash that says why.
    expect(await pane.locator('.autonomy-log-row:has-text("Act: Ask me") [data-action-undo]').count()).toBe(1);
    const post = pane.locator('.autonomy-log-row:has-text("We launched")');
    expect(await post.locator('[data-action-undo]').count()).toBe(0);
    expect(await post.locator('.autonomy-no-undo').getAttribute('title')).toMatch(/can’t be undone/i);
    await shotBoth(page, 'autonomy-pane', () => pane, { tall: true });
  });

  await step('the log’s filters: one task, one surface', async () => {
    await pane.locator('[data-log-filter="task"]').selectOption(notes.id);
    await expect.poll(async () => (await pane.locator('.autonomy-log').innerText()).includes('Email the beta invite')).toBe(false);
    expect(await pane.locator('.autonomy-log').innerText()).toContain('We launched');
    await pane.locator('[data-log-filter="surface"]').selectOption('browser');
    await expect.poll(() => pane.locator('.autonomy-log-row').count()).toBe(1);
    await pane.locator('[data-log-filter="surface"]').selectOption('');
    await pane.locator('[data-log-filter="task"]').selectOption('');
    await expect.poll(() => pane.locator('.autonomy-log-row').count()).toBeGreaterThanOrEqual(4);
  });

  await step('Undo of the agent’s settings change', async () => {
    await pane.locator('.autonomy-log-row:has-text("Act: Ask me") [data-action-undo]').click();
    await expect.poll(async () => (await consoleRequest(context, g.url, 'GET', '/api/user/autonomy')).table.act).toBe('do');
    await pane.locator('.autonomy-log-row:has-text("Act: Ask me") .chip:has-text("Undone")').waitFor();
  });

  await step('the brake’s card, on the task it paused', async () => {
    if (SHOTS) {
      await page.setViewportSize({ width: 1280, height: 900 });
      for (const [suffix, width] of [['desktop', 1280], ['phone', 390]] as const) {
        await page.setViewportSize({ width, height: 520 });
        await page.waitForTimeout(400);
        await pane.locator('.autonomy-paused').first().screenshot({ path: path.join(SHOTS!, `brake-paused-${suffix}.png`) });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    const card = tripped!.verdict === 'ask' ? tripped!.asked!.card : '';
    // Home (For you): the card, one for the spike, answered by the person in one click.
    const home = await context.newPage();
    await home.goto(`${g.url}/`);
    const ask = home.locator(`:is([data-ask-card="${card}"], [data-ask]):has-text("go on acting as you")`).first();
    await ask.waitFor().catch(async (error) => { throw new Error(`${error.message}\nHome: ${(await home.locator('.task-row').allInnerTexts()).join(' | ')}`); });
    if (SHOTS) {
      await home.screenshot({ path: path.join(SHOTS, 'brake-card-home-desktop.png') });
      await home.setViewportSize({ width: 390, height: 844 });
      await home.waitForTimeout(400);
      await home.screenshot({ path: path.join(SHOTS, 'brake-card-home-phone.png') });
    }
    await home.close();
    const cards = await consoleRequest(context, g.url, 'GET', `/api/tasks/${beta.id}/elicitations`);
    const list = Array.isArray(cards) ? cards : cards.elicitations;
    expect(list.filter((c: any) => c.source.kind === 'autonomy').map((c: any) => c.id)).toEqual([card]);
  });

  await step('Stop all: one banner, Resume in the pane; every agent blocked meanwhile', async () => {
    await pane.locator('[data-autonomy-stop="stop"]').click();
    await pane.locator('[data-autonomy-stop="resume"]').waitFor();
    await page.locator('.stopped-banner').waitFor();
    expect((await decide(notes.id, { surface: 'app', row: 'act', kind: 'send', place: { kind: 'app', key: 'slack' }, what: 'Send', outward: true }))).toMatchObject({ verdict: 'block', cause: 'stopped' });
    expect((await consoleRequest(context, g.url, 'GET', '/api/user/autonomy')).stopped).toMatchObject({ by: `user:${user.id}` });
    await shotBoth(page, 'autonomy-stopped', () => page);
    await pane.locator('[data-autonomy-stop="resume"]').click();
    await pane.locator('[data-autonomy-stop="stop"]').waitFor();
    await page.locator('.stopped-banner').waitFor({ state: 'detached' });
    expect((await consoleRequest(context, g.url, 'GET', '/api/user/autonomy')).stopped).toBeNull();
  });

  await step('Let it go on: the paused task acts again', async () => {
    await pane.locator(`[data-autonomy-release="${beta.id}"]`).click();
    await pane.locator(`[data-autonomy-release="${beta.id}"]`).waitFor({ state: 'detached' });
    expect((await decide(beta.id, { surface: 'app', row: 'act', kind: 'send', place: { kind: 'app', key: 'gmail' }, what: 'Email', outward: true })).verdict).toBe('allow');
  });

  await step('the brake switch: off, then on again', async () => {
    await pane.locator('[data-autonomy-brake]').uncheck();
    await expect.poll(async () => (await consoleRequest(context, g.url, 'GET', '/api/user/autonomy')).burstBrake).toBe(false);
    await pane.locator('[data-autonomy-brake]').check();
    await expect.poll(async () => (await consoleRequest(context, g.url, 'GET', '/api/user/autonomy')).burstBrake).toBe(true);
  });
  expect(errors).toEqual([]);
  await context.close();
}, 180_000);
