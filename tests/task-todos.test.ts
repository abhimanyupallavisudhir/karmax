import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { apiOps } from '../src/platform/mcp.js';
import { updateTodos } from '../src/platform/todo-tool.js';
import { platformToolHandlers, TOOL_SCHEMAS } from '../src/agent/tools.js';
import { REPLY_ONCE } from '../src/agent/turn-answer.js';
import { assemblePrompt, TODO_GUIDE } from '../src/agent/prompt.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { REMOTE_MCP_TOOLS } from '../src/platform/remote-mcp.js';
import { TOOL_CAPABILITY } from '../src/platform/capabilities.js';
import {
  mergedNotice, openAgentTodosNote, sortTodos, todoNoticeText, todoTitle, validTodoId, type TodoItem,
} from '../src/domain/todos.js';

/**
 * A task's to-do list (wiki features/task-status): rows of the database that
 * the agent keeps with update_status and people tick beside the conversation.
 */

const item = (over: Partial<TodoItem>): TodoItem => ({ id: 'x', title: 'x', section: over.owner === 'you' ? 'you' : 'work', owner: 'agent', done: false, createdBy: 'agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });

describe('to-do rules', () => {
  it('reads "You" first, then "Agent"; open before done; oldest first', () => {
    const sorted = sortTodos([item({ id: 'a-done', done: true, createdAt: 1 }), item({ id: 'a2', createdAt: 3 }), item({ id: 'y', owner: 'you', createdAt: 9 }),
      item({ id: 'a1', createdAt: 2 }), item({ id: 'y-done', owner: 'you', done: true })]);
    expect(sorted.map((entry) => entry.id)).toEqual(['y', 'y-done', 'a1', 'a2', 'a-done']);
  });

  it('keeps one line, short, and ids an agent can name', () => {
    expect(todoTitle('  Add  the\nDNS record ')).toBe('Add the DNS record');
    expect(() => todoTitle('  ')).toThrow(/empty/);
    expect(() => todoTitle('x'.repeat(121))).toThrow(/at most 120/);
    expect(validTodoId('fix-login')).toBe(true);
    expect(validTodoId('td_mx0abc')).toBe(true);
    expect(validTodoId('-x')).toBe(false);
    expect(validTodoId('has space')).toBe(false);
  });

  it('merges what a person did into what is still news to the agent', () => {
    expect(mergedNotice(undefined, 'ticked')).toBe('ticked');
    expect(mergedNotice('ticked', 'unticked')).toBeUndefined();
    expect(mergedNotice('added', 'ticked')).toBe('added');
    expect(mergedNotice('added', 'deleted')).toBe('drop');
    expect(mergedNotice('edited', 'ticked')).toBe('ticked');
    expect(mergedNotice('ticked', 'deleted')).toBe('deleted');
  });

  it('says what changed, and what open_pr leaves open, in a line each', () => {
    expect(todoNoticeText([{ id: 'a', title: 'Ship it', owner: 'agent', done: true, notice: 'ticked', byLabel: 'Ann' },
      { id: 'b', title: 'Use the new logo', owner: 'agent', done: true, notice: 'added', byLabel: 'Ann' }]))
      .toBe('Status card changes since your last turn:\n- Ann ticked off "Ship it" (Agent\'s work, id a)\n- Ann added "Use the new logo" (Agent\'s work, id b, already done)');
    expect(todoNoticeText([{ id: 'a', title: 'x', owner: 'agent', done: false }])).toBeUndefined();
    expect(openAgentTodosNote([item({ id: 'docs', title: 'Update the docs' }), item({ id: 'y', owner: 'you' }), item({ id: 'd', done: true })]))
      .toMatch(/^Your Status card still has 1 item of your work not done: "Update the docs" \(docs, Not started\)\. Set each to done/);
    expect(openAgentTodosNote([item({ owner: 'you' })])).toBeUndefined();
  });
});

const DO_ACTIONS = [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }];
const REVIEW_ACTIONS = [{ name: 'confirm', kind: 'signal', label: 'Confirm PR', enabled: true }, ...DO_ACTIONS];

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; vi.restoreAllMocks(); });

async function fixture(stage = 'do', actions: unknown[] = DO_ACTIONS, open: () => Promise<Store> = () => Store.create(':memory:')) {
  const store = await open();
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'dev', name: 'Dev' }, { id: 'viewer', name: 'Vic' }]);
  const project = await store.createProject('Todos');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const signals: unknown[][] = [];
  const client = { workflow: {
    getHandle: () => ({ signal: async (...args: unknown[]) => { signals.push(args); }, query: async () => undefined }),
    start: async () => ({}),
  } } as any;
  const bus = new KarmaxBus();
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus });
  const task = await store.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'ship', 'agent:do': { provider: 'mock' } } as any });
  const view = (over: Record<string, unknown> = {}) => ({ taskId: task.id, title: 'Ship', workflow: 'software-dev', stage, status: 'waiting',
    waitingFor: stage === 'review' ? { kind: 'human' } : { kind: 'human', reason: 'input' },
    messages: [{ id: 'm0', role: 'user', text: 'ship', ts: 1 }], actions, state: {}, updatedAt: 1, ...over }) as any;
  await store.saveView(task.id, view());
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  const followUps = () => signals.filter(([name]) => name === 'followUp').map(([, message]) => message as { text: string; author?: string; authorLabel?: string });
  return { store, api, task, project, tokenFor, agentToken, followUps, view };
}

describe('a task\'s to-do list through the API', () => {
  it('an agent keeps its items by its own ids; saying one again updates it', async () => {
    const f = await fixture();
    const first = await f.api.addTodo(f.agentToken, f.task.id, { id: 'fix-login', title: 'Fix the login' });
    expect(first).toMatchObject({ created: true, item: { id: 'fix-login', owner: 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', mine: true } });
    const again = await f.api.addTodo(f.agentToken, f.task.id, { id: 'fix-login', title: 'Fix the login page', done: true });
    expect(again).toMatchObject({ created: false, item: { title: 'Fix the login page', done: true, doneBy: 'agent' } });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dns', title: 'Add the DNS record', owner: 'you', body: 'At your registrar: `TXT _verify abc`.' });
    const list = await f.api.listTodos(await f.tokenFor('user:owner'), f.task.id);
    expect(list.items.map((entry) => [entry.id, entry.owner, entry.done])).toEqual([['dns', 'you', false], ['fix-login', 'agent', true]]);
    expect(list.items.every((entry) => !entry.mine)).toBe(true);
    expect(list.reviewsForYou).toEqual([]);
  });

  it('anyone who may message the task ticks; only whoever added an item edits or deletes it', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const dev = await f.tokenFor('user:dev');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'tests', title: 'Run the tests' });
    const mine = (await f.api.addTodo(owner, f.task.id, { title: 'Also update the docs' })).item;
    expect(mine).toMatchObject({ id: expect.stringMatching(/^td_/), owner: 'agent', createdBy: 'user:owner', createdByLabel: 'Ann', mine: true });
    expect(await f.api.updateTodo(dev, f.task.id, 'tests', { done: true })).toMatchObject({ done: true, doneBy: 'user:dev', doneByLabel: 'Dev' });
    // Saying what is already so changes nothing, and logs nothing.
    expect(await f.api.updateTodo(owner, f.task.id, 'tests', { done: true })).toMatchObject({ doneBy: 'user:dev' });
    expect(await f.api.updateTodo(f.agentToken, f.task.id, mine.id, { done: true })).toMatchObject({ done: true, doneByLabel: 'Agent' });
    await expect(f.api.updateTodo(owner, f.task.id, 'tests', { title: 'Skip the tests' })).rejects.toThrow(/only whoever added/);
    await expect(f.api.deleteTodo(f.agentToken, f.task.id, mine.id)).rejects.toThrow(/only whoever added/);
    await expect(f.api.updateTodo(owner, f.task.id, 'tests', { id: 'other' } as any)).rejects.toThrow(/cannot change id/);
    await expect(f.api.updateTodo(owner, f.task.id, 'nope', { done: true })).rejects.toThrow(/no Status item nope/);
    expect(await f.api.updateTodo(owner, f.task.id, mine.id, { title: 'Update the README' })).toMatchObject({ title: 'Update the README' });
    await f.api.deleteTodo(owner, f.task.id, mine.id);
    expect((await f.api.listTodos(owner, f.task.id)).items.map((entry) => entry.id)).toEqual(['tests']);
    // Reading is anyone's who reads the task; changing it is for who may message it.
    const viewer = await f.tokenFor('user:viewer');
    expect((await f.api.listTodos(viewer, f.task.id)).items).toHaveLength(1);
    await expect(f.api.updateTodo(viewer, f.task.id, 'tests', { done: false })).rejects.toThrow(/conversation:message/);
    // Every change is in the audit log, by who made it.
    const audit = (await f.store.db.prepare("SELECT principalId, action, detail FROM audit_log WHERE action LIKE 'todo.%' ORDER BY seq").all()) as any[];
    expect(audit.map((row) => row.action)).toEqual(['todo.added', 'todo.added', 'todo.ticked', 'todo.ticked', 'todo.updated', 'todo.deleted']);
    expect(audit[1].principalId).toBe('user:owner');
    expect(JSON.parse(audit[5].detail)).toMatchObject({ taskId: f.task.id, itemId: mine.id, by: 'user:owner' });
  });

  it('the agent hears what people changed once, on its next turn; its own changes are no news', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'tests', title: 'Run the tests' });
    await f.api.updateTodo(f.agentToken, f.task.id, 'tests', { done: true });
    expect(await f.api.takeTodoNotice(f.task.id)).toBeUndefined();
    await f.api.updateTodo(owner, f.task.id, 'tests', { done: false });
    const added = (await f.api.addTodo(owner, f.task.id, { title: 'Use the new logo' })).item;
    const gone = (await f.api.addTodo(owner, f.task.id, { title: 'Typo' })).item;
    await f.api.deleteTodo(owner, f.task.id, gone.id);
    expect(await f.api.takeTodoNotice(f.task.id)).toBe('Status card changes since your last turn:\n'
      + '- Ann unticked "Run the tests" (Agent\'s work, id tests, Working)\n'
      + `- Ann added "Use the new logo" (Agent's work, id ${added.id}, Not started)`);
    expect(await f.api.takeTodoNotice(f.task.id)).toBeUndefined();
    // Ticking alone never woke it.
    expect(f.followUps()).toEqual([]);
  });

  it('ticking the last open "You" item tells the agent at once, as the person; only in Do', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dns', title: 'Add the DNS record', owner: 'you', body: 'At your registrar: `TXT _verify abc`.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'connect', title: 'Sign the DPA', owner: 'you', body: 'Sign it in DocuSign.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'deploy', title: 'Deploy' });
    await f.api.updateTodo(owner, f.task.id, 'connect', { done: true });
    expect(f.followUps()).toEqual([]);
    const extra = (await f.api.addTodo(owner, f.task.id, { title: 'Use the staging domain' })).item;
    await f.api.updateTodo(owner, f.task.id, 'dns', { done: true });
    expect(f.followUps()).toHaveLength(1);
    expect(f.followUps()[0]).toMatchObject({ author: 'user:owner', authorLabel: 'Ann' });
    expect(f.followUps()[0]!.text).toBe('Ticked off "Add the DNS record": nothing else on the Status card waits on me.\n\n'
      + 'Status card changes since your last turn:\n- Ann ticked off "Sign the DPA" (Needs you, id connect)\n'
      + `- Ann added "Use the staging domain" (Agent's work, id ${extra.id}, Not started)`);
    // What it was told is not said again on its next turn.
    expect(await f.api.takeTodoNotice(f.task.id)).toBeUndefined();
    // Unticking and ticking again tells it again; an agent's own tick never wakes it.
    await f.api.updateTodo(owner, f.task.id, 'dns', { done: false });
    await f.api.updateTodo(f.agentToken, f.task.id, 'dns', { done: true });
    expect(f.followUps()).toHaveLength(1);

    const review = await fixture('review', REVIEW_ACTIONS);
    await review.api.addTodo(review.agentToken, review.task.id, { id: 'dns', title: 'Add the DNS record', owner: 'you', body: 'At your registrar: `TXT _verify abc`.' });
    await review.api.updateTodo(await review.tokenFor('user:owner'), review.task.id, 'dns', { done: true });
    expect(review.followUps()).toEqual([]);
    expect(await review.api.takeTodoNotice(review.task.id)).toMatch(/Ann ticked off "Add the DNS record"/);
  });

  it('names the Reviews that wait on the reader, and the task view carries the list', async () => {
    const f = await fixture('review', REVIEW_ACTIONS);
    const owner = await f.tokenFor('user:owner');
    const dev = await f.tokenFor('user:dev');
    // A task in Review waiting on people raises its review ask (Store.raiseHold): for its creator here.
    expect((await f.api.listTodos(owner, f.task.id)).reviewsForYou).toEqual([f.task.id]);
    expect((await f.api.listTodos(dev, f.task.id)).reviewsForYou).toEqual([]);
    // The Review is what the task waits on from them: their one "You" item, read-only.
    expect((await f.api.getTaskView(owner, f.task.id))?.todos).toMatchObject({ reviewsForYou: [f.task.id],
      items: [{ id: `review:${f.task.id}`, kind: 'review', owner: 'you', title: 'Review and confirm', mayDecide: true, done: false }] });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'tests', title: 'Run the tests', done: true });
    // Someone else's Review is listed for them as whom it waits on.
    expect((await f.api.getTaskView(dev, f.task.id))?.todos?.items.map((entry) => [entry.id, entry.mayDecide, entry.waitingOn]))
      .toEqual([[`review:${f.task.id}`, false, 'Ann'], ['tests', undefined, undefined]]);
    // Nothing to show: no list on the view.
    const quiet = await fixture();
    expect((await quiet.api.getTaskView(await quiet.tokenFor('user:owner'), quiet.task.id))?.todos).toBeUndefined();
  });

  it('the update_todo tool applies items in order and returns the list compactly', async () => {
    const f = await fixture();
    const ops = apiOps(f.api, () => f.agentToken);
    const request = (method: string, at: string, body?: unknown) => ops.todoRequest(method, at, body);
    expect(await updateTodos(request, f.task.id, undefined)).toEqual({ items: [] });
    const listed = await updateTodos(request, f.task.id, [
      { id: 'tests', title: 'Run the tests' }, { id: 'dns', title: 'Add the DNS record', owner: 'you', body: 'At your registrar: `TXT _verify abc`.' },
      { id: 'tests', done: true }, { id: 'tmp', title: 'Scratch' }, { id: 'tmp', delete: true },
    ]);
    expect(listed).toEqual({ items: [{ id: 'dns', section: 'you', title: 'Add the DNS record', body: 'At your registrar: `TXT _verify abc`.', done: false },
      { id: 'tests', section: 'work', title: 'Run the tests', status: 'done' }] });
    await f.api.addTodo(await f.tokenFor('user:owner'), f.task.id, { title: 'Use the new logo' });
    expect((await updateTodos(request, f.task.id, [])).items.find((entry) => entry.title === 'Use the new logo')).toMatchObject({ title: 'Use the new logo', addedBy: 'Ann' });
    await expect(updateTodos(request, f.task.id, [{ title: 'no id' }])).rejects.toThrow(/needs an id/);
    await expect(updateTodos(request, '', [])).rejects.toThrow(/task_id/);
  });

  it('open_pr succeeds whatever is open, and names the agent items still open', async () => {
    const f = await fixture();
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'docs', title: 'Update the docs' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dns', title: 'Add the DNS record', owner: 'you', body: 'At your registrar: `TXT _verify abc`.' });
    const ops = apiOps(f.api, () => f.agentToken);
    let opened = 0;
    const handlers = platformToolHandlers({} as any, { taskId: f.task.id, openPr: () => { opened++; }, signalCompletion() {},
      platformRequest: (method: string, at: string, body?: unknown) => ops.todoRequest(method, at, body) } as any);
    const reply = await handlers.open_pr!({});
    expect(opened).toBe(1);
    expect(reply).toMatch(/^pull request requested; Your Status card still has 1 item of your work not done: "Update the docs" \(docs, Not started\)\..* Then finish this turn\. Your reply is .*$/);
    await f.api.updateTodo(f.agentToken, f.task.id, 'docs', { done: true });
    expect(await handlers.open_pr!({})).toBe(`pull request requested; finish this turn now. ${REPLY_ONCE}`);
  });

  it('every surface offers update_status (update_todo still answers), with the routes documented and bound', () => {
    expect(TOOL_SCHEMAS.some((tool) => tool.name === 'update_status')).toBe(true);
    expect(REMOTE_MCP_TOOLS.has('update_status')).toBe(true);
    expect(TOOL_CAPABILITY.update_status).toBe('task:conversation:message');
    expect(TOOL_CAPABILITY.update_todo).toBe('task:conversation:message');
    expect(typeof platformToolHandlers({} as any, { taskId: 't' } as any).update_todo).toBe('function');
    expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('GET|POST /api/tasks/:taskId/status, PATCH|DELETE /api/tasks/:taskId/status/:itemId');
    expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('/todos is the same');
  });
});

describe('what the agent is told', () => {
  const profile = { id: 'p', name: 'p', provider: 'claude', role: 'do', capabilities: [] } as any;
  const world = { kind: 'worktree', path: '/w', root: '/w', branch: 'b', base: 'main', handle: { id: 'w' } } as any;
  it('the main agent keeps the list; a Reviewer is not asked to', () => {
    const task = { taskId: 't', projectId: 'p', title: 'T', prompt: 'p', project: {} } as any;
    expect(assemblePrompt({ profile, role: 'do', task, world })).toContain(TODO_GUIDE.trim());
    expect(assemblePrompt({ profile, role: 'confirm', task, world })).not.toContain('Status: this task has a Status card');
    expect(assemblePrompt({ profile, role: 'confirm', task, world })).toContain('- update_status(task_id, items?, now?)');
  });

  it('people\'s changes ride on the newest message of its next turn, once', async () => {
    const f = await fixture();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-turn-'));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const worlds = new WorldRegistry();
    const world = await worlds.create('memory', { taskId: f.task.id, base: 'main' });
    cleanup.push(() => world.destroy());
    vi.spyOn(worlds, 'open').mockResolvedValue(world);
    const delivered: string[][] = [];
    const core = makeCoreActivities({ store: f.store, worlds, contentDir: home, profiles: new ProfileResolver(f.store, 'mock'),
      adapters: new Map([['mock', { provider: 'mock', runTurn: async (input: any) => {
        delivered.push(input.messages.map((message: any) => message.text));
        return { output: 'done', termination: { kind: 'success', status: 'fixture' } };
      } }]]) as any });
    const turn = (messages: Array<{ id: string; text: string }>, deliveredMessages: number) => core.runAgentTurn({ taskId: f.task.id, role: 'do',
      agentSlotGranted: true, worldHandle: world.handle, deliveredMessages, messages: messages.map((message, ts) => ({ ...message, role: 'user', ts })),
      task: { taskId: f.task.id, projectId: f.project.id, title: 'Ship', prompt: 'ship', project: {}, agents: { do: { provider: 'mock' } } } } as any);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'tests', title: 'Run the tests' });
    await f.api.updateTodo(await f.tokenFor('user:owner'), f.task.id, 'tests', { done: true });
    const history = [{ id: 'one', text: 'ship' }, { id: 'two', text: 'and the docs' }];
    await turn(history, 1);
    expect(delivered[0]).toEqual(['ship', 'and the docs\n\n(Status card changes since your last turn:\n- Ann ticked off "Run the tests" (Agent\'s work, id tests, Done))']);
    await turn([...history, { id: 'three', text: 'thanks' }], 2);
    expect(delivered[1]!.at(-1)).toBe('thanks');
  });
});

// pramana #137 (2026-12-04): a turn that asked nothing with 16 of these open
// went to Review as the task's final proposal (software-dev
// UNFINISHED_WORK_NOT_REPORT reads them through this activity).
describe('the agent\'s unfinished work, for the end of a turn', () => {
  const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
  const onPostgres = async () => {
    const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    cleanup.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(postgresUrl!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    return Store.create(url.toString());
  };
  it.each([
    ['SQLite', true, undefined],
    ['PostgreSQL', !!postgresUrl, onPostgres],
  ] as const)('on %s: lists its work not done or dropped (Blocked too), never Needs-you steps, Answers or Info', async (_name, runs, open) => {
    if (!runs) return;
    const f = await fixture('do', DO_ACTIONS, open);
    const core = makeCoreActivities({ store: f.store, worlds: new WorldRegistry(), contentDir: os.tmpdir(),
      profiles: new ProfileResolver(f.store, 'mock'), adapters: new Map() as any });
    expect(await core.unfinishedWork(f.task.id)).toEqual([]);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'todo', title: 'Rebuild each source' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'working', title: 'Finish the coin work', status: 'working' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'blocked', title: 'Send letters 34-38', status: 'blocked', note: 'the owner sends them' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'done', title: 'Merge F6b', status: 'done' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dropped', title: 'Old plan', status: 'dropped', note: 'superseded' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'step', title: 'Add the DNS record', section: 'you', body: 'At one.com' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'answer', title: 'Why?', section: 'answers', body: 'Because.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'gone', title: 'Deleted', status: 'working' });
    await f.api.deleteTodo(f.agentToken, f.task.id, 'gone');
    expect(await core.unfinishedWork(f.task.id)).toEqual(['Rebuild each source', 'Finish the coin work', 'Send letters 34-38']);
    // A person ticking it off finishes it too.
    await f.api.updateTodo(await f.tokenFor('user:owner'), f.task.id, 'working', { done: true });
    expect(await core.unfinishedWork(f.task.id)).toEqual(['Rebuild each source', 'Send letters 34-38']);
  });
});

describe('the routes', () => {
  it('GET/POST/PATCH/DELETE /api/tasks/:id/todos answer as documented', async () => {
    const f = await fixture();
    const { Gateway } = await import('../src/gateway/server.js');
    const { ContributionRegistry } = await import('../src/contrib/registry.js');
    const { Overlays } = await import('../src/store/overlays.js');
    const { findFreePortFrom } = await import('../src/util/ports.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-routes-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const gateway = await Gateway.create({ store: f.store, tokens: (f.api as any).deps.tokens, worlds: new WorldRegistry(), client: (f.api as any).deps.client,
      api: f.api, authorization: (f.api as any).deps.authorization, bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
      taskQueue: 'test', staticDir: path.resolve('web'), agentInfo: { provider: 'mock', reason: 'routes' } } as any);
    const running = await gateway.listen(await findFreePortFrom(48975));
    cleanup.push(() => running.close());
    const owner = await f.tokenFor('user:owner');
    const call = async (method: string, at: string, body?: unknown, token = owner) => {
      const res = await fetch(`${running.url}/api/tasks/${f.task.id}/todos${at}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as any };
    };
    const created = await call('POST', '', { title: 'Check the staging site', owner: 'you' });
    expect(created).toMatchObject({ status: 201, body: { title: 'Check the staging site', owner: 'you', mine: true } });
    const id = created.body.id;
    expect(await call('POST', '', { id, title: 'Check the staging site again' })).toMatchObject({ status: 200, body: { id, title: 'Check the staging site again' } });
    expect(await call('PATCH', `/${id}`, { done: true })).toMatchObject({ status: 200, body: { done: true, doneByLabel: 'Ann' } });
    expect(await call('GET', '')).toMatchObject({ status: 200, body: { items: [{ id, done: true }], reviewsForYou: [] } });
    expect((await call('PATCH', `/${id}`, { done: 'yes' })).status).toBe(400);
    expect((await call('PATCH', `/${id}`, { done: false }, await f.tokenFor('user:viewer'))).status).toBe(403);
    expect(await call('DELETE', `/${id}`)).toEqual({ status: 200, body: { ok: true } });
    // A second delete is done, and says so (task #1602): not 404.
    expect(await call('DELETE', `/${id}`)).toEqual({ status: 200, body: { ok: true, alreadyGone: true } });
    // An id that never was is not found.
    expect(await call('DELETE', '/no-such-item')).toMatchObject({ status: 404, body: { error: expect.stringMatching(/no Status item no-such-item/) } });
    expect(await call('GET', '')).toMatchObject({ body: { items: [] } });
  });
});
