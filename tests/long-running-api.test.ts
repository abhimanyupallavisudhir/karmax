import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { apiOps } from '../src/platform/mcp.js';
import { platformToolHandlers, TOOL_SCHEMAS } from '../src/agent/tools.js';
import { REMOTE_MCP_TOOLS } from '../src/platform/remote-mcp.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { readWikiPage, parseFrontmatter } from '../src/wiki/wiki.js';
import { longRunningToldKey, notesNoticeKey, notesWrittenKey } from '../src/activities/long-running.js';
import { assemblePrompt } from '../src/agent/prompt.js';
import { LONG_RUNNING_GUIDE, LONG_RUNNING_HINT, WRITE_NOTES_NOW, longRunningGuide, longRunningSwitchedText } from '../src/domain/long-running.js';
import { coordinatorRolePrompt } from '../src/domain/coordinator.js';

/**
 * A task's Notes through the API and its tools (wiki features/long-running):
 * an ordinary page of the project wiki, written straight to the main wiki.
 */

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

async function fixture(opts: { wikiCheckout?: boolean } = {}) {
  const store = await Store.create(':memory:');
  cleanup.push(() => store.close());
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-api-'));
  cleanup.push(() => fs.rmSync(contentDir, { recursive: true, force: true }));
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'viewer', name: 'Vic' }]);
  const project = await store.createProject('Notes');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const client = { workflow: { getHandle: () => ({ signal: async () => undefined, query: async () => undefined,
    executeUpdate: async () => ({ applied: [] }) }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus(), contentDir });
  const task = await store.createTask({ projectId: project.id, title: 'Run the firm', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'run', 'agent:do': { provider: 'mock' } } as any });
  // A task whose world has its own checkout of the wiki: its ordinary wiki writes go there.
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-checkout-'));
  cleanup.push(() => fs.rmSync(checkout, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'tavya/x', checkout]);
  execFileSync('git', ['-C', checkout, 'config', 'user.name', 'test']);
  execFileSync('git', ['-C', checkout, 'config', 'user.email', 'test@example.com']);
  const world = opts.wikiCheckout ? { id: task.id, kind: 'worktree', root: checkout, branch: 'tavya/x', base: 'main',
    repos: [{ name: 'wiki', role: 'project-wiki', repo: 'wiki', root: checkout, branch: 'tavya/x', base: 'main', target: 'main' }] } : undefined;
  await store.saveView(task.id, { taskId: task.id, title: 'Run the firm', workflow: 'software-dev', stage: 'do', status: 'active',
    messages: [], actions: [], state: {}, updatedAt: 1, ...(world ? { world } : {}) } as any);
  const caps = ['project:read', 'skill:write', 'task:read', 'task:edit', 'task:conversation:read'] as any;
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: caps, grantorCaps: caps })).token;
  const num = (await store.taskPointerAsync(task.id))!.num!;
  const canonical = path.join(contentDir, 'wiki', 'project', project.id);
  return { store, api, task, project, tokenFor, agentToken, num, canonical, checkout };
}

describe('a task\'s Notes', () => {
  it('are the page tasks/<num>/notes of the main wiki, labelled task-<num>, also for a task with its own wiki checkout', async () => {
    const f = await fixture({ wikiCheckout: true });
    expect(await f.api.taskNotes(f.agentToken, f.task.id)).toMatchObject({ path: `tasks/${f.num}/notes`, label: `task-${f.num}`,
      content: '', revision: '', exists: false, longRunning: false });
    const saved = await f.api.saveTaskNotes(f.agentToken, f.task.id, { content: '# Plan\n- ship it', baseRevision: '' });
    expect(saved).toMatchObject({ path: `tasks/${f.num}/notes`, chars: 16, revision: expect.any(String) });
    const page = readWikiPage(f.canonical, `tasks/${f.num}/notes`)!;
    expect(page.kind).toBe('memory');
    expect(parseFrontmatter(page.content)).toMatchObject({ labels: [`task-${f.num}`], name: `Working memory — #${f.num} Run the firm` });
    // Not on the task's branch: Notes need no pull request.
    expect(readWikiPage(f.checkout, `tasks/${f.num}/notes`)).toBeUndefined();
    // The same task's ordinary wiki writes still go to its own checkout.
    await f.api.saveWikiPageResolved(f.agentToken, 'project', f.project.id, { path: 'tasks/x/design', content: 'D' });
    expect(readWikiPage(f.checkout, 'tasks/x/design')?.content).toBe('D');
    expect(readWikiPage(f.canonical, 'tasks/x/design')).toBeUndefined();
    // Read by number too, and as the wiki shows it to anyone who reads the project.
    expect((await f.api.taskNotes(await f.tokenFor('user:viewer'), f.task.id)).content).toBe('# Plan\n- ship it');
    const read = await f.api.readWikiResolved(await f.tokenFor('user:owner'), 'project', f.project.id, `tasks/${f.num}/notes`);
    expect('page' in read ? read.page?.content : '').toContain('- ship it');
  });

  it('never lose a concurrent edit: a whole rewrite names its revision, edits apply to what is there', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const first = await f.api.saveTaskNotes(f.agentToken, f.task.id, { content: 'A\nB\nC', baseRevision: '' });
    // A person edits; the agent's rewrite of the version it read is refused.
    await f.api.saveTaskNotes(owner, f.task.id, { edits: [{ old: 'B', new: 'B (Ann: decided)' }] });
    await expect(f.api.saveTaskNotes(f.agentToken, f.task.id, { content: 'A\nC', baseRevision: first.revision }))
      .rejects.toMatchObject({ status: 409 });
    await expect(f.api.saveTaskNotes(f.agentToken, f.task.id, { content: 'A' })).rejects.toThrow(/needs baseRevision/);
    // Its edit applies to the Notes as they are now.
    await f.api.saveTaskNotes(f.agentToken, f.task.id, { edits: [{ old: 'C', new: 'C done' }] });
    expect((await f.api.taskNotes(owner, f.task.id)).content).toBe('A\nB (Ann: decided)\nC done');
    await expect(f.api.saveTaskNotes(f.agentToken, f.task.id, { edits: [{ old: 'missing', new: '' }] })).rejects.toThrow(/Not found in the working memory/);
    await expect(f.api.saveTaskNotes(f.agentToken, f.task.id, { content: 'x'.repeat(64_001), baseRevision: (await f.api.taskNotes(owner, f.task.id)).revision }))
      .rejects.toThrow(/at most 64000 characters/);
    // The agent hears that a person edited them; its own writes say nothing.
    expect(await f.store.kvGet(notesNoticeKey(f.task.id))).toBe('Ann');
    expect(Number(await f.store.kvGet(notesWrittenKey(f.task.id)))).toBeGreaterThan(0);
    // Each write is an event: open task pages re-read their Notes card.
    expect((await f.store.eventsOfType(f.task.id, 'notes.updated')).length).toBe(3);
    // Only who may edit the project wiki writes them.
    await expect(f.api.saveTaskNotes(await f.tokenFor('user:viewer'), f.task.id, { edits: [{ old: 'A', new: 'Z' }] })).rejects.toThrow();
  });

  it('long-running mode switches while the task runs, through params, and shows on its view', async () => {
    const f = await fixture();
    expect(await f.api.updateParams(f.agentToken, f.task.id, { longRunning: true })).toMatchObject({ applied: ['longRunning'] });
    expect((await f.store.getTask(f.task.id))?.params.longRunning).toBe(true);
    const view = await f.api.getTaskView(await f.tokenFor('user:owner'), f.task.id);
    expect(view).toMatchObject({ longRunning: true, editableParams: expect.arrayContaining(['longRunning']) });
    await expect(f.api.updateParams(f.agentToken, f.task.id, { longRunning: 'yes' })).rejects.toThrow(/true or false/);
  });

  it('the agent\'s tools read, edit and switch, defaulting to its own task', async () => {
    const f = await fixture();
    const ctx = { taskId: f.task.id, platformRequest: async (method: string, requestPath: string, body?: unknown) => {
      const [, key] = requestPath.match(/^\/api\/tasks\/([^/]+)\/(?:agent-notes|params)$/) ?? [];
      if (requestPath.endsWith('/agent-notes')) return method === 'GET' ? f.api.taskNotes(f.agentToken, decodeURIComponent(key!))
        : f.api.saveTaskNotes(f.agentToken, decodeURIComponent(key!), body as any);
      return f.api.updateParams(f.agentToken, decodeURIComponent(key!), (body as { params: Record<string, unknown> }).params);
    } } as any;
    const tools = platformToolHandlers({ handle: { id: f.task.id } } as any, ctx);
    const switched = JSON.parse(await tools.long_running!({ enabled: true, notes: '# Plan\n- one' }));
    expect(switched).toMatchObject({ longRunning: true, workingMemory: { path: `tasks/${f.num}/notes` } });
    // This session's instructions never said how the mode works: the answer does, in full.
    expect(switched.note).toBe(longRunningSwitchedText(false));
    expect(switched.note).toContain(LONG_RUNNING_GUIDE.trim());
    await tools.update_notes!({ edits: [{ old: '- one', new: '- one\n- two' }] });
    expect(JSON.parse(await tools.read_notes!({}))).toMatchObject({ content: '# Plan\n- one\n- two', longRunning: true });
    for (const name of ['read_working_memory', 'update_working_memory', 'long_running']) {
      expect(TOOL_SCHEMAS.some((tool) => tool.name === name)).toBe(true);
      expect(REMOTE_MCP_TOOLS).toContain(name);
    }
    // The MCP surface reaches the same service.
    const ops = apiOps(f.api, () => f.agentToken);
    expect(await ops.taskNotes('GET', String(f.num))).toMatchObject({ content: '# Plan\n- one\n- two' });
    expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('/api/tasks/:task/working-memory');
  });
  it('an agent that switches itself on reads the guide in the answer (to write Notes when it has none); its next turn is not told again', async () => {
    const f = await fixture();
    const own = await f.api.updateParams(f.agentToken, f.task.id, { longRunning: true });
    expect(own.note).toBe(longRunningSwitchedText(true));
    expect(own.note!.endsWith(WRITE_NOTES_NOW)).toBe(true);
    expect(Number(await f.store.kvGet(longRunningToldKey(f.task.id)))).toBeGreaterThan(0);
    await f.api.updateParams(f.agentToken, f.task.id, { longRunning: false });
    // A person's switch is told on the agent's next turn instead.
    const owner = await f.tokenFor('user:owner');
    expect((await f.api.updateParams(owner, f.task.id, { longRunning: true })).note).toBeUndefined();
    expect(await f.store.kvGet(longRunningToldKey(f.task.id))).toBeUndefined();
  });
  it('a fork made from the task form starts from its source\'s Notes too', async () => {
    const f = await fixture();
    await f.api.saveTaskNotes(f.agentToken, f.task.id, { content: '# Plan\n- Ann wants tabs', baseRevision: '' });
    const owner = await f.tokenFor('user:owner');
    const fork = await f.api.createTask(owner, { projectId: f.project.id, title: 'Fork', draft: true,
      params: { prompt: 'go on', longRunning: true, 'agent:do': { provider: 'mock', resumeFrom: { taskId: f.task.id, role: 'do' } } } as any });
    expect((await f.api.taskNotes(owner, fork.id)).content).toBe('# Plan\n- Ann wants tabs');
  });
  it('a fork starts from a copy of its source\'s Notes, its own page from then on', async () => {
    const f = await fixture();
    await f.api.saveTaskNotes(f.agentToken, f.task.id, { content: '# Plan\n- ship it', baseRevision: '' });
    await f.store.saveView(f.task.id, { taskId: f.task.id, title: 'Run the firm', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [{ id: 'm0', role: 'user', text: 'run', ts: 1 }, { id: 'a1', role: 'agent', text: 'running', ts: 2 }], actions: [], state: {}, updatedAt: 2 } as any);
    const owner = await f.tokenFor('user:owner');
    const fork = await f.api.forkTaskAgent(owner, { taskId: f.task.id, message: 'try the other way' });
    const notes = await f.api.taskNotes(owner, fork.id);
    expect(notes).toMatchObject({ exists: true, content: '# Plan\n- ship it' });
    expect(notes.path).not.toBe(`tasks/${f.num}/notes`);
    // Its agent is not told someone edited them: they are where it starts.
    expect(await f.store.kvGet(notesNoticeKey(fork.id))).toBeUndefined();
    // A fork at an earlier message takes the Notes as they stood then (the
    // wiki's Git history), never what was written after (features/fork-from-here § One rule).
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const later = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const current = await f.api.taskNotes(owner, f.task.id);
    await f.api.saveTaskNotes(f.agentToken, f.task.id, { content: '# Plan\n- ship it\n- and the secret plan B', baseRevision: current.revision });
    await f.store.saveView(f.task.id, { taskId: f.task.id, title: 'Run the firm', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [{ id: 'm0', role: 'user', text: 'run', ts: 1 }, { id: 'a1', role: 'agent', text: 'running', ts: 2 },
        { id: 'u2', role: 'user', text: 'and B?', ts: later, author: 'user:owner' }, { id: 'a3', role: 'agent', text: 'B too', ts: Date.now() }],
      actions: [], state: {}, updatedAt: 3 } as any);
    const early = await f.api.forkTaskAgent(owner, { taskId: f.task.id, at: 'a1', message: 'instead, C' });
    expect((await f.api.taskNotes(owner, early.id)).content).toBe('# Plan\n- ship it');
    // A new attempt forked there (Fork from here → New attempt) is the same
    // task: its Notes are the one page every attempt shares, untouched.
    const attempt = await f.api.forkTaskAgent(owner, { taskId: f.task.id, at: 'a1', attempt: true, draft: true });
    expect(attempt.intentId).toBe(f.task.intentId);
    expect(await f.api.taskNotes(owner, attempt.id)).toMatchObject({ path: `tasks/${f.num}/notes`,
      content: '# Plan\n- ship it\n- and the secret plan B' });
    const late = await f.api.forkTaskAgent(owner, { taskId: f.task.id, at: 'a3', message: 'go on' });
    expect((await f.api.taskNotes(owner, late.id)).content).toContain('plan B');
    // A source without Notes gives its fork none.
    const bare = await f.store.createTask({ projectId: f.project.id, title: 'Plain', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x', 'agent:do': { provider: 'mock' } } as any });
    await f.store.saveView(bare.id, { taskId: bare.id, title: 'Plain', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [{ id: 'm0', role: 'user', text: 'x', ts: 1 }], actions: [], state: {}, updatedAt: 2 } as any);
    const plain = await f.api.forkTaskAgent(owner, { taskId: bare.id, message: 'again' });
    expect((await f.api.taskNotes(owner, plain.id)).exists).toBe(false);
  });
});

describe('agents called in with @ keep their own Notes (wiki features/long-running § Agents called in)', () => {
  async function called(f: Awaited<ReturnType<typeof fixture>>, participant = 'agent-1') {
    const caps = ['project:read', 'skill:write', 'task:read', 'task:edit', 'task:conversation:read'] as any;
    const tokens = (f.api as any).deps.tokens as TokenAuthority;
    return (await tokens.mint({ taskId: f.task.id, profileId: 'do', role: 'agent', participant, principal: `task-agent:${f.task.id}`,
      projectId: f.project.id, ceiling: caps, grantorCaps: caps })).token;
  }

  it('each agent reads and writes its own page by default, names another with agent, and sees every page listed', async () => {
    const f = await fixture();
    const agent1 = await called(f);
    const owner = await f.tokenFor('user:owner');
    expect(await f.api.taskNotes(agent1, f.task.id)).toMatchObject({ path: `tasks/${f.num}/notes-agent-1`, agent: 'agent-1', exists: false,
      // The Notes switch names them as the conversation does: "Agent 0" beside Agent 1.
      pages: [{ agent: 'do', label: 'Agent 0', path: `tasks/${f.num}/notes` }, { agent: 'agent-1', label: 'Agent 1', path: `tasks/${f.num}/notes-agent-1` }] });
    await f.api.saveTaskNotes(agent1, f.task.id, { content: '- Ann: never touch prod', baseRevision: '' });
    await f.api.saveTaskNotes(f.agentToken, f.task.id, { content: '- main plan', baseRevision: '' });
    const page = readWikiPage(f.canonical, `tasks/${f.num}/notes-agent-1`)!;
    expect(parseFrontmatter(page.content)).toMatchObject({ labels: [`task-${f.num}`], name: `Working memory of Agent 1 — #${f.num} Run the firm` });
    // Neither write touched the other's page (no shared revision to contend on).
    expect((await f.api.taskNotes(agent1, f.task.id)).content).toBe('- Ann: never touch prod');
    expect((await f.api.taskNotes(f.agentToken, f.task.id)).content).toBe('- main plan');
    // Anyone reads any page by name; people see the main page unless they ask.
    expect((await f.api.taskNotes(owner, f.task.id)).content).toBe('- main plan');
    expect((await f.api.taskNotes(owner, f.task.id, { agent: 'agent-1' })).content).toBe('- Ann: never touch prod');
    expect((await f.api.taskNotes(agent1, f.task.id, { agent: 'do' })).content).toBe('- main plan');
    expect((await f.api.taskNotes(owner, f.task.id)).pages.map((listed) => listed.agent)).toEqual(['do', 'agent-1']);
    await expect(f.api.taskNotes(owner, f.task.id, { agent: 'responder' })).rejects.toThrow(/keeps no working memory/);
    // Its own writes are not news to it; anyone else's are, said by who wrote them.
    expect(await f.store.kvGet(notesNoticeKey(f.task.id, 'agent-1'))).toBeUndefined();
    expect(await f.store.kvGet(notesNoticeKey(f.task.id))).toBeUndefined();
    await f.api.saveTaskNotes(owner, f.task.id, { agent: 'agent-1', edits: [{ old: 'prod', new: 'prod (Ann)' }] });
    expect(await f.store.kvGet(notesNoticeKey(f.task.id, 'agent-1'))).toBe('Ann');
    expect(await f.store.kvGet(notesNoticeKey(f.task.id))).toBeUndefined();
    await f.api.saveTaskNotes(agent1, f.task.id, { agent: 'do', edits: [{ old: 'main plan', new: 'main plan (+ Agent 1 measured it)' }] });
    expect(await f.store.kvGet(notesNoticeKey(f.task.id))).toBe('Agent 1');
    // Its written mark is its page's, so the main agent's upkeep skip is unaffected.
    expect(Number(await f.store.kvGet(notesWrittenKey(f.task.id, 'agent-1')))).toBeGreaterThan(0);
    // The live update names the page.
    expect((await f.store.eventsOfType(f.task.id, 'notes.updated')).map((event) => (event.payload as { agent: string }).agent))
      .toEqual(['agent-1', 'do', 'agent-1', 'do']);
  });

  it('its tools default to its own page; an agent called in that switches the mode on reads the guide naming its page', async () => {
    const f = await fixture();
    const agent1 = await called(f);
    const ctx = { taskId: f.task.id, platformRequest: async (method: string, requestPath: string, body?: unknown) => {
      const url = new URL(requestPath, 'http://x');
      const [, key] = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(?:agent-notes|params)$/) ?? [];
      const agent = url.searchParams.get('agent') ?? undefined;
      if (url.pathname.endsWith('/agent-notes')) return method === 'GET' ? f.api.taskNotes(agent1, decodeURIComponent(key!), agent ? { agent } : {})
        : f.api.saveTaskNotes(agent1, decodeURIComponent(key!), { ...(body as any), ...(agent ? { agent } : {}) });
      return f.api.updateParams(agent1, decodeURIComponent(key!), (body as { params: Record<string, unknown> }).params);
    } } as any;
    const tools = platformToolHandlers({ handle: { id: f.task.id } } as any, ctx);
    const switched = JSON.parse(await tools.long_running!({ enabled: true }));
    expect(switched.note).toBe(longRunningSwitchedText(true, { agent: 'agent-1', path: `tasks/${f.num}/notes-agent-1` }));
    expect(Number(await f.store.kvGet(longRunningToldKey(f.task.id, 'agent-1')))).toBeGreaterThan(0);
    // The main agent was not told: it hears on its next turn.
    expect(await f.store.kvGet(longRunningToldKey(f.task.id))).toBeUndefined();
    await tools.update_notes!({ content: '- mine', base_revision: '' });
    await tools.update_notes!({ agent: 'do', content: '- theirs', base_revision: '' });
    expect(JSON.parse(await tools.read_notes!({}))).toMatchObject({ path: `tasks/${f.num}/notes-agent-1`, content: '- mine',
      pages: [{ agent: 'do' }, { agent: 'agent-1' }] });
    expect(JSON.parse(await tools.read_notes!({ agent: 'do' }))).toMatchObject({ path: `tasks/${f.num}/notes`, content: '- theirs' });
    expect(TOOL_SCHEMAS.find((tool) => tool.name === 'read_working_memory')?.parameters).toMatchObject({ properties: { agent: { type: 'string' } } });
    // The MCP surface too.
    const ops = apiOps(f.api, () => agent1);
    expect(await ops.taskNotes('GET', String(f.num))).toMatchObject({ content: '- mine' });
    expect(await ops.taskNotes('GET', String(f.num), { agent: 'do' })).toMatchObject({ content: '- theirs' });
  });

  it('a fork of a called-in agent starts from that agent\'s Notes, by every way of forking it', async () => {
    const f = await fixture();
    const agent1 = await called(f);
    const owner = await f.tokenFor('user:owner');
    await f.api.saveTaskNotes(f.agentToken, f.task.id, { content: '- the main agent\'s plan', baseRevision: '' });
    await f.api.saveTaskNotes(agent1, f.task.id, { content: '- Agent 1: measure, never touch prod', baseRevision: '' });
    await f.store.updateTaskParams(f.task.id, { ...(await f.store.getTask(f.task.id))!.params, 'agent:agent-1': { provider: 'mock' } } as any);
    await f.store.saveView(f.task.id, { taskId: f.task.id, title: 'Run the firm', workflow: 'software-dev', stage: 'do', status: 'active',
      participants: [{ key: 'do', label: 'Agent' }, { key: 'agent-1', label: 'Agent 1', spec: { provider: 'mock' } }],
      messages: [{ id: 'm0', role: 'user', text: 'run', ts: 1 }, { id: 'u1', role: 'user', text: 'measure', ts: 2, author: 'user:owner', to: ['agent:agent-1'] },
        { id: 'agent-1-2', role: 'agent', author: 'agent-1', text: 'measured', ts: 3 }], actions: [], state: {}, updatedAt: 3 } as any);
    // fork_agent / Fork from here with role agent-1: its Notes become the fork's main agent's.
    const fork = await f.api.forkTaskAgent(owner, { taskId: f.task.id, role: 'agent-1', message: 'go on alone' });
    expect((await f.api.taskNotes(owner, fork.id)).content).toBe('- Agent 1: measure, never touch prod');
    // The task form's "Fork a previous agent" with role agent-1.
    const form = await f.api.createTask(owner, { projectId: f.project.id, title: 'Fork', draft: true,
      params: { prompt: 'go on', 'agent:do': { provider: 'mock', resumeFrom: { taskId: f.task.id, role: 'agent-1' } } } as any });
    expect((await f.api.taskNotes(owner, form.id)).content).toBe('- Agent 1: measure, never touch prod');
    // A main-agent fork still takes the main agent's.
    const main = await f.api.forkTaskAgent(owner, { taskId: f.task.id, message: 'again' });
    expect((await f.api.taskNotes(owner, main.id)).content).toBe('- the main agent\'s plan');
    // An agent called into another task as a fork of Agent 1: onto its own page there.
    const other = await f.store.createTask({ projectId: f.project.id, title: 'Other', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x', 'agent:do': { provider: 'mock' } } as any });
    await f.store.saveView(other.id, { taskId: other.id, title: 'Other', workflow: 'software-dev', stage: 'do', status: 'active',
      participants: [{ key: 'do', label: 'Agent' }], messages: [{ id: 'm0', role: 'user', text: 'x', ts: 1 }], actions: [], state: {}, updatedAt: 2 } as any);
    await f.api.postTaskMessage(owner, other.id, { text: 'help here', to: ['agent:agent-1'],
      agents: { 'agent-1': { provider: 'mock', resumeFrom: { taskId: f.task.id, role: 'agent-1' } } as any } });
    expect((await f.api.taskNotes(owner, other.id, { agent: 'agent-1' })).content).toBe('- Agent 1: measure, never touch prod');
    expect((await f.api.taskNotes(owner, other.id)).exists).toBe(false);
    expect(await f.store.kvGet(notesNoticeKey(other.id, 'agent-1'))).toBeUndefined();
  });
});

describe('what agents are told', () => {
  const base = { profile: { id: 'p', provider: 'mock' } as any, role: 'do' as const,
    task: { taskId: 't', projectId: 'p', title: 'T', prompt: 'P', workflow: 'software-dev' } as any,
    world: { id: 'w', kind: 'worktree', root: '/w', branch: 'b', base: 'main' } as any };
  it('a long-running agent how it works; every other one when to switch', () => {
    expect(assemblePrompt({ ...base, longRunning: true })).toContain(LONG_RUNNING_GUIDE.trim());
    const ordinary = assemblePrompt(base);
    expect(ordinary).toContain(LONG_RUNNING_HINT.trim());
    expect(ordinary).not.toContain(LONG_RUNNING_GUIDE.trim());
  });
  it('an agent called in, in a long-running task, its own page; not outside the mode; the Responder never', () => {
    const own = { agent: 'agent-2', path: 'tasks/9/notes-agent-2' };
    const called = assemblePrompt({ ...base, role: 'agent', longRunning: true, ownNotes: own });
    expect(called).toContain(longRunningGuide(own).trim());
    expect(called).not.toContain(LONG_RUNNING_HINT.trim());
    expect(assemblePrompt({ ...base, role: 'agent' })).not.toMatch(/Long-running mode:|Long-running work:/);
    expect(assemblePrompt({ ...base, role: 'responder', longRunning: true })).not.toMatch(/Long-running mode:/);
  });
  it('a CEO keeps its plan in its working memory', () => {
    expect(coordinatorRolePrompt('organization')).toContain('in your working memory (update_working_memory');
  });
});
