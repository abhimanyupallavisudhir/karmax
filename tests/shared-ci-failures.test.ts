import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { TriggerScheduler } from '../src/platform/trigger-scheduler.js';
import { recoverySeriesKey, workflowFailureKey } from '../src/integrations/github-events.js';
import type { GithubActionsRun } from '../src/integrations/github-actions.js';
import type { GithubProjectWebhookEvent } from '../src/integrations/github-app.js';
import { RECOVERY_TRIGGER } from '../src/domain/task-store.js';
import { applyTriggerContext } from '../src/domain/project-events.js';
import type { TaskRecord } from '../src/domain/types.js';
import { SharedCiRepairs, claimSharedFailureNotice, ensureSharedRepair, repairsWorkflow,
  type SharedFailure } from '../src/integrations/shared-ci-failures.js';

/**
 * One repair per repository and failure (wiki
 * reviews/2026-10-12-github-landing GL-7), with the real store and the real
 * event dispatcher; only the start of a run is a stand-in.
 */
const HOUR = 60 * 60_000;

describe('the repair of a failure pull requests share', () => {
  let store: Store;
  let scheduler: TriggerScheduler;
  let repairs: SharedCiRepairs;
  let projectId: string;
  let series: TaskRecord;
  let told: string[];
  let refuse: boolean;

  const record = async (event: GithubProjectWebhookEvent) => {
    const { event: recorded, created } = await store.recordProjectEvent({ organizationId: 'org_personal', projectId: event.projectId, source: 'github',
      type: event.type, key: workflowFailureKey(event.payload), occurredAt: Date.now(), receivedAt: Date.now(), origin: 'external', hops: 0,
      payload: event.payload as unknown as Record<string, unknown> });
    if (created) scheduler.projectEventRecorded(recorded);
    return 1;
  };
  const runs = async () => (await store.listTasks(projectId)).filter((task) => task.params?.runOf === series.id);
  const end = async (taskId: string) => store.saveView(taskId, { taskId, title: 'Repair', workflow: 'software-dev', stage: 'done',
    status: 'done', messages: [], actions: [], agents: {}, updatedAt: Date.now() } as never);
  const arm = async (on: boolean) => {
    const { triggerState: _state, draft: _draft, ...params } = (await store.getTask(series.id))!.params as Record<string, unknown>;
    await store.updateTaskParams(series.id, { ...params, ...(on ? { triggerState: 'armed' } : { draft: true }) } as never);
    if (on) await scheduler.arm((await store.getTask(series.id))!);
    else scheduler.disarm(series.id);
  };
  const run = (id: number, createdAt = Date.now()): GithubActionsRun => ({
    id, name: 'CI', displayTitle: 'CI', workflowId: 7, runNumber: id, attempt: 1, event: 'push', status: 'completed', conclusion: 'failure',
    branch: 'main', headSha: `sha-${id}`, url: `https://github.com/acme/app/actions/runs/${id}`,
    createdAt: new Date(createdAt).toISOString(), updatedAt: new Date(createdAt).toISOString(),
  });
  const failure = (extra: Partial<SharedFailure> = {}): SharedFailure => ({
    repository: { id: 'repo-1', owner: 'acme', name: 'app', defaultBranch: 'main' }, projectId, branch: 'main', lastPassedRunId: 10,
    signatures: ['test:tests/a.test.ts'], run: run(50), onBranch: true, failure: 'Tests failed: tests/a.test.ts', ...extra,
  });
  /** What every waiting pull request does, and the main process after it. */
  const look = async (of: SharedFailure, now?: number) => {
    const first = await ensureSharedRepair(store, of, now);
    await repairs.run();
    await scheduler.drain();
    return first.repair.state === 'starting' ? ensureSharedRepair(store, of, now) : first;
  };

  beforeEach(async () => {
    store = await Store.create(':memory:');
    projectId = (await store.createProject('Shared', {})).id;
    told = [];
    refuse = false;
    scheduler = new TriggerScheduler({ store, bus: new KarmaxBus(), inboxSweepMs: 0, reconcileMs: 0,
      tell: async (runId) => { told.push(runId); },
      fire: async (taskId, mode, trigger) => {
        if (refuse) throw new Error('engine unavailable');
        expect(mode).toBe('clone');
        const shaped = applyTriggerContext('Repair GitHub workflow {{workflow}}', { prompt: 'Repair it.', runOf: taskId }, trigger!);
        return { startedTaskId: (await store.createTask({ projectId, title: shaped.title, workflow: 'software-dev',
          workflowVersion: '1.0.0', params: shaped.params })).id };
      } });
    await scheduler.start();
    series = await store.createTask({ projectId, title: 'Repair GitHub workflow {{workflow}}', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'Repair it.', repeatable: true, triggers: [RECOVERY_TRIGGER] } });
    await store.kvSet(recoverySeriesKey(projectId), series.id);
    await arm(true);
    repairs = new SharedCiRepairs({ store, scheduler, github: { recordFailures: async (events) => record(events[0]!) } });
  });
  afterEach(async () => {
    await scheduler.stop();
    await store.close();
  });

  it('links the repair the branch\'s own failed run already started, without asking for another', async () => {
    const { repository: _repository, ...own } = failure();
    await record({ projectId, type: 'github.workflow.failed', payload: { repository: 'acme/app', repositoryId: 'repo-1', workflow: 'CI',
      runId: own.run.id, attempt: 2, conclusion: 'failure', headSha: 'sha-50', branch: 'main', url: own.run.url, source: 'workflow_run' } });
    await scheduler.drain();
    const [repair] = await runs();
    expect((await ensureSharedRepair(store, failure())).repair).toEqual({ state: 'working', taskId: repair!.id });
    expect(await store.kvEntries('ci-shared:ask:')).toEqual([]);
  });

  it('starts one for a failure only other branches show, whoever waits and however often', async () => {
    const shared = (pr: number) => failure({ onBranch: false, run: { ...run(pr), branch: `tavya/task_${pr}` }, branches: ['x', 'y'] });
    const first = await look(shared(61));
    expect(first.repair).toMatchObject({ state: 'working' });
    for (const pr of [62, 63, 61]) expect((await look(shared(pr))).repair).toEqual(first.repair);
    expect(await runs()).toHaveLength(1);
    expect((await runs())[0]!.params.trigger).toMatchObject({ payload: { source: 'landing', branch: 'main', runId: 61 } });
    expect(told).toEqual([]);
    // Another failure of the workflow while the repair is open: told to it, not a second task.
    const other = await look({ ...shared(64), signatures: ['audit'] });
    expect(other.repair).toEqual(first.repair);
    expect(await runs()).toHaveLength(1);
    expect(told).toEqual([(await runs())[0]!.id]);
  });

  it('runs the project\'s series once while its trigger is off, and leaves the trigger off', async () => {
    await arm(false);
    expect((await look(failure())).repair).toMatchObject({ state: 'working' });
    expect((await look(failure())).repair).toMatchObject({ state: 'working' });
    expect(await runs()).toHaveLength(1);
    expect((await store.getTask(series.id))!.params).toMatchObject({ draft: true });
    expect((await store.getTask(series.id))!.params.triggerState).toBeUndefined();
  });

  it('never brings back a deleted series: people are told at once, and once', async () => {
    scheduler.disarm(series.id);
    await store.deleteTask(series.id);
    const state = await look(failure());
    expect(state.repair).toEqual({ state: 'none' });
    expect(await claimSharedFailureNotice(store, failure(), state)).toBe(true);
    expect(await claimSharedFailureNotice(store, failure({ projectId: 'another' }), state)).toBe(false);
  });

  it('tells people of a failure under repair only after four hours, once, in whatever combination it shows', async () => {
    const t0 = Date.now();
    const both = failure({ signatures: ['test:a', 'test:b'] });
    const state = await look(both, t0);
    expect(state).toMatchObject({ since: t0, repair: { state: 'working' } });
    expect(await claimSharedFailureNotice(store, both, state, t0 + 4 * HOUR - 1)).toBe(false);
    expect(await claimSharedFailureNotice(store, both, state, t0 + 4 * HOUR)).toBe(true);
    expect(await claimSharedFailureNotice(store, both, state, t0 + 5 * HOUR)).toBe(false);
    expect(await claimSharedFailureNotice(store, failure({ signatures: ['test:b'] }), state, t0 + 5 * HOUR)).toBe(false);
    // Green in between: another failure, with its own clock.
    const again = failure({ signatures: ['test:a', 'test:b'], lastPassedRunId: 51, run: run(52) });
    expect(await ensureSharedRepair(store, again, t0 + 9 * HOUR)).toMatchObject({ since: t0 + 9 * HOUR });
  });

  it('asks again when the branch fails in a run from after its repair ended, not in an older one', async () => {
    const first = await look(failure());
    const [repair] = await runs();
    await end(repair!.id);
    const endedAt = (await store.taskMetadata(repair!.id))!.statusChangedAt!;
    expect((await look(failure())).repair).toEqual({ state: 'finished', taskId: repair!.id });
    expect((await look(failure({ run: run(51, endedAt - 60_000) }))).repair).toEqual({ state: 'finished', taskId: repair!.id });
    expect(await runs()).toHaveLength(1);
    const next = await look(failure({ run: run(52, endedAt + 60_000) }));
    expect(next.repair).toMatchObject({ state: 'working' });
    expect(next.repair).not.toEqual(first.repair);
    expect(next.since).toBe(first.since);
    expect(await runs()).toHaveLength(2);
  });

  it('keeps an ask the dispatcher could not take, and says it is starting while a start is retried', async () => {
    await scheduler.stop();
    expect((await look(failure())).repair).toEqual({ state: 'starting' });
    refuse = true;
    await scheduler.start();
    const state = await look(failure());
    expect(state.repair).toEqual({ state: 'starting' });
    expect(await claimSharedFailureNotice(store, failure(), state)).toBe(false);
  });

  it('does not start a repair of another branch than the default one', async () => {
    expect((await look(failure({ branch: 'release' }))).repair).toEqual({ state: 'none', reason: 'repair tasks only work on main' });
    expect(await store.kvEntries('ci-shared:ask:')).toEqual([]);
  });

  it('knows the repair\'s own pull request, its sub-tasks\' included: they never wait for themselves', async () => {
    await look(failure());
    const [repair] = await runs();
    const child = await store.createTask({ projectId, title: 'Part', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'p' }, parentTaskId: repair!.id });
    for (const task of [repair!, child]) expect(await repairsWorkflow(store, task, 'Acme/app', 'CI')).toBe(true);
    expect(await repairsWorkflow(store, repair!, 'acme/app', 'Deploy')).toBe(false);
    expect(await repairsWorkflow(store, series, 'acme/app', 'CI')).toBe(false);
  });
});
