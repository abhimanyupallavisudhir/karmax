import { describe, expect, it, vi } from 'vitest';
import { asyncLocalStorage, Context } from '@temporalio/activity';
import { restartCause } from '../src/domain/turn-admission.js';
import { attemptRestartCause, type AttemptProcess } from '../src/activities/attempt-process.js';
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
