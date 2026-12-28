import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { asyncLocalStorage, Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { restartCause, restartLabel } from '../src/domain/turn-admission.js';
import { attemptRestart, attemptRestartCause, failureKind, recordAttemptFailure, recordRefusedAttempt, type AttemptProcess } from '../src/activities/attempt-process.js';
import { RemoteRuntimeUnavailable } from '../src/agent/remote-process.js';
import { AgentToolsUnavailable, NetworkEdgeBlock, ProviderFailure, ProviderOutage } from '../src/agent/limits.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';

// Why an agent turn ran again (incident restarts:organization:1796849376824,
// 2026-12-09): 20 of the 22 restarts since 2026-12-08 were turns a deploy of
// tavya killed, and the restarts threshold read them as a regression. Each
// attempt records the process it runs in, so a retry knows what ended the one
// before.
const OLD: AttemptProcess = { id: 'process-a', revision: '21d628d5' };
const SAME_RELEASE: AttemptProcess = { id: 'process-b', revision: '21d628d5' };
const NEW_RELEASE: AttemptProcess = { id: 'process-c', revision: '40fc3204' };

describe('why a turn restarted', () => {
  it('names a deploy, a restart of tavya, or a failure while tavya kept running', () => {
    expect(restartCause(OLD, NEW_RELEASE)).toBe('deploy');
    expect(restartCause(OLD, SAME_RELEASE)).toBe('restart');
    expect(restartCause(OLD, OLD)).toBe('failure');
    // A process that does not know its release: restarted, not deployed.
    expect(restartCause({ id: 'process-a' }, { id: 'process-b', revision: '40fc3204' })).toBe('restart');
    // Nothing recorded (an attempt from before this release): unknown, counted as before.
    expect(restartCause(undefined, NEW_RELEASE)).toBeUndefined();
  });

  it('remembers each attempt’s process for the next', async () => {
    const store = await Store.create(':memory:');
    try {
      expect(await attemptRestartCause(store, 'task_x:run#0', 1, OLD)).toBeUndefined();
      // The deploy: the next attempt runs in a new process of a new release.
      expect(await attemptRestartCause(store, 'task_x:run#0', 2, NEW_RELEASE)).toBe('deploy');
      // That attempt then fails (a provider error) and is retried in the same process.
      expect(await attemptRestartCause(store, 'task_x:run#0', 3, NEW_RELEASE)).toBe('failure');
      // Another turn knows nothing of this one.
      expect(await attemptRestartCause(store, 'task_x:run#1', 2, NEW_RELEASE)).toBeUndefined();
    } finally { await store.close(); }
  });

  it('keeps the cause on the attempt’s admission', async () => {
    const store = await Store.create(':memory:');
    try {
      const project = await store.createProject('Restarts');
      const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
      const admission = { organizationId: project.organizationId!, projectId: project.id, taskId: task.id, provider: 'anthropic', fundingSource: 'customer' as const };
      await store.admitAgentUsage({ ...admission, id: 'turn' });
      await store.admitAgentUsage({ ...admission, id: 'turn:attempt:2', retryOf: ['turn'], restartCause: 'deploy' });
      const rows = await store.db.prepare('SELECT id, restartCause FROM usage_admissions ORDER BY id').all();
      expect(rows).toEqual([{ id: 'turn', restartCause: null }, { id: 'turn:attempt:2', restartCause: 'deploy' }]);
    } finally { await store.close(); }
  });

  // Review of #1366: recording the process shares runAgentTurn's first bookkeeping block; a failed write must
  // neither skip the rest of that block nor fail the turn, and warns once per process.
  it('goes on with the turn’s bookkeeping when the process record cannot be written', async () => {
    const store = await Store.create(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const worlds = new WorldRegistry();
    try {
      const project = await store.createProject('Restarts');
      const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'work' } as any });
      await store.setSettings('global', 'timing', { enabled: true, revision: 1 });
      const kvSet = store.kvSet.bind(store);
      store.kvSet = (async (key: string, value: string) => {
        if (key.endsWith(':process')) throw new Error('database unavailable');
        return kvSet(key, value);
      }) as typeof store.kvSet;
      const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
      const core = makeCoreActivities({ store, worlds, adapters: new Map() as any, profiles: new ProfileResolver(store, 'claude') });
      const attempt = (n: number) => {
        const controller = new AbortController();
        const context = new Context({
          attempt: n, activityId: '7', activityType: 'runAgentTurn', heartbeatDetails: { session: 'session-1' },
          currentAttemptScheduledTimestampMs: Date.now() - 1_000, workflowExecution: { workflowId: task.id, runId: 'run-1' },
        } as any, new Promise<never>(() => {}), controller.signal, () => {}, undefined, console as any, undefined as any, undefined as any);
        return asyncLocalStorage.run(context, () => core.runAgentTurn({ taskId: task.id, role: 'do', agentTurnId: `${task.id}:run-1#0`,
          agentSlotGranted: true, agentAdmissionManaged: true, worldHandle: world.handle,
          messages: [{ id: 'm0', role: 'user', text: 'work', ts: 0 }],
          task: { taskId: task.id, projectId: project.id, title: task.title, prompt: 'work', project: {},
            workflow: 'just-do', agents: { do: { provider: 'claude', model: 'test' } } } } as any)).catch(() => undefined);
      };
      await attempt(2);
      await attempt(3);
      const events = await store.eventsSince(task.id, 0);
      const started = events.filter((event: any) => event.type === 'timing' && event.payload.name === 'activity.started');
      expect(started).toHaveLength(2);
      for (const event of started as any[]) expect(event.payload.metadata.scheduleToStartWallEstimateMs).toBeGreaterThanOrEqual(1_000);
      // The session the attempt before was working in is resumed, cause unknown.
      expect(events.filter((event: any) => event.type === 'turn.resumed').map((event: any) => event.payload)).toEqual([
        { role: 'do', attempt: 2 }, { role: 'do', attempt: 3 }]);
      expect(warn.mock.calls.filter(([text]) => String(text).includes('restart cause'))).toHaveLength(1);
      await world.destroy();
    } finally { warn.mockRestore(); await store.close(); }
  });
});

// Incident restarts:organization:1797367439227 (2026-12-15): 8 restarts in 81 attempts, every one "failure",
// and only the tasks' histories said which were a revoked sign-in, a sandbox E2B could not place, or a browser
// port another process held. Each failure now records its kind for the attempt that resumes it.
describe('what kind of failure a turn restarted after', () => {
  const infra = (error: Error) => ApplicationFailure.create({ message: error.message, type: 'agent-infra', nonRetryable: false, cause: error });

  it('reads the kind from the failure and its causes, as production reported them', () => {
    // #1456, 19:48–20:45: its browser's port was held by the agent's own Chrome.
    expect(failureKind(infra(new AgentToolsUnavailable([{ name: 'chrome-devtools', status: 'failed' }])))).toBe('tools');
    // #1480, 19:07: the login was revoked.
    expect(failureKind(infra(new ProviderOutage('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has been revoked. Please obtain a new token."}}')))).toBe('auth');
    expect(failureKind(ApplicationFailure.create({ message: 'refused', type: 'agent-limit', nonRetryable: true,
      details: [{ kind: 'credential' }] }))).toBe('auth');
    expect(failureKind(infra(new ProviderFailure('refused', { kind: 'credential' } as any)))).toBe('auth');
    // #1456, 19:12: E2B could not place the sandbox.
    expect(failureKind(ApplicationFailure.create({ message: '504: Failed to place sandbox', type: 'world-infra', nonRetryable: false }))).toBe('sandbox');
    expect(failureKind(infra(new Error('Sandbox is probably not running anymore')))).toBe('sandbox');
    // #1825, CEO #229 2026-12-28 00:18–01:10: a login sandbox whose network never reached the registry (8 restarts read as "other").
    expect(failureKind(infra(new RemoteRuntimeUnavailable('curl: (28) Connection timed out after 30000 milliseconds\n'
      + 'could not download https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-22.16.0.tgz\n')))).toBe('sandbox');
    // A network edge's block page says "Failed to authenticate" too, and is no sign-in.
    expect(failureKind(infra(new NetworkEdgeBlock('claude', 'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare')))).toBe('other');
    expect(failureKind(infra(new Error('Agent exited with code 1')))).toBe('other');
    expect(failureKind(undefined)).toBe('other');
  });

  it('keeps it on the record of the process that failed, for the next attempt', async () => {
    const store = await Store.create(':memory:');
    try {
      expect(await attemptRestart(store, 'turn', 1, OLD)).toEqual({});
      await recordAttemptFailure(store, 'turn', infra(new AgentToolsUnavailable([{ name: 'chrome-devtools', status: 'failed' }])), OLD);
      expect(await attemptRestart(store, 'turn', 2, OLD)).toEqual({ cause: 'failure', failure: 'tools' });
      // That attempt is recorded afresh: a failure with no kind recorded (a lost heartbeat) is "other".
      expect(await attemptRestart(store, 'turn', 3, OLD)).toEqual({ cause: 'failure', failure: 'other' });
      // Another process's record is not this one's to label; a deploy says what ended it.
      await recordAttemptFailure(store, 'turn', new Error('OAuth token revoked'), NEW_RELEASE);
      expect(await attemptRestart(store, 'turn', 4, NEW_RELEASE)).toEqual({ cause: 'deploy' });
      await recordAttemptFailure(store, 'turn', new Error('OAuth token revoked'), NEW_RELEASE);
      expect(await attemptRestart(store, 'turn', 5, NEW_RELEASE)).toEqual({ cause: 'failure', failure: 'auth' });
      // Nothing to label without a turn, and a store that fails is no reason to fail the turn.
      await recordAttemptFailure(store, undefined, new Error('x'));
      await expect(recordAttemptFailure({ kvGet: async () => { throw new Error('down'); }, kvSet: async () => undefined }, 'turn', new Error('x'))).resolves.toBeUndefined();
    } finally { await store.close(); }
  });

  // A deploy drain (wiki planned/deploy-drain): a turn a long-poll brought to the old worker after its drain
  // began is refused before runAgentTurn runs (src/temporal/worker.ts) and starts again on the new worker.
  it('a turn a draining worker refused at its start counts as the deploy\'s on the new worker, not as unknown', async () => {
    const store = await Store.create(':memory:');
    const info = (activityId: string) => ({ activityType: 'runAgentTurn', activityId, workflowExecution: { runId: 'run-1' } });
    try {
      // Its first attempt is refused by the draining worker of the old release; the next runs on the new release.
      await recordRefusedAttempt(store, info('7'), [{ agentTurnId: 'task_x:run-1#3' }], OLD);
      expect(await attemptRestart(store, 'task_x:run-1#3', 2, NEW_RELEASE)).toEqual({ cause: 'deploy' });
      // A replacement of the same release (`karmax up` after an env edit) is a restart.
      await recordRefusedAttempt(store, info('7'), [{ agentTurnId: 'task_x:run-1#4' }], OLD);
      expect(await attemptRestart(store, 'task_x:run-1#4', 2, SAME_RELEASE)).toEqual({ cause: 'restart' });
      // A refused attempt after one that failed on the old release is still the deploy's, not that failure's.
      expect(await attemptRestart(store, 'task_x:run-1#5', 1, OLD)).toEqual({});
      await recordAttemptFailure(store, 'task_x:run-1#5', new Error('OAuth token revoked'), OLD);
      await recordRefusedAttempt(store, info('7'), [{ agentTurnId: 'task_x:run-1#5' }], OLD);
      expect(await attemptRestart(store, 'task_x:run-1#5', 3, NEW_RELEASE)).toEqual({ cause: 'deploy' });
      // A turn without a stable id is keyed as runAgentTurn keys it.
      await recordRefusedAttempt(store, info('9'), [{}], OLD);
      expect(await attemptRestart(store, 'legacy:run-1:9', 2, NEW_RELEASE)).toEqual({ cause: 'deploy' });
      // Without the record (before this fix) the same restart had no cause: counted as "unknown".
      expect(await attemptRestart(store, 'task_x:run-1#6', 2, NEW_RELEASE)).toEqual({});
      // Other activities keep no such record, and a store that fails never stops the hand-over.
      await recordRefusedAttempt(store, { ...info('8'), activityType: 'awaitJobs' }, [{ agentTurnId: 'task_x:run-1#7' }], OLD);
      expect(await store.kvGet('turnsession:task_x:run-1#7:process')).toBeUndefined();
      await expect(recordRefusedAttempt({ kvGet: async () => undefined, kvSet: async () => { throw new Error('down'); } }, info('7'), [{}])).resolves.toBeUndefined();
      await expect(recordRefusedAttempt(undefined, info('7'), [{}])).resolves.toBeUndefined();
    } finally { await store.close(); }
  });

  it('labels a restart as the metrics count it', () => {
    expect(restartLabel(null, null)).toBeUndefined();
    expect(restartLabel('deploy', null)).toBe('deploy');
    expect(restartLabel('restart', 'tools')).toBe('restart');
    expect(restartLabel('failure', 'sandbox')).toBe('failure:sandbox');
    // A failure before the kinds were kept, or one this release does not know.
    expect(restartLabel('failure', null)).toBe('failure:unknown');
    expect(restartLabel('failure', 'gremlins')).toBe('failure:unknown');
  });

  it('keeps the kind on the attempt’s admission, only for a failure', async () => {
    const store = await Store.create(':memory:');
    try {
      const project = await store.createProject('Restarts');
      const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
      const admission = { organizationId: project.organizationId!, projectId: project.id, taskId: task.id, provider: 'anthropic', fundingSource: 'customer' as const };
      await store.admitAgentUsage({ ...admission, id: 'turn' });
      await store.admitAgentUsage({ ...admission, id: 'turn:attempt:2', retryOf: ['turn'], restartCause: 'failure', restartFailure: 'auth' });
      await store.admitAgentUsage({ ...admission, id: 'turn:attempt:3', retryOf: ['turn', 'turn:attempt:2'], restartCause: 'deploy', restartFailure: 'tools' });
      const rows = await store.db.prepare('SELECT id, restartCause, restartFailure FROM usage_admissions ORDER BY id').all();
      expect(rows).toEqual([{ id: 'turn', restartCause: null, restartFailure: null },
        { id: 'turn:attempt:2', restartCause: 'failure', restartFailure: 'auth' },
        { id: 'turn:attempt:3', restartCause: 'deploy', restartFailure: null }]);
    } finally { await store.close(); }
  });
});

// The kind is a new column of usage_admissions, which metrics reads on both backends: a database from before it
// (every production one) gains it at boot, keeps its rows, and then stores the kind.
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const admin = postgresUrl ? new Pool({ connectionString: postgresUrl }) : undefined;
afterAll(async () => { await admin?.end(); });
describe.each(['sqlite', ...(postgresUrl ? ['postgres'] : [])])('the restart kind column on an existing %s database', (backend) => {
  it('is added at boot, keeping the rows there', async () => {
    let target = postgresUrl!;
    if (backend === 'postgres') await admin!.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    else target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restart-kind-')), 'karmax.db');
    const admission = (project: { id: string; organizationId?: string }, taskId: string) =>
      ({ organizationId: project.organizationId!, projectId: project.id, taskId, provider: 'anthropic', fundingSource: 'customer' as const });
    // A database as the release before left it: no restartFailure, a restart already recorded.
    const before = await Store.create(target, { hosted: true });
    const project = await before.createProject('Restarts');
    const task = await before.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: {} as any });
    await before.admitAgentUsage({ ...admission(project, task.id), id: 'old:attempt:2', retryOf: ['old'], restartCause: 'failure' });
    await before.db.exec('ALTER TABLE usage_admissions DROP COLUMN restartFailure');
    await before.close();
    const after = await Store.create(target, { hosted: true });
    try {
      await after.admitAgentUsage({ ...admission(project, task.id), id: 'new:attempt:2', retryOf: ['new'], restartCause: 'failure', restartFailure: 'tools' });
      expect(await after.db.prepare('SELECT id, restartCause, restartFailure FROM usage_admissions ORDER BY id').all()).toEqual([
        { id: 'new:attempt:2', restartCause: 'failure', restartFailure: 'tools' },
        { id: 'old:attempt:2', restartCause: 'failure', restartFailure: null }]);
    } finally { await after.close(); }
  });
});
