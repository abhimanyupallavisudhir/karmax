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
 * A task's Status card against the real gateway, API and store (wiki
 * features/task-status): what the agent writes shows in the rail by section,
 * a person ticks, marks seen and adds items there, another tab sees it
 * without a reload, the old /todos routes still answer, and once nothing is
 * open and the Review waits on them, the card's Finish is the Review's own
 * `confirm` signal.
 */
it('ticks, marks seen, adds and confirms from the Status card through the real API, live in a second tab', async () => {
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
    messages: [{ id: 'm0', role: 'user', text: 'Ship the release', ts: 1 }, { id: 'a1', role: 'agent', text: 'Working on it.', ts: Date.now() + 60_000 }] } as any;
  await store.saveView(task.id, { ...base, stage: 'do', status: 'active', updatedAt: 10,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }] });
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  await api.addTodo(agent, task.id, { id: 'notes', text: 'Write the release notes', status: 'working' });
  await api.addTodo(agent, task.id, { id: 'tag', text: 'Tag the release' });
  await api.addTodo(agent, task.id, { id: 'domain', title: 'Which domain does it ship on?', section: 'answers', body: '**release.example.com**' });
  await api.addTodo(agent, task.id, { id: 'dns', title: 'Add the DNS record', section: 'you', body: 'At your registrar: `TXT _verify abc`.' });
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
    const card = page.locator('#task-status');
    await card.locator('.todo-text', { hasText: 'Tag the release' }).waitFor();
    expect(await card.locator('.status-sh > span:first-child').allInnerTexts()).toEqual(['Needs you', 'Answers', "Agent's work"]);
    expect(await card.locator('.status-sec[data-section="work"] .todo-text').allInnerTexts()).toEqual(['Write the release notes', 'Tag the release']);
    expect(await card.locator('.status-sec[data-section="work"] .status-glyph').evaluateAll((els) => els.map((el) => el.getAttribute('title')))).toEqual(['Working', 'Not started']);
    expect(await card.locator('.status-new').innerText()).toBe('1');
    // Each item says which message it came from, and the message links back.
    await page.locator('.msg-status-link').first().waitFor();

    // A person ticks their step: saved, and the other tab follows without a reload.
    await card.locator('[data-todo-tick="dns"]').click();
    await expect.poll(async () => (await api.listTodos(agent, task.id)).items.find((entry) => entry.id === 'dns')?.doneBy).toMatch(/^user:/);
    await other.locator('#task-status [data-status-fold="seen:you"]', { hasText: '1 done' }).waitFor();

    // …marks the answer seen (crossed out, under "1 seen"), for them alone…
    await card.locator('[data-status-seen="domain"]').click();
    await card.locator('[data-status-fold="seen:answers"]', { hasText: '1 seen' }).waitFor();
    expect(await card.locator('.status-new').count()).toBe(0);

    // …and adds one of their own, for the agent, from the Status tab (its address says so).
    await card.locator('#todo-plus').click();
    const pane = page.locator('#status-tab');
    await pane.locator('[data-todo-editor="add"] [data-todo-field="title"]').fill('Announce it on the blog');
    expect(new URL(page.url()).pathname).toBe(`/personal/release/tasks/${task.num}/status`);
    await pane.locator('[data-todo-editor="add"] [data-todo-field="title"]').press('Enter');
    await expect.poll(async () => (await api.listTodos(agent, task.id)).items.map((entry) => entry.title)).toContain('Announce it on the blog');
    await page.locator('[data-tasktab="checkin"]').click();
    await card.waitFor();
    await other.locator('#task-status .todo-text', { hasText: 'Announce it on the blog' }).waitFor();
    // Ticking the last step that waited on them told the agent at once (its "I did it"); the rest is a quiet note on its next turn.
    expect(signals.map((signal) => [signal.name, signal.payload?.text])).toEqual([['followUp', expect.stringMatching(/^Ticked off "Add the DNS record": nothing else on the Status card waits on me/)]]);
    expect(await api.takeTodoNotice(task.id)).toMatch(/added "Announce it on the blog"/);
    signals.length = 0;

    // The old route still answers: /todos is /status.
    const routes = await page.evaluate(async (id) => {
      const status = await (await fetch(`/api/tasks/${id}/status`)).json() as { items: unknown[] };
      const todos = await (await fetch(`/api/tasks/${id}/todos`)).json() as { items: unknown[] };
      return [status.items.length, todos.items.length];
    }, task.id);
    expect(routes[0]).toBe(routes[1]);

    // The agent finishes and opens its PR; the Review waits on this person.
    for (const entry of (await api.listTodos(agent, task.id)).items.filter((item) => item.section === 'work')) await api.updateTodo(agent, task.id, entry.id, { status: 'done' });
    await store.saveView(task.id, { ...base, stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] }, updatedAt: 20,
      actions: [{ name: 'confirm', kind: 'signal', label: 'Finish', tip: 'Approve and merge the PR', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }] });
    await page.reload();
    const confirm = card.locator('#todo-confirm');
    await confirm.waitFor();
    expect(await confirm.innerText()).toBe('Finish');
    expect(await confirm.getAttribute('title')).toBe('Approve and merge the PR');
    const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'task-status-confirm.png') });
    await confirm.click();
    await expect.poll(() => signals.map((signal) => signal.name)).toEqual(['confirm']);
    expect(await page.locator('.toast').first().textContent()).toContain('Finished');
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
