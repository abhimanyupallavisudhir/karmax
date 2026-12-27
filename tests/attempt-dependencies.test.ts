import { describe, it, expect, beforeEach } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { TriggerScheduler } from '../src/platform/trigger-scheduler.js';
import { GLOBAL_INSTRUCTIONS } from '../src/agent/instructions.js';
import type { KarmaxEvent, TaskRecord, TaskTrigger, TaskView } from '../src/domain/types.js';
import { normalizeFollowUpTriggers, normalizeTriggers, pinOwnAttempt, pinnedAttemptLost, validateTriggers } from '../src/domain/triggers.js';

/**
 * A dependency can wait for one attempt of a task (`exactAttempt`), and a task
 * an agent makes that depends on the agent's own task waits for that agent's
 * attempt. xatra#18 (2026-12-24): attempt 8 landed, and the follow-ups that
 * attempts 1, 2, 4 and 5 had made "for after my changes land" all started.
 */

describe('pinnedAttemptLost (pure)', () => {
  const ref = '#18 attempt 3';
  it('success: lost once cancelled, or overtaken where only one attempt may land; a failed attempt alone can still be retried', () => {
    expect(pinnedAttemptLost(undefined, ref, { status: 'active' })).toBeUndefined();
    expect(pinnedAttemptLost(undefined, ref, { status: 'done' })).toBeUndefined();
    expect(pinnedAttemptLost(undefined, ref, { status: 'failed' })).toBeUndefined();
    expect(pinnedAttemptLost(undefined, ref, { status: 'cancelled' })).toBe('Not started: it waited for #18 attempt 3, which was cancelled.');
    expect(pinnedAttemptLost('success', ref, { status: 'cancelled', chosen: { attemptNumber: 8, status: 'done' }, exclusive: true }))
      .toBe('Not started: it waited for #18 attempt 3, which was cancelled (attempt 8 landed instead).');
    expect(pinnedAttemptLost('done', ref, { status: 'failed', chosen: { attemptNumber: 8, status: 'merging' }, exclusive: true }))
      .toBe('Not started: it waited for #18 attempt 3, which can no longer land (attempt 8 is landing instead).');
    // Kept alternatives may land too.
    expect(pinnedAttemptLost(undefined, ref, { status: 'failed', chosen: { attemptNumber: 8, status: 'done' }, exclusive: false })).toBeUndefined();
  });

  it('settled is always met in the end; failed is lost once the attempt ended otherwise', () => {
    expect(pinnedAttemptLost('settled', ref, { status: 'cancelled', chosen: { attemptNumber: 8 }, exclusive: true })).toBeUndefined();
    expect(pinnedAttemptLost('failed', ref, { status: 'failed' })).toBeUndefined();
    expect(pinnedAttemptLost('failed', ref, { status: 'done' })).toBe('Not started: it was to follow #18 attempt 3 failing, and it landed.');
    expect(pinnedAttemptLost('failed', ref, { status: 'cancelled' })).toBe('Not started: it was to follow #18 attempt 3 failing, and it was cancelled.');
  });
});

describe('pinOwnAttempt (pure)', () => {
  const same = (id: string) => ['task_a1', 'task_a2', 'task_a3'].includes(id);
  it('pins the agent\'s own task to its attempt: the task\'s id means this attempt, a sibling named outright stays that sibling', async () => {
    expect(await pinOwnAttempt([{ kind: 'dependency', tasks: ['task_a1'] }], 'task_a2', 'task_a1', same))
      .toEqual([{ kind: 'dependency', tasks: ['task_a2'], exactAttempt: true }]);
    expect(await pinOwnAttempt([{ kind: 'dependency', tasks: ['task_a2', 'task_a1'], on: 'settled' }], 'task_a2', 'task_a1', same))
      .toEqual([{ kind: 'dependency', tasks: ['task_a2'], on: 'settled', exactAttempt: true }]);
    expect(await pinOwnAttempt([{ kind: 'dependency', tasks: ['task_a3'] }], 'task_a2', 'task_a1', same))
      .toEqual([{ kind: 'dependency', tasks: ['task_a3'], exactAttempt: true }]);
  });

  it('leaves other tasks, an explicit choice and `any` mixtures alone, and splits an `all` mixture', async () => {
    const other: TaskTrigger[] = [{ kind: 'dependency', tasks: ['task_x'] }, { kind: 'event', type: 'x.y' }];
    expect(await pinOwnAttempt(other, 'task_a2', 'task_a1', same)).toEqual(other);
    const whole: TaskTrigger[] = [{ kind: 'dependency', tasks: ['task_a1'], exactAttempt: false }];
    expect(await pinOwnAttempt(whole, 'task_a2', 'task_a1', same)).toEqual(whole);
    const any: TaskTrigger[] = [{ kind: 'dependency', tasks: ['task_a1', 'task_x'], mode: 'any' }];
    expect(await pinOwnAttempt(any, 'task_a2', 'task_a1', same)).toEqual(any);
    expect(await pinOwnAttempt([{ kind: 'dependency', tasks: ['task_x', 'task_a1'], id: 'fol_1' } as TaskTrigger], 'task_a2', 'task_a1', same))
      .toEqual([{ kind: 'dependency', tasks: ['task_x'], id: 'fol_1' }, { kind: 'dependency', tasks: ['task_a2'], exactAttempt: true }]);
  });

  it('refuses an exactAttempt that is not true or false', async () => {
    expect(await validateTriggers([{ kind: 'dependency', tasks: ['t'], exactAttempt: 'yes' as unknown as boolean }]))
      .toContain('dependency trigger `exactAttempt` is true or false');
  });
});

describe('TriggerScheduler: dependencies pinned to an attempt', () => {
  let store: Store;
  let bus: KarmaxBus;
  let fired: [string, string][];
  let projectId: string;
  let first: TaskRecord;
  let second: TaskRecord;

  const view = (task: TaskRecord, status: string, stage = status): TaskView => ({ taskId: task.id, title: task.title, workflow: task.workflow,
    stage, status, messages: [], actions: [], state: {}, updatedAt: Date.now() } as unknown as TaskView);
  /** What a workflow publishing a lifecycle change does: the store write, then the bus. */
  const publish = async (task: TaskRecord, status: string, stage = status) => {
    await store.saveView(task.id, view(task, status, stage));
    await bus.emit({ type: 'view.updated', taskId: task.id, ts: Date.now(), payload: { status, stage } } as KarmaxEvent);
  };
  const armed = async (triggers: TaskTrigger[], title = 'follow-up'): Promise<TaskRecord> => {
    const t = await store.createTask({ projectId, title, workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p', triggers } });
    await store.updateTaskParams(t.id, { ...t.params, triggerState: 'armed' });
    return (await store.getTask(t.id))!;
  };
  const scheduler = () => new TriggerScheduler({ store, bus, reconcileMs: 0, inboxSweepMs: 0, log: () => {},
    fire: async (taskId, mode) => { fired.push([taskId, mode]); await store.updateTaskParams(taskId, { ...(await store.getTask(taskId))!.params, triggerState: 'fired' }); } });

  beforeEach(async () => {
    store = await Store.create(':memory:');
    bus = new KarmaxBus();
    fired = [];
    projectId = (await store.createProject('P')).id;
    first = await store.createTask({ projectId, title: 'Redraw the maps', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'one' } });
    second = await store.createTask({ projectId, title: 'Redraw the maps', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'two' }, intentId: first.intentId });
    await publish(first, 'active', 'do');
    await publish(second, 'active', 'do');
  });

  it('attempt 2 lands: attempt 1\'s follow-up never starts and says why; attempt 2\'s starts; a whole-task dependency starts as before', async () => {
    const ofFirst = await armed([{ kind: 'dependency', tasks: [first.id], exactAttempt: true }], 'after attempt 1');
    const ofSecond = await armed([{ kind: 'dependency', tasks: [second.id], exactAttempt: true }], 'after attempt 2');
    const whole = await armed([{ kind: 'dependency', tasks: [first.id] }], 'after the task');
    const s = scheduler();
    await s.start();
    expect(s.size).toBe(3);

    // Attempt 2 reaches Merge: it is chosen to land and, the person having
    // chosen Cancel for the others (as on xatra#18), they are cancelled.
    await store.kvSet(`attempt-choice:${second.id}`, 'cancel');
    const claim = await store.claimAttempt(second.id);
    expect(claim).toMatchObject({ accepted: true, cancel: [first.id] });
    await publish(first, 'cancelled');
    expect(fired).toEqual([]);
    const voided = (await store.getTask(ofFirst.id))!;
    expect(voided.lastView).toMatchObject({ status: 'cancelled', stage: 'cancelled',
      state: { notStarted: 'Not started: it waited for #1 attempt 1, which was cancelled (attempt 2 is landing instead).' } });
    expect(voided.params.triggerState).toBeUndefined();
    expect(voided.params.triggers).toEqual([{ kind: 'dependency', tasks: [first.id], exactAttempt: true }]);
    expect(s.size).toBe(2);

    await publish(second, 'done');
    expect(fired.sort()).toEqual([[ofSecond.id, 'self'], [whole.id, 'self']].sort());
    expect(fired.map(([id]) => id)).not.toContain(ofFirst.id);
    // A boot afterwards never arms the cancelled one again.
    s.stop();
    const again = scheduler();
    await again.start();
    expect(fired.map(([id]) => id)).not.toContain(ofFirst.id);
    again.stop();
  });

  it('the cancelled follow-up opens as a task that says why in one line', async () => {
    const ofFirst = await armed([{ kind: 'dependency', tasks: [first.id], exactAttempt: true }]);
    const tokens = new TokenAuthority();
    const token = (await tokens.mintPrincipal('u', ['*'])).token;
    const client = { workflow: { start: async () => ({}), getHandle: () => ({ query: async () => { throw new Error('no execution'); },
      describe: async () => { throw new Error('no execution'); } }) } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'q', tokens });
    const s = scheduler();
    await s.start();
    await publish(first, 'cancelled');
    const shown = await api.getTaskView(token, ofFirst.id);
    expect(shown).toMatchObject({ status: 'cancelled', stage: 'cancelled' });
    expect(shown!.messages.map((m) => [m.role, m.text])).toEqual([['system', 'Not started: it waited for #1 attempt 1, which was cancelled.']]);
    s.stop();
  });

  it('a failed attempt is lost once another attempt is chosen to land where only one may', async () => {
    const ofFirst = await armed([{ kind: 'dependency', tasks: [first.id], exactAttempt: true }]);
    const s = scheduler();
    await s.start();
    await publish(first, 'failed');
    expect((await store.getTask(ofFirst.id))!.params.triggerState).toBe('armed'); // Retry may still land it
    await store.kvSet(`attempt-choice:${second.id}`, 'cancel');
    expect(await store.claimAttempt(second.id)).toMatchObject({ cancel: [] }); // a failed attempt is not cancelled
    await publish(second, 'active', 'merge');
    expect((await store.getTask(ofFirst.id))!.lastView).toMatchObject({ status: 'cancelled',
      state: { notStarted: 'Not started: it waited for #1 attempt 1, which can no longer land (attempt 2 is landing instead).' } });
    expect(fired).toEqual([]);
    s.stop();
  });

  it('a failed attempt whose task keeps its alternatives can still land: it keeps waiting', async () => {
    const ofFirst = await armed([{ kind: 'dependency', tasks: [first.id], exactAttempt: true }]);
    const s = scheduler();
    await s.start();
    await publish(first, 'failed');
    await store.kvSet(`attempt-choice:${second.id}`, 'keep');
    await store.claimAttempt(second.id);
    await publish(second, 'done');
    expect((await store.getTask(ofFirst.id))!.params.triggerState).toBe('armed');
    await publish(first, 'done'); // retried, and it landed too
    expect(fired).toEqual([[ofFirst.id, 'self']]);
    s.stop();
  });

  it('`settled` follows its own attempt\'s end, and `failed` is void once it cannot fail', async () => {
    const settled = await armed([{ kind: 'dependency', tasks: [first.id], exactAttempt: true, on: 'settled' }]);
    const failed = await armed([{ kind: 'dependency', tasks: [first.id], exactAttempt: true, on: 'failed' }]);
    // The whole task has not settled while attempt 2 still works (unchanged).
    const wholeSettled = await armed([{ kind: 'dependency', tasks: [first.id], on: 'settled' }]);
    const s = scheduler();
    await s.start();
    await publish(first, 'cancelled');
    expect(fired).toEqual([[settled.id, 'self']]);
    expect((await store.getTask(failed.id))!.lastView?.state).toEqual({ notStarted: 'Not started: it was to follow #1 attempt 1 failing, and it was cancelled.' });
    expect((await store.getTask(wholeSettled.id))!.params.triggerState).toBe('armed');
    s.stop();
  });

  it('`any` is lost only when every pinned attempt is', async () => {
    const other = await store.createTask({ projectId, title: 'other', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'o' } });
    const either = await armed([{ kind: 'dependency', tasks: [first.id, second.id], exactAttempt: true, mode: 'any' }]);
    const both = await armed([{ kind: 'dependency', tasks: [first.id, other.id], exactAttempt: true }]);
    const s = scheduler();
    await s.start();
    await publish(first, 'cancelled');
    expect((await store.getTask(either.id))!.params.triggerState).toBe('armed');
    expect((await store.getTask(both.id))!.lastView?.status).toBe('cancelled');
    await publish(second, 'done');
    expect(fired).toEqual([[either.id, 'self']]);
    s.stop();
  });

  it('is cancelled at arm time when its attempt was already cancelled (a boot after the event)', async () => {
    await store.saveView(first.id, view(first, 'cancelled'));
    const late = await armed([{ kind: 'dependency', tasks: [first.id], exactAttempt: true }]);
    const s = scheduler();
    await s.start();
    expect(s.size).toBe(0);
    expect((await store.getTask(late.id))!.lastView?.status).toBe('cancelled');
    expect(fired).toEqual([]);
    s.stop();
  });

  it('drops a started task\'s follow-up triggers that needed the lost attempt', async () => {
    const started = await store.createTask({ projectId, title: 'running', workflow: 'just-do', workflowVersion: '1.0.0',
      params: { prompt: 'r', followUpTriggers: [{ id: 'fol_1', kind: 'dependency', tasks: [first.id], exactAttempt: true },
        { id: 'fol_2', kind: 'event', type: 'deploy.done' }] } });
    await store.saveView(started.id, view(started, 'active', 'do'));
    const s = scheduler();
    await s.start();
    await publish(first, 'cancelled');
    expect(normalizeFollowUpTriggers((await store.getTask(started.id))!.params)).toEqual([]);
    expect(fired).toEqual([]);
    s.stop();
  });
});

describe('an agent\'s follow-up of its own task waits for its attempt (create_task fills it in)', () => {
  async function fixture() {
    const store = await Store.create(':memory:');
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Site', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    await store.setOrganizationMembership(organization.id, 'dev', 'member');
    await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    const tokens = new TokenAuthority(store);
    const client = { workflow: { start: async () => ({}), getHandle: () => ({ signal: async () => undefined, executeUpdate: async () => undefined,
      query: async () => { throw new Error('no live query'); }, describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }) }) } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    const one = await store.createTask({ projectId: project.id, title: 'Maps', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'work' } });
    const two = await store.createTask({ projectId: project.id, title: 'Maps', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'work' }, intentId: one.intentId });
    const other = await store.createTask({ projectId: project.id, title: 'Other', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'dev' }, params: { prompt: 'other' } });
    const held = await authorization.capabilities('user:dev', project.id, organization.id);
    const agentOf = async (task: TaskRecord) => (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', participant: 'do',
      principal: `task-agent:${task.id}:do`, projectId: project.id, organizationId: organization.id, ceiling: held, grantorCaps: held })).token;
    const human = async () => (await tokens.mintPrincipal('user:dev', held, project.id, undefined, organization.id)).token;
    return { store, api, project, one, two, other, agentOf, human };
  }

  it('the instruction line agents follow names only their task id', () => {
    expect(GLOBAL_INSTRUCTIONS).toContain('params.triggers [{kind: "dependency", tasks: [<your task id>]}] (it waits for your own attempt');
  });

  it('attempt 2\'s agent naming its task (by its own id or the task\'s) gets attempt 2; other tasks and explicit choices are kept', async () => {
    const f = await fixture();
    const agent = await f.agentOf(f.two);
    const byOwnId = await f.api.createTask(agent, { projectId: f.project.id, prompt: 'publish', draft: true,
      params: { triggers: [{ kind: 'dependency', tasks: [f.two.id] }] } });
    expect(normalizeTriggers(byOwnId.params)).toEqual([{ kind: 'dependency', tasks: [f.two.id], exactAttempt: true }]);
    const byTaskId = await f.api.createTask(agent, { projectId: f.project.id, prompt: 'publish', draft: true,
      params: { triggers: [{ kind: 'dependency', tasks: [f.one.id] }] } });
    expect(normalizeTriggers(byTaskId.params)).toEqual([{ kind: 'dependency', tasks: [f.two.id], exactAttempt: true }]);
    const mixed = await f.api.createTask(agent, { projectId: f.project.id, prompt: 'publish', draft: true,
      params: { triggers: [{ kind: 'dependency', tasks: [f.other.id, f.two.id] }] } });
    expect(normalizeTriggers(mixed.params)).toEqual([{ kind: 'dependency', tasks: [f.other.id] },
      { kind: 'dependency', tasks: [f.two.id], exactAttempt: true }]);
    const optedOut = await f.api.createTask(agent, { projectId: f.project.id, prompt: 'publish', draft: true,
      params: { triggers: [{ kind: 'dependency', tasks: [f.two.id], exactAttempt: false }] } });
    expect(normalizeTriggers(optedOut.params)).toEqual([{ kind: 'dependency', tasks: [f.two.id], exactAttempt: false }]);
  });

  it('a whole-task dependency keeps its meaning: another task\'s agent, or a person, naming the task', async () => {
    const f = await fixture();
    const fromOther = await f.api.createTask(await f.agentOf(f.other), { projectId: f.project.id, prompt: 'after maps', draft: true,
      params: { triggers: [{ kind: 'dependency', tasks: [f.one.id] }] } });
    expect(normalizeTriggers(fromOther.params)).toEqual([{ kind: 'dependency', tasks: [f.one.id] }]);
    const fromPerson = await f.api.createTask(await f.human(), { projectId: f.project.id, prompt: 'after maps', draft: true,
      params: { triggers: [{ kind: 'dependency', tasks: [f.two.id] }] } });
    expect(normalizeTriggers(fromPerson.params)).toEqual([{ kind: 'dependency', tasks: [f.two.id] }]);
  });

  it('follow-up triggers an agent adds on its own task are pinned too', async () => {
    const f = await fixture();
    const agent = await f.agentOf(f.two);
    const later = await f.store.createTask({ projectId: f.project.id, title: 'Later', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'task-agent', taskId: f.two.id, role: 'do' }, params: { prompt: 'later' } });
    await f.store.saveView(later.id, { taskId: later.id, title: 'Later', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
    const added = await f.api.addFollowUpTrigger(agent, later.id, { kind: 'dependency', tasks: [f.one.id] });
    expect(added).toMatchObject({ kind: 'dependency', tasks: [f.two.id], exactAttempt: true });
  });
});
