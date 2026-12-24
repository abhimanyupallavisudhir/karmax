import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { reconcileTasks } from '../src/platform/reconcile.js';
import { CANCEL_FINAL_MIGRATION_KEY, settleCancelledFailures } from '../src/platform/cancel-final-migration.js';
import type { TaskView } from '../src/domain/types.js';

// A cancel is final (karmax#1737): the reconciler and the one-off backfill
// never leave a task `failed` once its run had accepted a cancel.

async function task(store: Store, projectId: string, view: Partial<TaskView>) {
  const t = await store.createTask({ projectId, title: 'Cancelled', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } });
  await store.saveView(t.id, { taskId: t.id, title: t.title, workflow: t.workflow, stage: 'do', status: 'active',
    messages: [{ id: 'm0', role: 'user', text: 'work', ts: 1 }], actions: [], state: {}, updatedAt: 1, ...view } as TaskView);
  return t;
}

const closed = (name: string) => ({ workflow: {
  getHandle: () => ({
    describe: async () => ({ status: { name }, runId: 'run' }),
    result: async () => { throw new Error('activity StartToClose timeout'); },
  }),
} }) as any;

describe('reconcile', () => {
  it('settles a run that closed while cancelling as cancelled, not failed', async () => {
    const store = await Store.create(':memory:');
    try {
      const project = await store.createProject('Reconcile');
      const t = await task(store, project.id, { stage: 'do', status: 'active', state: { cancelled: true } });
      expect(await reconcileTasks(store, closed('FAILED'))).toMatchObject({ settled: 1 });
      expect((await store.getTask(t.id))!.lastView).toMatchObject({ stage: 'cancelled', status: 'cancelled',
        state: { cancelled: true, cancelledFrom: 'do' } });
    } finally { await store.close(); }
  });

  it('still fails a run that closed without a cancel', async () => {
    const store = await Store.create(':memory:');
    try {
      const project = await store.createProject('Reconcile');
      const t = await task(store, project.id, { stage: 'do', status: 'active', state: {} });
      expect(await reconcileTasks(store, closed('FAILED'))).toMatchObject({ settled: 1 });
      expect((await store.getTask(t.id))!.lastView).toMatchObject({ stage: 'failed', status: 'failed', state: { failedFrom: 'do' } });
    } finally { await store.close(); }
  });

  it('settles a cancelling run that vanished as cancelled', async () => {
    const store = await Store.create(':memory:');
    try {
      const project = await store.createProject('Reconcile');
      const t = await task(store, project.id, { stage: 'setup', status: 'active', state: { cancelled: true } });
      const missing = { workflow: { getHandle: () => ({ describe: async () => { throw new Error('workflow not found'); } }) } } as any;
      expect(await reconcileTasks(store, missing)).toMatchObject({ settled: 1 });
      expect((await store.getTask(t.id))!.lastView).toMatchObject({ stage: 'cancelled', status: 'cancelled' });
    } finally { await store.close(); }
  });
});

describe('the cancel-is-final backfill', () => {
  it('settles exactly the tasks that failed after their run accepted a cancel, once and quietly', async () => {
    const store = await Store.create(':memory:');
    try {
      const project = await store.createProject('Backfill');
      // xatra#21's shape: a cancelled Setup whose provisioning failed with "CANCELLED".
      const setup = await task(store, project.id, { stage: 'failed', status: 'failed',
        error: 'workflow failed: provisioning the Agent37 machine failed: CANCELLED', state: { cancelled: true, failedFrom: 'setup' } });
      // pramana#276's shape: cancelled, then the clean-up after it timed out.
      const cleanup = await task(store, project.id, { stage: 'failed', status: 'failed',
        error: 'workflow failed: activity StartToClose timeout', state: { cancelled: true, failedFrom: 'cancelled', cancelledFrom: 'escalated' } });
      // Left alone: a real failure, a lifecycle replacement, a task past its point of no return, and cancelled/done tasks.
      const failure = await task(store, project.id, { stage: 'failed', status: 'failed', error: 'workflow failed: boom', state: { cancelled: false, failedFrom: 'do' } });
      const replaced = await task(store, project.id, { stage: 'failed', status: 'failed', state: { cancelled: true, lifecycleReplacement: true, failedFrom: 'do' } });
      const landed = await task(store, project.id, { stage: 'failed', status: 'failed', pointOfNoReturnPassed: true, state: { cancelled: true, failedFrom: 'merge' } });
      const cancelled = await task(store, project.id, { stage: 'cancelled', status: 'cancelled', state: { cancelled: true } });
      const before = (await store.eventsSince(setup.id, 0)).length;

      const report = await settleCancelledFailures(store);
      expect(report?.settled.sort()).toEqual([setup.id, cleanup.id].sort());
      expect(report?.failures).toEqual([]);

      const settled = (await store.getTask(setup.id))!.lastView!;
      expect(settled).toMatchObject({ stage: 'cancelled', status: 'cancelled', state: { cancelled: true, cancelledFrom: 'setup' } });
      expect(settled.error).toBeUndefined();
      expect(settled.state.failedFrom).toBeUndefined();
      // Its conversation is untouched, and nobody is told again.
      expect(settled.messages).toEqual([{ id: 'm0', role: 'user', text: 'work', ts: 1 }]);
      expect((await store.eventsSince(setup.id, 0)).length).toBe(before);
      expect((await store.getTask(cleanup.id))!.lastView).toMatchObject({ status: 'cancelled', state: { cancelledFrom: 'escalated' } });

      for (const id of [failure.id, replaced.id, landed.id]) expect((await store.getTask(id))!.lastView!.status).toBe('failed');
      expect((await store.getTask(cancelled.id))!.lastView!.status).toBe('cancelled');

      expect(JSON.parse((await store.kvGet(CANCEL_FINAL_MIGRATION_KEY))!).settled).toHaveLength(2);
      expect(await settleCancelledFailures(store)).toBeUndefined();
    } finally { await store.close(); }
  });
});
