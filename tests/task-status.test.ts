import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { TaskTodos } from '../src/platform/task-todos.js';
import { apiOps } from '../src/platform/mcp.js';
import { updateTodos } from '../src/platform/todo-tool.js';
import { STATUS_GUIDE, assemblePrompt } from '../src/agent/prompt.js';
import { STATUS_ARCHIVE_AFTER_MS, seenState, settledByTaskEnd, sourceMessage, statusReplyTarget, statusSection, type TodoItem, type TodoRow } from '../src/domain/todos.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A task's Status card (wiki features/task-status): the to-do list grown into
 * the one durable summary of what people need to know — Needs you, Answers,
 * Info, Agent's work — with seen marks per person, updates in place, and the
 * Now line. Store-level behaviour runs on SQLite and, with
 * KARMAX_TEST_POSTGRES_URL, PostgreSQL.
 */

const DO_ACTIONS = [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }];
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

async function fixture(open: () => Promise<Store>) {
  const store = await open();
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'dev', name: 'Dev' }, { id: 'viewer', name: 'Vic' }]);
  const project = await store.createProject('Status');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const client = { workflow: { getHandle: () => ({ signal: async () => {}, query: async () => undefined }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus() });
  const task = await store.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'ship', 'agent:do': { provider: 'mock' } } as any });
  const view = (over: Record<string, unknown> = {}) => ({ taskId: task.id, title: 'Ship', workflow: 'software-dev', stage: 'do', status: 'active',
    messages: [{ id: 'm0', role: 'user', text: 'ship', ts: 1 }], actions: DO_ACTIONS, state: {}, updatedAt: 1, ...over }) as any;
  await store.saveView(task.id, view());
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  const owner = await tokenFor('user:owner');
  const dev = await tokenFor('user:dev');
  const viewer = await tokenFor('user:viewer');
  const item = async (token: string, id: string) => (await api.listTodos(token, task.id)).items.find((candidate) => candidate.id === id);
  return { store, api, task, project, tokenFor, agentToken, owner, dev, viewer, item, view };
}

describe('Status rules', () => {
  const at = (over: Partial<TodoItem>): TodoItem => ({ id: 'x', title: 'x', section: 'answers', owner: 'agent', done: false, createdBy: 'agent',
    createdAt: 1, updatedAt: 10, changedAt: 10, ...over });

  it('names sections by their names, and owner from before as Needs you / Agent\'s work', () => {
    expect(['you', 'needs-you', 'answers', 'answer', 'info', 'work', 'agent'].map(statusSection)).toEqual(['you', 'you', 'answers', 'answers', 'info', 'work', 'work']);
    expect(() => statusSection('later')).toThrow(/section must be/);
  });

  it('is seen per mark; an edit after it is "Updated" but stays seen unless the reader follows it; two weeks seen, it is archived', () => {
    const now = 2_000_000_000;
    expect(seenState(at({}), undefined, now)).toEqual({ unseen: true, updated: false, archived: false });
    expect(seenState(at({}), { at: 20 }, now)).toEqual({ unseen: false, updated: false, seenAt: 20, archived: true });
    expect(seenState(at({}), { at: now - 1000 }, now)).toMatchObject({ unseen: false, archived: false });
    // Seen, then edited: still seen (the agent's reply is the news), tagged Updated.
    expect(seenState(at({ changedAt: 30 }), { at: 20 }, now)).toEqual({ unseen: false, updated: true, seenAt: 20, archived: true });
    expect(seenState(at({ changedAt: now - 10 }), { at: now - 20 }, now)).toEqual({ unseen: false, updated: true, seenAt: now - 20, archived: false });
    // Followed (they replied to it): a change after the mark is new to them again; one before it is not.
    expect(seenState(at({ changedAt: 30 }), { at: 20, follow: true }, now)).toEqual({ unseen: true, updated: true, archived: false });
    expect(seenState(at({ changedAt: 10 }), { at: now - 20, follow: true }, now)).toMatchObject({ unseen: false, updated: false, seenAt: now - 20 });
    // Work is seen only once finished; Needs you never.
    expect(seenState(at({ section: 'work', status: 'working' }), undefined, now)).toMatchObject({ unseen: false });
    expect(seenState(at({ section: 'work', status: 'done' }), undefined, now)).toMatchObject({ unseen: true });
    expect(seenState(at({ section: 'you' }), undefined, now)).toEqual({ unseen: false, updated: false, archived: false });
    // Put away: archived for that reader at once, and still when it changes (Updated)…
    expect(seenState(at({}), { at: now, putAway: true }, now)).toMatchObject({ putAway: true, archived: true });
    expect(seenState(at({ changedAt: now + 1 }), { at: now, putAway: true }, now + 2)).toEqual({ unseen: false, updated: true, seenAt: now, putAway: true, archived: true });
    // …unless they follow it: then a change brings it back.
    expect(seenState(at({ changedAt: now + 1 }), { at: now, putAway: true, follow: true }, now + 2)).toEqual({ unseen: true, updated: true, archived: false });
    // Finished work put away, reopened: it shows while it is open; finished again, it is away again.
    expect(seenState(at({ section: 'work', status: 'working', changedAt: now + 1 }), { at: now, putAway: true }, now + 2)).toEqual({ unseen: false, updated: false, archived: false });
    expect(seenState(at({ section: 'work', status: 'done', changedAt: now + 3 }), { at: now, putAway: true }, now + 4)).toMatchObject({ unseen: false, putAway: true, archived: true, updated: true });
    // Items finished before seen marks existed count as seen by everyone, edited since or not.
    expect(seenState(at({ section: 'work', status: 'done', seenAllAt: 10 }), undefined, now)).toMatchObject({ unseen: false, seenAt: 10, updated: false });
    expect(seenState(at({ section: 'work', status: 'done', seenAllAt: 5 }), undefined, now)).toMatchObject({ unseen: false, seenAt: 5, updated: true });
    expect(STATUS_ARCHIVE_AFTER_MS).toBe(14 * 24 * 3600 * 1000);
  });

  it('reads the item a reply quotes', () => {
    expect(statusReplyTarget('> Re: Status · answers · q-db — Which database?\n> Postgres\n\nWhy?')).toEqual({ section: 'answers', id: 'q-db' });
    expect(statusReplyTarget('> Re: Status · info · plan — The plan')).toEqual({ section: 'info', id: 'plan' });
    expect(statusReplyTarget('Re: Status · answers · q-db — x')).toBeUndefined();
    expect(statusReplyTarget('hello\n> Re: Status · answers · q-db — x')).toBeUndefined();
    expect(statusReplyTarget(undefined)).toBeUndefined();
  });

  it('comes from the agent\'s first message at or after it was written', () => {
    const messages = [{ id: 'u1', role: 'user', ts: 5 }, { id: 'a1', role: 'agent', ts: 8 }, { id: 'a2', role: 'agent', ts: 20 }];
    expect(sourceMessage(10, messages)).toEqual({ messageId: 'a2', at: 20 });
    expect(sourceMessage(30, messages)).toBeUndefined();
    expect(sourceMessage(undefined, messages)).toBeUndefined();
  });

  it('tells the agent what the card is for, to update in place, keep work user-facing, ask with forms, and still reply in full', () => {
    for (const line of ['everything the people you work for need to know right now', 'what matters keeps getting buried', 'update items in place', 'never a second item',
      'never your implementation steps', 'Never use it to ask for input', 'still write a complete reply every turn', 'never "see Status"',
      'blocked (waits_on', 'dropped (note: why)', 'When another task does an item, name it in task ("#12", another project\'s "<project>#12", or its id): the item closes when that task ends.'])
      expect(STATUS_GUIDE.toLowerCase()).toContain(line.toLowerCase());
    const task = { taskId: 't', projectId: 'p', title: 'T', prompt: 'p', project: {} } as any;
    const world = { kind: 'worktree', path: '/w', root: '/w', branch: 'b', base: 'main', handle: { id: 'w' } } as any;
    const prompt = assemblePrompt({ profile: { id: 'p', name: 'p', provider: 'claude', role: 'do', capabilities: [] } as any, role: 'do', task, world });
    expect(prompt).toContain(STATUS_GUIDE.trim());
    expect(prompt).not.toContain('To-do: this task has a to-do list');
  });
});

describe('work that ends by itself (rules)', () => {
  const row = (over: Partial<TodoRow>): TodoRow => ({ id: 'w', title: 'Build it', section: 'work', owner: 'agent', status: 'working', done: false,
    createdBy: 'agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
  const B = 'task_bbbbbbbb';

  it('closes what the ended task does: Done when it is done, Dropped "Cancelled" when cancelled; by that task, told to the card\'s agent', () => {
    expect(settledByTaskEnd(row({ task: B, status: 'blocked', note: 'Waits on review', waitsOn: '#3' }), { taskId: B, status: 'done', ownCard: false }, 50))
      .toMatchObject({ status: 'done', done: true, doneBy: `task:${B}`, doneAt: 50, changedAt: 50, notice: 'ticked', noticeBy: `task:${B}` });
    const done = settledByTaskEnd(row({ task: B, status: 'blocked', note: 'x', waitsOn: '#3' }), { taskId: B, status: 'done', ownCard: false }, 50)!;
    expect(done.note).toBeUndefined();
    expect(done.waitsOn).toBeUndefined();
    expect(settledByTaskEnd(row({ task: B, status: 'todo' }), { taskId: B, status: 'cancelled', ownCard: false }, 50))
      .toMatchObject({ status: 'dropped', done: false, note: 'Cancelled', doneBy: `task:${B}`, notice: 'edited' });
    // What a person added and the agent has not heard of yet stays news as "added".
    expect(settledByTaskEnd(row({ task: B, notice: 'added', noticeBy: 'user:ann' }), { taskId: B, status: 'done', ownCard: false }, 50)).toMatchObject({ notice: 'added', noticeBy: `task:${B}` });
  });

  it('drops the ended task\'s own open work, never marks it Done; leaves finished work, other sections and work another task does', () => {
    const own = { taskId: 'task_aaaaaaaa', status: 'done' as const, ownCard: true };
    expect(settledByTaskEnd(row({}), own, 9)).toMatchObject({ status: 'dropped', done: false, note: 'Still open when the task ended', doneBy: 'system:task-end' });
    expect(settledByTaskEnd(row({}), { ...own, status: 'cancelled' }, 9)).toMatchObject({ status: 'dropped', note: 'Cancelled' });
    expect(settledByTaskEnd(row({ status: 'done', done: true }), own, 9)).toBeUndefined();
    expect(settledByTaskEnd(row({ status: 'dropped', note: 'no' }), own, 9)).toBeUndefined();
    expect(settledByTaskEnd(row({ section: 'you', owner: 'you', status: undefined }), own, 9)).toBeUndefined();
    expect(settledByTaskEnd(row({ deletedAt: 3 }), own, 9)).toBeUndefined();
    expect(settledByTaskEnd(row({ task: B }), own, 9)).toBeUndefined();
    // Another card's work the ended task does not do is not its business.
    expect(settledByTaskEnd(row({}), { ...own, ownCard: false }, 9)).toBeUndefined();
  });
});

describe.each(storeBackends)('the Status card ($name)', ({ open }) => {
  it('keeps four sections; work has a status, blocked says on what, dropped why; answers are the agent\'s', async () => {
    const f = await fixture(open);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dark', title: 'Dark mode', section: 'work', status: 'working', body: 'Uses `prefers-color-scheme`.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'why-old', title: 'Why does the CEO card look old?', section: 'answers', body: 'Same component; different data.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'tradeoffs', title: 'Seen is per person', section: 'info', group: 'Trade-offs', body: '| a | b |\n|---|---|\n| 1 | 2 |' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'redirect', title: 'Add the redirect URI', section: 'you', body: 'In Google Cloud → Credentials.' });
    const list = await f.api.listTodos(f.owner, f.task.id);
    expect(list.items.map((entry) => [entry.id, entry.section, entry.status ?? null, entry.owner])).toEqual([
      ['redirect', 'you', null, 'you'], ['why-old', 'answers', null, 'agent'], ['tradeoffs', 'info', null, 'agent'], ['dark', 'work', 'working', 'agent']]);
    expect(list.items.find((entry) => entry.id === 'tradeoffs')).toMatchObject({ group: 'Trade-offs' });
    await expect(f.api.updateTodo(f.agentToken, f.task.id, 'dark', { status: 'blocked' })).rejects.toThrow(/blocked: say on what/);
    expect(await f.api.updateTodo(f.agentToken, f.task.id, 'dark', { status: 'blocked', waits_on: 'redirect' })).toMatchObject({ status: 'blocked', waitsOn: 'redirect', done: false });
    await expect(f.api.updateTodo(f.agentToken, f.task.id, 'dark', { status: 'dropped' })).rejects.toThrow(/give the reason in note/);
    expect(await f.api.updateTodo(f.agentToken, f.task.id, 'dark', { status: 'dropped', note: 'The theme already has it' })).toMatchObject({ status: 'dropped', note: 'The theme already has it' });
    expect(await f.api.updateTodo(f.agentToken, f.task.id, 'dark', { status: 'done' })).toMatchObject({ status: 'done', done: true, doneBy: 'agent' });
    expect((await f.item(f.owner, 'dark'))?.note).toBeUndefined();
    // done: true on work is Done; a bare done:false brings it back to Working.
    expect(await f.api.updateTodo(f.dev, f.task.id, 'dark', { done: false })).toMatchObject({ status: 'working', done: false });
    await expect(f.api.updateTodo(f.agentToken, f.task.id, 'why-old', { status: 'done' })).rejects.toThrow(/Answers items have no status/);
    await expect(f.api.addTodo(f.owner, f.task.id, { title: 'Why?', section: 'answers' })).rejects.toThrow(/Answers are the agent/);
    // A person adds work for the agent, a note, or a step of their own; the agent hears.
    const asked = (await f.api.addTodo(f.owner, f.task.id, { title: 'Also a high-contrast theme', section: 'work' })).item;
    expect(asked).toMatchObject({ section: 'work', status: 'todo', createdBy: 'user:owner' });
    expect(await f.api.takeTodoNotice(f.task.id)).toContain(`Ann added "Also a high-contrast theme" (Agent's work, id ${asked.id}, Not started)`);
    // A status is anyone's; the words are their maker's.
    await expect(f.api.updateTodo(f.dev, f.task.id, 'why-old', { body: 'No.' })).rejects.toThrow(/only whoever added/);
    // Audited like every change, with section and status.
    const audit = await f.store.auditRecentByActionPrefix('todo.', 100);
    expect(audit.some((entry) => entry.action === 'todo.updated' && entry.detail?.status === 'dropped' && entry.detail?.note === 'The theme already has it')).toBe(true);
  });

  it('is seen per person; an edit leaves it seen, tagged "Updated"; mark all; Archive after two weeks', async () => {
    const f = await fixture(open);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'q1', title: 'Which database?', section: 'answers', body: 'Postgres.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'plan', title: 'The plan', section: 'info', body: 'Step 1.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'build', title: 'Build it', section: 'work', status: 'working' });
    expect((await f.api.listTodos(f.owner, f.task.id)).unseen).toBe(2);
    await expect(f.api.markTodosSeen(f.owner, f.task.id, ['build'])).rejects.toThrow(/not finished yet/);
    await f.api.markTodosSeen(f.owner, f.task.id, ['q1']);
    expect(await f.item(f.owner, 'q1')).toMatchObject({ seenAt: expect.any(Number) });
    expect((await f.item(f.owner, 'q1'))?.unseen).toBeUndefined();
    // Someone else has not seen it.
    expect(await f.item(f.dev, 'q1')).toMatchObject({ unseen: true });
    // A new answer, replaced in place, is a change.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'q1', title: 'Which database?', body: 'SQLite locally, Postgres hosted.' });
    expect(await f.item(f.owner, 'q1')).toMatchObject({ updated: true, seenAt: expect.any(Number), body: 'SQLite locally, Postgres hosted.' });
    expect((await f.item(f.owner, 'q1'))?.unseen).toBeUndefined();
    // Marking it again clears Updated.
    await f.api.markTodosSeen(f.owner, f.task.id, ['q1']);
    expect((await f.item(f.owner, 'q1'))?.updated).toBeUndefined();
    // Finished work can be seen; Mark all as seen is all of a section's ids.
    await f.api.updateTodo(f.agentToken, f.task.id, 'build', { status: 'done' });
    const unseen = (await f.api.listTodos(f.owner, f.task.id)).items.filter((entry) => entry.unseen).map((entry) => entry.id).sort();
    expect(unseen).toEqual(['build', 'plan']);
    await f.api.markTodosSeen(f.owner, f.task.id, unseen);
    expect((await f.api.listTodos(f.owner, f.task.id)).unseen).toBe(0);
    await f.api.markTodosSeen(f.owner, f.task.id, ['plan'], false);
    expect(await f.item(f.owner, 'plan')).toMatchObject({ unseen: true });
    // A viewer may mark what they have seen (it is their own read state), not change the card.
    await f.api.markTodosSeen(f.viewer, f.task.id, ['plan']);
    await expect(f.api.updateTodo(f.viewer, f.task.id, 'build', { status: 'working' })).rejects.toThrow();
    // Only people mark seen.
    await expect(f.api.markTodosSeen(f.agentToken, f.task.id, ['plan'])).rejects.toThrow(/only a person/);
    // Two weeks after it was seen, it is archived (for that reader).
    const later = new TaskTodos(f.store as any, () => Date.now() + 15 * 24 * 3600 * 1000);
    const card = await later.list(f.task.id, { actor: 'user:owner', principal: 'user:owner', userId: 'owner' });
    expect(card.items.find((entry) => entry.id === 'q1')).toMatchObject({ archived: true });
    expect(card.items.find((entry) => entry.id === 'plan')).toMatchObject({ unseen: true });
    expect((await later.list(f.task.id, { actor: 'user:dev', principal: 'user:dev', userId: 'dev' })).items.find((entry) => entry.id === 'q1')?.archived).toBeUndefined();
  });

  it('dismisses a Needs-you step for everyone (the agent told), anything else for the reader alone', async () => {
    const f = await fixture(open);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dpa', title: 'Sign the DPA', section: 'you', body: 'In DocuSign.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'note', title: 'The plan', section: 'info' });
    await f.api.dismissTodo(f.owner, f.task.id, 'dpa');
    expect(await f.item(f.dev, 'dpa')).toMatchObject({ status: 'dropped', done: false });
    expect(await f.api.takeTodoNotice(f.task.id)).toContain('Ann dismissed "Sign the DPA" (Needs you, id dpa)');
    await f.api.dismissTodo(f.dev, f.task.id, 'note');
    expect(await f.item(f.dev, 'note')).toMatchObject({ putAway: true, archived: true });
    expect(await f.item(f.owner, 'note')).toMatchObject({ unseen: true });
    expect(await f.api.takeTodoNotice(f.task.id)).toBeUndefined();
    // A viewer puts away for themselves, but cannot put a step aside for everyone.
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dns', title: 'Add the DNS record', section: 'you', body: 'TXT record.' });
    await expect(f.api.dismissTodo(f.viewer, f.task.id, 'dns')).rejects.toThrow();
    await f.api.dismissTodo(f.viewer, f.task.id, 'note');
    // Put away, then changed: still away, in the Archive, tagged Updated.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'note', title: 'The plan', body: 'Changed.' });
    expect(await f.item(f.dev, 'note')).toMatchObject({ putAway: true, archived: true, updated: true });
    expect((await f.item(f.dev, 'note'))?.unseen).toBeUndefined();
    // Open work is not put away: it shows while it is open.
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'build', title: 'Build it', status: 'working' });
    await expect(f.api.dismissTodo(f.dev, f.task.id, 'build')).rejects.toThrow(/not finished yet/);
  });

  it('answers a repeat as done, not refused: a mark of an item already seen or gone, a delete or put away of one already gone (task #1602)', async () => {
    const f = await fixture(open);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'q1', title: 'Which database?', section: 'answers', body: 'Postgres.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'q2', title: 'Which region?', section: 'answers', body: 'EU.' });
    // The first ✓ writes; a second (a retry, a second click) writes nothing and says so.
    const first = await f.api.markTodosSeen(f.owner, f.task.id, ['q1']);
    expect(first.alreadySeen).toBeUndefined();
    const seenAt = (await f.item(f.owner, 'q1'))?.seenAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await f.api.markTodosSeen(f.owner, f.task.id, ['q1']);
    expect(again.alreadySeen).toEqual(['q1']);
    expect((await f.item(f.owner, 'q1'))?.seenAt).toBe(seenAt);
    // Deleted by the agent while a stale card still showed it: ✓ all succeeds for the rest.
    await f.api.deleteTodo(f.agentToken, f.task.id, 'q2');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'q3', title: 'Which plan?', section: 'answers', body: 'Pro.' });
    const all = await f.api.markTodosSeen(f.owner, f.task.id, ['q2', 'q3']);
    expect(all).toMatchObject({ alreadyGone: ['q2'] });
    expect(all.items.find((entry) => entry.id === 'q3')).toMatchObject({ seenAt: expect.any(Number) });
    // Updated since the mark: ✓ writes again (it clears Updated), so it is not "already seen".
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'q1', title: 'Which database?', body: 'SQLite locally.' });
    expect((await f.api.markTodosSeen(f.owner, f.task.id, ['q1'])).alreadySeen).toBeUndefined();
    expect((await f.item(f.owner, 'q1'))?.updated).toBeUndefined();
    // A second delete is done, not "no Status item" (the CEO's error of 18 Dec); the first is audited once.
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'step', title: 'Gone soon', section: 'info' });
    expect(await f.api.deleteTodo(f.agentToken, f.task.id, 'step')).toEqual({});
    expect(await f.api.deleteTodo(f.agentToken, f.task.id, 'step')).toEqual({ alreadyGone: true });
    expect((await f.store.auditRecentByActionPrefix('todo.deleted', 100)).filter((entry) => entry.detail?.itemId === 'step')).toHaveLength(1);
    // Put away, or put aside, after it was deleted: done too.
    expect(await f.api.dismissTodo(f.owner, f.task.id, 'step')).toMatchObject({ alreadyGone: true });
    // Still refused: what was never allowed (another's item, a question asked in the conversation).
    await f.api.addTodo(f.owner, f.task.id, { id: 'mine', title: 'Mine', section: 'info' });
    await expect(f.api.deleteTodo(f.agentToken, f.task.id, 'mine')).rejects.toThrow(/only whoever added/);
    // update_status says so instead of failing.
    const ops = apiOps(f.api, () => f.agentToken);
    const card = await updateTodos((method, at, body) => ops.todoRequest(method, at, body), f.task.id, [{ id: 'step', delete: true }, { id: 'q3', delete: true }]);
    expect(card.notes).toEqual(['step: already removed']);
    expect(card.items.some((entry) => entry.id === 'q3')).toBe(false);
    // An id that never was (a typo) is refused, not "already removed": the real item stays on the card.
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'deploy', title: 'Deploy', section: 'work' });
    await expect(f.api.deleteTodo(f.agentToken, f.task.id, 'deplyo')).rejects.toThrow(/no Status item deplyo/);
    await expect(updateTodos((method, at, body) => ops.todoRequest(method, at, body), f.task.id, [{ id: 'deplyo', delete: true }])).rejects.toThrow(/no Status item deplyo/);
    expect((await f.api.listTodos(f.agentToken, f.task.id)).items.map((entry) => entry.id)).toContain('deploy');
    // A deleted id is known for one until the agent's next turn begins; then it is gone for good, and a delete is refused again.
    await f.api.deleteTodo(f.agentToken, f.task.id, 'deploy');
    await f.api.takeTodoNotice(f.task.id);
    await expect(f.api.deleteTodo(f.agentToken, f.task.id, 'deploy')).rejects.toThrow(/no Status item deploy/);
    // An id deleted and added again in the same turn starts afresh.
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'again', title: 'First', section: 'info' });
    await f.api.deleteTodo(f.agentToken, f.task.id, 'again');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'again', title: 'Second', section: 'info' });
    expect((await f.api.listTodos(f.agentToken, f.task.id)).items.find((entry) => entry.id === 'again')).toMatchObject({ title: 'Second' });
  });

  it('keeps seen and put away through the agent\'s edits, unless the reader replied to the item since; a seen mark never takes back a put away', async () => {
    const f = await fixture(open);
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    const reply = (token: string, id: string, title: string, text: string, section = 'answers') =>
      f.api.signalTask(token, f.task.id, 'followUp', `> Re: Status · ${section} · ${id} — ${title}\n> excerpt\n\n${text}`);
    const count = async (token: string) => (await f.api.searchTasks(token, f.project.id, '')).statusUnseen?.[f.task.id];
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'seen', title: 'Seen one', section: 'answers', body: 'v1' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'away', title: 'Put away one', section: 'answers', body: 'v1' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'asked', title: 'Asked about', section: 'answers', body: 'v1' });
    await f.api.markTodosSeen(f.owner, f.task.id, ['seen', 'asked']);
    await f.api.dismissTodo(f.owner, f.task.id, 'away');
    expect(await count(f.owner)).toBeUndefined();
    // The owner replies to one of them (Re: Status).
    await later();
    await reply(f.owner, 'asked', 'Asked about', 'Why?');
    expect(await f.item(f.owner, 'asked')).toMatchObject({ seenAt: expect.any(Number) });
    expect((await f.item(f.owner, 'asked'))?.unseen).toBeUndefined();
    // The agent rewrites all three.
    await later();
    for (const id of ['seen', 'away', 'asked']) await f.api.addTodo(f.agentToken, f.task.id, { id, title: (await f.item(f.agentToken, id))!.title, body: 'v2' });
    expect(await f.item(f.owner, 'seen')).toMatchObject({ updated: true, seenAt: expect.any(Number) });
    expect((await f.item(f.owner, 'seen'))?.unseen).toBeUndefined();
    expect(await f.item(f.owner, 'away')).toMatchObject({ updated: true, putAway: true, archived: true });
    expect((await f.item(f.owner, 'away'))?.unseen).toBeUndefined();
    // Only the one they replied to is new to them, on the card and in lists.
    expect(await f.item(f.owner, 'asked')).toMatchObject({ unseen: true, updated: true });
    expect((await f.api.listTodos(f.owner, f.task.id)).unseen).toBe(1);
    expect(await count(f.owner)).toBe(1);
    // Marking it ends following: the next edit leaves it seen.
    await f.api.markTodosSeen(f.owner, f.task.id, ['asked']);
    expect(await count(f.owner)).toBeUndefined();
    await later();
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'asked', title: 'Asked about', body: 'v3' });
    expect(await f.item(f.owner, 'asked')).toMatchObject({ updated: true });
    expect((await f.item(f.owner, 'asked'))?.unseen).toBeUndefined();
    expect(await count(f.owner)).toBeUndefined();
    // A reply to a put-away item follows it too: its next change brings it back from the Archive.
    await reply(f.owner, 'away', 'Put away one', 'One more thing.');
    expect(await f.item(f.owner, 'away')).toMatchObject({ putAway: true, archived: true });
    await later();
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'away', title: 'Put away one', body: 'v3' });
    expect(await f.item(f.owner, 'away')).toMatchObject({ unseen: true, updated: true });
    expect((await f.item(f.owner, 'away'))?.archived).toBeUndefined();
    // Marked seen then, it is put away again: a seen mark never takes back a put away.
    await f.api.markTodosSeen(f.owner, f.task.id, ['away']);
    expect(await f.item(f.owner, 'away')).toMatchObject({ putAway: true, archived: true });
    expect((await f.store.statusSeenMarks(f.task.id, 'owner')).get('away')).toMatchObject({ putAway: true });
    expect((await f.store.statusSeenMarks(f.task.id, 'owner')).get('away')?.follow).toBeUndefined();
    // Only "Mark as new" takes it back.
    await f.api.markTodosSeen(f.owner, f.task.id, ['away'], false);
    expect(await f.item(f.owner, 'away')).toMatchObject({ unseen: true });
    expect((await f.item(f.owner, 'away'))?.putAway).toBeUndefined();
    // Following is per person, and only by people: the developer's marks are their own.
    expect(await f.item(f.dev, 'seen')).toMatchObject({ unseen: true });
    // A reply to a Needs-you step, a deleted item or an unknown id follows nothing; a plain message neither.
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'dpa', title: 'Sign the DPA', section: 'you', body: 'In DocuSign.' });
    await reply(f.owner, 'dpa', 'Sign the DPA', 'Done?', 'you');
    await reply(f.owner, 'nope', 'Nothing', 'Hm');
    await f.api.signalTask(f.owner, f.task.id, 'followUp', 'Just a message about seen.');
    const marks = await f.store.statusSeenMarks(f.task.id, 'owner');
    expect([...marks.keys()].sort()).toEqual(['asked', 'seen']);
    expect([...marks.values()].some((mark) => mark.follow)).toBe(false);
  });

  it('links each item to the agent message it came from, and keeps the agent\'s Now line while the task\'s state stands', async () => {
    const f = await fixture(open);
    const started = Date.now();
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'a', title: 'Answer', section: 'answers', body: 'Yes.' });
    await f.store.saveView(f.task.id, f.view({ messages: [{ id: 'm0', role: 'user', text: 'ship', ts: 1 }, { id: 'a7', role: 'agent', text: 'Done.', ts: started + 60_000 }] }));
    expect((await f.api.getTaskView(f.owner, f.task.id))?.todos?.items.find((entry) => entry.id === 'a')?.from).toEqual({ messageId: 'a7', at: started + 60_000 });
    // A person's item came from no agent message.
    const mine = (await f.api.addTodo(f.owner, f.task.id, { title: 'A note', section: 'info' })).item;
    expect((await f.api.getTaskView(f.owner, f.task.id))?.todos?.items.find((entry) => entry.id === mine.id)?.from).toBeUndefined();
    expect(await f.api.setStatusNow(f.agentToken, f.task.id, 'Writing the migration')).toMatchObject({ now: { text: 'Writing the migration', state: 'do/active/' } });
    expect((await f.api.listTodos(f.owner, f.task.id)).now).toMatchObject({ text: 'Writing the migration', state: 'do/active/' });
    await expect(f.api.setStatusNow(f.agentToken, f.task.id, 'x'.repeat(121))).rejects.toThrow(/at most 120/);
    expect(await f.api.setStatusNow(f.agentToken, f.task.id, '')).toEqual({ now: null });
    expect((await f.api.listTodos(f.owner, f.task.id)).now).toBeUndefined();
  });

  it('update_status sets sections, statuses and the Now line, and returns the card compactly; update_todo still works', async () => {
    const f = await fixture(open);
    const ops = apiOps(f.api, () => f.agentToken);
    const request = (method: string, at: string, body?: unknown) => ops.todoRequest(method, at, body);
    const card = await updateTodos(request, f.task.id, [
      { id: 'login', title: 'Sign in with Google', status: 'working' },
      { id: 'q', section: 'answers', title: 'Does it work on phones?', body: 'Yes, full-screen.' },
      { id: 'login', status: 'blocked', waits_on: '#12', note: 'Needs the OAuth client' },
    ], 'Waiting on the OAuth client');
    expect(card).toEqual({ now: 'Waiting on the OAuth client', items: [
      { id: 'q', section: 'answers', title: 'Does it work on phones?', body: 'Yes, full-screen.' },
      { id: 'login', section: 'work', title: 'Sign in with Google', status: 'blocked', note: 'Needs the OAuth client', waits_on: '#12' }] });
    // The old `owner` is still read: "you" is Needs you.
    const old = await updateTodos(request, f.task.id, [{ id: 'dns', title: 'Add the DNS record', owner: 'you', body: 'TXT.' }]);
    expect(old.items.find((entry) => entry.id === 'dns')).toMatchObject({ section: 'you', done: false });
  });

  it('closes an item when the task that does it ends; the agent hears it, may reopen it, and a page showing the card re-reads it', async () => {
    const f = await fixture(open);
    const child = async (title: string) => {
      const task = await f.store.createTask({ projectId: f.project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: title } as any });
      await f.store.saveView(task.id, f.view({ taskId: task.id, title }));
      return task;
    };
    const end = (id: string, status: 'done' | 'cancelled') => f.store.saveView(id, f.view({ taskId: id, stage: status, status }));
    const sync = await child('Make sync fast'), relay = await child('Home relay');
    const linked = await f.api.addTodo(f.agentToken, f.task.id, { id: 'sync', title: 'Make sync fast', status: 'working', task: `#${sync.num}` });
    expect(linked.item).toMatchObject({ task: sync.id, taskLink: { num: sync.num, path: expect.stringContaining(`/tasks/${sync.num}`) }, status: 'working' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'relay', title: 'Home relay', status: 'blocked', note: 'Waits on its review', task: relay.id });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'other', title: 'Something else', status: 'working' });
    await f.api.takeTodoNotice(f.task.id);

    await end(sync.id, 'done');
    expect(await f.item(f.owner, 'sync')).toMatchObject({ status: 'done', done: true, doneBy: `task:${sync.id}`, doneByLabel: `Task #${sync.num}` });
    expect(await f.item(f.owner, 'other')).toMatchObject({ status: 'working' });
    await end(relay.id, 'cancelled');
    expect(await f.item(f.owner, 'relay')).toMatchObject({ status: 'dropped', note: 'Cancelled', done: false });
    const notice = await f.api.takeTodoNotice(f.task.id);
    expect(notice).toContain(`Task #${sync.num} ticked off "Make sync fast" (Agent's work, id sync, Done)`);
    expect(notice).toContain(`Task #${relay.num} changed "Home relay" (Agent's work, id relay, Dropped: Cancelled)`);
    const events = await f.store.eventsOfType(f.task.id, 'status.updated');
    expect(events.filter((event) => event.type === 'status.updated').map((event) => event.payload)).toEqual([
      { by: sync.id, ended: 'done', items: [{ id: 'sync', status: 'done' }] }, { by: relay.id, ended: 'cancelled', items: [{ id: 'relay', status: 'dropped' }] }]);
    const audit = await f.store.auditRecentByActionPrefix('todo.', 100);
    expect(audit.find((entry) => entry.detail?.itemId === 'sync' && entry.action === 'todo.ticked')).toMatchObject({ principalId: `task:${sync.id}`,
      detail: { taskId: f.task.id, ended: { taskId: sync.id, status: 'done' } } });

    // Reopened by the agent, it stays open: only the task's end closes it, once.
    expect(await f.api.updateTodo(f.agentToken, f.task.id, 'sync', { status: 'working' })).toMatchObject({ status: 'working' });
    await f.store.saveView(sync.id, f.view({ taskId: sync.id, stage: 'done', status: 'done', updatedAt: 2 }));
    expect(await f.item(f.owner, 'sync')).toMatchObject({ status: 'working' });
    // Linked to a task that has already ended: closed at once.
    expect(await f.api.updateTodo(f.agentToken, f.task.id, 'other', { task: sync.id })).toMatchObject({ status: 'done', doneBy: `task:${sync.id}` });
  });

  it('drops a task\'s own open work when it ends, never Done; work another live task does follows that task', async () => {
    const f = await fixture(open);
    const other = await f.store.createTask({ projectId: f.project.id, title: 'Docs', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'docs' } as any });
    await f.store.saveView(other.id, f.view({ taskId: other.id }));
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'verify', title: 'Verify after deploy', status: 'working' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'built', title: 'Build it', status: 'done' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'docs', title: 'Docs', status: 'working', task: other.id });
    await f.store.saveView(f.task.id, f.view({ stage: 'done', status: 'done' }));
    expect(await f.item(f.owner, 'verify')).toMatchObject({ status: 'dropped', note: 'Still open when the task ended', doneByLabel: 'tavya' });
    expect(await f.item(f.owner, 'built')).toMatchObject({ status: 'done', doneBy: 'agent' });
    expect(await f.item(f.owner, 'docs')).toMatchObject({ status: 'working' });
    // Its own card's page re-reads on its own view.updated: no status.updated for it.
    expect((await f.store.eventsOfType(f.task.id, 'status.updated')).length > 0).toBe(false);
    await f.store.saveView(other.id, f.view({ taskId: other.id, stage: 'done', status: 'done' }));
    expect(await f.item(f.owner, 'docs')).toMatchObject({ status: 'done', doneBy: `task:${other.id}` });
  });

  it('names the task that does an item by #number in its project or by an id the caller may read', async () => {
    const f = await fixture(open);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'w', title: 'Work' });
    await expect(f.api.updateTodo(f.agentToken, f.task.id, 'w', { task: '#999' })).rejects.toThrow(/^task #999: There is no task #999 in project /);
    await expect(f.api.updateTodo(f.agentToken, f.task.id, 'w', { task: f.task.id })).rejects.toThrow(/own card/);
    await expect(f.api.updateTodo(f.agentToken, f.task.id, 'w', { task: 'later' })).rejects.toThrow(/task must be the task that does this item/);
    const elsewhere = await f.store.createProject('Elsewhere');
    const hidden = await f.store.createTask({ projectId: elsewhere.id, title: 'Hidden', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x' } as any });
    await expect(f.api.updateTodo(f.agentToken, f.task.id, 'w', { task: hidden.id })).rejects.toThrow();
    expect((await f.item(f.owner, 'w'))?.task).toBeUndefined();
    // update_status says which task does it, and "" unlinks it.
    const ops = apiOps(f.api, () => f.agentToken);
    const request = (method: string, at: string, body?: unknown) => ops.todoRequest(method, at, body);
    const sibling = await f.store.createTask({ projectId: f.project.id, title: 'Sibling', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'x' } as any });
    expect((await updateTodos(request, f.task.id, [{ id: 'w', task: `#${sibling.num}` }])).items).toEqual([{ id: 'w', section: 'work', title: 'Work', status: 'todo', task: sibling.id }]);
    expect((await updateTodos(request, f.task.id, [{ id: 'w', task: '' }])).items).toEqual([{ id: 'w', section: 'work', title: 'Work', status: 'todo' }]);
  });

  it('lists each section newest first by its last change: an edit brings an old item to the top, a no-op or a seen mark leaves it (§ Order)', async () => {
    const f = await fixture(open);
    const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
    const add = async (input: Record<string, unknown>) => { await f.api.addTodo(f.agentToken, f.task.id, input as any); await tick(); };
    for (const id of ['a1', 'a2', 'a3']) await add({ id, title: `Question ${id}`, section: 'answers', body: `Answer ${id}.` });
    for (const [id, group] of [['i1', 'Design'], ['i2', ''], ['i3', 'Design']]) await add({ id, title: `Note ${id}`, section: 'info', ...(group ? { group } : {}) });
    for (const [id, status] of [['w1', 'working'], ['w2', 'todo'], ['w3', 'working'], ['w4', 'done'], ['w5', 'done'], ['w6', 'todo']])
      await add({ id, title: `Work ${id}`, status });
    for (const id of ['s1', 's2']) await add({ id, title: `Step ${id}`, section: 'you', body: 'How.' });
    const ids = async (token = f.owner) => (await f.api.listTodos(token, f.task.id)).items.filter((item) => !item.kind).map((item) => item.id);
    // Needs you, Answers, Info, then work by status (working, not started, done): newest first within each.
    const first = ['s2', 's1', 'a3', 'a2', 'a1', 'i3', 'i2', 'i1', 'w3', 'w1', 'w6', 'w2', 'w5', 'w4'];
    expect(await ids()).toEqual(first);
    // The oldest answer rewritten: on top of its section.
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'a1', title: 'Question a1', body: 'Answer a1, revised.' });
    await tick();
    const edited = ['s2', 's1', 'a1', 'a3', 'a2', 'i3', 'i2', 'i1', 'w3', 'w1', 'w6', 'w2', 'w5', 'w4'];
    expect(await ids()).toEqual(edited);
    // Said again unchanged (as an agent does when it restates its card), or marked seen: nothing moves.
    const before = await f.item(f.owner, 'a2');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'a2', title: 'Question a2', section: 'answers', body: 'Answer a2.' });
    await f.api.updateTodo(f.agentToken, f.task.id, 'w1', { status: 'working' });
    await f.api.markTodosSeen(f.owner, f.task.id, ['a2', 'w4']);
    expect((await f.item(f.owner, 'a2'))?.changedAt).toBe(before?.changedAt);
    expect(await ids()).toEqual(edited);
    // A status change, a person's tick and finishing work are changes: each comes to the top of its block.
    await f.api.updateTodo(f.agentToken, f.task.id, 'w2', { status: 'working' });
    await tick();
    await f.api.updateTodo(f.owner, f.task.id, 's1', { done: true });
    await tick();
    await f.api.updateTodo(f.agentToken, f.task.id, 'w4', { status: 'blocked', note: 'Reopened: waits on the DNS' });
    await tick();
    await f.api.updateTodo(f.agentToken, f.task.id, 'w1', { status: 'done' });
    const later = ['s2', 's1', 'a1', 'a3', 'a2', 'i3', 'i2', 'i1', 'w2', 'w3', 'w4', 'w6', 'w1', 'w5'];
    expect(await ids()).toEqual(later);
    // Every reader, and the agent through update_status, reads the same order.
    expect(await ids(f.dev)).toEqual(later);
    const ops = apiOps(f.api, () => f.agentToken);
    const card = await updateTodos((method, at, body) => ops.todoRequest(method, at, body), f.task.id, []);
    expect(card.items.map((item: { id: string }) => item.id)).toEqual(later);
    // For me lists a task's open steps newest first too.
    await add({ id: 's3', title: 'Step s3', section: 'you', body: 'How.' });
    expect((await f.store.openStatusSteps([f.project.id])).map((step) => step.id)).toEqual(['s3', 's2']);
    // A hand-made order is refused: it would hold only until the next edit.
    await expect(f.api.orderTodos(f.owner, f.task.id, ['a2'])).rejects.toThrow(/newest first/);
  });

  it('reads a 100-item card in as many queries as a 5-item one, the order costing no query (§ Order: the read path)', async () => {
    const f = await fixture(open);
    const reads = async () => {
      const prepare = f.store.db.prepare.bind(f.store.db);
      const seen: string[] = [];
      (f.store.db as any).prepare = (sql: string) => { seen.push(sql); return prepare(sql); };
      const started = performance.now();
      try { await f.api.listTodos(f.owner, f.task.id); } finally { (f.store.db as any).prepare = prepare; }
      return { queries: seen.length, ms: performance.now() - started };
    };
    for (let i = 0; i < 5; i++) await f.api.addTodo(f.agentToken, f.task.id, { id: `s${i}`, title: `Answer ${i}`, section: 'answers', body: 'x'.repeat(400) });
    // Each write re-reads what the task needs in the background (TaskNeedsWatch): let that finish first.
    const settled = async () => { await new Promise((resolve) => setTimeout(resolve, 400)); await reads(); };
    await settled();
    const small = await reads();
    const sections = ['answers', 'info', 'work', 'you'] as const;
    for (let i = 5; i < 100; i++) {
      const section = sections[i % 4]!;
      await f.api.addTodo(f.agentToken, f.task.id, { id: `s${i}`, title: `Item ${i}`, section, body: 'x'.repeat(400),
        ...(section === 'work' ? { status: (['working', 'todo', 'done', 'dropped', 'blocked'] as const)[i % 5], ...(i % 5 >= 3 ? { note: 'why' } : {}) } : {}) });
    }
    await settled();
    const large = await reads();
    expect((await f.api.listTodos(f.owner, f.task.id)).items).toHaveLength(100);
    expect(large.queries).toBe(small.queries);
    // Generous bound: a sort of 100 in memory; the read itself is one indexed range scan (PRIMARY KEY (taskId, id)).
    expect(large.ms).toBeLessThan(1500);
    console.info(`Status read: 5 items ${small.queries} queries ${small.ms.toFixed(1)} ms; 100 items ${large.queries} queries ${large.ms.toFixed(1)} ms`);
  });

  it('lists what the task waits on newest first, above the Needs-you steps', async () => {
    const f = await fixture(open);
    const form = (title: string) => `\`\`\`form\n${JSON.stringify({ title, fields: [{ name: 'x', label: title }] })}\n\`\`\``;
    const at = Date.parse('2026-12-20T00:00:00Z');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'step', title: 'Add the DNS record', section: 'you', body: 'TXT.' });
    await f.store.saveView(f.task.id, f.view({ messages: [{ id: 'm0', role: 'user', text: 'ship', ts: at },
      { id: 'q1', role: 'agent', text: form('Which domain?'), ts: at + 1000 }, { id: 'q2', role: 'agent', text: form('Which region?'), ts: at + 2000 }] }));
    const you = (await f.api.listTodos(f.owner, f.task.id)).items.filter((item) => item.section === 'you').map((item) => item.id);
    expect(you).toEqual(['form:q2:0', 'form:q1:0', 'step']);
  });

  it('lists each task\'s new items and Needs-you steps for its person in lists and For me', async () => {
    const f = await fixture(open);
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'redirect', title: 'Add the redirect URI', section: 'you', body: 'In Google Cloud.' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'plan', title: 'The plan', section: 'info' });
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'w', title: 'Build it', status: 'done' });
    const forMe = await f.api.searchTasks(f.owner, f.project.id, 'for:me');
    expect(forMe.tasks.map((task) => task.id)).toContain(f.task.id);
    expect(forMe.reasons?.[f.task.id]).toContain('needs-you');
    expect(forMe.statusSteps?.[f.task.id]).toEqual([{ id: 'redirect', title: 'Add the redirect URI' }]);
    expect(forMe.statusUnseen?.[f.task.id]).toBe(2);
    // Not the developer's: the steps wait on the task's person.
    const theirs = await f.api.searchTasks(f.dev, f.project.id, 'for:me');
    expect(theirs.tasks.map((task) => task.id)).not.toContain(f.task.id);
    expect((await f.api.searchTasks(f.dev, f.project.id, '')).statusUnseen?.[f.task.id]).toBe(2);
    await f.api.markTodosSeen(f.owner, f.task.id, ['plan', 'w']);
    await f.api.updateTodo(f.owner, f.task.id, 'redirect', { done: true });
    const after = await f.api.searchTasks(f.owner, f.project.id, '');
    expect(after.statusUnseen?.[f.task.id]).toBeUndefined();
    expect(after.statusSteps?.[f.task.id]).toBeUndefined();
  });

  // #1800: tavya #1605 (cancelled) and #1579, #1723, #1730 (done) sat in the owner's For you for days
  // as "Needs you" because a step was still open on their cards: 41 steps on 27 finished tasks.
  it('a finished task waits on nobody: its open Needs-you steps leave For me (they stay on its card)', async () => {
    for (const ended of ['done', 'cancelled'] as const) {
      const f = await fixture(open);
      await f.api.addTodo(f.agentToken, f.task.id, { id: 'top-up', title: 'Top up fal.ai', section: 'you', body: 'At fal.ai → Billing.' });
      expect((await f.api.searchTasks(f.owner, f.project.id, 'for:me')).tasks.map((task) => task.id)).toContain(f.task.id);
      await f.store.saveView(f.task.id, f.view({ stage: ended, status: ended }));
      const forMe = await f.api.searchTasks(f.owner, f.project.id, 'for:me');
      expect(forMe.tasks.map((task) => task.id)).not.toContain(f.task.id);
      expect(forMe.statusSteps?.[f.task.id]).toBeUndefined();
      expect((await f.item(f.owner, 'top-up'))?.done).toBe(false);
    }
  });
});

/** The to-do list as tasks wrote it before the Status card: its rows, its migration. */
const OLD_TABLE = `CREATE TABLE task_todos (
  taskId TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, body TEXT, position REAL, owner TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0, doneBy TEXT, doneAt INTEGER,
  createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
  deletedAt INTEGER, notice TEXT, noticeBy TEXT, PRIMARY KEY (taskId, id))`;
const OLD_ROWS: Array<[string, string, string, number, number | null]> = [
  // id, text, owner, done, doneAt
  ['step', 'Add the DNS record', 'you', 0, null],
  ['shipped', 'Ship the login', 'agent', 1, 1_000],
  ['open', 'Write the docs', 'agent', 0, null],
  ['ticked', 'Sign the DPA', 'you', 1, 2_000],
];
async function expectMigrated(store: Store) {
  const rows = new Map((await store.todoRows('t1')).map((row) => [row.id, row]));
  expect(rows.get('step')).toMatchObject({ section: 'you', owner: 'you', done: false, changedAt: 500 });
  expect(rows.get('step')?.status).toBeUndefined();
  expect(rows.get('shipped')).toMatchObject({ section: 'work', status: 'done', done: true, seenAllAt: 1_000 });
  expect(rows.get('open')).toMatchObject({ section: 'work', status: 'working', done: false });
  expect(rows.get('open')?.seenAllAt).toBeUndefined();
  expect(rows.get('ticked')).toMatchObject({ section: 'you', done: true, seenAllAt: 2_000 });
  // A finished item from before is seen by everyone: no flood of "new" on long cards.
  expect(seenState(rows.get('shipped')!, undefined, 5_000)).toMatchObject({ unseen: false });
}

describe('migration from the to-do list', () => {
  it('maps every row on SQLite: "you" → Needs you, the agent\'s → its work (done → Done, seen by all; open → Working)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-migration-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'karmax.db');
    const db = new DatabaseSync(file);
    db.exec(OLD_TABLE);
    for (const [id, text, owner, done, doneAt] of OLD_ROWS)
      db.prepare('INSERT INTO task_todos (taskId, id, text, owner, done, doneAt, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('t1', id, text, owner, done, doneAt, 'agent', 100, 500);
    db.close();
    const store = await Store.create(file);
    cleanup.push(() => store.close());
    await expectMigrated(store);
    // Opening it again changes nothing more.
    await store.close();
    const again = await Store.create(file);
    cleanup.push(() => again.close());
    await expectMigrated(again);
  });

  const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
  (postgresUrl ? it : it.skip)('maps every row on PostgreSQL the same way', async () => {
    const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    cleanup.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    await admin.query(`CREATE SCHEMA ${schema}`);
    // tavya's PostgreSQL schema keeps camelCase names quoted.
    const quoted = (sql: string) => sql.replace(/\b([a-z]+[A-Z]\w*)\b/g, '"$1"');
    await admin.query(quoted(OLD_TABLE).replace('CREATE TABLE task_todos', `CREATE TABLE ${schema}.task_todos`));
    for (const [id, text, owner, done, doneAt] of OLD_ROWS)
      await admin.query(quoted(`INSERT INTO ${schema}.task_todos (taskId, id, text, owner, done, doneAt, createdBy, createdAt, updatedAt) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`),
        ['t1', id, text, owner, done, doneAt, 'agent', 100, 500]);
    const url = new URL(postgresUrl!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const store = await Store.create(url.toString());
    cleanup.push(() => store.close());
    await expectMigrated(store);
    // No index of the seen table holds long text: its key is three short ids.
    const { rows } = await admin.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename IN ('task_todos', 'task_status_seen')`, [schema]);
    expect(rows.map((row) => row.indexdef).join('\n')).not.toMatch(/\b(text|body|note|title)\b[,)]/i);
  });
});
