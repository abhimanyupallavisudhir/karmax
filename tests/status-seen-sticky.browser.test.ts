import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Page } from 'playwright';
import { expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';

/**
 * Seen holds through the agent's edits (wiki features/task-status § Seen),
 * through the real gateway, API, store and console. The owner's report
 * (2026-12-15): answers he had marked seen came back every time the agent
 * rewrote them. Now an edited answer stays in the card's "N seen" fold,
 * tagged Updated, and counts as new nowhere, unless the reader replied to it
 * (Re: Status) since: then the agent's next edit is new to them, until they
 * mark it again. On a phone the Status tab shows the same.
 * KARMAX_SCREENSHOT_DIR=<dir> writes the card on a desktop and the tab on a phone.
 */
it('keeps an answer seen when the agent rewrites it, unless the reader replied to it', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-sticky-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Release');
  await seedProfiles(store, 'mock');
  const signals: Array<{ name: string; payload: any }> = [];
  const client = { workflow: { getHandle: () => ({ query: async () => undefined,
    signal: async (name: string, payload: unknown) => { signals.push({ name, payload }); } }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
  const task = await store.createTask({ projectId: project.id, title: 'Ship the release', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Ship the release', 'agent:do': { provider: 'mock' } } });
  const base = { taskId: task.id, title: task.title, workflow: 'software-dev', branch: `tavya/${task.id}`, targetBranch: 'main', state: {},
    messages: [{ id: 'm0', role: 'user', text: 'Ship the release', ts: 1 }, { id: 'a1', role: 'agent', text: 'Working on it.', ts: Date.now() + 60_000 }] } as any;
  await store.saveView(task.id, { ...base, stage: 'do', status: 'active', updatedAt: 10,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }] });
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  await api.addTodo(agent, task.id, { id: 'notes', title: 'Write the release notes', status: 'working' });
  await api.addTodo(agent, task.id, { id: 'domain', title: 'Which domain does it ship on?', section: 'answers', body: 'Lands after CI.' });
  await api.addTodo(agent, task.id, { id: 'date', title: 'When does it ship?', section: 'answers', body: 'Friday, if CI passes.' });
  const bus = new KarmaxBus();
  store.onEventRecorded((event) => bus.emit(event));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus,
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'status sticky test' } });
  const running = await gateway.listen(await findFreePortFrom(49185));
  const browser = await chromium.launch({ headless: true });
  const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
  const rewrite = async (id: string, body: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const item = (await api.listTodos(agent, task.id)).items.find((entry) => entry.id === id)!;
    await api.addTodo(agent, task.id, { id, title: item.title, body });
  };
  const errors: string[] = [];
  const open = async (page: Page) => {
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${running.url}/personal/release/tasks/${task.num}`);
  };
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    await open(page);
    const card = page.locator('#task-status');
    await card.locator('.todo-text', { hasText: 'When does it ship?' }).waitFor();
    expect(await card.locator('.status-new').innerText()).toBe('2');

    // The owner marks both answers seen (the card's ✓: what he calls dismissing them).
    await card.locator('[data-status-seen="domain"]').click();
    await card.locator('[data-status-seen="date"]').click();
    await card.locator('[data-status-fold="seen:answers"]', { hasText: '2 seen' }).waitFor();
    expect(await card.locator('.status-new').count()).toBe(0);

    // He replies to one of them from the card (under "2 seen").
    await card.locator('[data-status-fold="seen:answers"]').click();
    await card.locator('[data-todo-id="date"]').hover();
    await card.locator('[data-status-reply="date"]').click();
    await card.locator('[data-todo-id="date"] .status-reply-box textarea').fill('Can it ship Thursday?');
    await card.locator('[data-status-reply-send="date"]').click();
    await expect.poll(() => signals.filter((signal) => signal.name === 'followUp').map((signal) => signal.payload?.text))
      .toEqual([expect.stringMatching(/^> Re: Status · answers · date — When does it ship\?\n[\s\S]*Can it ship Thursday\?$/)]);

    // The agent rewrites both, as their facts change.
    await rewrite('domain', 'Live on **release.example.com**.');
    await rewrite('date', 'Thursday: CI passed.');
    await page.reload();
    await card.locator('.todo-text', { hasText: 'When does it ship?' }).waitFor();

    // The one he only marked stays seen, folded and tagged Updated; the one he replied to is new again.
    expect(await card.locator('.status-new').innerText()).toBe('1');
    expect(await card.locator('.status-sec[data-section="answers"] > .todo-list:not(.todo-done-list) .todo-text').allInnerTexts()).toEqual(['When does it ship?']);
    expect(await card.locator('[data-todo-id="date"] .status-tag.updated').innerText()).toBe('Updated');
    await card.locator('[data-status-fold="seen:answers"]', { hasText: '1 seen' }).click();
    const domain = card.locator('.todo-done-list [data-todo-id="domain"]');
    await domain.waitFor();
    expect(await domain.locator('.status-tag.updated').innerText()).toBe('Updated');
    expect(await domain.getAttribute('class')).toContain('done');
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'status-updated-desktop.png') });

    // ✓ on the folded one clears its Updated tag; ✓ on the replied one ends following.
    await domain.locator('[data-status-seen="domain"]').click();
    await expect.poll(() => card.locator('[data-todo-id="domain"] .status-tag.updated').count()).toBe(0);
    await card.locator('[data-status-seen="date"]').click();
    await card.locator('[data-status-fold="seen:answers"]', { hasText: '2 seen' }).waitFor();
    await rewrite('date', 'Shipped Thursday.');
    await page.reload();
    await card.locator('[data-status-fold="seen:answers"]', { hasText: '2 seen' }).waitFor();
    expect(await card.locator('.status-new').count()).toBe(0);

    // On a phone: the bar opens the Status tab, where the edited answer sits under "seen", tagged Updated.
    const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const phone = await phoneContext.newPage();
    await open(phone);
    await phone.locator('#status-peek').click();
    await phone.locator('#tp-body[data-tab="status"]').waitFor();
    const tab = phone.locator('#status-tab');
    await tab.locator('[data-status-fold="seen:answers"]').click();
    await tab.locator('.todo-ov-item[data-todo-id="date"] .status-tag.updated').waitFor();
    if (screenshots) await phone.screenshot({ path: path.join(screenshots, 'status-updated-phone.png') });
    // No ✕ on open work: it shows while it is open.
    expect(await tab.locator('[data-todo-dismiss="notes"]').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
