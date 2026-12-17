import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { WorkflowNotFoundError } from '@temporalio/client';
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
 * A task whose proposal was confirmed keeps its message box: Continue carries
 * the agent on in a new task (wiki features/continue-after-confirm), and the
 * page follows it there.
 */
it('Continue on a finished task opens the task that carries its agent on', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'continue-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Continue');
  await seedProfiles(store, 'mock');
  const client = { workflow: { getHandle: () => ({ query: async () => undefined, signal: async () => undefined }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
  const source = await store.createTask({ projectId: project.id, title: 'Fix the landing', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'Fix the landing', 'agent:do': { provider: 'mock' } } });
  await store.saveView(source.id, { taskId: source.id, title: source.title, workflow: 'software-dev', stage: 'done', status: 'done',
    branch: `tavya/${source.id}`, targetBranch: 'main', actions: [], state: {}, updatedAt: 3,
    messages: [{ id: 'm0', role: 'user', text: 'Fix the landing', ts: 1 }, { id: 'a1', role: 'agent', text: 'Fixed and landed.', ts: 2 }],
    participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 }] } as any);
  await store.kvSet(`session:${source.id}:do`, 'source-session');
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'continue test' } });
  const running = await gateway.listen(await findFreePortFrom(48955));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${running.url}/personal/continue/tasks/${source.num}`);
    const send = page.locator('.followup-box[data-role="do"] .followup-send');
    await send.waitFor();
    expect((await send.textContent())?.trim()).toBe('Continue');
    expect(await send.getAttribute('title')).toMatch(/^Continue \((Ctrl\+|⌘)↵\): the approved PR lands as it is; the agent carries on in a fork \(a new task that remembers this one\)\.$/);
    await page.locator('.followup-box[data-role="do"] .followup-input').fill('Now make the retry wait visible');
    const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'continue-after-confirm.png') });
    await send.click();
    await expect.poll(async () => (await store.listTasks(project.id)).length, { timeout: 10_000 }).toBe(2);
    const next = (await store.listTasks(project.id)).find((task) => task.id !== source.id)!;
    expect(next.params['agent:do']).toMatchObject({ resumeFrom: { taskId: source.id, role: 'do' } });
    expect(next.title).toBe('Now make the retry wait visible');
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 10_000 }).toBe(`/personal/continue/tasks/${next.num}`);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
  }
}, 60_000);

/**
 * nonvf#3 (2026-12-07): the owner was replying to "Agent 1" in a finished
 * task's shared conversation. The box addressed it to that agent, which did
 * not continue, so the reply went to the closed run and the page showed
 * Temporal's "workflow execution already completed". Now it carries that
 * agent on, and no route answers anyone with the engine's words.
 */
it('on a finished task with several agents, replying to Agent 1 carries Agent 1 on; nothing answers with a closed run’s error', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'continue-agent-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const worlds = new WorldRegistry();
  const project = await store.createProject('Continue');
  await seedProfiles(store, 'mock');
  // Every run here has closed: Temporal answers each signal and update as it does then.
  const closed = (id: string) => { throw new WorkflowNotFoundError('workflow execution already completed', id, 'run-1'); };
  const client = { workflow: { getHandle: (id: string) => ({ query: async () => undefined, describe: async () => ({ status: { name: 'COMPLETED' } }),
    signal: async () => closed(id), executeUpdate: async () => closed(id), result: async () => undefined, terminate: async () => closed(id) }),
  start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
  const view = (taskId: string, title: string, over: Record<string, unknown> = {}) => ({ taskId, title, workflow: 'software-dev',
    stage: 'done', status: 'done', branch: `tavya/${taskId}`, targetBranch: 'main', actions: [], state: {}, updatedAt: 9,
    messages: [{ id: 'm0', role: 'user', text: title, ts: 1 }, { id: 'a1', role: 'agent', author: 'do', text: 'Drafted.', ts: 2 },
      { id: 'u2', role: 'user', text: '@Agent 1 is this proof right?', ts: 3, to: ['agent:agent-1'] },
      { id: 'a3', role: 'agent', author: 'agent-1', text: 'Mostly: lemma 2 overreaches.', ts: 4, to: ['@creator'] }],
    participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 },
      { key: 'agent-1', label: 'Agent 1', role: 'agent', state: 'idle', messages: 1, spec: { provider: 'mock', model: 'helper' } }],
    ...over }) as any;
  const created = async (title: string, over?: Record<string, unknown>) => {
    const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: title, 'agent:do': { provider: 'mock' }, 'agent:agent-1': { provider: 'mock', model: 'helper' } } });
    await store.saveView(task.id, view(task.id, title, over));
    await store.kvSet(`session:${task.id}:agent-1`, 'helper-session');
    return task;
  };
  const source = await created('Review the proof');
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'continue test' } });
  const running = await gateway.listen(await findFreePortFrom(48975));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${running.url}/personal/continue/tasks/${source.num}`);
    const box = page.locator('.followup-box[data-role="do"]');
    const send = box.locator('.followup-send');
    await send.waitFor();
    // Agent 1 spoke last, to its people: the box replies to it (its chip), and Continue carries it on.
    await expect.poll(() => box.locator('.recipient-chip').textContent()).toBe('@Agent 1▾');
    expect(await box.locator('.followup-input').getAttribute('placeholder')).toBe('Reply · @ to call an agent or person · [[ for Memory');
    expect((await send.textContent())?.trim()).toBe('Continue');
    await box.locator('.followup-input').fill('Then fix lemma 2');
    const screenshots = process.env.KARMAX_SCREENSHOT_DIR;
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'continue-agent-1.png') });
    await send.click();
    await expect.poll(async () => (await store.listTasks(project.id)).length, { timeout: 10_000 }).toBe(2);
    const next = (await store.listTasks(project.id)).find((task) => task.id !== source.id)!;
    expect(next.params['agent:do']).toMatchObject({ provider: 'mock', model: 'helper', resumeFrom: { taskId: source.id, role: 'agent-1' } });
    expect(next.title).toBe('Then fix lemma 2');
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 10_000 }).toBe(`/personal/continue/tasks/${next.num}`);
    expect(errors).toEqual([]);

    // Every route that reaches a task's run, on finished tasks: plain words, never a 500.
    const cancelled = await created('Cancelled one', { stage: 'cancelled', status: 'cancelled' });
    const byHand = await created('Done by hand', { state: { manuallyDoneFrom: 'review' } });
    const calls: Array<[string, string, string, unknown]> = [];
    for (const task of [source, cancelled, byHand]) {
      const at = `/api/tasks/${task.id}`;
      calls.push(
        [task.title, 'POST', `${at}/messages`, { text: 'FYI', to: ['@creator'] }],
        [task.title, 'POST', `${at}/messages`, { text: 'Both of you', to: ['agent:do', 'agent:agent-1'] }],
        [task.title, 'POST', `${at}/messages`, { text: 'Join', to: ['agent:agent-2'], agents: { 'agent-2': { provider: 'mock' } } }],
        [task.title, 'POST', `${at}/messages`, { text: 'Plain' }],
        [task.title, 'POST', `${at}/signal`, { signal: 'followUp', text: 'Legacy box', role: 'agent-1' }],
        [task.title, 'POST', `${at}/signal`, { signal: 'retry' }],
        [task.title, 'POST', `${at}/signal`, { signal: 'confirm' }],
        [task.title, 'POST', `${at}/signal`, { signal: 'cancel' }],
        [task.title, 'POST', `${at}/agents/agent-1/stop`, {}],
        [task.title, 'POST', `${at}/target`, { branch: 'other' }],
        [task.title, 'PATCH', `${at}/params`, { params: { 'agent:agent-1': { provider: 'mock', model: 'other' } } }],
        [task.title, 'PATCH', `${at}/authorization`, { profileId: 'developer' }],
      );
    }
    const answers: string[] = [];
    for (const [title, method, url, body] of calls) {
      const response = await page.request.fetch(`${running.url}${url}`, { method, data: body as object });
      const text = await response.text();
      answers.push(`${title} ${method} ${url.replace(/task_\w+/, ':id')} ${response.status()} ${text.slice(0, 160)}`);
    }
    for (const answer of answers) {
      expect(answer).not.toMatch(/already completed|workflow execution|WorkflowNotFound/i);
      expect(answer).not.toMatch(/ 5\d\d /);
    }
    // On the confirmed task a reply to one agent continues it (the main agent's, Agent 1's through
    // an older task's box); one to nobody, or a new agent, says to message one. The cancelled and
    // the hand-finished ones have no Continue: Fork from here.
    expect(answers.filter((answer) => answer.includes('Fork from here'))).toHaveLength(10);
    expect(answers.filter((answer) => answer.includes('message one of its agents to carry on'))).toHaveLength(2);
    expect(answers.filter((answer) => answer.includes('continuedIn'))).toHaveLength(2);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
  }
}, 90_000);
