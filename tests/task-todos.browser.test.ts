import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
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
 * A task's to-do card against the real gateway, API and store (wiki
 * features/task-todos): what the agent adds shows in the rail, a person ticks
 * and adds items there, another tab sees it without a reload, and once the
 * list is done and the Review waits on them, the card's Confirm PR is the
 * Review's own Confirm signal.
 */
it('ticks, adds and confirms from the to-do card through the real API, live in a second tab', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-todos-'));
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
    messages: [{ id: 'm0', role: 'user', text: 'Ship the release', ts: 1 }, { id: 'a1', role: 'agent', text: 'Working on it.', ts: 2 }] } as any;
  await store.saveView(task.id, { ...base, stage: 'do', status: 'active', updatedAt: 10,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }] });
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  await api.addTodo(agent, task.id, { id: 'notes', text: 'Write the release notes' });
  await api.addTodo(agent, task.id, { id: 'tag', text: 'Tag the release' });
  const bus = new KarmaxBus();
  store.onEventRecorded((event) => bus.emit(event));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus,
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'to-do test' } });
  const running = await gateway.listen(await findFreePortFrom(48985));
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const other = await context.newPage();
    const errors: string[] = [];
    for (const p of [page, other]) p.on('pageerror', (error) => errors.push(error.message));
    const url = `${running.url}/personal/release/tasks/${task.num}`;
    await page.goto(url);
    await other.goto(url);
    const card = page.locator('#task-todos');
    await card.locator('.todo-text', { hasText: 'Tag the release' }).waitFor();
    expect(await card.locator('.todo-group[data-owner="agent"] .todo-text').allInnerTexts()).toEqual(['Write the release notes', 'Tag the release']);

    // A person ticks one: saved, and the other tab follows without a reload.
    await card.locator('[data-todo-tick="notes"]').click();
    await expect.poll(async () => (await api.listTodos(agent, task.id)).items.find((entry) => entry.id === 'notes')?.doneBy).toMatch(/^user:/);
    await other.locator('#task-todos #todo-done-toggle', { hasText: '1 done' }).waitFor();

    // …and adds one of their own, for the agent.
    await card.locator('#todo-plus').click();
    await card.locator('#todo-new').fill('Announce it on the blog');
    await card.locator('#todo-new').press('Enter');
    await expect.poll(async () => (await api.listTodos(agent, task.id)).items.map((entry) => entry.title)).toContain('Announce it on the blog');
    await other.locator('#task-todos .todo-text', { hasText: 'Announce it on the blog' }).waitFor();
    // The agent hears both on its next turn, quietly.
    expect(await api.takeTodoNotice(task.id)).toMatch(/ticked off "Write the release notes"[\s\S]*added "Announce it on the blog"/);
    expect(signals).toEqual([]);

    // The agent finishes and opens its PR; the Review waits on this person.
    for (const entry of (await api.listTodos(agent, task.id)).items) await api.updateTodo(agent, task.id, entry.id, { done: true });
    await store.saveView(task.id, { ...base, stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] }, updatedAt: 20,
      actions: [{ name: 'confirm', kind: 'signal', label: 'Confirm PR', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }] });
    await page.reload();
    const confirm = card.locator('#todo-confirm');
    await confirm.waitFor();
    expect(await confirm.innerText()).toBe('Confirm PR');
    const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'task-todos-confirm.png') });
    await confirm.click();
    await expect.poll(() => signals.map((signal) => signal.name)).toEqual(['confirm']);
    expect(await page.locator('.toast').first().textContent()).toContain('Confirmed');
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
