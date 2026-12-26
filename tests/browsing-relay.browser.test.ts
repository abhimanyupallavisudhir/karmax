import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchChromium, openConsole, signIn } from './helpers/browser.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { startRelay } from '../src/relay/tunnel.mjs';
import { flushRelayLog } from '../src/platform/relays.js';

/** Profile → Personal → My computer (wiki features/browsing-relay): whether a
 * computer of yours carries agents' browsing now, whose tasks it serves, and
 * the log of which task reached which host — with a real relay signed in as
 * the CLI is. */
let f: AppGrantFixture;
let browser: Browser;
let relay: ReturnType<typeof startRelay> | undefined;
beforeAll(async () => {
  f = await appGrantFixture();
  browser = await launchChromium();
});
afterAll(async () => { relay?.stop(); await browser?.close(); await f?.g.close(); });

it('shows the relay online, its log by host and task, and saves who it serves', async () => {
  const { access_token: token } = await f.deviceLogin({}, 'laptop');
  const url = new URL('/ws/relay', f.g.url);
  url.protocol = 'ws:';
  relay = startRelay({ url: url.href, headers: async () => ({ authorization: `Bearer ${token}` }), label: 'Ada’s MacBook', version: 'desktop 1.0.1' });
  await expect.poll(() => relay!.status().status, { timeout: 10_000 }).toBe('online');
  const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Compare flight prices', workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '' }, createdBy: { kind: 'user', userId: f.user.id } });
  const now = Date.now();
  await flushRelayLog(f.g.store, [
    { owner: f.user.id, taskId: task.id, taskNum: task.num!, projectId: f.site.id, organizationId: f.organization.id, host: 'www.united.com', connections: 14, bytes: 3_400_000, first: now - 60_000, last: now - 5_000 },
    { owner: f.user.id, taskId: task.id, taskNum: task.num!, projectId: f.site.id, organizationId: f.organization.id, host: 'www.delta.com', connections: 9, bytes: 1_250_000, first: now - 50_000, last: now - 20_000 },
    { owner: f.user.id, taskId: task.id, taskNum: task.num!, projectId: f.site.id, organizationId: f.organization.id, host: 'router.example', connections: 0, bytes: 0, refused: 1, first: now - 40_000, last: now - 40_000 },
  ], now);

  const console = await openConsole(browser, { ip: '192.0.2.83', viewport: { width: 1200, height: 900 } });
  const { page } = console;
  await signIn(console.context, f.g.url, f.user.email, f.password);
  await page.goto(`${f.g.url}/profile#devices`);
  const section = page.locator('#profile-personal [data-personal="relay"]');
  await console.step('says the relay is on, and which computer', async () => {
    await section.locator('.personal-row', { hasText: 'Ada’s MacBook' }).waitFor();
    expect(await section.locator('.relay-dot.on').count()).toBe(1);
  });
  await console.step('lists the hosts tasks reached through it, newest first, with the task', async () => {
    await section.locator('.relay-log summary').click();
    const rows = await section.locator('.relay-log-table tbody tr').allInnerTexts();
    expect(rows.map((row) => row.split('\t')[0])).toEqual(['www.united.com', 'www.delta.com', 'router.example']);
    expect(rows[0]).toContain(`#${task.num}`);
    expect(rows[0]).toContain('3.24 MB');
    expect(rows[2]).toContain('Refused');
  });
  await console.step('keeps its connection history apart from the log', async () => {
    await section.locator('.relay-history summary', { hasText: 'History' }).click();
    const rows = await section.locator('.relay-history-table tbody tr').allInnerTexts();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toContain('Ada’s MacBook');
    expect(rows[0]).toContain('On');
  });
  if (process.env.KARMAX_SCREENSHOT_DIR) await section.screenshot({ path: `${process.env.KARMAX_SCREENSHOT_DIR}/relay-profile.png` });
  await console.step('saves who it serves', async () => {
    await section.locator('select[data-sharing="visibility"]').selectOption('private');
    await expect.poll(async () => (await f.call('GET', '/api/user/relay')).body.sharing.visibility).toBe('private');
  });
  await console.step('says when it is off', async () => {
    relay!.stop();
    await expect.poll(async () => (await f.call('GET', '/api/user/relay')).body.relay.online).toBe(false);
    await page.reload();
    await section.locator('.personal-row', { hasText: 'Turn it on in the tavya app, or run tavya relay' }).waitFor();
  });
  await console.context.close();
}, 90_000);
