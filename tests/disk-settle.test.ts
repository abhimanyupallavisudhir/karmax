import { describe, expect, it } from 'vitest';
import { storeBackends } from './helpers/store-backends.js';
import { measuredDiskNeed, settleDiskSetting, settledDiskLine } from '../src/world/disk-settle.js';
import { markRestoring, restoringWait, withRestoringWait, RESTORING } from '../src/world/restoring.js';
import type { Store } from '../src/store/db.js';

/**
 * pramana#231 (2026-12-05): Bigger disk set its Disk to 1024 GB, which no
 * computer the task may use gives. A refused disk now comes down to what the
 * task measurably needs, and a restore says so while it runs.
 */

/** The project's data as setupDataNeed reads it: pramana's 206,841,074,498 bytes. */
function withData(store: Store, bytes = 206_841_074_498): void {
  (store as any).listResourceAttachments = async () => [{ id: 'corpus', driver: 'volume@1', currentRevisionId: 'rev',
    source: { shape: 'directory' }, target: { kind: 'path', path: 'data' } }];
  (store as any).getResourceRevision = async () => ({ id: 'rev', bytes });
}

/** A task whose 217 GB disk filled (as the turn that stopped records it). */
async function filledTask(store: Store, computer: Record<string, unknown>) {
  const project = await store.createProject(`pramana-${Math.random().toString(36).slice(2)}`, { worldProvider: 'any' });
  const task = await store.createTask({ projectId: project.id, title: 'Chronology', workflow: 'software-dev', workflowVersion: '1',
    params: { prompt: 'x', computer } as any });
  await store.kvSet(`disk-full:${task.id}`, String(Date.now()));
  await store.kvSet(`world-usage:${task.id}`, JSON.stringify({ at: Date.now(), disk: { usedMb: 206_510, totalMb: 217_637 } }));
  withData(store);
  return { project, task };
}

describe.each(storeBackends)('disk settle ($name)', ({ open }) => {
  it('measures what a task whose disk filled needs: its data once and twice the rest', async () => {
    const store = await open();
    try {
      const { project, task } = await filledTask(store, { diskGb: 1024 });
      expect(await measuredDiskNeed(store, task.id, project.id)).toEqual({ neededGb: 240, filledGb: 213 });
      // Once a turn started on a disk that was not full, the fill is no longer what is known of it.
      await store.kvDelete(`disk-full:${task.id}`);
      expect(await measuredDiskNeed(store, task.id, project.id)).toBeUndefined();
    } finally { await store.close(); }
  });

  it('lowers a refused disk setting to the measured need, once, keeping the rest of the Computer', async () => {
    const store = await open();
    try {
      const { task } = await filledTask(store, { diskGb: 1024, maxPriceMicrosPerHour: 352_000 });
      const refused = 'Hetzner refused growing a disk to 1024 GB: this project holds 640 GB in 5 volumes';
      const settled = await settleDiskSetting(store, task.id, refused, 217);
      expect(settled).toEqual({ fromGb: 1024, toGb: 240, neededGb: 240 });
      expect((await store.getTask(task.id))!.params.computer).toEqual({ diskGb: 240, maxPriceMicrosPerHour: 352_000 });
      expect(await store.eventsOfType(task.id, 'world.disk-settled')).toEqual([expect.objectContaining({ payload: expect.objectContaining({
        from: { diskGb: 1024 }, to: { diskGb: 240 }, neededGb: 240, filledGb: 213, reason: refused }) })]);
      expect(settledDiskLine(settled!, refused)).toBe('Disk set to 240 GB, what this task needs (~240 GB): 1024 GB was not available '
        + '(Hetzner refused growing a disk to 1024 GB: this project holds 640 GB in 5 volumes)');
      // At its need already: nothing more to settle.
      expect(await settleDiskSetting(store, task.id, refused, 217)).toBeUndefined();
      expect(await store.eventsOfType(task.id, 'world.disk-settled')).toHaveLength(1);
    } finally { await store.close(); }
  });

  it('never settles below the disk the world has, nor a setting without a measured need', async () => {
    const store = await open();
    try {
      const { task } = await filledTask(store, { diskGb: 1024 });
      expect(await settleDiskSetting(store, task.id, 'refused', 250)).toEqual({ fromGb: 1024, toGb: 250, neededGb: 240 });
      const other = await filledTask(store, { diskGb: 1024 });
      await store.kvDelete(`disk-full:${other.task.id}`);
      // A person's choice on a disk that never filled stays theirs.
      expect(await settleDiskSetting(store, other.task.id, 'refused', 217)).toBeUndefined();
      expect((await store.getTask(other.task.id))!.params.computer).toEqual({ diskGb: 1024 });
      // No disk setting of its own: nothing to lower.
      const bare = await filledTask(store, { cpu: 8 });
      expect(await settleDiskSetting(store, bare.task.id, 'refused', 217)).toBeUndefined();
    } finally { await store.close(); }
  });

  it('shows a restore under way on the task, until its world has the next generation', async () => {
    const store = await open();
    try {
      const { project, task } = await filledTask(store, { diskGb: 250 });
      const handle = await store.registerWorld({ kind: 'hetzner', id: task.id, root: '/home/user/karmax', branch: 'b', base: 'main',
        generation: 1 } as any, project.id);
      await store.setWorldState(handle, 'hibernated');
      const waiting = { status: 'waiting' as const, waitingFor: { kind: 'agentSlot' as const, provider: 'opencode', detail: 'Starting agent' } };
      expect(withRestoringWait(waiting, await restoringWait(store, task.id))).toBe(waiting);
      await markRestoring(store, task.id, 1, 206_841_074_498);
      const shown = withRestoringWait(waiting, await restoringWait(store, task.id));
      expect(shown).toMatchObject({ status: 'waiting', waitingFor: { kind: 'agentSlot', provider: 'opencode', summary: RESTORING,
        detail: 'A new machine from its last checkpoint, with 207 GB of project data to bring back. The agent starts when it is ready.' } });
      // A person's question or a stopped task is never hidden by it.
      const blocked = { status: 'blocked' as const, waitingFor: { kind: 'human' as const, detail: 'Out of disk' } };
      expect(withRestoringWait(blocked, await restoringWait(store, task.id))).toBe(blocked);
      // Restored: the world is generation 2 and the marker no longer applies.
      await store.registerWorld({ kind: 'hetzner', id: task.id, root: '/home/user/karmax', branch: 'b', base: 'main', generation: 2 } as any, project.id);
      expect(await restoringWait(store, task.id)).toBeUndefined();
    } finally { await store.close(); }
  });
});
