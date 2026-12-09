import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { ASKS_STAY_OPEN_FROM, askClosuresKey, conversationAsks, type TodoAsk } from '../src/domain/task-asks.js';
import { updateTodos } from '../src/platform/todo-tool.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A question stays open until it is answered (task #1361, wiki
 * features/task-status § One copy of a question). On 2026-12-09 the CEO
 * (personal/ceo #2) asked the owner "Files: two decisions" (a744). A minute
 * later its sub-task #1343's Review request and #1342's report arrived, the
 * CEO answered them, and the form was "superseded": off Needs you. It asked
 * again (a749), which Replaced a744; ninety minutes later another sub-task's
 * Review request superseded a749 in turn. The card then listed a744 as
 * Replaced by form:a749:0, an ask no list showed (withdraw_ask said "no
 * question form:a749:0"), and the owner saw nothing to answer while the CEO
 * kept telling them the form was under Needs you.
 */

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

const T = ASKS_STAY_OPEN_FROM + 3_600_000;
const FILES = '```form\n' + JSON.stringify({ title: 'Files: two decisions', fields: [
  { name: 'bookmarks', label: 'Who sees a file you bookmark?', type: 'choice', options: ['Only me', 'Everyone in the project'] },
  { name: 'admin', label: "Can organization admins open a member's My files?", type: 'choice', options: ['Yes, logged', 'No'] },
] }) + '\n```';
const PROMPT = { id: 'm0', role: 'user', text: 'Run the organization.', ts: T - 1_000_000, author: 'user:owner', authorLabel: 'Ann' };
const agent = (id: string, ts: number, text: string, more: object = {}) => ({ id, role: 'agent', text, ts, ...more });
const person = (id: string, ts: number, text: string) => ({ id, role: 'user', text, ts, author: 'user:owner', authorLabel: 'Ann' });
const fromTask = (id: string, ts: number, task: string, text: string) => ({ id, role: 'user', text, ts, author: `task:${task}`, authorLabel: `Task ${task}` });

/** The CEO's conversation of 2026-12-09 05:41–07:33 UTC, abridged (ids as they were). */
const CEO_1209 = [PROMPT,
  fromTask('u3a1eab39-fccc-417e-a92f-c9039e872595', T, 'task_1342', 'Files → Google Drive (#1342): the design is ready for your review.'),
  agent('a744', T + 62_000, `#1342 finished the Files design.\n\n${FILES}`),
  fromTask('u-review-task_1343-run-1', T + 72_000, 'task_1343', 'Task #1343 "Status card: a big Reply button", which you created, is ready for your review.'),
  fromTask('u5c261716-1b40-4654-b6ab-ad9f5b31c053', T + 118_000, 'task_1342', 'Files → Drive (#1342), on your conditions: …'),
  agent('a747', T + 143_000, 'I approved #1343. Three questions are still waiting for you: the Files form in my previous message.'),
  person('u217fb735-75ca-4bf8-85c5-4c3a4e876ce3', T + 243_000, 'The expanded status card should be a Status tab.'),
  agent('a749', T + 373_000, `I've started #1348. My Files question no longer shows on my Status card; here it is again:\n\n${FILES}`),
  fromTask('u-review-task_1340-run-1', T + 5_346_000, 'task_1340', 'Task #1340 "Task Parameters page", which you created, is ready for your review.'),
  agent('a751', T + 5_445_000, 'I approved #1340. The Files form is under Needs you.'),
  person('udba953bd-3a9a-4702-b905-4a66381c61ec', T + 6_317_000, 'pramana #231 keeps showing "Needs an OpenRouter account".'),
  agent('a755', T + 6_371_000, 'I\'ve started #1352. The Files form is under Needs you.'),
];
const CEO_VIEW = { status: 'waiting', messages: CEO_1209, waitingFor: { kind: 'timer', summary: 'Checks in', detail: 'Checks in again within 24 hours', until: T + 86_400_000 } };

const byId = (asks: TodoAsk[]) => Object.fromEntries(asks.map((ask) => [ask.id, ask]));
/** Every Replaced ask names one the same list shows: never one nobody can see or answer. */
const replacementsListed = (asks: TodoAsk[]) => asks.filter((ask) => ask.replaced).map((ask) => [ask.id, asks.some((other) => other.id === ask.replaced!.by)]);

describe('a question stays open until it is answered (#1361)', () => {
  it('the CEO\'s "Files: two decisions": under the earlier rule the current copy vanished and the earlier one was Replaced by it', () => {
    const asks = byId(conversationAsks(CEO_VIEW as any, { openFrom: Number.POSITIVE_INFINITY }));
    expect(asks['form:a744:0']?.replaced?.by).toBe('form:a749:0');
    expect(asks['form:a749:0']).toBeUndefined();
  });

  it('now: the re-asked copy is open on the card, the first Replaced by it; nobody else\'s message closes it', () => {
    const asks = conversationAsks(CEO_VIEW as any);
    expect(asks.map((ask) => [ask.id, ask.done, ask.replaced?.by])).toEqual([['form:a744:0', false, 'form:a749:0'], ['form:a749:0', false, undefined]]);
    expect(replacementsListed(asks)).toEqual([['form:a744:0', true]]);
    // Answered by the owner, it is done; the copy it replaced stays Replaced.
    const answered = conversationAsks({ ...CEO_VIEW, messages: [...CEO_1209,
      person('u-answer', T + 7_000_000, "- Who sees a file you bookmark?: Only me\n- Can organization admins open a member's My files?: Yes, logged")] } as any);
    expect(answered.map((ask) => [ask.id, ask.done, ask.replaced?.by])).toEqual([['form:a744:0', false, 'form:a749:0'], ['form:a749:0', true, undefined]]);
  });

  it('a question in prose is answered by a person or the task it reports to — never by a task reporting to it', () => {
    const asked = agent('ask-1', T, 'Should the approving agent be called "Approver"?', { asks: true });
    const open = (messages: object[], answeringTasks?: string[]) => conversationAsks({ status: 'active', messages: [PROMPT, asked, ...messages] } as any,
      answeringTasks ? { answeringTasks } : {}).filter((ask) => !ask.done).map((ask) => ask.id);
    expect(open([fromTask('u-review-x-1', T + 1, 'task_child', 'Task #9 is ready for your review.'), agent('a2', T + 2, 'Approved #9.')])).toEqual(['question:ask-1']);
    expect(open([fromTask('u2', T + 1, 'task_parent', 'Yes, Approver.')], ['task_parent'])).toEqual([]);
    expect(open([person('u2', T + 1, 'Yes.')])).toEqual([]);
    // A form is answered by its answer, from a person — not by a sub-task that happens to write one.
    const form = agent('a1', T, FILES);
    const answer = "- Who sees a file you bookmark?: Only me\n- Can organization admins open a member's My files?: No";
    const done = (message: object) => conversationAsks({ status: 'active', messages: [PROMPT, form, message] } as any)[0]!.done;
    expect(done(fromTask('u3', T + 1, 'task_child', answer))).toBe(false);
    expect(done(person('u3', T + 1, answer))).toBe(true);
  });

  it('closed by `replaces` only once the question replacing it exists; otherwise it stays open', () => {
    const first = agent('ask-1', T, FILES, { asks: true });
    const closed = { 'form:ask-1:0': { how: 'replaced' as const, by: 'agent', at: T + 10 } };
    // The pause closed it, then failed before its question was written: nothing replaced it.
    let asks = conversationAsks({ status: 'active', messages: [PROMPT, first, agent('a2', T + 20, 'Working.')] } as any, { closed });
    expect(asks.map((ask) => [ask.id, ask.done, ask.replaced])).toEqual([['form:ask-1:0', false, undefined]]);
    // The new question came: Replaced by it.
    const second = agent('ask-3', T + 11, 'Reworded.\n\n```form\n{"title":"Files: one decision","fields":[{"name":"admin","label":"Admins?","type":"toggle"}]}\n```', { asks: true });
    asks = conversationAsks({ status: 'active', messages: [PROMPT, first, second] } as any, { closed });
    expect(asks.map((ask) => [ask.id, ask.replaced?.by])).toEqual([['form:ask-1:0', 'form:ask-3:0'], ['form:ask-3:0', undefined]]);
    // Asked again as a wait with no message of its own: Replaced by the wait's question.
    asks = conversationAsks({ status: 'waiting', messages: [PROMPT, first],
      waitingFor: { kind: 'human', reason: 'input', detail: 'Which of the two Files decisions matters more?', until: T + 3_600_000 } } as any, { closed });
    expect(asks.map((ask) => [ask.id, ask.replaced?.by])).toEqual([['form:ask-1:0', 'question:wait'], ['question:wait', undefined]]);
  });

  it('asks from before the rule keep the earlier one, unless the task\'s record moves it earlier (the repair)', () => {
    const early = CEO_1209.map((m) => ({ ...m, ts: m.ts - T + 10_000 }));
    const view = { ...CEO_VIEW, messages: early };
    expect(conversationAsks(view as any).map((ask) => ask.id)).toEqual(['form:a744:0']);
    expect(conversationAsks(view as any, { openFrom: 0 }).map((ask) => [ask.id, ask.replaced?.by])).toEqual([['form:a744:0', 'form:a749:0'], ['form:a749:0', undefined]]);
  });
});

async function fixture(open: () => Promise<Store>) {
  const store = await open();
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }]);
  const project = await store.createProject('Leadership');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  const tokens = new TokenAuthority(store);
  const owner = (await tokens.mintPrincipal('user:owner', await authorization.capabilities('user:owner', project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const client = { workflow: { getHandle: () => ({ signal: async () => {}, query: async () => undefined }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus() });
  const task = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'run it', 'agent:do': { provider: 'mock' } } as any });
  await store.saveView(task.id, { taskId: task.id, title: 'CEO', workflow: 'software-dev', stage: 'do', ...CEO_VIEW,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: Date.now() } as any);
  const caps = ['task:read', 'task:conversation:message', 'task:escalate'] as any;
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: caps, grantorCaps: caps })).token;
  return { store, api, task, owner, agentToken };
}

describe.each(storeBackends)('the card, update_status and withdraw_ask agree on what is open ($name)', ({ open }) => {
  it('lists the current copy open; the Replaced one says so, never `done: false`', async () => {
    const f = await fixture(open);
    const items = (await f.api.listTodos(f.owner, f.task.id)).items.filter((item) => item.kind);
    expect(items.map((item) => [item.id, item.open, item.done, item.replaced?.by])).toEqual([
      ['form:a749:0', true, false, undefined], ['form:a744:0', false, false, 'form:a749:0']]);
    // What the asking agent reads (update_status): `done: false` only for the open one.
    const card = await updateTodos(async (method, path) => {
      expect([method, path]).toEqual(['GET', `/api/tasks/${encodeURIComponent(f.task.id)}/status`]);
      return f.api.listTodos(f.agentToken, f.task.id);
    }, f.task.id, undefined);
    expect(card.items.filter((item) => item.kind)).toEqual([
      { id: 'form:a749:0', kind: 'question', section: 'you', title: 'Files: two decisions', done: false, readOnly: true },
      { id: 'form:a744:0', kind: 'question', section: 'you', title: 'Files: two decisions', replacedBy: 'form:a749:0', readOnly: true }]);
    // Its asker can withdraw the current copy (it was "no question form:a749:0" before).
    const withdrawn = await f.api.withdrawAsk(f.agentToken, 'form:a749:0', { reason: 'Asked again as part of "Four open decisions"' });
    expect(withdrawn).toMatchObject({ id: 'form:a749:0', open: false, withdrawn: { reason: 'Asked again as part of "Four open decisions"' } });
  });

  it('the repair: a task record\'s `openFrom` reopens a question the earlier rule hid; a withdrawal keeps it', async () => {
    const f = await fixture(open);
    const early = CEO_1209.map((m) => ({ ...m, ts: m.ts - T + ASKS_STAY_OPEN_FROM - 86_400_000 }));
    await f.store.saveView(f.task.id, { taskId: f.task.id, title: 'CEO', workflow: 'software-dev', stage: 'do', ...CEO_VIEW, messages: early,
      actions: [], state: {}, updatedAt: Date.now() } as any);
    const openIds = async () => (await f.api.listTodos(f.owner, f.task.id)).items.filter((item) => item.kind && item.open).map((item) => item.id);
    expect(await openIds()).toEqual([]);
    await f.store.kvSet(askClosuresKey(f.task.id), JSON.stringify({ items: {}, openFrom: ASKS_STAY_OPEN_FROM - 30 * 86_400_000 }));
    expect(await openIds()).toEqual(['form:a749:0']);
    await f.api.withdrawAsk(f.agentToken, 'form:a749:0', { reason: 'Settled in chat' });
    expect(JSON.parse((await f.store.kvGet(askClosuresKey(f.task.id)))!)).toMatchObject({ openFrom: ASKS_STAY_OPEN_FROM - 30 * 86_400_000 });
    expect(await openIds()).toEqual([]);
  });
});

/** The count and the repair over every organization (src/scripts/hidden-asks.ts), as an operator runs them. */
describe('hidden-asks: what the earlier rule hid, and the repair', () => {
  const run = async (env: Record<string, string>, ...more: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'src/scripts/hidden-asks.ts', ...more], { env: { ...process.env, ...env }, encoding: 'utf8' })).stdout);
  // The CEO's sequence a day before the rule: hidden by it.
  const shift = ASKS_STAY_OPEN_FROM - 86_400_000 - T;
  const days = String(Math.ceil((Date.now() - (T + shift - 1_000_000)) / 86_400_000) + 1);
  const check = async (f: Awaited<ReturnType<typeof fixture>>, env: Record<string, string>) => {
    await f.store.saveView(f.task.id, { taskId: f.task.id, title: 'CEO', workflow: 'software-dev', stage: 'do', ...CEO_VIEW,
      messages: CEO_1209.map((m) => ({ ...m, ts: m.ts + shift })), actions: [], state: {}, updatedAt: Date.now() } as any);
    const counted = await run(env, '--days', days);
    expect(counted).toMatchObject({ danglingReplaced: 1, hidden: 1, reopened: 1, tasks: 1 });
    expect(counted.organizations).toEqual([{ organization: 'personal', tasks: [{ id: f.task.id, task: 'Leadership #1',
      danglingReplaced: ['form:a744:0'], hidden: ['form:a749:0'], reopened: ['form:a749:0'], counts: [1, 1, 1] }] }]);
    // Counting wrote nothing.
    expect(await f.store.kvGet(askClosuresKey(f.task.id))).toBeUndefined();
    const applied = await run(env, '--days', days, '--tasks', f.task.id, '--apply');
    expect(applied.applied).toEqual([f.task.id]);
    const items = (await f.api.listTodos(f.owner, f.task.id)).items.filter((item) => item.kind);
    expect(items.map((item) => [item.id, item.open, item.replaced?.by])).toEqual([['form:a749:0', true, undefined], ['form:a744:0', false, 'form:a749:0']]);
    // Once is enough: nothing is hidden any more.
    expect(await run(env, '--days', days)).toMatchObject({ danglingReplaced: 0, hidden: 0, reopened: 0, tasks: 0 });
  };

  it('on SQLite', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-asks-'));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(home, 'state'), { recursive: true });
    await check(await fixture(() => Store.create(path.join(home, 'state', 'karmax.db'))), { KARMAX_HOME: home });
  }, 120_000);

  const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
  (postgresUrl ? it : it.skip)('on PostgreSQL', async () => {
    const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: postgresUrl });
    await admin.connect();
    cleanup.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(postgresUrl!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-asks-'));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    await check(await fixture(() => Store.create(url.toString())), { KARMAX_HOME: home, KARMAX_DATABASE_URL: url.toString() });
  }, 120_000);
});
