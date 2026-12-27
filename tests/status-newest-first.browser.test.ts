import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Locator } from 'playwright';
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
 * The Status card reads newest first (wiki features/task-status § Order),
 * against the real gateway, API and store, on a card the size of the CEO's
 * (105 items): the agent rewrites its oldest answer and it comes to the top
 * of Answers, in the rail's card and in the Status tab, live; saying an item
 * again unchanged moves nothing; an item the person had marked seen, edited,
 * stays in its fold (seen holds), tagged Updated, at the top of the fold.
 * KARMAX_SCREENSHOT_DIR=<dir> writes the card before and after.
 */
it('an edited old item comes to the top of its section; a no-op edit leaves it where it is (real gateway, 105 items)', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-newest-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Company');
  await seedProfiles(store, 'mock');
  const client = { workflow: { getHandle: () => ({ query: async () => undefined, signal: async () => {} }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
  const task = await store.createTask({ projectId: project.id, title: 'Run the company', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Run the company', 'agent:do': { provider: 'mock' } } });
  const view = { taskId: task.id, title: task.title, workflow: 'software-dev', branch: `tavya/${task.id}`, targetBranch: 'main', state: {},
    messages: [{ id: 'm0', role: 'user', text: 'Run the company', ts: 1 }], stage: 'do', status: 'active', updatedAt: 10,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] } as any;
  await store.saveView(task.id, view);
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
  const answer = (i: number) => ({ id: `a${i}`, title: `Question ${i}`, section: 'answers', body: `Answer ${i}.` });
  for (let i = 0; i < 40; i++) { await api.addTodo(agent, task.id, answer(i)); await tick(); }
  for (let i = 0; i < 25; i++) await api.addTodo(agent, task.id, { id: `i${i}`, title: `Note ${i}`, section: 'info', ...(i % 3 ? { group: i % 3 === 1 ? 'Design' : 'Trade-offs' } : {}) });
  for (let i = 0; i < 33; i++) await api.addTodo(agent, task.id, { id: `w${i}`, title: `Work ${i}`, status: i < 3 ? 'working' : i < 26 ? 'done' : 'todo' });
  await api.addTodo(agent, task.id, { id: 'dns', title: 'Add the DNS record', section: 'you', body: 'At your registrar.' });
  // The card's own items stop at 100; what the task asks people comes on top of them (as on the CEO's card).
  const form = (title: string) => `\`\`\`form\n${JSON.stringify({ title, fields: [{ name: 'x', label: title }] })}\n\`\`\``;
  const asked = Date.parse('2026-12-20T00:00:00Z');
  await store.saveView(task.id, { ...view, messages: [{ id: 'm0', role: 'user', text: 'Run the company', ts: asked },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `q${i}`, role: 'agent', text: form(`Decision ${i}?`), ts: asked + (i + 1) * 1000 }))] } as any);
  expect((await api.listTodos(agent, task.id)).items).toHaveLength(105);
  const bus = new KarmaxBus();
  store.onEventRecorded((event) => bus.emit(event));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus,
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'newest-first test' } });
  const running = await gateway.listen(await findFreePortFrom(49385));
  // The agent writes as update_status does: through the gateway, with its own token (an open console hears of it).
  const say = async (method: 'POST' | 'PATCH', item: Record<string, unknown>) => {
    const res = await fetch(`${running.url}/api/tasks/${task.id}/status${method === 'PATCH' ? `/${item.id}` : ''}`, { method,
      headers: { authorization: `Bearer ${agent}`, 'content-type': 'application/json' },
      body: JSON.stringify(method === 'PATCH' ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'id')) : item) });
    expect(res.status).toBeLessThan(300);
  };
  const browser = await chromium.launch({ headless: true });
  const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${running.url}/personal/company/tasks/${task.num}`);
    const card = page.locator('#task-status');
    const answers = card.locator('.status-sec[data-section="answers"] > .todo-list:not(.todo-done-list) .todo-text');
    const titles = (where: Locator) => where.allInnerTexts();
    await answers.first().waitFor();
    // Newest first: the last answer written is on top, the first at the bottom.
    const first = await titles(answers);
    expect(first).toHaveLength(40);
    expect(first[0]).toBe('Question 39');
    expect(first.at(-1)).toBe('Question 0');
    // What the task asks is newest first too, above the steps.
    expect((await card.locator('.status-sec[data-section="you"] .todo-text').allInnerTexts()).slice(0, 3)).toEqual(['Decision 5?', 'Decision 4?', 'Decision 3?']);
    // The card draws the server's order (what update_status returns to agents).
    const served = (await api.listTodos(agent, task.id)).items.filter((item) => item.section === 'answers').map((item) => item.title);
    expect(first).toEqual(served);
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'newest-first-before.png') });

    // The person marks one answer seen: it folds under "1 seen" and keeps its place in the order.
    await card.locator('[data-status-seen="a20"]').click();
    await card.locator('[data-status-fold="seen:answers"]', { hasText: '1 seen' }).waitFor();
    const seen = first.filter((title) => title !== 'Question 20');
    await expect.poll(() => titles(answers)).toEqual(seen);

    // The agent rewrites its oldest answer: on top, live, without a reload.
    await say('POST', { ...answer(0), body: 'Answer 0, revised: the facts changed.' });
    await expect.poll(() => titles(answers)).toEqual(['Question 0', ...seen.filter((title) => title !== 'Question 0')]);
    const edited = await titles(answers);

    // Said again unchanged (as an agent restating its card does): nothing moves, however long we look —
    // a real change elsewhere proves the card was read again since.
    await say('POST', answer(10));
    await say('PATCH', { id: 'w30', status: 'working' });
    await card.locator('.status-sec[data-section="work"] .todo-text').first().filter({ hasText: 'Work 30' }).waitFor();
    expect(await titles(answers)).toEqual(edited);

    // The seen answer, edited: still seen (folded), tagged Updated, at the top of its fold.
    await tick();
    await say('POST', { ...answer(20), body: 'Answer 20, revised.' });
    await say('POST', { ...answer(5), body: 'Answer 5, revised.' });
    await expect.poll(() => titles(answers)).toEqual(['Question 5', ...edited.filter((title) => title !== 'Question 5')]);
    await card.locator('[data-status-fold="seen:answers"]').click();
    const fold = card.locator('.status-sec[data-section="answers"] .todo-done-list .todo-item');
    await fold.first().waitFor();
    expect(await fold.first().locator('.todo-text').innerText()).toBe('Question 20');
    expect(await fold.first().innerText()).toContain('Updated');
    if (screenshots) await page.locator('#tp-rail').screenshot({ path: path.join(screenshots, 'newest-first-after.png') });

    // The Status tab reads the same order.
    await card.locator('#todo-expand').click();
    const tab = page.locator('#status-tab .todo-ov-item[data-section="answers"]:not(.done) .todo-ov-title');
    await tab.first().waitFor();
    expect((await tab.allInnerTexts()).slice(0, 3)).toEqual(['Question 5', 'Question 0', 'Question 39']);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'newest-first-tab.png') });
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
