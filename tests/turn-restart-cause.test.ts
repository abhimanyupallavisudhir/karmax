import { describe, expect, it } from 'vitest';
import { restartCause } from '../src/domain/turn-admission.js';
import { attemptRestartCause, type AttemptProcess } from '../src/activities/attempt-process.js';
import { Store } from '../src/store/db.js';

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
});
