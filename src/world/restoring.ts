import type { Store } from '../store/db.js';
import type { TaskView } from '../domain/types.js';

/**
 * A task whose world is being restored from its checkpoint says so, instead
 * of "Starting agent" (wiki features/computers).
 *
 * A restore makes a new machine and brings back the project's data, which
 * takes as long as the data needs: pramana#231's 207 GB took 18 minutes, all
 * of them under "Starting agent" after its owner pressed Retry, which looked
 * like Retry did nothing. The checkpoint service marks the restore while it
 * runs (kv `world-restoring:<world>`), whichever activity asked for it (a
 * turn's wake, a lost sandbox's recovery), and the view a task serves takes
 * it at read time (KarmaxApi.withLiveWait), as a machine wait does.
 */

export const RESTORING = 'Restoring its computer';
/** Events that tell open pages to read the task again (web/app.js connectWs). */
export const RESTORING_EVENT = 'world.restoring';
export const RESTORE_ENDED_EVENT = 'world.restore-ended';

/** A marker older than this was left by a process that died mid-restore. */
const STALE_MS = 12 * 3_600_000;

interface Marker { since: number; generation: number; dataBytes?: number }

const key = (worldId: string) => `world-restoring:${worldId}`;

/** A restore of `worldId`'s generation `generation` (the one it replaces) started. */
export async function markRestoring(store: Pick<Store, 'kvSet'>, worldId: string, generation: number, dataBytes?: number, now = Date.now()): Promise<void> {
  const marker: Marker = { since: now, generation, ...(dataBytes ? { dataBytes } : {}) };
  await store.kvSet(key(worldId), JSON.stringify(marker));
}

export async function clearRestoring(store: Pick<Store, 'kvDelete'>, worldId: string): Promise<void> {
  await store.kvDelete(key(worldId));
}

/** The restore under way for the task's world, if any: the marker of the
 * generation it still has (a finished restore registers the next). */
export async function restoringWait(store: Pick<Store, 'kvGet' | 'currentWorld'>, taskId: string, now = Date.now()): Promise<Marker | undefined> {
  const raw = await store.kvGet(key(taskId));
  if (!raw) return undefined;
  let marker: Marker;
  try { marker = JSON.parse(raw) as Marker; } catch { return undefined; }
  if (!Number.isFinite(marker.since) || now - marker.since > STALE_MS) return undefined;
  const world = await store.currentWorld(taskId);
  if (world && (world.generation ?? 1) !== marker.generation) return undefined;
  return marker;
}

const gb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e9))} GB`;

/** Waits a person answers or a stage that is over are never hidden by it. */
const SHOWN_OVER = new Set([undefined, 'agentSlot']);

/** The view of a task whose turn waits on its world's restore. */
export function withRestoringWait<V extends Pick<TaskView, 'status' | 'waitingFor'>>(view: V, marker: Marker | undefined): V {
  if (!marker || !['active', 'waiting'].includes(view.status) || !SHOWN_OVER.has(view.waitingFor?.kind)) return view;
  const detail = `A new machine from its last checkpoint${marker.dataBytes ? `, with ${gb(marker.dataBytes)} of project data to bring back` : ''}. `
    + 'The agent starts when it is ready.';
  return { ...view, status: 'waiting', waitingFor: { ...view.waitingFor, kind: 'agentSlot', summary: RESTORING, detail, since: marker.since } };
}
